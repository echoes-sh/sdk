import type { SessionMetadata } from "./types";
import { UUID_PATTERN, defaultSanitizeUrl } from "./privacy";

interface SessionManagerConfig {
  /** Session timeout in milliseconds: a session ends after this long without the visitor's input */
  timeout: number;
  /** Callback when a new session starts */
  onSessionStart?: (sessionId: string) => void;
  /** Enable debug logging */
  debug?: boolean;
  /** Applied to the referrer sent with the session's metadata */
  sanitizeUrl?: (url: string) => string;
  /** Send the referrer with the session's metadata @default true */
  sendReferrer?: boolean;
  /** Send the UTM parameters of the landing URL with the session's metadata @default true */
  sendUtmParams?: boolean;
  /**
   * Listen to the visitor's own input (trusted pointer, key, wheel and touch
   * events) to keep the session alive and to start a new one after a pause.
   * @default true
   */
  trackActivity?: boolean;
}

interface StoredSession {
  sessionId: string;
  /** The visitor the session was started for: a session is never restored under another visitor */
  visitorId?: string;
  lastActivity: number;
  /** The user the session belongs to: never sent, only used to tell a sign-out or another account */
  owner?: string | null;
}

/** Why a new session started */
export type SessionChangeReason = "idle" | "identity";

export interface SessionChange {
  previousSessionId: string;
  /** The new session (only in `after`) */
  sessionId?: string;
  reason: SessionChangeReason;
}

export interface SessionChangeListener {
  /** Runs before the session changes: the old session and user are still current */
  before?: (change: SessionChange) => void;
  /** Runs once the new session is current */
  after?: (change: SessionChange) => void;
}

export const VISITOR_ID_KEY = "echoes_visitor_id";
export const SESSION_KEY = "echoes_session";

/** The visitor's own doing, as the browser reports it (not the page scrolling or changing itself) */
const VISITOR_INPUT = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart"] as const;

/** Writes of the last activity time are spaced out (pointermove fires often) */
const PERSIST_EVERY_MS = 5000;

function uuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/**
 * Extracts UTM parameters from the current URL
 */
function extractUtmParams(): Record<string, string> {
  if (typeof window === "undefined") return {};

  const params = new URLSearchParams(window.location.search);
  const utmParams: Record<string, string> = {};

  const utmKeys = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"];

  for (const key of utmKeys) {
    const value = params.get(key);
    if (value) {
      utmParams[key] = value;
    }
  }

  return utmParams;
}

/**
 * Manages session lifecycle for analytics tracking.
 *
 * A session ends after `timeout` without the visitor's own input (trusted
 * pointerdown, pointermove, keydown, wheel, touchstart), page views or custom
 * events. Activity after that starts a new session. Signing in keeps the
 * session; signing out or switching user starts a new one.
 */
export class SessionManager {
  private sessionId: string | null = null;
  private visitorId: string;
  private userIdentifier: string | null = null;
  /** The user the current session belongs to (from identify, or the stored session) */
  private owner: string | null = null;
  private userTraits: Record<string, unknown> = {};
  private lastActivity: number = Date.now();
  private lastPersisted = 0;
  private timeout: number;
  private onSessionStart?: (sessionId: string) => void;
  private debug: boolean;
  private sanitizeUrl: (url: string) => string;
  private sendReferrer: boolean;
  private sendUtmParams: boolean;
  private isFirstBatch: boolean = true;
  private listeners = new Set<SessionChangeListener>();
  private removeActivityListeners: (() => void) | null = null;
  private destroyed = false;

  constructor(config: SessionManagerConfig) {
    this.timeout = config.timeout;
    this.onSessionStart = config.onSessionStart;
    this.debug = config.debug ?? false;
    this.sanitizeUrl = config.sanitizeUrl ?? defaultSanitizeUrl;
    this.sendReferrer = config.sendReferrer ?? true;
    this.sendUtmParams = config.sendUtmParams ?? true;

    // Initialize visitor ID (persistent)
    this.visitorId = this.getOrCreateVisitorId();

    // Restore or start session
    this.restoreOrStartSession();

    if (config.trackActivity !== false) this.setupActivityListeners();
  }

