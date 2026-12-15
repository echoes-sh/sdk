import type { record as rrwebRecord } from "@rrweb/record";
import type { eventWithTime } from "@rrweb/types";
import type { SessionManager } from "./session-manager";
import { compressToBase64 } from "./compression";
import { MAX_POST_BYTES, abortError, postJson } from "./transport";
import { MEDIA_BLOCK_SELECTOR, ReplayPrivacy, defaultSanitizeUrl } from "./privacy";

// Type for the stop function returned by rrweb's record()
type StopRecordingFn = (() => void) | undefined;

type RecordFn = typeof rrwebRecord;

// @rrweb/record doesn't re-export recordOptions, so derive it from record()
type RecordOptions = NonNullable<Parameters<typeof rrwebRecord<eventWithTime>>[0]>;

// ============================================================================
// TYPES
// ============================================================================

interface RecordingManagerConfig {
  /** API key for authentication */
  apiKey: string;
  /** Base URL for the API */
  baseUrl: string;
  /** Session manager instance */
  sessionManager: SessionManager;
  /** Maximum recording duration in minutes */
  maxDurationMinutes: number;
  /** Chunk size in events (how many events to batch before uploading) */
  chunkSize?: number;
  /** Flush interval in ms */
  flushInterval?: number;
  /** Mask all text content */
  maskAllText?: boolean;
  /** Mask all input values */
  maskInputs?: boolean;
  /** CSS selectors of elements to mask */
  maskedElements?: string[];
  /** CSS selectors of elements to ignore completely */
  ignoredElements?: string[];
  /** CSS selectors of elements to block entirely */
  blockedElements?: string[];
  /** Block pictures, video, canvases and iframes */
  blockMedia?: boolean;
  /** Leave out scripts, comments and the head's meta, favicon and title changes (rrweb slimDOMOptions "all") */
  slimDOM?: boolean;
  /** Keep only layout attributes and drop external CSS url()s */
  scrubAttributes?: boolean;
  /** Keep the page title's text; false blanks it */
  sendPageTitle?: boolean;
  /** Applied to the URL in rrweb's Meta events */
  sanitizeUrl?: (url: string) => string;
  /** Enable debug logging */
  debug?: boolean;
  /** Callback on error */
  onError?: (error: Error) => void;
}

interface RecordingChunk {
  sessionId: string;
  chunkIndex: number;
  events: string; // Base64 gzip compressed
  eventCount: number;
  startTime: number;
  endTime: number;
  isLast: boolean;
}

interface EncodedPart {
  events: eventWithTime[];
  /** Base64 of the gzip-compressed (or, without CompressionStream, plain) JSON */
  data: string;
}

interface RecordingChunkResponse {
  success: boolean;
  chunkIndex: number;
  error?: string;
}

/** One session's replay: its own chunk numbering, buffer and state */
interface Replay {
  sessionId: string;
  chunkIndex: number;
  /** Start of the next chunk */
  startTime: number;
  events: eventWithTime[];
  /** Finished (stopped, or its session ended): its last chunk is marked last */
  sealed: boolean;
  /** A final chunk failed to upload; the retry must still be marked last */
  finalPending: boolean;
  /** An event too large to upload: nothing after it could be played, so nothing more is sent */
  lost: boolean;
}

// ============================================================================
// DEFAULT CONFIG
// ============================================================================

const DEFAULT_CHUNK_SIZE = 100; // events per chunk
const DEFAULT_FLUSH_INTERVAL = 30000; // 30 seconds
const MAX_EVENTS_BUFFER = 500; // Maximum events to hold before force flush
const CHUNK_ENVELOPE_RESERVE_BYTES = 1024; // Room for the chunk's other fields

// ============================================================================
// RECORDING MANAGER
// ============================================================================

/**
 * Manages session recording using rrweb
 */
