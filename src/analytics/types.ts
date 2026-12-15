/**
 * Analytics event types
 */
export type EventType =
  | "pageview"
  | "click"
  | "scroll"
  | "error"
  | "custom"
  | "form_submit"
  | "visibility_change";

/**
 * Configuration for Echoes Analytics
 */
export interface AnalyticsConfig {
  /**
   * Your Echoes API key (starts with ek_live_ or ek_test_)
   */
  apiKey: string;

  /**
   * Base URL for the Echoes API
   * @default "https://echoes.sh"
   */
  baseUrl?: string;

  /**
   * Enable page view tracking
   * @default true
   */
  trackPageViews?: boolean;

  /**
   * Enable click tracking for heatmaps
   * @default true
   */
  trackClicks?: boolean;

  /**
   * Enable scroll depth tracking
   * @default true
   */
  trackScroll?: boolean;

  /**
   * Enable mouse movement tracking for heatmaps
   * @default true
   */
  trackMovement?: boolean;

  /**
   * Movement tracking sample interval in ms
   * @default 100
   */
  movementSampleInterval?: number;

  /**
   * Enable JavaScript error capture
   * @default true
   */
  trackErrors?: boolean;

  /**
   * Track page visibility changes (tab hidden/shown, time on page)
   * @default true
   */
  trackVisibility?: boolean;

  /**
   * Enable session recording (requires Pro plan)
   * @default true
   */
  enableRecording?: boolean;

  /**
   * A session ends after this long without the visitor's own input (trusted
   * pointer, key, wheel and touch events), page views or custom events.
   * Activity after that starts a new session. Programmatic scrolling and
   * changes the page makes on its own don't count.
   * @default 1800000 (30 minutes)
   */
  sessionTimeout?: number;

  /**
   * Number of events to batch before sending
   * @default 10
   */
  batchSize?: number;

  /**
   * Interval in ms to flush events (even if batch not full)
   * @default 5000
   */
  batchInterval?: number;

  /**
   * Mask all input values in recordings
   * @default true
   */
  maskInputs?: boolean;

  /**
   * Mask all text content in recordings
   * @default false
   */
  maskAllText?: boolean;

  /**
   * Maximum recording duration in minutes
   * @default 30
   */
  maxRecordingDuration?: number;

  /**
   * CSS selectors of elements to completely ignore
   */
  ignoredElements?: string[];

  /**
   * CSS selectors of elements to mask in recordings
   */
  maskedElements?: string[];

  /**
   * CSS selectors of elements to block entirely from recordings
   */
  blockedElements?: string[];

  /**
   * Data attributes to mask (e.g., 'data-sensitive')
   */
  maskedAttributes?: string[];

  /**
   * Enable rage-click detection
   * @default true
   */
  detectRageClicks?: boolean;

  /**
   * Number of clicks required to trigger rage-click detection
   * @default 3
   */
  rageClickThreshold?: number;

  /**
   * Time window in ms for rage-click detection
   * @default 1000
   */
  rageClickWindow?: number;

  /**
   * Pixel radius for rage-click proximity detection
   * @default 50
   */
  rageClickRadius?: number;

  /**
   * A privacy preset. `"strict"` sets `maskAllText`, `maskInputs`,
   * `blockMedia`, `slimDOM` and `scrubAttributes` to true and
   * `trackClicks`, `trackErrors`, `sendPageTitle`, `sendReferrer` and `sendUtmParams` to false. Options you
   * set yourself win over the preset.
   * @default "default"
   */
  privacy?: "default" | "strict";

  /**
   * Applied to every URL the SDK sends: event and page view URLs, referrers,
   * error sources and the replay's page address. Return a string.
   * @default origin + path, without the query string or hash
   */
  sanitizeUrl?: (url: string) => string;

  /**
   * Send page titles with page views (`false` also blanks the title's text in
   * replays)
   * @default true
   */
  sendPageTitle?: boolean;

  /**
   * Send referrers (with page views and the session's metadata)
   * @default true
   */
  sendReferrer?: boolean;

