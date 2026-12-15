import type { SessionManager } from "./session-manager";
import type {
  TrackingEvent,
  EventBatch,
  EventBatchResponse,
  SessionMetadata,
} from "./types";
import {
  KEEPALIVE_MAX_BYTES,
  abortError,
  MAX_EVENTS_PER_BATCH,
  MAX_POST_BYTES,
  byteLength,
  postJson,
  splitBySize,
} from "./transport";

interface EventBatcherConfig {
  /** API key for authentication */
  apiKey: string;
  /** Base URL for the API */
  baseUrl?: string;
  /** Number of events to batch before sending */
  batchSize: number;
  /** Interval in ms to flush events */
  batchInterval: number;
  /** Session manager instance */
  sessionManager: SessionManager;
  /** Enable debug logging */
  debug?: boolean;
  /** Callback on error */
  onError?: (error: Error) => void;
}

const DEFAULT_BASE_URL = "https://echoes.sh";
const MAX_RETRY_ATTEMPTS = 3;
const RETRY_DELAY_MS = 1000;


/**
 * The session a set of drained events belongs to, captured once so every
 * part and retry of it is sent under the same session even if the session
 * rolls over meanwhile.
 */
interface BatchContext {
  sessionId: string;
  visitorId: string;
  userIdentifier?: string;
  /** Session metadata still to send (first batch of the session); cleared once sent */
  session?: SessionMetadata;
}

interface PendingGroup {
  context: BatchContext;
  events: TrackingEvent[];
}

/**
 * Batches and sends tracking events to the server
 */
