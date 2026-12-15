import { SessionManager } from "./session-manager";
import { EventBatcher } from "./event-batcher";
import { RecordingManager } from "./recording-manager";
import {
  ClickTracker,
  ScrollTracker,
  ErrorTracker,
  PageViewTracker,
  VisibilityTracker,
} from "./trackers";
import { safeSanitizer } from "./privacy";
import type {
  AnalyticsConfig,
  AnalyticsControls,
  PageViewOptions,
  AnalyticsTrackOptions,
} from "./types";

/** The defaults, as EchoesAnalyticsProvider has always used them */
const DEFAULT_CONFIG: Partial<AnalyticsConfig> = {
  baseUrl: "https://echoes.sh",
  trackPageViews: true,
  trackClicks: true,
  trackScroll: true,
  trackErrors: true,
  trackVisibility: true,
  enableRecording: true,
  sessionTimeout: 30 * 60 * 1000, // 30 minutes
  batchSize: 10,
  batchInterval: 5000, // 5 seconds
  maskInputs: true,
  maskAllText: false,
  maxRecordingDuration: 30, // 30 minutes default
  detectRageClicks: true,
  rageClickThreshold: 3,
  rageClickWindow: 1000,
  rageClickRadius: 50,
  privacy: "default",
  sendPageTitle: true,
  sendReferrer: true,
  sendUtmParams: true,
  blockMedia: false,
  slimDOM: false,
  scrubAttributes: false,
  debug: false,
};

/** What `privacy: "strict"` sets, unless the app sets an option itself */
const STRICT_PRIVACY: Partial<AnalyticsConfig> = {
  // Click labels and error messages bypass rrweb and can contain private text.
  trackClicks: false,
  trackErrors: false,
  maskAllText: true,
  maskInputs: true,
  blockMedia: true,
  slimDOM: true,
  scrubAttributes: true,
  sendPageTitle: false,
  sendReferrer: false,
  sendUtmParams: false,
};

export type ResolvedAnalyticsConfig = Required<
  Omit<AnalyticsConfig, "onSessionStart" | "onError" | "sanitizeUrl" | "ignoredElements" | "maskedElements" | "blockedElements" | "maskedAttributes">
> &
  Pick<AnalyticsConfig, "onSessionStart" | "onError" | "ignoredElements" | "maskedElements" | "blockedElements" | "maskedAttributes"> & {
    sanitizeUrl: (url: string) => string;
  };

/**
 * The configuration with its defaults and privacy preset applied. Options the
 * app set (not undefined) win over the preset.
 */
export function resolveAnalyticsConfig(config: AnalyticsConfig): ResolvedAnalyticsConfig {
  const own = Object.fromEntries(
    Object.entries(config).filter(([, value]) => value !== undefined)
  ) as AnalyticsConfig;
  const preset = own.privacy === "strict" ? STRICT_PRIVACY : {};
  const merged = { ...DEFAULT_CONFIG, ...preset, ...own };
  return { ...merged, sanitizeUrl: safeSanitizer(own.sanitizeUrl) } as ResolvedAnalyticsConfig;
}

type IdleHandle = { cancel: () => void };

function whenIdle(work: () => void): IdleHandle {
  const w = window as Window & {
    requestIdleCallback?: (cb: () => void, options?: { timeout: number }) => number;
    cancelIdleCallback?: (id: number) => void;
  };
  if (typeof w.requestIdleCallback === "function") {
    const id = w.requestIdleCallback(work, { timeout: 2000 });
    return { cancel: () => w.cancelIdleCallback?.(id) };
  }
  const id = setTimeout(work, 0);
  return { cancel: () => clearTimeout(id) };
}

/**
 * Echoes product analytics and session replay, without React.
 *
 * Starts when created (in a browser): the session, the trackers the config
 * enables, and the recorder once the page is idle. Create it only after the
 * visitor agreed when you ask for consent, and call `optOut()` when they say
 * no.
 *
 * @example
 * ```typescript
 * import { EchoesAnalytics } from "@echoessh/sdk";
 *
 * const analytics = new EchoesAnalytics({
 *   apiKey: "ek_live_xxx",
 *   privacy: "strict",
 *   trackPageViews: false,
 * });
 * analytics.pageview(entranceUrl, { timestamp: enteredAt });
 * analytics.track("signup_started");
 * analytics.identify(user?.id ?? null);
 * // the visitor withdrew consent
 * analytics.optOut();
 * ```
 */