  /**
   * Send the landing URL's UTM parameters with the session's metadata
   * @default true
   */
  sendUtmParams?: boolean;

  /**
   * Block pictures, video, canvases and iframes in replays (`img, picture,
   * video, canvas, iframe, svg image`): they show as empty boxes of their size
   * @default false
   */
  blockMedia?: boolean;

  /**
   * Leave scripts, comments and the head's meta tags, favicon and title
   * changes out of replays (rrweb `slimDOMOptions: "all"`)
   * @default false
   */
  slimDOM?: boolean;

  /**
   * Keep only the attributes that lay out and draw the page in replays
   * (`class`, `style`, `id`, `role`, sizes, SVG geometry…): links, labels,
   * alts, titles, tooltips and `data-*` are dropped. A link's `href` is kept
   * only for a same-origin stylesheet, `clip-path`/`mask` only when the whole
   * value is one `url(#fragment)`. CSS `url()`s pointing outside the site are
   * replaced with `none` everywhere in the replay's styles.
   * @default false
   */
  scrubAttributes?: boolean;

  /**
   * Enable debug logging
   * @default false
   */
  debug?: boolean;

  /**
   * Callback when a new session starts
   */
  onSessionStart?: (sessionId: string) => void;

  /**
   * Callback when an error occurs
   */
  onError?: (error: Error) => void;
}

/**
 * A tracking event to be sent to the server
 */
export interface TrackingEvent {
  /**
   * Type of event
   */
  type: EventType;

  /**
   * Custom event name (for custom events)
   */
  name?: string;

  /**
   * Unix timestamp in milliseconds
   */
  timestamp: number;

  /**
   * Full URL where the event occurred
   */
  url: string;

  /**
   * Custom properties for the event
   */
  properties?: Record<string, unknown>;

  // Click-specific fields
  /** X coordinate (pixels from left) */
  x?: number;
  /** Y coordinate (pixels from top) */
  y?: number;
  /** X coordinate as percentage of page width (0-100) */
  xPercent?: number;
  /** Y coordinate as percentage of page height (0-100) */
  yPercent?: number;
  /** CSS selector of clicked element */
  selector?: string;
  /** Tag name of clicked element */
  elementTag?: string;
  /** Text content of clicked element */
  elementText?: string;
  /** CSS classes of clicked element */
  elementClasses?: string;
  /** ID of clicked element */
  elementId?: string;
  /** Whether this is a rage click */
  isRageClick?: boolean;
  /** Position in the rage click sequence (1, 2, 3...) */
  rageClickSequence?: number;

  // Scroll-specific fields
  /** Scroll depth as percentage (0-100) */
  scrollDepth?: number;
  /** Scroll depth in pixels */
  scrollDepthPixels?: number;
  /** Total page height */
  pageHeight?: number;
  /** Scroll heatmap grid (100 values representing view counts at each vertical position) */
  scrollHeatmapGrid?: number[];

  // Movement heatmap fields
  /** Movement heatmap grid (10000 values for 100x100 grid representing mouse movement density) */
  movementHeatmapGrid?: number[];
  /** Attention time per element (selector -> seconds spent hovering) */
  attentionTime?: Record<string, number>;

  // Error-specific fields
  /** Error message */
  errorMessage?: string;
  /** Error stack trace */
  errorStack?: string;
  /** Error type/name */
  errorType?: string;
  /** Source file of error */
  errorSource?: string;
  /** Line number of error */
  errorLine?: number;
  /** Column number of error */
  errorColumn?: number;

  // Pageview-specific fields
  /** Page title */
  pageTitle?: string;
  /** Referrer URL */
  referrer?: string;
  /** Time spent on previous page (seconds) */
  timeOnPage?: number;

  // Visibility change fields
  /** Document visibility state */
  visibilityState?: "visible" | "hidden";
}

/**
 * Session metadata sent with the first batch
 */