export class RecordingManager {
  private config: Required<RecordingManagerConfig>;
  private record: RecordFn | null = null;
  /** start() was called and stop() was not: a new session records again */
  private wanted = false;
  private starting: Promise<void> | null = null;
  private replay: Replay | null = null;
  /** Finished replays with events still to upload */
  private sealed: Replay[] = [];
  private stopFn: StopRecordingFn = undefined;
  private privacy: ReplayPrivacy | null = null;
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private maxDurationTimer: ReturnType<typeof setTimeout> | null = null;
  private inFlight: Promise<void> | null = null;
  private nextFlush: Promise<void> | null = null;
  private pendingIsLast: boolean = false;
  private destroyed: boolean = false;
  /** Opted out: nothing more is sent, and what was on its way is cancelled */
  private aborted: boolean = false;
  private abortController: AbortController | null =
    typeof AbortController !== "undefined" ? new AbortController() : null;
  private recordingStartTime: number = 0;
  private maxDurationMs: number;
  private removePageListeners: (() => void) | null = null;
  private stopListeningToSession: (() => void) | null = null;

  constructor(config: RecordingManagerConfig) {
    this.config = {
      ...config,
      chunkSize: config.chunkSize ?? DEFAULT_CHUNK_SIZE,
      flushInterval: config.flushInterval ?? DEFAULT_FLUSH_INTERVAL,
      maskAllText: config.maskAllText ?? false,
      maskInputs: config.maskInputs ?? true,
      maskedElements: config.maskedElements ?? [],
      ignoredElements: config.ignoredElements ?? [],
      blockedElements: config.blockedElements ?? [],
      blockMedia: config.blockMedia ?? false,
      slimDOM: config.slimDOM ?? false,
      scrubAttributes: config.scrubAttributes ?? false,
      sendPageTitle: config.sendPageTitle ?? true,
      sanitizeUrl: config.sanitizeUrl ?? defaultSanitizeUrl,
      debug: config.debug ?? false,
      onError: config.onError ?? (() => {}),
    };

    this.maxDurationMs = config.maxDurationMinutes * 60 * 1000;

    // A new session (after a pause, a sign-out) gets its own replay, starting
    // with its own full snapshot
    this.stopListeningToSession = config.sessionManager.onSessionChange({
      before: () => this.sealCurrent(),
      after: () => {
        if (this.wanted && this.record && !this.destroyed) this.beginReplay();
      },
    });

    this.setupPageListeners();
  }