export class EchoesAnalytics implements AnalyticsControls {
  readonly config: ResolvedAnalyticsConfig;
  private sessionManager: SessionManager | null = null;
  private eventBatcher: EventBatcher | null = null;
  private recordingManager: RecordingManager | null = null;
  private trackers: {
    click?: ClickTracker;
    scroll?: ScrollTracker;
    error?: ErrorTracker;
    pageView?: PageViewTracker;
    visibility?: VisibilityTracker;
  } = {};
  private pendingRecording: IdleHandle | null = null;
  private stopped = false;

  constructor(config: AnalyticsConfig) {
    this.config = resolveAnalyticsConfig(config);
    if (typeof window === "undefined") {
      this.stopped = true;
      return;
    }
    this.init();
  }

  private init(): void {
    const config = this.config;
    this.log("Initializing analytics with config:", config);

    const sessionManager = new SessionManager({
      timeout: config.sessionTimeout,
      onSessionStart: config.onSessionStart,
      debug: config.debug,
      sanitizeUrl: config.sanitizeUrl,
      sendReferrer: config.sendReferrer,
      sendUtmParams: config.sendUtmParams,
    });
    this.sessionManager = sessionManager;

    const eventBatcher = new EventBatcher({
      apiKey: config.apiKey,
      baseUrl: config.baseUrl,
      batchSize: config.batchSize,
      batchInterval: config.batchInterval,
      sessionManager,
      debug: config.debug,
      onError: config.onError,
    });
    this.eventBatcher = eventBatcher;

    const trackerConfig = {
      batcher: eventBatcher,
      debug: config.debug,
      sanitizeUrl: config.sanitizeUrl,
    };

    if (config.trackClicks) {
      this.trackers.click = new ClickTracker({
        ...trackerConfig,
        ignoredElements: config.ignoredElements,
        detectRageClicks: config.detectRageClicks,
        rageClickThreshold: config.rageClickThreshold,
        rageClickWindow: config.rageClickWindow,
        rageClickRadius: config.rageClickRadius,
      });
    }

    if (config.trackScroll) {
      this.trackers.scroll = new ScrollTracker(trackerConfig);
    }

    if (config.trackErrors) {
      this.trackers.error = new ErrorTracker(trackerConfig);
    }

    // Always there for pageview() and a new session's first page view;
    // automatic only with trackPageViews
    this.trackers.pageView = new PageViewTracker({
      ...trackerConfig,
      sessionManager,
      automatic: config.trackPageViews,
      sendPageTitle: config.sendPageTitle,
      sendReferrer: config.sendReferrer,
      trackTimeOnPage: config.trackVisibility,
      onPageChange: (url) => {
        this.trackers.scroll?.reset();
        this.log("Page changed:", url);
      },
    });

    // A new session (after a pause, a sign-out) starts with its page view
    sessionManager.onSessionChange({
      after: () => this.trackers.pageView?.trackSessionStart(),
    });

    if (config.trackVisibility) {
      this.trackers.visibility = new VisibilityTracker(trackerConfig);
    }

    if (config.enableRecording) {
      this.recordingManager = this.createRecordingManager(sessionManager);
      // Once the page is idle, so recording never slows its first paint
      this.pendingRecording = whenIdle(() => {
        this.pendingRecording = null;
        if (!this.stopped) void this.recordingManager?.start();
      });
    }

    this.log("Analytics initialized");
  }

  private createRecordingManager(sessionManager: SessionManager): RecordingManager {
    const config = this.config;
    return new RecordingManager({
      apiKey: config.apiKey,
      baseUrl: config.baseUrl,
      sessionManager,
      maxDurationMinutes: config.maxRecordingDuration ?? 30,
      maskInputs: config.maskInputs,
      maskAllText: config.maskAllText,
      maskedElements: config.maskedElements,
      ignoredElements: config.ignoredElements,
      blockedElements: config.blockedElements,
      blockMedia: config.blockMedia,
      slimDOM: config.slimDOM,
      scrubAttributes: config.scrubAttributes,
      sendPageTitle: config.sendPageTitle,
      sanitizeUrl: config.sanitizeUrl,
      debug: config.debug,
      onError: config.onError,
    });
  }

  /** Whether optOut() or destroy() was called (or this is not a browser) */
  isStopped(): boolean {
    return this.stopped;
  }