export interface SessionMetadata {
  /** User agent string */
  userAgent: string;
  /** Screen width */
  screenWidth: number;
  /** Screen height */
  screenHeight: number;
  /** Viewport width */
  viewportWidth: number;
  /** Viewport height */
  viewportHeight: number;
  /** Browser language */
  language: string;
  /** Referrer URL */
  referrer?: string;
  /** UTM parameters */
  utmParams?: Record<string, string>;
}

/**
 * Batch of events to send to the server
 */
export interface EventBatch {
  /** Client-generated session ID */
  sessionId: string;
  /** Persistent visitor ID */
  visitorId: string;
  /** Optional logged-in user identifier */
  userIdentifier?: string;
  /** Array of events */
  events: TrackingEvent[];
  /** Session metadata (only sent on first batch) */
  session?: SessionMetadata;
}

/**
 * Response from the events API
 */
export interface EventBatchResponse {
  success: boolean;
  /** Number of events accepted */
  accepted: number;
  /** Server-confirmed session ID */
  sessionId: string;
  /** Error message if not successful */
  error?: string;
}

/**
 * Recording chunk to upload
 */
export interface RecordingChunk {
  /** Session ID */
  sessionId: string;
  /** Chunk index (0-based) */
  chunkIndex: number;
  /** Base64-encoded gzip compressed rrweb events */
  events: string;
  /** Start timestamp of chunk */
  startTime: number;
  /** End timestamp of chunk */
  endTime: number;
  /** Whether this is the last chunk */
  isLast: boolean;
}

/**
 * Response from the recording upload API
 */
export interface RecordingChunkResponse {
  success: boolean;
  /** Chunk index that was processed */
  chunkIndex: number;
  /** Error message if not successful */
  error?: string;
}

/**
 * Analytics context value exposed by useEchoesAnalytics hook
 */
export interface AnalyticsContextValue {
  /**
   * Track a custom event. `options.url`/`options.timestamp` keep where and
   * when it happened when it is tracked later.
   */
  track: (eventName: string, properties?: Record<string, unknown>, options?: AnalyticsTrackOptions) => void;

  /**
   * Identify the current user, or `null` once signed out. Signing in keeps
   * the session; signing out or another user starts a new one.
   */
  identify(userId: string | null, traits?: Record<string, unknown>): void;

  /**
   * Get the current session ID
   */
  getSessionId: () => string | null;

  /**
   * Get the current visitor ID
   */
  getVisitorId: () => string | null;

  /**
   * Check if recording is currently active
   */
  isRecording: () => boolean;

  /**
   * Manually start recording (if enabled)
   */
  startRecording: () => void;

  /**
   * Manually stop recording
   */
  stopRecording: () => void;

  /**
   * Send pending events and buffered replay data immediately
   */
  flush: () => Promise<void>;

  /**
   * Track a page view, of the current page or of `url` (such as the
   * entrance page, captured before the SDK loaded)
   */
  pageview?: (url?: string, options?: PageViewOptions) => void;

  /**
   * Stop everything at once (the visitor said no): listeners, timers, the
   * recorder and uploads on their way stop, nothing waiting is sent, and the
   * visitor and session ids are removed from the browser
   */
  optOut?: () => void;
}

/**
 * What useEchoesAnalytics() returns: the context, with the members added in
 * 1.3.1 always there (they are optional in AnalyticsContextValue only so
 * values built by apps, such as test mocks, keep compiling)
 */
export type AnalyticsControls = AnalyticsContextValue &
  Required<Pick<AnalyticsContextValue, "pageview" | "optOut">>;

/**
 * Options for a custom event
 */
export interface AnalyticsTrackOptions {
  /** Where it happened, if not the current page (sanitized like any URL) */
  url?: string;
  /** When it happened (Unix ms), if not now */
  timestamp?: number;
}

/**
 * Options for a page view tracked by hand
 */
export interface PageViewOptions {
  /** When the page was shown (Unix ms), if earlier than now */
  timestamp?: number;
  /** The page title (sent unless `sendPageTitle` is false) */
  title?: string;
}
