import type { record as rrwebRecord } from "@rrweb/record";
import type { eventWithTime } from "@rrweb/types";
import type { SessionManager } from "./session-manager";
import { compressToBase64 } from "./compression";
import { MAX_POST_BYTES, postJson } from "./transport";

// Type for the stop function returned by rrweb's record()
type StopRecordingFn = (() => void) | undefined;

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
  private events: eventWithTime[] = [];
  private chunkIndex: number = 0;
  private startTime: number = 0;
  private stopFn: StopRecordingFn = undefined;
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private isRecording: boolean = false;
  private inFlight: Promise<void> | null = null;
  private nextFlush: Promise<void> | null = null;
  private pendingIsLast: boolean = false;
  /** A final chunk failed to upload; the retry must still be marked last */
  private finalPending: boolean = false;
  private destroyed: boolean = false;
  private recordingStartTime: number = 0;
  private maxDurationMs: number;

  constructor(config: RecordingManagerConfig) {
    this.config = {
      ...config,
      chunkSize: config.chunkSize ?? DEFAULT_CHUNK_SIZE,
      flushInterval: config.flushInterval ?? DEFAULT_FLUSH_INTERVAL,
      maskAllText: config.maskAllText ?? false,
      maskInputs: config.maskInputs ?? true,
      maskedElements: config.maskedElements ?? [],
      ignoredElements: config.ignoredElements ?? [],
      debug: config.debug ?? false,
      onError: config.onError ?? (() => {}),
    };

    this.maxDurationMs = config.maxDurationMinutes * 60 * 1000;
  }

  /**
   * Starts recording the session
   */
  async start(): Promise<void> {
    if (this.isRecording || this.destroyed) {
      this.log("Recording already active or destroyed");
      return;
    }

    if (typeof window === "undefined") {
      this.log("Cannot record on server side");
      return;
    }

    try {
      // Dynamically import rrweb to support tree-shaking
      const { record } = await import("@rrweb/record");

      this.isRecording = true;
      this.recordingStartTime = Date.now();
      this.startTime = Date.now();
      this.events = [];
      this.chunkIndex = 0;

      // Build rrweb config
      const rrwebConfig: RecordOptions = {
        emit: (event: eventWithTime) => {
          this.handleEvent(event);
        },
        maskAllInputs: this.config.maskInputs,
        maskTextSelector: this.config.maskAllText ? "*" : undefined,
        blockSelector: this.config.ignoredElements.join(", ") || undefined,
        maskInputOptions: {
          password: true,
          email: true,
          tel: true,
          text: this.config.maskInputs,
          textarea: this.config.maskInputs,
          select: false,
        },
        // Privacy-focused defaults
        inlineStylesheet: true,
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
        // Hooks for additional masking
        maskTextFn: this.config.maskedElements.length > 0
          ? (text: string, element: HTMLElement | null) => {
              if (element && this.shouldMaskElement(element)) {
                return "•".repeat(Math.min(text.length, 20));
              }
              return text;
            }
          : undefined,
      };

      // Start recording
      this.stopFn = record(rrwebConfig);

      // Start flush timer
      this.startFlushTimer();

      // Set up max duration timeout
      setTimeout(() => {
        if (this.isRecording) {
          this.log("Max recording duration reached, stopping");
          this.stop();
        }
      }, this.maxDurationMs);

      this.log("Recording started");
    } catch (error) {
      this.log("Failed to start recording:", error);
      this.config.onError(error instanceof Error ? error : new Error(String(error)));
      this.isRecording = false;
    }
  }

  /**
   * Stops recording and flushes remaining events
   */
  async stop(): Promise<void> {
    if (!this.isRecording || this.destroyed) {
      return;
    }

    this.log("Stopping recording");

    // Stop rrweb recording
    if (this.stopFn) {
      this.stopFn();
      this.stopFn = undefined;
    }

    // Stop flush timer
    this.stopFlushTimer();

    // Final flush with isLast = true
    await this.flush(true);

    this.isRecording = false;
    this.log("Recording stopped");
  }

  /**
   * Checks if recording is active
   */
  getIsRecording(): boolean {
    return this.isRecording;
  }

  /**
   * Gets the recording duration in seconds
   */
  getDuration(): number {
    if (!this.isRecording) return 0;
    return Math.round((Date.now() - this.recordingStartTime) / 1000);
  }

  /**
   * Handles incoming rrweb events
   */
  private handleEvent(event: eventWithTime): void {
    if (this.destroyed || !this.isRecording) return;

    this.events.push(event);

    // Flush if we've accumulated enough events
    if (this.events.length >= MAX_EVENTS_BUFFER) {
      this.flush();
    }
  }

  /**
   * Checks if an element should be masked
   */
  private shouldMaskElement(element: HTMLElement): boolean {
    for (const selector of this.config.maskedElements) {
      try {
        if (element.matches(selector) || element.closest(selector)) {
          return true;
        }
      } catch {
        // Invalid selector
      }
    }
    return false;
  }

  /**
   * Starts the automatic flush timer
   */
  private startFlushTimer(): void {
    if (this.flushTimer) return;

    this.flushTimer = setInterval(() => {
      if (this.events.length > 0) {
        this.flush();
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

    if (this.events.length === 0) return Promise.resolve();

    this.inFlight = this.uploadBuffered(isLast).finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async uploadBuffered(requestedLast: boolean): Promise<void> {
    const isLast = requestedLast || this.finalPending;
    // One session for every part of this drain, even if it rolls over meanwhile
    const sessionId = this.config.sessionManager.getSessionId();

    // Take events from buffer
    const eventsToSend = [...this.events];
    this.events = [];

    const chunkStartTime = this.startTime;
    const chunkEndTime = Date.now();
    this.startTime = chunkEndTime;

    let parts: EncodedPart[];
    try {
      parts = await this.encode(eventsToSend);
    } catch (error) {
      this.log("Failed to encode chunk:", error);
      this.events = [...eventsToSend, ...this.events];
      this.startTime = chunkStartTime;
      if (isLast) this.finalPending = true;
      this.config.onError(error instanceof Error ? error : new Error(String(error)));
      return;
    }

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const first = i === 0;
      const last = i === parts.length - 1;
      const startTime = first ? chunkStartTime : part.events[0].timestamp;

      const chunk: RecordingChunk = {
        sessionId,
        chunkIndex: this.chunkIndex,
        events: part.data,
        eventCount: part.events.length,
        startTime,
        endTime: last ? chunkEndTime : part.events[part.events.length - 1].timestamp,
        isLast: isLast && last,
      };

      try {
        await this.uploadChunk(chunk);
      } catch (error) {
        this.log("Failed to flush chunk:", error);
        // Re-add this part and the ones not sent yet to the buffer for retry
        const unsent = parts.slice(i).flatMap((p) => p.events);
        this.events = [...unsent, ...this.events];
        this.startTime = startTime;
        if (isLast) this.finalPending = true;
        this.config.onError(error instanceof Error ? error : new Error(String(error)));
        return;
      }

      this.chunkIndex++;
      if (chunk.isLast) this.finalPending = false;
      this.log(
        `Chunk ${chunk.chunkIndex} uploaded:`,
        part.events.length,
        "events,",
        Math.round(part.data.length / 1024),
        "KB encoded"
      );
    }
  }

  /**
   * Compresses events into parts that each fit in one upload, halving a
   * part that is too big. A single event too big on its own is dropped and
   * reported through onError.
   */
  private async encode(events: eventWithTime[]): Promise<EncodedPart[]> {
    if (events.length === 0) return [];

    const data = await compressToBase64(JSON.stringify(events));
    if (data.length + CHUNK_ENVELOPE_RESERVE_BYTES <= MAX_POST_BYTES) {
      return [{ events, data }];
    }

    if (events.length === 1) {
      this.log("Dropping a recording event too large to upload:", data.length, "bytes encoded");
      this.config.onError(
        new Error(
          `Dropped a recording event of ${Math.round(data.length / 1024)} KB encoded, larger than the upload limit`
        )
      );
      return [];
    }

    const mid = Math.ceil(events.length / 2);
    const head = await this.encode(events.slice(0, mid));
    const tail = await this.encode(events.slice(mid));
    return [...head, ...tail];
  }

  /**
   * Uploads a chunk to the server
   */
  private async uploadChunk(chunk: RecordingChunk): Promise<void> {
    // keepalive only when small: a larger keepalive request is rejected
    const response = await postJson(
      `${this.config.baseUrl}/api/v1/analytics/recordings`,
      this.config.apiKey,
      JSON.stringify(chunk),
      { keepalive: true }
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

  /**
   * Destroys the recording manager, uploading what is still buffered
   */
  destroy(): void {
    if (this.destroyed) return;

    if (this.isRecording) {
      // Stop recording synchronously
      if (this.stopFn) {
        this.stopFn();
        this.stopFn = undefined;
      }
      this.stopFlushTimer();

      // Final upload, compressed and split like any other. It runs on after
      // destroy; on a real page unload the browser may cancel it.
      void this.requestFlush(true);
    }

    this.destroyed = true;
    this.isRecording = false;
    this.log("Recording manager destroyed");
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
