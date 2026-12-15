import type { SessionManager } from "./session-manager";
import type {
  TrackingEvent,
  EventBatch,
  EventBatchResponse,
} from "./types";
import {
  KEEPALIVE_MAX_BYTES,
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

/** Room left in a POST for the batch envelope (ids, session metadata) */
const ENVELOPE_RESERVE_BYTES = 8 * 1024;

/**
 * Batches and sends tracking events to the server
 */
export class EventBatcher {
  private queue: TrackingEvent[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private config: EventBatcherConfig;
  private inFlight: Promise<void> | null = null;
  private nextFlush: Promise<void> | null = null;
  private retryQueue: TrackingEvent[] = [];
  private destroyed: boolean = false;
  private removeUnloadHandlers: (() => void) | null = null;

  constructor(config: EventBatcherConfig) {
    this.config = {
      ...config,
      baseUrl: config.baseUrl?.replace(/\/$/, "") || DEFAULT_BASE_URL,
    };

    this.startTimer();
    this.setupUnloadHandler();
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
      if (this.queue.length > 0) {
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

    if (this.queue.length === 0) return Promise.resolve();

    this.inFlight = this.flushQueue().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async flushQueue(): Promise<void> {
    // Retry events first, then everything queued so far
    const events = [...this.retryQueue, ...this.queue];
    this.queue = [];
    this.retryQueue = [];

    // Stay within the endpoint's limits: at most 500 events and 768 KiB a POST
    const batches = this.split(events);

    for (let i = 0; i < batches.length; i++) {
      try {
        await this.sendBatch(batches[i]);
      } catch (error) {
        this.log("Flush failed, requeueing events:", error);
        // Requeue this batch and the ones not sent yet (limited to avoid infinite growth)
        const unsent = batches.slice(i).flat();
        this.retryQueue = unsent.slice(0, this.config.batchSize * 3);
        this.config.onError?.(error instanceof Error ? error : new Error(String(error)));
        return;
      }
    }
  }

  /**
   * Splits events into batches the endpoint accepts. An event too large to
   * send on its own is dropped and reported through onError.
   */
  private split(events: TrackingEvent[]): TrackingEvent[][] {
    const { groups, oversized } = splitBySize(
      events,
      MAX_EVENTS_PER_BATCH,
      MAX_POST_BYTES - ENVELOPE_RESERVE_BYTES,
      (event) => byteLength(JSON.stringify(event)) + 1
    );
    if (oversized.length > 0) {
      this.log("Dropping events too large to send:", oversized.length);
      this.config.onError?.(
        new Error(`Dropped ${oversized.length} analytics event(s) larger than the upload limit`)
      );
    }
    return groups;
  }

  /**
   * Synchronous flush for use in unload handlers and on destroy.
   * Sends with keepalive while the bodies fit the browser's keepalive quota.
   */
  private flushSync(): void {
    if (this.queue.length === 0 && this.retryQueue.length === 0) return;

    const events = [...this.retryQueue, ...this.queue];
    this.queue = [];
    this.retryQueue = [];

    let keepaliveBytes = 0;
    for (const batch of this.split(events)) {
      const body = JSON.stringify(this.payload(batch));
      const size = byteLength(body);
      const keepalive = keepaliveBytes + size <= KEEPALIVE_MAX_BYTES;
      if (keepalive) keepaliveBytes += size;
      this.sendBeacon(body, keepalive);
    }
  }

  private payload(events: TrackingEvent[]): EventBatch {
    const sessionManager = this.config.sessionManager;

    const payload: EventBatch = {
      sessionId: sessionManager.getSessionId(),
      visitorId: sessionManager.getVisitorId(),
      userIdentifier: sessionManager.getUserIdentifier() ?? undefined,
      events,
    };

    // Include session metadata on first batch
    if (sessionManager.isFirstBatchForSession()) {
      payload.session = sessionManager.getSessionMetadata();
    }

    return payload;
  }

  /**
   * Sends a batch of events to the server
   */
  private async sendBatch(
    events: TrackingEvent[],
    attempt: number = 1
  ): Promise<void> {
    const sessionManager = this.config.sessionManager;
    const body = JSON.stringify(this.payload(events));

    this.log("Sending batch:", events.length, "events");

    try {
      // keepalive only when small: a larger keepalive request is rejected
      const response = await postJson(
        `${this.config.baseUrl}/api/v1/analytics/events`,
        this.config.apiKey,
        body,
        { keepalive: true }
      );

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(
          `HTTP ${response.status}: ${(errorData as { error?: string }).error || response.statusText}`
        );
      }

      const data: EventBatchResponse = await response.json();

      if (data.success) {
        sessionManager.markFirstBatchSent();
        this.log("Batch sent successfully:", data.accepted, "events accepted");
      } else {
        throw new Error(data.error || "Unknown error");
      }
    } catch (error) {
      if (attempt < MAX_RETRY_ATTEMPTS) {
        this.log(`Retry attempt ${attempt + 1}/${MAX_RETRY_ATTEMPTS}`);
        await this.delay(RETRY_DELAY_MS * attempt);
        return this.sendBatch(events, attempt + 1);
      }
      throw error;
    }
  }

  /**
   * Best-effort send for unload handlers and destroy, without waiting.
   * Uses fetch rather than sendBeacon so the API key stays in a header.
   */
  private sendBeacon(body: string, keepalive: boolean): void {
    const sessionManager = this.config.sessionManager;

    try {
      postJson(`${this.config.baseUrl}/api/v1/analytics/events`, this.config.apiKey, body, {
        keepalive,
        timeoutMs: 0,
      })
        .then((response) => {
          if (response.ok) sessionManager.markFirstBatchSent();
        })
        .catch(() => {
          // Silently fail - this is a best-effort send during page unload
        });

      this.log(keepalive ? "Keepalive fetch sent" : "Fetch sent");
    } catch {
      // Fallback to sync XHR if fetch fails
      this.sendSyncXHR(body);
    }
  }

  /**
   * Fallback synchronous XHR for older browsers
   */
  private sendSyncXHR(body: string): void {
    if (typeof XMLHttpRequest === "undefined") return;

    const sessionManager = this.config.sessionManager;

    try {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", `${this.config.baseUrl}/api/v1/analytics/events`, false);
      xhr.setRequestHeader("Content-Type", "application/json");
      xhr.setRequestHeader("x-api-key", this.config.apiKey);
      xhr.send(body);

      if (xhr.status >= 200 && xhr.status < 300) {
        sessionManager.markFirstBatchSent();
      }
    } catch (error) {
      this.log("Sync XHR failed:", error);
    }
  }

  /**
   * Helper to create a delay
   */
  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Gets the current queue size
   */
  getQueueSize(): number {
    return this.queue.length + this.retryQueue.length;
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

    // Final flush, before marking destroyed (flush and add stop working after)
    this.flushSync();
    this.destroyed = true;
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
