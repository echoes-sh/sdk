// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, renderHook } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import type { eventWithTime } from "@rrweb/types";
import {
  EchoesAnalytics,
  EventBatcher,
  PageViewTracker,
  RecordingManager,
  SessionManager,
  decompressFromBase64,
  resolveAnalyticsConfig,
  scrubCssUrls,
} from "../src";
import { EchoesAnalyticsProvider, useEchoesAnalytics } from "../src/react";
import { ReplayPrivacy, scrubAttributes } from "../src/analytics/privacy";

// ---------------------------------------------------------------------------
// rrweb: capture the options and emit of each record() call
// ---------------------------------------------------------------------------

const rrweb = vi.hoisted(() => ({
  calls: [] as Array<Record<string, unknown>>,
  emit: null as ((event: unknown) => void) | null,
  stops: 0,
}));

vi.mock("@rrweb/record", () => ({
  record: (options: { emit: (event: unknown) => void }) => {
    rrweb.calls.push(options as unknown as Record<string, unknown>);
    rrweb.emit = options.emit;
    // rrweb emits a Meta event and a full snapshot when it starts
    options.emit({ type: 4, timestamp: Date.now(), data: { href: window.location.href, width: 1, height: 1 } });
    options.emit({ type: 2, timestamp: Date.now(), data: { node: { type: 0, id: 1, childNodes: [] } } });
    return () => {
      rrweb.stops++;
    };
  },
}));

// ---------------------------------------------------------------------------
// fetch stub
// ---------------------------------------------------------------------------

interface Call {
  url: string;
  body: string;
  keepalive: boolean;
  signal?: AbortSignal;
}

function stubFetch(hang = false) {
  const calls: Call[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      body: String(init?.body ?? ""),
      keepalive: init?.keepalive === true,
      signal: init?.signal ?? undefined,
    };
    calls.push(call);
    if (hang) {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        });
      });
    }
    const json = call.url.endsWith("/recordings")
      ? { success: true, chunkIndex: JSON.parse(call.body).chunkIndex }
      : { success: true, accepted: JSON.parse(call.body).events.length, sessionId: "s" };
    return new Response(JSON.stringify(json), { status: 200 });
  });
  vi.stubGlobal("fetch", fn);
  return { calls, fn };
}

const API_KEY = "ek_test_abc123";
const BASE = "https://echoes.test";
const eventsUrl = `${BASE}/api/v1/analytics/events`;
const recordingsUrl = `${BASE}/api/v1/analytics/recordings`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface SentBatch {
  sessionId: string;
  visitorId: string;
  userIdentifier?: string;
  events: Array<{ type: string; name?: string; url: string; timestamp: number; pageTitle?: string; referrer?: string }>;
  session?: { referrer?: string; utmParams?: Record<string, string> };
}

const batches = (calls: Call[]) =>
  calls.filter((c) => c.url === eventsUrl).map((c) => JSON.parse(c.body) as SentBatch);

const chunks = (calls: Call[]) =>
  calls
    .filter((c) => c.url === recordingsUrl)
    .map((c) => JSON.parse(c.body) as { sessionId: string; chunkIndex: number; events: string; isLast: boolean });

const decode = async (data: string) => JSON.parse(await decompressFromBase64(data)) as eventWithTime[];

const quiet = {
  apiKey: API_KEY,
  baseUrl: BASE,
  trackClicks: false,
  trackScroll: false,
  trackErrors: false,
  trackPageViews: false,
  trackVisibility: false,
  enableRecording: false,
  batchInterval: 60_000,
  batchSize: 1000,
};