  /**
   * Track a custom event. It counts as the visitor's activity: after a long
   * pause it starts a new session (whose first event is its page view) and is
   * kept in that new session.
   *
   * `options.url` and `options.timestamp` keep where and when an event
   * happened when it is tracked later (such as events captured before the
   * SDK loaded).
   */
  track(eventName: string, properties?: Record<string, unknown>, options: AnalyticsTrackOptions = {}): void {
    if (this.stopped || !this.eventBatcher || !this.sessionManager) return;
    this.sessionManager.activity();
    this.eventBatcher.add({
      type: "custom",
      name: eventName,
      properties,
      timestamp: typeof options.timestamp === "number" ? options.timestamp : Date.now(),
      url: this.config.sanitizeUrl(options.url ?? window.location.href),
    });
    this.log("Custom event tracked:", eventName, properties);
  }

  /**
   * Track a page view of the current page, or of `url` (such as the entrance
   * page, captured before the SDK loaded). Works with `trackPageViews: false`.
   */
  pageview(url?: string, options: PageViewOptions = {}): void {
    if (this.stopped) return;
    this.trackers.pageView?.trackPage({ url, timestamp: options.timestamp, title: options.title });
  }

  /**
   * Identify the current user, or `null` once signed out. Signing in keeps
   * the session (a funnel through sign-up stays one session); signing out or
   * another user starts a new one. No user is restored from storage: until
   * this is called, events go without one.
   */
  identify(userId: string | null, traits?: Record<string, unknown>): void {
    if (this.stopped) return;
    this.sessionManager?.identify(userId, traits);
    this.log("User identified:", userId, traits);
  }

  getSessionId(): string | null {
    if (this.stopped) return null;
    return this.sessionManager?.getSessionId() ?? null;
  }

  getVisitorId(): string | null {
    if (this.stopped) return null;
    return this.sessionManager?.getVisitorId() ?? null;
  }

  isRecording(): boolean {
    return !this.stopped && (this.recordingManager?.getIsRecording() ?? false);
  }

  startRecording(): void {
    if (this.stopped || !this.sessionManager) return;
    if (!this.config.enableRecording) {
      console.warn("[Echoes:Analytics] Recording is not enabled in config");
      return;
    }
    this.pendingRecording?.cancel();
    this.pendingRecording = null;
    if (!this.recordingManager) {
      this.recordingManager = this.createRecordingManager(this.sessionManager);
    }
    void this.recordingManager.start();
    this.log("Recording started");
  }

  stopRecording(): void {
    this.pendingRecording?.cancel();
    this.pendingRecording = null;
    void this.recordingManager?.stop();
    this.log("Recording stopped");
  }

  /** Send pending events and buffered replay data now */
  async flush(): Promise<void> {
    if (this.stopped) return;
    await Promise.all([this.eventBatcher?.flush(), this.recordingManager?.flush()]);
  }

  private destroyTrackers(): void {
    this.trackers.click?.destroy();
    this.trackers.scroll?.destroy();
    this.trackers.error?.destroy();
    this.trackers.pageView?.destroy();
    this.trackers.visibility?.destroy();
    this.trackers = {};
  }

  /**
   * Stop, sending what is still waiting (as on unmount). The visitor and
   * session ids are kept, so the session goes on at the next page.
   */
  destroy(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.log("Destroying analytics");
    this.pendingRecording?.cancel();
    this.pendingRecording = null;
    this.recordingManager?.destroy();
    this.destroyTrackers();
    this.eventBatcher?.destroy();
    this.sessionManager?.destroy();
  }

  /**
   * Stop everything at once (the visitor said no): every listener and timer,
   * the recorder (also one still loading), and uploads on their way are
   * cancelled; nothing waiting is sent; the visitor and session ids are
   * removed from the browser. Afterwards nothing is stored or sent again.
   */
  optOut(): void {
    const wasRunning = !this.stopped;
    this.stopped = true;
    this.pendingRecording?.cancel();
    this.pendingRecording = null;
    this.recordingManager?.abort();
    this.destroyTrackers();
    this.eventBatcher?.abort();
    this.sessionManager?.destroy();
    // Also after destroy(): the ids it kept go now
    this.sessionManager?.clearStorage();
    if (wasRunning) this.log("Opted out");
  }

  private log(...args: unknown[]): void {
    if (this.config.debug) {
      console.log("[Echoes:Analytics]", ...args);
    }
  }
}

/**
 * Create an EchoesAnalytics instance
 */
export function createEchoesAnalytics(config: AnalyticsConfig): EchoesAnalytics {
  return new EchoesAnalytics(config);
}