export class EventBatcher {
  private queue: TrackingEvent[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private config: EventBatcherConfig;
  private inFlight: Promise<void> | null = null;
  private nextFlush: Promise<void> | null = null;
  private retry: PendingGroup[] = [];
  private destroyed: boolean = false;
  /** Opted out: nothing more is sent, and what was on its way is cancelled */
  private aborted: boolean = false;
  private abortController: AbortController | null =
    typeof AbortController !== "undefined" ? new AbortController() : null;
  private removeUnloadHandlers: (() => void) | null = null;
  private stopListeningToSession: (() => void) | null = null;

  constructor(config: EventBatcherConfig) {
    this.config = {
      ...config,
      baseUrl: config.baseUrl?.replace(/\/$/, "") || DEFAULT_BASE_URL,
    };

    this.startTimer();
    this.setupUnloadHandler();
    // A new session (after a pause, a sign-out): what was queued is sent
    // under the session it happened in
    this.stopListeningToSession = config.sessionManager.onSessionChange({
      before: () => this.seal(),
    });
  }

  /**
   * Sets the queued events aside under the current session and sends them,
   * so events added afterwards go under the next session.
   */
  seal(): void {
    if (this.destroyed || this.queue.length === 0) return;
    this.retry.push({ context: this.captureContext(), events: this.queue });
    this.queue = [];
    void this.flush();
  }

  /**
   * Adds an event to the queue
   */
  add(event: TrackingEvent): void {
    if (this.destroyed) return;

    this.queue.push(event);
    this.log("Event added to queue:", event.type, "Queue size:", this.queue.length);

    // Flush immediately if batch is full
    if (this.queue.length >= this.config.batchSize) {
      this.flush();
    }
  }

  /**
   * Starts the flush timer
   */
  private startTimer(): void {
    if (this.timer) return;

    this.timer = setInterval(() => {
      if (this.hasPending()) {
        this.flush();
      }
    }, this.config.batchInterval);
  }

  /**
   * Sets up page unload handler to flush remaining events
   */
  private setupUnloadHandler(): void {
    if (typeof window === "undefined") return;

    // Use multiple events for maximum compatibility
    const flushOnUnload = () => this.flushSync();
    // Also flush when tab is hidden (mobile browsers)
    const flushOnHidden = () => {
      if (document.visibilityState === "hidden") {
        this.flush();
      }
    };

    window.addEventListener("beforeunload", flushOnUnload);
    window.addEventListener("pagehide", flushOnUnload);
    window.addEventListener("unload", flushOnUnload);
    document.addEventListener("visibilitychange", flushOnHidden);

    this.removeUnloadHandlers = () => {
      window.removeEventListener("beforeunload", flushOnUnload);
      window.removeEventListener("pagehide", flushOnUnload);
      window.removeEventListener("unload", flushOnUnload);
      document.removeEventListener("visibilitychange", flushOnHidden);
    };
  }

  /**
   * Flushes the queue asynchronously.
   *
   * When a flush is already in flight, this waits for it and then sends what
   * was queued meanwhile, so the promise resolves once every event queued
   * before the call has been sent (or kept for a retry, if sending failed).
   * Calls made during the same in-flight flush share one follow-up flush.
   */
  flush(): Promise<void> {
    if (this.destroyed) return Promise.resolve();

    if (this.inFlight) {
      if (!this.nextFlush) {
        this.nextFlush = this.inFlight.then(() => {
          this.nextFlush = null;
          return this.flush();
        });
      }
      return this.nextFlush;
    }

    // Events kept from a failed upload count too, so they go out without
    // waiting for a new event
    if (!this.hasPending()) return Promise.resolve();

    this.inFlight = this.flushGroups(this.drain()).finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private hasPending(): boolean {
    return this.queue.length > 0 || this.retry.length > 0;
  }

  private async flushGroups(groups: PendingGroup[]): Promise<void> {
    // Yield first so this.inFlight is set before anything here can call
    // onError, whose handler may call flush() again
    await Promise.resolve();

    for (let g = 0; g < groups.length; g++) {
      const { context } = groups[g];
      // Stay within the endpoint's limits: at most 500 events and 768 KiB a POST
      const batches = this.split(context, groups[g].events);

      for (let i = 0; i < batches.length; i++) {
        try {
          await this.sendBatch(context, batches[i]);
        } catch (error) {
          if (this.aborted) return;
          this.log("Flush failed, requeueing events:", error);
          // Keep this batch and everything after it, each under its own session
          this.keepForRetry([
            { context, events: batches.slice(i).flat() },
            ...groups.slice(g + 1),
            // A session change can seal additional events while sendBatch awaits.
            ...this.retry,
          ]);
          this.reportError(error);
          return;
        }
      }
    }
  }

  /**
   * Takes the events to send: those kept for a retry first, with the session
   * they were captured under, then the queue under the current session.
   */
  private drain(): PendingGroup[] {
    const groups = this.retry;
    this.retry = [];
    if (this.queue.length > 0) {
      groups.push({ context: this.captureContext(), events: this.queue });
      this.queue = [];
    }
    return groups;
  }

  /** Keeps unsent events for the next flush, limited to avoid infinite growth */
  private keepForRetry(groups: PendingGroup[]): void {
    let room = this.config.batchSize * 3;
    const kept: PendingGroup[] = [];
    for (const group of groups) {
      if (room <= 0) break;
      const events = group.events.slice(0, room);
      if (events.length === 0) continue;
      kept.push({ context: group.context, events });
      room -= events.length;
    }
    this.retry = kept;
  }

  private captureContext(): BatchContext {
    const sessionManager = this.config.sessionManager;
    return {
      sessionId: sessionManager.getSessionId(),
      visitorId: sessionManager.getVisitorId(),
      userIdentifier: sessionManager.getUserIdentifier() ?? undefined,
      session: sessionManager.isFirstBatchForSession()
        ? sessionManager.getSessionMetadata()
        : undefined,
    };
  }

  /**
   * Splits events into batches the endpoint accepts, sized with the real
   * envelope. An event that can't be serialized (a BigInt, a cycle) or is
   * too large to send on its own is dropped and reported through onError,
   * and the others are still sent.
   */
  private split(context: BatchContext, events: TrackingEvent[]): TrackingEvent[][] {
    const sizes = new Map<TrackingEvent, number>();
    const serializable: TrackingEvent[] = [];
    let unserializable = 0;
    for (const event of events) {
      try {
        sizes.set(event, byteLength(JSON.stringify(event)) + 1);
        serializable.push(event);
      } catch {
        unserializable++;
      }
    }
    if (unserializable > 0) {
      this.log("Dropping events that can't be serialized:", unserializable);
      this.reportError(
        new Error(`Dropped ${unserializable} analytics event(s) that can't be serialized to JSON`)
      );
    }

    const envelope = byteLength(JSON.stringify(this.payload(context, [])));
    const { groups, oversized } = splitBySize(
      serializable,
      MAX_EVENTS_PER_BATCH,
      MAX_POST_BYTES - envelope,
      (event) => sizes.get(event) ?? 0
    );
    if (oversized.length > 0) {
      this.log("Dropping events too large to send:", oversized.length);
      this.reportError(
        new Error(`Dropped ${oversized.length} analytics event(s) larger than the upload limit`)
      );
    }
    return groups;
  }

  /** Calls onError, never letting the app's handler break a flush */
  private reportError(error: unknown): void {
    try {
      this.config.onError?.(error instanceof Error ? error : new Error(String(error)));
    } catch (handlerError) {
      this.log("onError threw:", handlerError);
    }
  }

  /**
   * Synchronous flush for use in unload handlers and on destroy.
   * Sends with keepalive while the bodies fit the browser's keepalive quota.
   */
  private flushSync(): void {
    if (this.aborted) return;
    const groups = this.drain();

    let keepaliveBytes = 0;
    for (const { context, events } of groups) {
      for (const batch of this.split(context, events)) {
        const withMetadata = context.session !== undefined;
        const body = JSON.stringify(this.payload(context, batch));
        // Only the first batch of a session carries its metadata
        context.session = undefined;
        const size = byteLength(body);
        const keepalive = keepaliveBytes + size <= KEEPALIVE_MAX_BYTES;
        if (keepalive) keepaliveBytes += size;
        this.sendBeacon(context, withMetadata, body, keepalive);
      }
    }
  }

  private payload(context: BatchContext, events: TrackingEvent[]): EventBatch {
    const payload: EventBatch = {
      sessionId: context.sessionId,
      visitorId: context.visitorId,
      userIdentifier: context.userIdentifier,
      events,
    };
    if (context.session) payload.session = context.session;
    return payload;
  }

  /**
   * Records that a session's metadata reached the server, if that session is
   * still the current one (a newer session still needs its own).
   */
  private metadataSent(context: BatchContext): void {
    const sessionManager = this.config.sessionManager;
    if (sessionManager.getSessionId() === context.sessionId) {
      sessionManager.markFirstBatchSent();
    }
  }

  /**
   * Sends a batch of events to the server
   */
  private async sendBatch(
    context: BatchContext,
    events: TrackingEvent[],
    attempt: number = 1
  ): Promise<void> {
    if (this.aborted) throw abortError();
    const withMetadata = context.session !== undefined;
    const body = JSON.stringify(this.payload(context, events));

    this.log("Sending batch:", events.length, "events");

    try {
      // keepalive only when small: a larger keepalive request is rejected
      const response = await postJson(
        `${this.config.baseUrl}/api/v1/analytics/events`,
        this.config.apiKey,
        body,
        { keepalive: true, signal: this.abortController?.signal }
      );

      if (!response.ok) {
        const errorData = (response.data ?? {}) as { error?: string };
        throw new Error(`HTTP ${response.status}: ${errorData.error || response.statusText}`);
      }

      const data = response.data as EventBatchResponse | null;

      if (data && typeof data === "object" && data.success) {
        if (withMetadata) {
          context.session = undefined;
          this.metadataSent(context);
        }
        this.log("Batch sent successfully:", data.accepted, "events accepted");
      } else {
        throw new Error(data?.error || "Unknown error");
      }
    } catch (error) {
      if (attempt < MAX_RETRY_ATTEMPTS && !this.aborted) {
        this.log(`Retry attempt ${attempt + 1}/${MAX_RETRY_ATTEMPTS}`);
        await this.delay(RETRY_DELAY_MS * attempt);
        if (this.aborted) throw abortError();
        return this.sendBatch(context, events, attempt + 1);
      }
      throw error;
    }
  }

  /**
   * Best-effort send for unload handlers and destroy, without waiting.
   * Uses fetch rather than sendBeacon so the API key stays in a header.
   */
  private sendBeacon(
    context: BatchContext,
    withMetadata: boolean,
    body: string,
    keepalive: boolean
  ): void {
    if (typeof fetch !== "function") {
      this.sendSyncXHR(context, withMetadata, body);
      return;
    }

    try {
      postJson(`${this.config.baseUrl}/api/v1/analytics/events`, this.config.apiKey, body, {
        keepalive,
        timeoutMs: 0,
        signal: this.abortController?.signal,
      })
        .then((response) => {
          if (response.ok && withMetadata) this.metadataSent(context);
        })
        .catch(() => {
          // Silently fail - this is a best-effort send during page unload
        });

      this.log(keepalive ? "Keepalive fetch sent" : "Fetch sent");
    } catch {
      // Fallback to sync XHR if fetch fails
      this.sendSyncXHR(context, withMetadata, body);
    }
  }

  /**
   * Fallback synchronous XHR for older browsers
   */
  private sendSyncXHR(context: BatchContext, withMetadata: boolean, body: string): void {
    if (typeof XMLHttpRequest === "undefined") return;

    try {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", `${this.config.baseUrl}/api/v1/analytics/events`, false);
      xhr.setRequestHeader("Content-Type", "application/json");
      xhr.setRequestHeader("x-api-key", this.config.apiKey);
      xhr.send(body);

      if (xhr.status >= 200 && xhr.status < 300 && withMetadata) {
        this.metadataSent(context);
      }
    } catch (error) {
      this.log("Sync XHR failed:", error);
    }
  }

  /**
   * Helper to create a delay
   */
  private delay(ms: number): Promise<void> {
    // Ends early on opt-out, so nothing waits on a cancelled retry
    return new Promise((resolve) => {
      const signal = this.abortController?.signal;
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal?.addEventListener("abort", done, { once: true });
    });
  }

  /**
   * Gets the current queue size
   */
  getQueueSize(): number {
    return this.queue.length + this.retry.reduce((sum, group) => sum + group.events.length, 0);
  }

  /**
   * Destroys the batcher, sending the events still queued
   */
  destroy(): void {
    if (this.destroyed) return;

    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.removeUnloadHandlers?.();
    this.removeUnloadHandlers = null;
    this.stopListeningToSession?.();
    this.stopListeningToSession = null;

    // Final flush, before marking destroyed (flush and add stop working after)
    try {
      this.flushSync();
    } finally {
      this.destroyed = true;
    }
  }

  /**
   * Stops at once without sending anything more (opt-out): the timer and
   * listeners are removed, queued events are dropped and uploads on their way
   * are cancelled.
   */
  abort(): void {
    if (this.aborted) return;
    this.aborted = true;
    this.destroyed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.removeUnloadHandlers?.();
    this.removeUnloadHandlers = null;
    this.stopListeningToSession?.();
    this.stopListeningToSession = null;
    this.queue = [];
    this.retry = [];
    this.abortController?.abort();
  }

  /**
   * Debug logging
   */
  private log(...args: unknown[]): void {
    if (this.config.debug) {
      console.log("[Echoes:EventBatcher]", ...args);
    }
  }
}