/** The SessionManager's capture listener for the visitor's input, to call with a trusted event */
function captureInput() {
  const spy = vi.spyOn(window, "addEventListener");
  return (type = "pointerdown") => {
    const call = spy.mock.calls.filter(([t]) => t === type).pop();
    if (!call) throw new Error(`no ${type} listener`);
    const handler = call[1] as (event: Event) => void;
    handler({ type, isTrusted: true } as unknown as Event);
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => {
  rrweb.calls = [];
  rrweb.emit = null;
  rrweb.stops = 0;
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, "", "/");
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// 1. Teardown / opt-out
// ---------------------------------------------------------------------------

describe("optOut()", () => {
  it("stops every listener and timer, so no interaction stores or sends anything afterwards", async () => {
    const { calls } = stubFetch();
    const originalPushState = window.history.pushState;
    const analytics = new EchoesAnalytics({
      apiKey: API_KEY,
      baseUrl: BASE,
      enableRecording: false,
      batchInterval: 50,
      batchSize: 1,
    });
    expect(localStorage.getItem("echoes_visitor_id")).toMatch(UUID);
    analytics.optOut();
    const sentAtOptOut = calls.length;

    expect(localStorage.getItem("echoes_visitor_id")).toBeNull();
    expect(sessionStorage.getItem("echoes_session")).toBeNull();
    expect(window.history.pushState).toBe(originalPushState);

    for (const type of ["click", "scroll", "keydown", "mousemove", "pointerdown", "wheel", "touchstart"]) {
      document.dispatchEvent(new Event(type, { bubbles: true }));
      window.dispatchEvent(new Event(type));
    }
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    window.dispatchEvent(new Event("pagehide"));
    window.history.pushState(null, "", "/after");
    analytics.track("late");
    analytics.pageview();
    analytics.identify("user_1");
    await sleep(250);

    expect(calls.length).toBe(sentAtOptOut);
    expect(localStorage.getItem("echoes_visitor_id")).toBeNull();
    expect(sessionStorage.getItem("echoes_session")).toBeNull();
    expect(analytics.getSessionId()).toBeNull();
  });

  it("cancels uploads on their way and drops what was waiting", async () => {
    const { calls } = stubFetch(true);
    const analytics = new EchoesAnalytics({ ...quiet });
    analytics.track("a");
    const flushing = analytics.flush();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    analytics.track("b");
    analytics.optOut();

    expect(calls[0].signal?.aborted).toBe(true);
    await flushing;
    await sleep(20);
    expect(calls).toHaveLength(1);
  });

  it("never starts recording when stopped while rrweb is still loading", async () => {
    stubFetch();
    const sessionManager = new SessionManager({ timeout: 60_000 });
    const rm = new RecordingManager({ apiKey: API_KEY, baseUrl: BASE, sessionManager, maxDurationMinutes: 30 });
    const starting = rm.start();
    void rm.stop();
    await starting;
    expect(rrweb.calls).toHaveLength(0);
    expect(rm.getIsRecording()).toBe(false);
  });

  it("never starts recording when opted out while the idle callback is pending", async () => {
    stubFetch();
    const analytics = new EchoesAnalytics({ ...quiet, enableRecording: true });
    analytics.optOut();
    await sleep(30);
    expect(rrweb.calls).toHaveLength(0);
  });

  it("from the React context, stops everything and stays off on re-render", async () => {
    const { calls } = stubFetch();
    const config = { ...quiet, enableRecording: true };
    const { result, rerender } = renderHook(() => useEchoesAnalytics(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <EchoesAnalyticsProvider config={{ ...config }}>{children}</EchoesAnalyticsProvider>
      ),
    });
    await vi.waitFor(() => expect(rrweb.calls).toHaveLength(1));
    act(() => result.current.optOut());
    expect(rrweb.stops).toBe(1);
    expect(localStorage.getItem("echoes_visitor_id")).toBeNull();

    // A new config object would have restarted analytics
    rerender();
    await sleep(20);
    act(() => result.current.track("late"));
    expect(rrweb.calls).toHaveLength(1);
    expect(localStorage.getItem("echoes_visitor_id")).toBeNull();
    expect(result.current.getSessionId()).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it("opts out when the provider's enabled turns false, and starts afresh when it turns true", async () => {
    stubFetch();
    let setEnabled: (value: boolean) => void = () => {};
    let ids: (() => string | null) | null = null;
    const config = { ...quiet };
    function Probe() {
      ids = useEchoesAnalytics().getVisitorId;
      return null;
    }
    function App() {
      const [enabled, set] = useState(true);
      setEnabled = set;
      return (
        <EchoesAnalyticsProvider config={config} enabled={enabled}>
          <Probe />
        </EchoesAnalyticsProvider>
      );
    }
    render(<App />);
    const first = ids!();
    expect(first).toMatch(UUID);
    act(() => setEnabled(false));
    expect(localStorage.getItem("echoes_visitor_id")).toBeNull();
    expect(ids!()).toBeNull();
    act(() => setEnabled(true));
    expect(ids!()).toMatch(UUID);
    expect(ids!()).not.toBe(first);
  });

  it("leaves a visitor id another tab wrote since alone", () => {
    const sessionManager = new SessionManager({ timeout: 60_000 });
    localStorage.setItem("echoes_visitor_id", "11111111-1111-4111-8111-111111111111");
    sessionManager.destroy();
    sessionManager.clearStorage();
    expect(localStorage.getItem("echoes_visitor_id")).toBe("11111111-1111-4111-8111-111111111111");
    expect(sessionStorage.getItem("echoes_session")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 2. URLs
// ---------------------------------------------------------------------------

describe("URLs", () => {
  it("counts query and fragment navigation without sending either value", async () => {
    vi.useFakeTimers();
    const { calls } = stubFetch();
    window.history.replaceState(null, "", "/search?q=original");
    const analytics = new EchoesAnalytics({ ...quiet, trackPageViews: true });
    for (const url of ["/search?q=secret", "/search?q=secret#private", "/search?q=secret#private"]) {
      window.history.pushState(null, "", url);
      await vi.advanceTimersByTimeAsync(150);
    }
    await analytics.flush();
    analytics.destroy();
    const pages = batches(calls).flatMap((b) => b.events).filter((e) => e.type === "pageview");
    expect(pages.map((e) => e.url)).toEqual(Array(3).fill(window.location.origin + "/search"));
    expect(calls.map((c) => c.body).join("")).not.toMatch(/secret|private|original/);
  });

  it("sends event, page view and referrer URLs without the query string or hash", async () => {
    const { calls } = stubFetch();
    window.history.replaceState(null, "", "/reset?token=secret#me@example.com");
    Object.defineProperty(document, "referrer", { value: "https://search.test/q?q=private", configurable: true });
    const analytics = new EchoesAnalytics({ ...quiet, trackPageViews: true });
    analytics.track("opened");
    await analytics.flush();
    analytics.destroy();

    const body = calls.map((c) => c.body).join("\n");
    expect(body).not.toContain("secret");
    expect(body).not.toContain("private");
    expect(body).not.toContain("example.com");
    const events = batches(calls).flatMap((b) => b.events);
    expect(events.map((e) => e.url)).toEqual([`${window.location.origin}/reset`, `${window.location.origin}/reset`]);
    expect(events[0].referrer).toBe("https://search.test/q");
    expect(batches(calls)[0].session?.referrer).toBe("https://search.test/q");
    Object.defineProperty(document, "referrer", { value: "", configurable: true });
  });

  it("sanitizes the replay's Meta href the same way, or with the app's sanitizeUrl", async () => {
    const { calls } = stubFetch();
    window.history.replaceState(null, "", "/invite/inv_secret?code=1");
    const sessionManager = new SessionManager({ timeout: 60_000 });
    const rm = new RecordingManager({ apiKey: API_KEY, baseUrl: BASE, sessionManager, maxDurationMinutes: 30 });
    await rm.start();
    await rm.flush();
    const meta = (await decode(chunks(calls)[0].events)).find((e) => e.type === 4) as unknown as {
      data: { href: string };
    };
    expect(meta.data.href).toBe(`${window.location.origin}/invite/inv_secret`);
    rm.destroy();

    const custom = new RecordingManager({
      apiKey: API_KEY,
      baseUrl: BASE,
      sessionManager,
      maxDurationMinutes: 30,
      sanitizeUrl: (url) => new URL(url).pathname.replace(/^\/invite\/[^/]+/, "/invite/:id"),
    });
    await custom.start();
    await custom.flush();
    const all = await Promise.all(chunks(calls).map((c) => decode(c.events)));
    const lastMeta = all.flat().filter((e) => e.type === 4).pop() as unknown as { data: { href: string } };
    expect(lastMeta.data.href).toBe("/invite/:id");
    custom.destroy();
  });

  it("falls back to the default sanitizer when the app's throws", () => {
    const config = resolveAnalyticsConfig({
      apiKey: API_KEY,
      sanitizeUrl: () => {
        throw new Error("boom");
      },
    });
    expect(config.sanitizeUrl("https://a.test/p?x=1")).toBe("https://a.test/p");
  });
});

// ---------------------------------------------------------------------------
// 3–4. Replay privacy options and page titles
// ---------------------------------------------------------------------------

const ORIGIN = "https://ours.test";

describe("replay privacy", () => {
  it("keeps only the attributes that draw the page", () => {
    const attributes: Record<string, unknown> = {
      class: "rail",
      "data-tip": "Ground floor of the Dupont house",
      "aria-label": "Jean Dupont",
      href: "https://cdn.example/photo.jpg?sig=1",
      alt: "Living room",
      rr_width: "120px",
    };
    scrubAttributes(attributes, ORIGIN, "a");
    expect(attributes).toEqual({ class: "rail", rr_width: "120px" });

    const canonical: Record<string, unknown> = { rel: "canonical", href: `${ORIGIN}/@salim` };
    scrubAttributes(canonical, ORIGIN, "link");
    expect(canonical).toEqual({ rel: "canonical" });

    const sheet: Record<string, unknown> = { rel: "stylesheet", href: `${ORIGIN}/assets/index.css` };
    scrubAttributes(sheet, ORIGIN, "link");
    expect(sheet).toEqual({ rel: "stylesheet", href: `${ORIGIN}/assets/index.css` });

    const clips: Record<string, unknown> = { "clip-path": "url(#room-1)", mask: "url(https://cdn.example/m.svg)" };
    scrubAttributes(clips, ORIGIN, "path");
    expect(clips).toEqual({ "clip-path": "url(#room-1)" });
    const two: Record<string, unknown> = { mask: "url(#a), url(https://cdn.example/m.svg)" };
    scrubAttributes(two, ORIGIN, "path");
    expect(two).toEqual({});
  });

  it("replaces CSS url()s outside the site, quoted or not, escaped ones included", () => {
    expect(scrubCssUrls(`a{background:url("https://cdn.example/room(1).jpg")} b{background:url('/a (2).png')}`, ORIGIN)).toBe(
      "a{background:none} b{background:url('/a (2).png')}"
    );
    expect(scrubCssUrls(String.raw`a{background:url(/\2f cdn.example/p.jpg)} b{background:url("/\/cdn.example/p.jpg")}`, ORIGIN)).toBe(
      "a{background:none} b{background:none}"
    );
    expect(scrubCssUrls(`a{background:url(/assets/a.png)} b{background:url(${ORIGIN}.evil/x.png)} c{background:url(${ORIGIN}/x.png)}`, ORIGIN)).toBe(
      `a{background:url(/assets/a.png)} b{background:none} c{background:url(${ORIGIN}/x.png)}`
    );
    const change: Record<string, unknown> = {
      style: { "background-image": 'url("https://cdn.example/x.jpg")', color: false, mask: ['url("//cdn.example/m")', "important"] },
    };
    scrubAttributes(change, ORIGIN);
    expect(change).toEqual({ style: { "background-image": "none", color: false, mask: ["none", "important"] } });
  });

  it("scrubs every place rrweb puts CSS: snapshot text and _cssText, mutations, rules, declarations, adopted sheets", () => {
    const far = 'x{background:url("https://cdn.example/p.jpg")}';
    const privacy = new ReplayPrivacy({ sanitizeUrl: (u) => u, scrubAttributes: true, hideTitle: false, origin: ORIGIN });
    const events = [
      {
        type: 2,
        data: {
          node: {
            type: 0,
            childNodes: [
              { type: 2, tagName: "style", attributes: { _cssText: far }, childNodes: [{ type: 3, textContent: far }] },
              { type: 2, tagName: "div", attributes: { style: `background:url(https://cdn.example/a.png)` } },
            ],
          },
        },
      },
      { type: 3, data: { source: 0, adds: [{ parentId: 1, node: { type: 3, textContent: far } }], texts: [{ id: 2, value: far }], attributes: [{ id: 3, attributes: { style: far, title: "x" } }], removes: [] } },
      { type: 3, data: { source: 8, replace: far, replaceSync: far, adds: [{ rule: far }] } },
      { type: 3, data: { source: 13, set: { property: "background", value: 'url("https://cdn.example/p.jpg")' } } },
      { type: 3, data: { source: 15, id: 1, styleIds: [1], styles: [{ styleId: 1, rules: [{ rule: far }] }] } },
    ].map((e) => privacy.clean({ ...e, timestamp: 0 } as unknown as eventWithTime));
    const json = JSON.stringify(events);
    expect(json).not.toContain("cdn.example");
    expect(json).not.toContain('"title"');
  });

  it("passes blockMedia, slimDOM and masked elements to rrweb only when asked", async () => {
    stubFetch();
    const sessionManager = new SessionManager({ timeout: 60_000 });
    const plain = new RecordingManager({ apiKey: API_KEY, baseUrl: BASE, sessionManager, maxDurationMinutes: 30 });
    await plain.start();
    expect(rrweb.calls[0].blockSelector).toBeUndefined();
    expect(rrweb.calls[0].slimDOMOptions).toBeUndefined();
    plain.destroy();

    const strict = new RecordingManager({
      apiKey: API_KEY,
      baseUrl: BASE,
      sessionManager,
      maxDurationMinutes: 30,
      blockMedia: true,
      slimDOM: true,
      ignoredElements: [".secret"],
      maskedElements: [".pii", "[data-private]"],
    });
    await strict.start();
    expect(rrweb.calls[1].blockSelector).toBe(".secret, img, picture, video, canvas, iframe, svg image");
    expect(rrweb.calls[1].slimDOMOptions).toBe("all");
    expect(rrweb.calls[1].maskTextSelector).toBe(".pii, [data-private]");
    // no maskTextFn that could hand back unmasked text
    expect(rrweb.calls[1].maskTextFn).toBeUndefined();
    strict.destroy();

    const all = new RecordingManager({
      apiKey: API_KEY,
      baseUrl: BASE,
      sessionManager,
      maxDurationMinutes: 30,
      maskAllText: true,
      maskedElements: [".pii"],
    });
    await all.start();
    expect(rrweb.calls[2].maskTextSelector).toBe("*");
    expect(rrweb.calls[2].maskTextFn).toBeUndefined();
    all.destroy();
  });

  it('"strict" sets every privacy option, and options the app sets win', () => {
    const strict = resolveAnalyticsConfig({ apiKey: API_KEY, privacy: "strict" });
    expect(strict).toMatchObject({
      maskAllText: true,
      maskInputs: true,
      blockMedia: true,
      slimDOM: true,
      scrubAttributes: true,
      sendPageTitle: false,
      sendReferrer: false,
      sendUtmParams: false,
      trackClicks: false,
      trackErrors: false,
      trackPageViews: true,
    });
    const own = resolveAnalyticsConfig({ apiKey: API_KEY, privacy: "strict", blockMedia: false, trackPageViews: false });
    expect(resolveAnalyticsConfig({ apiKey: API_KEY, privacy: "strict", trackClicks: true }).trackClicks).toBe(true);
    expect(own.blockMedia).toBe(false);
    expect(own.trackPageViews).toBe(false);
    expect(resolveAnalyticsConfig({ apiKey: API_KEY })).toMatchObject({
      maskAllText: false,
      trackClicks: true,
      trackErrors: true,
      blockMedia: false,
      sendPageTitle: true,
    });
  });

  it("without page titles: no pageTitle in page views and the title's text blanked in replays", async () => {
    const { calls } = stubFetch();
    document.title = "Invoice for Jean Dupont";
    window.history.replaceState(null, "", "/?utm_source=newsletter");
    Object.defineProperty(document, "referrer", { value: "https://mail.test/inbox", configurable: true });
    const analytics = new EchoesAnalytics({ ...quiet, privacy: "strict", trackPageViews: true });
    await analytics.flush();
    analytics.destroy();
    const [batch] = batches(calls);
    expect(batch.events[0].type).toBe("pageview");
    expect(batch.events[0].pageTitle).toBeUndefined();
    expect(batch.events[0].referrer).toBeUndefined();
    expect(batch.session?.referrer).toBeUndefined();
    expect(batch.session?.utmParams).toBeUndefined();
    Object.defineProperty(document, "referrer", { value: "", configurable: true });

    const privacy = new ReplayPrivacy({ sanitizeUrl: (u) => u, scrubAttributes: false, hideTitle: true, origin: ORIGIN });
    const snapshot = privacy.clean({
      type: 2,
      timestamp: 0,
      data: { node: { type: 0, childNodes: [{ type: 2, id: 5, tagName: "title", childNodes: [{ type: 3, id: 6, textContent: "Invoice for Jean Dupont" }] }] } },
    } as unknown as eventWithTime);
    const change = privacy.clean({
      type: 3,
      timestamp: 1,
      data: { source: 0, texts: [{ id: 6, value: "Invoice for Marie" }], adds: [{ parentId: 5, node: { type: 3, id: 7, textContent: "Marie" } }], attributes: [], removes: [] },
    } as unknown as eventWithTime);
    expect(JSON.stringify([snapshot, change])).not.toMatch(/Jean|Marie/);
  });
});

describe("input masking", () => {
  it("blanks input values rrweb leaves (file, checkbox, radio) in input events and snapshots", () => {
    const privacy = new ReplayPrivacy({ sanitizeUrl: (u) => u, scrubAttributes: false, hideTitle: false, origin: ORIGIN, maskInputs: true });
    const input = privacy.clean({ type: 3, timestamp: 0, data: { source: 5, id: 9, text: "C:\\fakepath\\passport.pdf", isChecked: false } } as unknown as eventWithTime);
    const box = privacy.clean({ type: 3, timestamp: 0, data: { source: 5, id: 10, text: "newsletter-yes", isChecked: true } } as unknown as eventWithTime);
    const snapshot = privacy.clean({
      type: 2,
      timestamp: 0,
      data: {
        node: {
          type: 0,
          childNodes: [
            { type: 2, tagName: "input", attributes: { type: "file", value: "C:\\fakepath\\passport.pdf" } },
            { type: 2, tagName: "input", attributes: { type: "radio", value: "plan-ultra", checked: true } },
          ],
        },
      },
    } as unknown as eventWithTime);
    const change = privacy.clean({
      type: 3,
      timestamp: 0,
      data: { source: 0, adds: [], texts: [], removes: [], attributes: [{ id: 3, attributes: { value: "plan-pro" } }] },
    } as unknown as eventWithTime);
    const json = JSON.stringify([input, box, snapshot, change]);
    expect(json).not.toMatch(/passport|newsletter|plan-/);
    expect((box.data as { isChecked: boolean }).isChecked).toBe(true);
  });

  it("strict replays carry no input value", async () => {
    const { calls } = stubFetch();
    const sessionManager = new SessionManager({ timeout: 60_000 });
    const config = resolveAnalyticsConfig({ apiKey: API_KEY, privacy: "strict" });
    const rm = new RecordingManager({
      apiKey: API_KEY,
      baseUrl: BASE,
      sessionManager,
      maxDurationMinutes: 30,
      maskInputs: config.maskInputs,
      scrubAttributes: config.scrubAttributes,
    });
    await rm.start();
    const session = sessionManager.getSessionId();
    rrweb.emit!({ type: 2, timestamp: Date.now(), data: { node: { type: 0, childNodes: [{ type: 2, tagName: "input", attributes: { type: "checkbox", value: "consent-marketing", checked: true } }] } } });
    rrweb.emit!({ type: 3, timestamp: Date.now(), data: { source: 5, id: 4, text: "consent-marketing", isChecked: true } });
    await rm.flush();
    const sent = chunks(calls).filter((c) => c.sessionId === session);
    const events = (await Promise.all(sent.map((c) => decode(c.events)))).flat();
    expect(JSON.stringify(events)).not.toContain("consent-marketing");
    rm.destroy();
  });
});

// ---------------------------------------------------------------------------
// 5. Flush when the page is hidden or left
// ---------------------------------------------------------------------------

describe("flush on hide", () => {
  it("uploads the pending replay part with keepalive when the page is hidden, and on pagehide", async () => {
    const { calls } = stubFetch();
    const sessionManager = new SessionManager({ timeout: 60_000 });
    const rm = new RecordingManager({
      apiKey: API_KEY,
      baseUrl: BASE,
      sessionManager,
      maxDurationMinutes: 30,
      flushInterval: 60_000,
    });
    await rm.start();
    await sleep(20); // (earlier tests' final uploads)
    const session = sessionManager.getSessionId();
    const ours = () => chunks(calls).filter((c) => c.sessionId === session);

    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    await vi.waitFor(() => expect(ours()).toHaveLength(1));
    expect(calls.find((c) => c.url === recordingsUrl && JSON.parse(c.body).sessionId === session)!.keepalive).toBe(true);

    rrweb.emit!({ type: 3, timestamp: Date.now(), data: { source: 1 } });
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(ours()).toHaveLength(2));
    expect(ours().map((c) => c.chunkIndex)).toEqual([0, 1]);
    rm.destroy();
  });
});

// ---------------------------------------------------------------------------
// 7. Idle sessions
// ---------------------------------------------------------------------------

describe("idle sessions", () => {
  const MIN = 60_000;

  it("counts only the visitor's trusted input, not untrusted events or scrolling", () => {
    vi.useFakeTimers();
    const input = captureInput();
    const sessionManager = new SessionManager({ timeout: 30 * MIN });
    const first = sessionManager.getSessionId();

    vi.advanceTimersByTime(20 * MIN);
    window.dispatchEvent(new Event("pointerdown"));
    window.dispatchEvent(new Event("scroll"));
    document.dispatchEvent(new Event("scroll"));
    document.dispatchEvent(new Event("click"));
    vi.advanceTimersByTime(11 * MIN);
    expect(sessionManager.isIdle()).toBe(true);

    input("keydown");
    expect(sessionManager.getSessionId()).not.toBe(first);
    expect(sessionManager.getSessionId()).toMatch(UUID);
    sessionManager.destroy();
  });

  it("keeps the session alive while the visitor keeps using the page", () => {
    vi.useFakeTimers();
    const input = captureInput();
    const sessionManager = new SessionManager({ timeout: 30 * MIN });
    const first = sessionManager.getSessionId();
    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(20 * MIN);
      input(["pointermove", "wheel", "touchstart", "pointerdown"][i]);
    }
    expect(sessionManager.getSessionId()).toBe(first);
    sessionManager.destroy();
  });

  it("after a pause, a custom event starts a new session whose first event is its page view, and stays in it", async () => {
    vi.useFakeTimers();
    const { calls } = stubFetch();
    window.history.replaceState(null, "", "/pricing");
    const analytics = new EchoesAnalytics({ ...quiet, trackPageViews: true });
    analytics.track("viewed_plans");
    const first = analytics.getSessionId();

    vi.advanceTimersByTime(31 * MIN);
    analytics.track("started_checkout");
    const second = analytics.getSessionId();
    expect(second).not.toBe(first);
    await vi.waitFor(() => expect(batches(calls).length).toBeGreaterThan(0));
    await analytics.flush();

    const sent = batches(calls);
    const bySession = (id: string | null) => sent.filter((b) => b.sessionId === id).flatMap((b) => b.events);
    expect(bySession(first).map((e) => e.name ?? e.type)).toEqual(["pageview", "viewed_plans"]);
    expect(bySession(second).map((e) => e.name ?? e.type)).toEqual(["pageview", "started_checkout"]);
    analytics.destroy();
  });

  it("after a pause, a page view starts the new session once, without a second page view", async () => {
    vi.useFakeTimers();
    const { calls } = stubFetch();
    const analytics = new EchoesAnalytics({ ...quiet, trackPageViews: true });
    const first = analytics.getSessionId();
    vi.advanceTimersByTime(31 * MIN);
    analytics.pageview(`${window.location.origin}/next`);
    await analytics.flush();
    const second = batches(calls).filter((b) => b.sessionId !== first).flatMap((b) => b.events);
    expect(second.map((e) => `${e.type} ${new URL(e.url).pathname}`)).toEqual(["pageview /next"]);
    analytics.destroy();
  });

  it("drops what rrweb records while idle, and records the new session from a fresh snapshot", async () => {
    vi.useFakeTimers();
    const { calls } = stubFetch();
    const input = captureInput();
    const sessionManager = new SessionManager({ timeout: 30 * MIN });
    const rm = new RecordingManager({ apiKey: API_KEY, baseUrl: BASE, sessionManager, maxDurationMinutes: 120, flushInterval: 10 * 60 * MIN });
    await rm.start();
    const first = sessionManager.getSessionId();

    vi.advanceTimersByTime(31 * MIN);
    rrweb.emit!({ type: 3, timestamp: Date.now(), data: { source: 0, idle: true } });
    input("pointerdown");
    const second = sessionManager.getSessionId();
    rrweb.emit!({ type: 3, timestamp: Date.now(), data: { source: 2 } });
    await rm.flush();

    const sent = chunks(calls);
    const firstChunks = sent.filter((c) => c.sessionId === first);
    const secondChunks = sent.filter((c) => c.sessionId === second);
    expect(firstChunks.map((c) => c.isLast)).toEqual([true]);
    const firstEvents = (await Promise.all(firstChunks.map((c) => decode(c.events)))).flat();
    expect(JSON.stringify(firstEvents)).not.toContain("idle");
    expect(secondChunks[0].chunkIndex).toBe(0);
    const secondEvents = (await Promise.all(secondChunks.map((c) => decode(c.events)))).flat();
    expect(secondEvents.map((e) => e.type)).toEqual([4, 2, 3]);
    rm.destroy();
  });

  it("after the automatic duration cap, the next session records again; after stop() it does not", async () => {
    vi.useFakeTimers();
    stubFetch();
    const input = captureInput();
    const sessionManager = new SessionManager({ timeout: 30 * MIN });
    const make = () =>
      new RecordingManager({ apiKey: API_KEY, baseUrl: BASE, sessionManager, maxDurationMinutes: 1, flushInterval: 10 * 60 * MIN });
    const rm = make();
    await rm.start();
    expect(rrweb.calls).toHaveLength(1);
    vi.advanceTimersByTime(MIN + 1);
    expect(rm.getIsRecording()).toBe(false);

    vi.advanceTimersByTime(31 * MIN);
    input("pointerdown");
    expect(rrweb.calls).toHaveLength(2);
    expect(rm.getIsRecording()).toBe(true);

    await rm.stop();
    vi.advanceTimersByTime(31 * MIN);
    input("pointerdown");
    expect(rrweb.calls).toHaveLength(2);
    rm.destroy();
  });

  it("keeps a custom event's own url and timestamp when given", async () => {
    const { calls } = stubFetch();
    const analytics = new EchoesAnalytics({ ...quiet });
    analytics.track("clicked_cta", undefined, { url: "https://site.test/landing?ref=x", timestamp: 1234 });
    await analytics.flush();
    expect(batches(calls)[0].events[0]).toMatchObject({ url: "https://site.test/landing", timestamp: 1234 });
    analytics.destroy();
  });

  it("sends no time-on-page event on navigation with trackVisibility: false", async () => {
    const { calls } = stubFetch();
    const analytics = new EchoesAnalytics({ ...quiet, trackPageViews: true, trackVisibility: false });
    analytics.pageview(`${window.location.origin}/b`);
    await analytics.flush();
    expect(batches(calls).flatMap((b) => b.events).map((e) => e.type)).toEqual(["pageview", "pageview"]);
    analytics.destroy();
  });
});

// ---------------------------------------------------------------------------
// 8. identify
// ---------------------------------------------------------------------------

describe("identify", () => {
  it("keeps the session when an anonymous visitor signs in, and starts a new one at sign-out or for another user", async () => {
    const { calls } = stubFetch();
    const analytics = new EchoesAnalytics({ ...quiet });
    const anonymous = analytics.getSessionId();
    analytics.track("signup_started");
    analytics.identify("user_1");
    analytics.track("signup_done");
    expect(analytics.getSessionId()).toBe(anonymous);

    analytics.identify(null);
    const signedOut = analytics.getSessionId();
    expect(signedOut).not.toBe(anonymous);
    analytics.track("after_sign_out");

    analytics.identify("user_2");
    expect(analytics.getSessionId()).toBe(signedOut);
    analytics.identify("user_3");
    const third = analytics.getSessionId();
    expect(third).not.toBe(signedOut);
    analytics.track("as_user_3");
    await analytics.flush();

    const sent = batches(calls);
    const of = (id: string | null) => sent.filter((b) => b.sessionId === id);
    expect(of(anonymous).flatMap((b) => b.events.map((e) => e.name))).toEqual(["signup_started", "signup_done"]);
    expect(of(anonymous).every((b) => b.userIdentifier === "user_1")).toBe(true);
    expect(of(signedOut).flatMap((b) => b.events.map((e) => e.name))).toEqual(["after_sign_out"]);
    // (user_2 then signed in on that session: it is theirs, as sign-up is)
    expect(of(signedOut).every((b) => b.userIdentifier === "user_2")).toBe(true);
    expect(of(signedOut).some((b) => b.userIdentifier === "user_1")).toBe(false);
    expect(of(third).every((b) => b.userIdentifier === "user_3")).toBe(true);
    analytics.destroy();
  });

  it("never reuses a user from storage, but tells a sign-out from the stored session", () => {
    const one = new SessionManager({ timeout: 60_000 });
    one.identify("user_1");
    const session = one.getSessionId();
    one.destroy();

    const two = new SessionManager({ timeout: 60_000 });
    expect(two.getSessionId()).toBe(session);
    expect(two.getUserIdentifier()).toBeNull();
    two.identify("user_1");
    expect(two.getSessionId()).toBe(session);
    two.destroy();

    const three = new SessionManager({ timeout: 60_000 });
    three.identify(null);
    expect(three.getSessionId()).not.toBe(session);
    three.destroy();
  });

  it("does not restore a session stored under another visitor, or one that is not a UUID", () => {
    const one = new SessionManager({ timeout: 60_000 });
    const session = one.getSessionId();
    one.destroy();

    // An opt-out and a new yes in another tab rotated the visitor id
    localStorage.setItem("echoes_visitor_id", "22222222-2222-4222-8222-222222222222");
    const two = new SessionManager({ timeout: 60_000 });
    expect(two.getVisitorId()).toBe("22222222-2222-4222-8222-222222222222");
    expect(two.getSessionId()).not.toBe(session);
    two.destroy();

    sessionStorage.setItem(
      "echoes_session",
      JSON.stringify({ sessionId: "not-a-uuid", visitorId: "22222222-2222-4222-8222-222222222222", lastActivity: Date.now() })
    );
    const three = new SessionManager({ timeout: 60_000 });
    expect(three.getSessionId()).toMatch(UUID);
    three.destroy();
  });
});

// ---------------------------------------------------------------------------
// Direct use of the building blocks stays backward compatible
// ---------------------------------------------------------------------------

describe("building blocks", () => {
  it("a PageViewTracker on its own sends sanitized page views and puts history back when destroyed", async () => {
    const { calls } = stubFetch();
    const original = window.history.pushState;
    window.history.replaceState(null, "", "/a?x=1");
    const sessionManager = new SessionManager({ timeout: 60_000 });
    const batcher = new EventBatcher({ apiKey: API_KEY, baseUrl: BASE, batchSize: 100, batchInterval: 60_000, sessionManager });
    const tracker = new PageViewTracker({ batcher });
    tracker.destroy();
    expect(window.history.pushState).toBe(original);
    await batcher.flush();
    expect(batches(calls)[0].events[0].url).toBe(`${window.location.origin}/a`);
    batcher.destroy();
  });
});