  /**
   * Gets or creates a persistent visitor ID
   */
  private getOrCreateVisitorId(): string {
    if (typeof window === "undefined") {
      return uuid();
    }

    try {
      const stored = localStorage.getItem(VISITOR_ID_KEY);
      if (stored && UUID_PATTERN.test(stored)) {
        this.log("Restored visitor ID:", stored);
        return stored;
      }

      const newId = uuid();
      localStorage.setItem(VISITOR_ID_KEY, newId);
      this.log("Created new visitor ID:", newId);
      return newId;
    } catch {
      // localStorage might be unavailable (private browsing, etc.)
      this.log("localStorage unavailable, using ephemeral visitor ID");
      return uuid();
    }
  }

  /**
   * Restores an existing session or starts a new one
   */
  private restoreOrStartSession(): void {
    if (typeof window === "undefined") {
      this.startNewSession();
      return;
    }

    try {
      const stored = sessionStorage.getItem(SESSION_KEY);
      if (stored) {
        const data = JSON.parse(stored) as Partial<StoredSession> | null;
        if (
          data &&
          typeof data.sessionId === "string" &&
          UUID_PATTERN.test(data.sessionId) &&
          // (Echoes refuses a session under another visitor: after an opt-out
          // and a new yes, or a visitor id rotated in another tab)
          data.visitorId === this.visitorId &&
          typeof data.lastActivity === "number" &&
          Date.now() - data.lastActivity < this.timeout
        ) {
          this.sessionId = data.sessionId;
          this.lastActivity = data.lastActivity;
          // Only to tell a sign-out or another user apart: never sent as the user
          this.owner = typeof data.owner === "string" ? data.owner : null;
          this.isFirstBatch = false; // Session was restored, metadata already sent
          this.log("Restored session:", this.sessionId);
          return;
        }
      }
    } catch {
      // sessionStorage might be unavailable, or hold something else
    }

    this.startNewSession();
  }

  /**
   * Starts a new session
   */
  private startNewSession(): void {
    this.sessionId = uuid();
    this.lastActivity = Date.now();
    this.isFirstBatch = true;
    this.persistSession(true);
    this.log("Started new session:", this.sessionId);
    this.onSessionStart?.(this.sessionId);
  }

  /**
   * Persists session to sessionStorage
   */
  private persistSession(force = false): void {
    if (typeof window === "undefined" || this.destroyed || !this.sessionId) return;
    const now = Date.now();
    if (!force && now - this.lastPersisted < PERSIST_EVERY_MS) return;
    this.lastPersisted = now;

    try {
      const data: StoredSession = {
        sessionId: this.sessionId,
        visitorId: this.visitorId,
        lastActivity: this.lastActivity,
        owner: this.owner,
      };
      sessionStorage.setItem(SESSION_KEY, JSON.stringify(data));
    } catch {
      // sessionStorage might be unavailable
    }
  }

  /**
   * Listens to the visitor's own input, before the page and the recorder hear
   * it: after a long pause, the new session is the one that records it.
   */
  private setupActivityListeners(): void {
    if (typeof window === "undefined" || this.removeActivityListeners) return;

    const onInput = (event: Event) => {
      if (event.isTrusted) this.activity();
    };
    const options = { capture: true, passive: true };
    for (const type of VISITOR_INPUT) window.addEventListener(type, onInput, options);

    this.removeActivityListeners = () => {
      for (const type of VISITOR_INPUT) window.removeEventListener(type, onInput, { capture: true });
    };
  }

  /**
   * Records the visitor's activity (input, a page view, a custom event). After
   * more than `timeout` without any, a new session starts first.
   *
   * @returns true when a new session was started
   */
  activity(): boolean {
    if (this.destroyed) return false;
    if (this.isIdle()) {
      this.changeSession("idle");
      return true;
    }
    this.lastActivity = Date.now();
    this.persistSession();
    return false;
  }

  /** Whether the session has gone `timeout` without the visitor's activity */
  isIdle(): boolean {
    return Date.now() - this.lastActivity > this.timeout;
  }