  /**
   * Starts recording the session. Cancelled by stop(), destroy() or abort()
   * while rrweb is still loading.
   */
  async start(): Promise<void> {
    if (this.destroyed) {
      this.log("Recording manager destroyed");
      return;
    }
    if (typeof window === "undefined") {
      this.log("Cannot record on server side");
      return;
    }

    this.wanted = true;
    if (this.replay && !this.replay.lost) {
      this.log("Recording already active");
      return;
    }
    if (this.starting) return this.starting;

    this.starting = (async () => {
      try {
        // Dynamically import rrweb to support tree-shaking
        const { record } = await import("@rrweb/record");
        // Stopped, opted out or already recording meanwhile
        if (this.destroyed || !this.wanted || (this.replay && !this.replay.lost)) return;
        this.record = record;
        this.beginReplay();
      } catch (error) {
        this.log("Failed to start recording:", error);
        this.reportError(error);
      }
    })().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private recordOptions(): RecordOptions {
    const blockSelectors = [
      ...this.config.ignoredElements,
      ...this.config.blockedElements,
      ...(this.config.blockMedia ? [MEDIA_BLOCK_SELECTOR] : []),
    ];
    return {
      emit: (event: eventWithTime) => {
        this.handleEvent(event);
      },
      maskAllInputs: this.config.maskInputs,
      // rrweb masks the text of what matches (and what is inside it)
      maskTextSelector: this.config.maskAllText
        ? "*"
        : this.config.maskedElements.join(", ") || undefined,
      blockSelector: blockSelectors.join(", ") || undefined,
      maskInputOptions: {
        password: true,
        email: true,
        tel: true,
        text: this.config.maskInputs,
        textarea: this.config.maskInputs,
        select: false,
      },
      ...(this.config.slimDOM ? { slimDOMOptions: "all" as const } : {}),
      // Privacy-focused defaults
      inlineStylesheet: true,
      inlineImages: false,
      collectFonts: false,
      recordCanvas: false,
      recordCrossOriginIframes: false,
      // Sampling to reduce data
      sampling: {
        mousemove: true,
        mouseInteraction: true,
        scroll: 150, // Throttle scroll events
        media: 800,
        input: "last", // Only capture last input value
      },
    };
  }

  /** Starts a replay of the current session (rrweb loaded) */
  private beginReplay(): void {
    if (!this.record || this.destroyed) return;
    const now = Date.now();
    this.replay = {
      sessionId: this.config.sessionManager.getSessionId(),
      chunkIndex: 0,
      startTime: now,
      events: [],
      sealed: false,
      finalPending: false,
      lost: false,
    };
    this.recordingStartTime = now;
    this.privacy = new ReplayPrivacy({
      sanitizeUrl: this.config.sanitizeUrl,
      scrubAttributes: this.config.scrubAttributes,
      hideTitle: !this.config.sendPageTitle,
      maskInputs: this.config.maskInputs,
      origin: window.location.origin,
    });

    try {
      this.stopFn = this.record(this.recordOptions());
    } catch (error) {
      this.replay = null;
      this.log("Failed to start recording:", error);
      this.reportError(error);
      return;
    }

    this.startFlushTimer();
    this.clearMaxDurationTimer();
    this.maxDurationTimer = setTimeout(() => {
      this.maxDurationTimer = null;
      if (this.getIsRecording()) {
        // Ends this session's replay only: unlike stop(), the next session
        // (after a pause, a sign-out) records again
        this.log("Max recording duration reached, ending this replay");
        this.sealCurrent();
      }
    }, this.maxDurationMs);

    this.log("Recording started");
  }

  private stopRrweb(): void {
    if (this.stopFn) {
      try {
        this.stopFn();
      } catch {
        // already stopped
      }
      this.stopFn = undefined;
    }
  }

  /** Ends the current replay: rrweb stops and its last events go out marked last */
  private sealCurrent(): void {
    const replay = this.replay;
    if (!replay) return;
    this.stopRrweb();
    this.clearMaxDurationTimer();
    this.replay = null;
    replay.sealed = true;
    if (replay.events.length > 0 || replay.finalPending) {
      this.sealed.push(replay);
      void this.requestFlush(false);
    }
  }

  /**
   * Stops recording and flushes remaining events
   */
  async stop(): Promise<void> {
    this.wanted = false;
    if (this.destroyed) return;
    const replay = this.replay;
    if (!replay) return;

    this.log("Stopping recording");
    this.sealCurrent();
    this.stopFlushTimer();
    await this.requestFlush(true);
    this.log("Recording stopped");
  }

  /**
   * Checks if recording is active
   */
  getIsRecording(): boolean {
    return this.replay !== null && !this.replay.lost && this.stopFn !== undefined;
  }

  /**
   * Gets the recording duration in seconds
   */
  getDuration(): number {
    if (!this.getIsRecording()) return 0;
    return Math.round((Date.now() - this.recordingStartTime) / 1000);
  }

  /**
   * Handles incoming rrweb events
   */
  private handleEvent(event: eventWithTime): void {
    const replay = this.replay;
    if (this.destroyed || !replay || replay.lost) return;
    // The page changing on its own in a tab left open is not a visit: the
    // visitor's next input starts a new session, with its own snapshot
    if (this.config.sessionManager.isIdle()) return;

    try {
      this.privacy?.clean(event);
    } catch (error) {
      this.log("Could not clean a recording event, dropping it:", error);
      return;
    }
    replay.events.push(event);

    // Flush if we've accumulated enough events
    if (replay.events.length >= MAX_EVENTS_BUFFER) {
      void this.flush();
    }
  }

  /**
   * Uploads what is buffered when the page is hidden or left, with keepalive
   * while the body is small enough for the browser to take it
   */
  private setupPageListeners(): void {
    if (typeof window === "undefined") return;
    const onHide = () => {
      if (document.visibilityState === "hidden") void this.flush();
    };
    const onPageHide = () => void this.flush();
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("pagehide", onPageHide);
    this.removePageListeners = () => {
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("pagehide", onPageHide);
    };
  }

  /**
   * Starts the automatic flush timer
   */
  private startFlushTimer(): void {
    if (this.flushTimer) return;

    this.flushTimer = setInterval(() => {
      if (this.hasPending()) {
        void this.flush();
      }
    }, this.config.flushInterval);
  }

  /**
   * Stops the flush timer
   */
  private stopFlushTimer(): void {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private clearMaxDurationTimer(): void {
    if (this.maxDurationTimer) {
      clearTimeout(this.maxDurationTimer);
      this.maxDurationTimer = null;
    }
  }

  private hasPending(): boolean {
    return (
      this.sealed.length > 0 ||
      (this.replay !== null && (this.replay.events.length > 0 || this.replay.finalPending))
    );
  }

  /**
   * Flushes buffered events to the server.
   *
   * When an upload is already in flight, this waits for it and then uploads
   * what was buffered meanwhile, so the promise resolves once every event
   * buffered before the call has been uploaded (or kept for a retry). Never
   * rejects: failures go to onError.
   */
  flush(isLast: boolean = false): Promise<void> {
    if (this.destroyed) return Promise.resolve();
    return this.requestFlush(isLast);
  }

  private requestFlush(isLast: boolean): Promise<void> {
    if (this.aborted) return Promise.resolve();
    if (this.inFlight) {
      if (isLast) this.pendingIsLast = true;
      if (!this.nextFlush) {
        this.nextFlush = this.inFlight.then(() => {
          this.nextFlush = null;
          const last = this.pendingIsLast;
          this.pendingIsLast = false;
          return this.requestFlush(last);
        });
      }
      return this.nextFlush;
    }

    if (!this.hasPending()) return Promise.resolve();

    this.inFlight = this.uploadAll(isLast).finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  /** Uploads the finished replays first, in order, then the current one */
  private async uploadAll(requestedLast: boolean): Promise<void> {
    for (const replay of [...this.sealed]) {
      const done = await this.uploadReplay(replay, true);
      if (this.aborted) return;
      if (!done) return; // keep the order: a failed replay is retried first
      this.sealed = this.sealed.filter((r) => r !== replay);
    }
    const current = this.replay;
    if (current) await this.uploadReplay(current, requestedLast);
  }

  /**
   * Uploads what a replay has buffered. Resolves true when nothing of it is
   * left to send, false when a part failed and was kept for a retry.
   */
  private async uploadReplay(replay: Replay, requestedLast: boolean): Promise<boolean> {
    if (replay.events.length === 0 && !replay.finalPending) return true;
    if (replay.events.length === 0) {
      // Nothing left but the last flag: nothing to mark, the replay just ends
      replay.finalPending = false;
      return true;
    }
    const sessionId = replay.sessionId;

    // Take events from buffer
    const eventsToSend = replay.events;
    replay.events = [];

    const chunkStartTime = replay.startTime;
    const chunkEndTime = Date.now();
    replay.startTime = chunkEndTime;

    let encoded: { parts: EncodedPart[]; lost: boolean };
    try {
      encoded = await this.encode(eventsToSend);
    } catch (error) {
      if (this.aborted) return false;
      this.log("Failed to encode chunk:", error);
      replay.events = [...eventsToSend, ...replay.events];
      replay.startTime = chunkStartTime;
      if (requestedLast || replay.sealed) replay.finalPending = true;
      this.reportError(error);
      return false;
    }
    if (this.aborted) return false;

    const { parts, lost } = encoded;
    if (lost) this.loseReplay(replay);
    // A lost replay ends with the parts before the oversized event
    const isLast = requestedLast || replay.sealed || replay.finalPending || lost;

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const first = i === 0;
      const last = i === parts.length - 1;
      const startTime = first ? chunkStartTime : part.events[0].timestamp;

      const chunk: RecordingChunk = {
        sessionId,
        chunkIndex: replay.chunkIndex,
        events: part.data,
        eventCount: part.events.length,
        startTime,
        endTime: last ? chunkEndTime : part.events[part.events.length - 1].timestamp,
        isLast: isLast && last,
      };

      try {
        await this.uploadChunk(chunk);
      } catch (error) {
        if (this.aborted) return false;
        this.log("Failed to flush chunk:", error);
        // Re-add this part and the ones not sent yet to the buffer for retry
        const unsent = parts.slice(i).flatMap((p) => p.events);
        replay.events = [...unsent, ...replay.events];
        replay.startTime = startTime;
        if (isLast) replay.finalPending = true;
        this.reportError(error);
        return false;
      }

      replay.chunkIndex++;
      if (chunk.isLast) replay.finalPending = false;
      this.log(
        `Chunk ${chunk.chunkIndex} uploaded:`,
        part.events.length,
        "events,",
        Math.round(part.data.length / 1024),
        "KB encoded"
      );
    }
    if (lost) replay.finalPending = false;
    return replay.events.length === 0;
  }

  /** Nothing after an event too large to upload could be played: the replay stops */
  private loseReplay(replay: Replay): void {
    replay.lost = true;
    replay.events = [];
    if (replay === this.replay) {
      this.stopRrweb();
      this.clearMaxDurationTimer();
    }
  }

  /**
   * Compresses events into parts that each fit in one upload, halving a part
   * that is too big, in order. A single event too big on its own ends the
   * replay there: the parts before it are returned, nothing after it.
   */
  private async encode(events: eventWithTime[]): Promise<{ parts: EncodedPart[]; lost: boolean }> {
    const parts: EncodedPart[] = [];
    let lost = false;

    const encodeRange = async (range: eventWithTime[]): Promise<void> => {
      if (lost || range.length === 0) return;
      const data = await compressToBase64(JSON.stringify(range));
      if (this.aborted) throw abortError();
      if (data.length + CHUNK_ENVELOPE_RESERVE_BYTES <= MAX_POST_BYTES) {
        parts.push({ events: range, data });
        return;
      }
      if (range.length === 1) {
        lost = true;
        this.log("Stopping the replay: an event is too large to upload:", data.length, "bytes encoded");
        this.reportError(
          new Error(
            `Stopped the session replay: an event of ${Math.round(data.length / 1024)} KB encoded is larger than the upload limit, so what follows could not be played`
          )
        );
        return;
      }
      const mid = Math.ceil(range.length / 2);
      await encodeRange(range.slice(0, mid));
      await encodeRange(range.slice(mid));
    };

    await encodeRange(events);
    return { parts, lost };
  }

  /**
   * Uploads a chunk to the server
   */
  private async uploadChunk(chunk: RecordingChunk): Promise<void> {
    if (this.aborted) throw abortError();
    // keepalive only when small: a larger keepalive request is rejected
    const response = await postJson(
      `${this.config.baseUrl}/api/v1/analytics/recordings`,
      this.config.apiKey,
      JSON.stringify(chunk),
      { keepalive: true, signal: this.abortController?.signal }
    );

    if (!response.ok) {
      const errorData = (response.data ?? {}) as { error?: string };
      throw new Error(`HTTP ${response.status}: ${errorData.error || response.statusText}`);
    }

    const data = response.data as RecordingChunkResponse | null;
    if (!data || typeof data !== "object") {
      throw new Error("Invalid response uploading recording chunk (not JSON)");
    }

    if (!data.success) {
      throw new Error(data.error || "Unknown error uploading recording chunk");
    }
  }

  private reportError(error: unknown): void {
    try {
      this.config.onError(error instanceof Error ? error : new Error(String(error)));
    } catch (handlerError) {
      this.log("onError threw:", handlerError);
    }
  }

  private teardown(): void {
    this.wanted = false;
    this.stopRrweb();
    this.stopFlushTimer();
    this.clearMaxDurationTimer();
    this.removePageListeners?.();
    this.removePageListeners = null;
    this.stopListeningToSession?.();
    this.stopListeningToSession = null;
  }

  /**
   * Destroys the recording manager, uploading what is still buffered
   */
  destroy(): void {
    if (this.destroyed) return;

    const replay = this.replay;
    this.teardown();
    if (replay) {
      this.replay = null;
      replay.sealed = true;
      if (replay.events.length > 0) this.sealed.push(replay);
    }
    // Final upload, compressed and split like any other. It runs on after
    // destroy; on a real page unload the browser may cancel it.
    void this.requestFlush(true);

    this.destroyed = true;
    this.log("Recording manager destroyed");
  }

  /**
   * Stops at once without sending anything more (opt-out): rrweb, timers and
   * listeners stop, buffered events are dropped, uploads on their way are
   * cancelled, and a start still loading rrweb never records.
   */
  abort(): void {
    if (this.aborted) return;
    this.aborted = true;
    this.destroyed = true;
    this.teardown();
    this.replay = null;
    this.sealed = [];
    this.abortController?.abort();
    this.log("Recording manager aborted");
  }

  /**
   * Debug logging
   */
  private log(...args: unknown[]): void {
    if (this.config.debug) {
      console.log("[Echoes:RecordingManager]", ...args);
    }
  }
}