  /**
   * Listens to session changes (idle, sign-out, another user).
   * @returns a function that stops listening
   */
  onSessionChange(listener: SessionChangeListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changeSession(reason: SessionChangeReason, apply?: () => void): void {
    const previousSessionId = this.sessionId ?? "";
    const change: SessionChange = { previousSessionId, reason };
    for (const listener of [...this.listeners]) this.notify(() => listener.before?.(change));
    apply?.();
    this.startNewSession();
    const after: SessionChange = { ...change, sessionId: this.sessionId! };
    for (const listener of [...this.listeners]) this.notify(() => listener.after?.(after));
  }

  private notify(fn: () => void): void {
    try {
      fn();
    } catch (error) {
      this.log("Session change listener threw:", error);
    }
  }

  /**
   * Gets the current session ID
   */
  getSessionId(): string {
    if (!this.sessionId) {
      this.startNewSession();
    }
    return this.sessionId!;
  }

  /**
   * Gets the visitor ID
   */
  getVisitorId(): string {
    return this.visitorId;
  }

  /**
   * Gets the user identifier (if set). It is only ever what identify() was
   * given in this page, never restored from storage.
   */
  getUserIdentifier(): string | null {
    return this.userIdentifier;
  }

  /**
   * Gets user traits (if set)
   */
  getUserTraits(): Record<string, unknown> {
    return this.userTraits;
  }

  /**
   * Identifies the current user, or `null` once signed out.
   *
   * Signing in keeps the session, so a funnel through sign-up stays one
   * session. Signing out (null after a user) or another user starts a new
   * session, so a session is never two people's.
   */
  identify(userId: string | null, traits?: Record<string, unknown>): void {
    if (this.destroyed) return;
    const next = typeof userId === "string" && userId !== "" ? userId : null;

    if (next === null && this.owner === null) {
      this.userIdentifier = null;
      this.userTraits = {};
      return;
    }

    if (next !== null && (this.owner === null || this.owner === next)) {
      this.userIdentifier = next;
      this.owner = next;
      if (traits) this.userTraits = { ...this.userTraits, ...traits };
      this.persistSession(true);
      this.log("Identified user:", next, traits);
      return;
    }

    this.log(next === null ? "Signed out: new session" : "Another user: new session");
    this.changeSession("identity", () => {
      this.userIdentifier = next;
      this.owner = next;
      this.userTraits = next !== null && traits ? { ...traits } : {};
    });
  }

  /**
   * Clears the user identification (sign-out): a new session starts if the
   * current one belonged to a user
   */
  clearIdentity(): void {
    this.identify(null);
  }

  /**
   * Checks if this is the first batch for the current session
   * (meaning we need to send session metadata)
   */
  isFirstBatchForSession(): boolean {
    return this.isFirstBatch;
  }

  /**
   * Marks that the first batch has been sent
   */
  markFirstBatchSent(): void {
    this.isFirstBatch = false;
  }

  /**
   * Gets session metadata for the first batch
   */
  getSessionMetadata(): SessionMetadata {
    if (typeof window === "undefined") {
      return {
        userAgent: "",
        screenWidth: 0,
        screenHeight: 0,
        viewportWidth: 0,
        viewportHeight: 0,
        language: "en",
      };
    }

    return {
      userAgent: navigator.userAgent,
      screenWidth: window.screen.width,
      screenHeight: window.screen.height,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      language: navigator.language,
      referrer:
        this.sendReferrer && document.referrer ? this.sanitizeUrl(document.referrer) || undefined : undefined,
      utmParams: this.sendUtmParams ? extractUtmParams() : undefined,
    };
  }

  /**
   * Updates the last activity timestamp
   */
  touch(): void {
    this.lastActivity = Date.now();
    this.persistSession(true);
  }

  /**
   * Stops listening to the page. Storage is kept unless clearStorage() is called.
   */
  destroy(): void {
    if (this.destroyed) return;
    this.persistSession(true);
    this.destroyed = true;
    this.removeActivityListeners?.();
    this.removeActivityListeners = null;
    this.listeners.clear();
  }

  /**
   * Removes the visitor and session ids this manager kept in the browser.
   * Call after destroy() so nothing writes them again. An id another tab
   * wrote since (a fresh visitor after a new yes there) is left alone.
   */
  clearStorage(): void {
    if (typeof window === "undefined") return;
    try {
      if (localStorage.getItem(VISITOR_ID_KEY) === this.visitorId) {
        localStorage.removeItem(VISITOR_ID_KEY);
      }
    } catch {
      // nothing kept
    }
    try {
      const stored = sessionStorage.getItem(SESSION_KEY);
      let ours = stored !== null;
      try {
        const data = stored ? (JSON.parse(stored) as Partial<StoredSession> | null) : null;
        // (unreadable: not another visitor's, so it goes too)
        if (data && typeof data === "object" && typeof data.visitorId === "string") {
          ours = data.visitorId === this.visitorId;
        }
      } catch {
        // unreadable
      }
      if (ours) sessionStorage.removeItem(SESSION_KEY);
    } catch {
      // nothing kept
    }
  }

  /**
   * Debug logging
   */
  private log(...args: unknown[]): void {
    if (this.debug) {
      console.log("[Echoes:SessionManager]", ...args);
    }
  }
}
