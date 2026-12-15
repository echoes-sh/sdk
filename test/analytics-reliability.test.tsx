// @vitest-environment jsdom
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import type { eventWithTime } from "@rrweb/types";
import { EventBatcher, RecordingManager, SessionManager, decompressFromBase64 } from "../src";
import { EchoesAnalyticsProvider, EchoesProvider, useEchoesAnalytics, useFeedback } from "../src/react";
import { KEEPALIVE_MAX_BYTES, postJson } from "../src/analytics/transport";

// ---------------------------------------------------------------------------
// rrweb: capture emit so tests can play events into the real RecordingManager
// ---------------------------------------------------------------------------

const rrweb = vi.hoisted(() => ({
  emit: null as ((event: unknown) => void) | null,
  stop: () => {},
}));

vi.mock("@rrweb/record", () => ({
  record: (options: { emit: (event: unknown) => void }) => {
    rrweb.emit = options.emit;
    return () => rrweb.stop();
  },
}));

// ---------------------------------------------------------------------------
// fetch stub recording keepalive and bodies, with per-endpoint replies
// ---------------------------------------------------------------------------

interface Call {
  url: string;
  body: string;
  bytes: number;
  keepalive: boolean;
}

type Handler = (call: Call) => Response | Promise<Response> | "refuse";

function stubFetch(handler: Handler = defaultReply) {
  const calls: Call[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = String(init?.body ?? "");
    const call: Call = {
      url: String(input),
      body,
      bytes: new TextEncoder().encode(body).length,
      keepalive: init?.keepalive === true,
    };
    // Record synchronously, like the browser starting the request
    const reply = handler(call);
    if (reply === "refuse") throw new TypeError("Failed to fetch");
    calls.push(call);
    return await reply;
  });
  vi.stubGlobal("fetch", fn);
  return { calls, fn };
}

function defaultReply(call: Call): Response {
  const json = call.url.endsWith("/recordings")
    ? { success: true, chunkIndex: JSON.parse(call.body).chunkIndex }
    : { success: true, accepted: JSON.parse(call.body).events.length, sessionId: "s" };
  return new Response(JSON.stringify(json), { status: 200 });
}

const API_KEY = "ek_test_abc123";
const BASE = "https://echoes.test";
const LIMIT = 768 * 1024;

/** Incompressible text of about `bytes` bytes */
const noise = (bytes: number) => randomBytes(Math.ceil((bytes * 3) / 4)).toString("base64").slice(0, bytes);

const eventsIn = (call: Call) => JSON.parse(call.body).events as Array<{ name?: string }>;
const eventsUrl = `${BASE}/api/v1/analytics/events`;
const recordingsUrl = `${BASE}/api/v1/analytics/recordings`;

beforeEach(() => {
  rrweb.emit = null;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// transport
// ---------------------------------------------------------------------------

describe("postJson()", () => {
  it("uses keepalive for a small body when asked", async () => {
    const { calls } = stubFetch(() => new Response("{}"));
    await postJson(eventsUrl, API_KEY, JSON.stringify({ a: 1 }), { keepalive: true });
    expect(calls[0].keepalive).toBe(true);
  });

  it("never uses keepalive for a body over the browser quota", async () => {
    const { calls } = stubFetch(() => new Response("{}"));
    await postJson(eventsUrl, API_KEY, JSON.stringify({ a: noise(KEEPALIVE_MAX_BYTES) }), {
      keepalive: true,
    });
    expect(calls[0].keepalive).toBe(false);
  });

  it("sends again without keepalive when the browser refuses the keepalive request", async () => {
    const { calls } = stubFetch((call) => (call.keepalive ? "refuse" : new Response("{}")));
    await postJson(eventsUrl, API_KEY, "{}", { keepalive: true });
    expect(calls).toHaveLength(1);
    expect(calls[0].keepalive).toBe(false);
  });

  it("aborts when the headers arrive but the body stalls past the timeout", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new ReadableStream({ start() {} }), { status: 200 }))
    );
    const pending = postJson(eventsUrl, API_KEY, "{}", { timeoutMs: 1000 });
    const assertion = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(1000);
    await assertion;
  });

  it("returns the parsed JSON, or null when the body isn't JSON", async () => {
    stubFetch(() => new Response(JSON.stringify({ success: true }), { status: 201 }));
    await expect(postJson(eventsUrl, API_KEY, "{}")).resolves.toMatchObject({
      ok: true,
      status: 201,
      data: { success: true },
    });
    stubFetch(() => new Response("<html>bad gateway</html>", { status: 502 }));
    await expect(postJson(eventsUrl, API_KEY, "{}")).resolves.toMatchObject({ ok: false, data: null });
  });

  it("aborts a request that hangs past the timeout", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              const err = new Error("aborted");
              err.name = "AbortError";
              reject(err);
            });
          })
      )
    );
    const pending = postJson(eventsUrl, API_KEY, "{}", { timeoutMs: 1000 });
    const assertion = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(1000);
    await assertion;
  });
});

// ---------------------------------------------------------------------------
// EventBatcher
// ---------------------------------------------------------------------------

describe("EventBatcher", () => {
  const make = (extra: Partial<ConstructorParameters<typeof EventBatcher>[0]> = {}) =>
    new EventBatcher({
      apiKey: API_KEY,
      baseUrl: BASE,
      batchSize: 10_000,
      batchInterval: 60_000,
      sessionManager: new SessionManager({ timeout: 60_000 }),
      ...extra,
    });

  const event = (name: string, properties?: Record<string, unknown>) => ({
    type: "custom" as const,
    name,
    properties,
    timestamp: Date.now(),
    url: "https://app.test/help",
  });

  it("sends the events still queued when destroyed (the feedback_submitted marker survives teardown)", () => {
    const { calls } = stubFetch();
    const b = make();
    b.add(event("feedback_submitted", { feedbackId: "fb_1", category: "bug" }));
    b.destroy();

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(eventsUrl);
    expect(calls[0].keepalive).toBe(true);
    expect(eventsIn(calls[0]).map((e) => e.name)).toEqual(["feedback_submitted"]);
  });

  it("stops listening to page unload once destroyed", () => {
    const { calls } = stubFetch();
    const b = make();
    b.destroy();
    window.dispatchEvent(new Event("pagehide"));
    expect(calls).toHaveLength(0);
    // add() after destroy is ignored, so nothing is left to send
    b.add(event("late"));
    window.dispatchEvent(new Event("pagehide"));
    expect(calls).toHaveLength(0);
  });

  it("sends at most 500 events per POST", async () => {
    const { calls } = stubFetch();
    const b = make();
    for (let i = 0; i < 1201; i++) b.add(event(`e${i}`));
    await b.flush();

    expect(calls.map((c) => eventsIn(c).length)).toEqual([500, 500, 201]);
    expect(calls.flatMap(eventsIn).map((e) => e.name)).toEqual(
      Array.from({ length: 1201 }, (_, i) => `e${i}`)
    );
    b.destroy();
  });

  it("keeps each POST under 768 KiB, and skips keepalive for the large ones", async () => {
    const { calls } = stubFetch();
    const b = make();
    for (let i = 0; i < 10; i++) b.add(event(`big${i}`, { blob: noise(100 * 1024) }));
    await b.flush();

    expect(calls.length).toBeGreaterThan(1);
    for (const call of calls) {
      expect(call.bytes).toBeLessThanOrEqual(LIMIT);
      expect(call.keepalive).toBe(false);
    }
    expect(calls.flatMap(eventsIn)).toHaveLength(10);
    b.destroy();
  });

  it("drops an event too large to send on its own, reports it, and sends the rest", async () => {
    const { calls } = stubFetch();
    const onError = vi.fn();
    const b = make({ onError });
    b.add(event("before"));
    b.add(event("huge", { blob: noise(800 * 1024) }));
    b.add(event("after"));
    await b.flush();

    expect(calls.flatMap(eventsIn).map((e) => e.name)).toEqual(["before", "after"]);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/Dropped 1/) }));
    b.destroy();
  });

  it("keeps events sealed during a failed upload under their original session", async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const { calls } = stubFetch((call) =>
      ++attempts <= 3 ? new Response("{}", { status: 503 }) : defaultReply(call)
    );
    const sessionManager = new SessionManager({ timeout: 60_000 });
    const original = sessionManager.getSessionId();
    const b = make({ sessionManager });
    b.add(event("first"));
    const first = b.flush();
    b.add(event("sealed"));
    b.seal();
    vi.spyOn(sessionManager, "getSessionId").mockReturnValue("sess_new");
    b.add(event("next"));
    await vi.advanceTimersByTimeAsync(5000);
    await first;
    await b.flush();
    b.destroy();

    const sent = calls.slice(3);
    expect(sent.flatMap(eventsIn).map((e) => e.name)).toEqual(["first", "sealed", "next"]);
    expect(sent.map((c) => JSON.parse(c.body).sessionId)).toEqual([original, original, "sess_new"]);
  });

  it("keeps the unsent batches for a retry when one fails", async () => {
    vi.useFakeTimers();
    let n = 0;
    const { calls } = stubFetch((call) =>
      ++n === 1 ? defaultReply(call) : new Response(JSON.stringify({ error: "down" }), { status: 503 })
    );
    const b = make();
    for (let i = 0; i < 600; i++) b.add(event(`e${i}`));
    const flushed = b.flush();
    await vi.advanceTimersByTimeAsync(10_000);
    await flushed;

    expect(eventsIn(calls[0])).toHaveLength(500);
    expect(b.getQueueSize()).toBe(100);
    b.destroy();
  });

  it("sends every part of a split flush under the session the events were drained from", async () => {
    const releases: Array<() => void> = [];
    const { calls } = stubFetch(
      (call) => new Promise<Response>((resolve) => releases.push(() => resolve(defaultReply(call))))
    );
    // A fresh session, whose first batch carries its metadata
    sessionStorage.clear();
    const sessionManager = new SessionManager({ timeout: 60_000 });
    const original = sessionManager.getSessionId();
    const marked = vi.spyOn(sessionManager, "markFirstBatchSent");
    const b = make({ sessionManager });
    for (let i = 0; i < 600; i++) b.add(event(`e${i}`));
    const flushed = b.flush();
    await vi.waitFor(() => expect(releases).toHaveLength(1));

    // The session rolls over while the first part is uploading
    vi.spyOn(sessionManager, "getSessionId").mockReturnValue("sess_new");
    releases[0]();
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    releases[1]();
    await flushed;

    const bodies = calls.map((c) => JSON.parse(c.body) as { sessionId: string; session?: unknown });
    expect(bodies.map((body) => body.sessionId)).toEqual([original, original]);
    // The old session's metadata went with its first part only
    expect(bodies[0].session).toBeDefined();
    expect(bodies[1].session).toBeUndefined();
    // and the new session still has to send its own
    expect(marked).not.toHaveBeenCalled();
    b.destroy();
  });

  it("retries failed events under their own session, and new ones under the new session", async () => {
    vi.useFakeTimers();
    let failing = true;
    const { calls } = stubFetch((call) =>
      failing ? new Response(JSON.stringify({ error: "down" }), { status: 503 }) : defaultReply(call)
    );
    const sessionManager = new SessionManager({ timeout: 60_000 });
    const original = sessionManager.getSessionId();
    const b = make({ sessionManager });

    b.add(event("old"));
    const first = b.flush();
    await vi.advanceTimersByTimeAsync(10_000);
    await first;
    expect(b.getQueueSize()).toBe(1);

    failing = false;
    vi.spyOn(sessionManager, "getSessionId").mockReturnValue("sess_new");
    b.add(event("new"));
    await b.flush();

    const sent = calls.slice(-2).map((c) => {
      const body = JSON.parse(c.body) as { sessionId: string; events: Array<{ name: string }> };
      return [body.sessionId, body.events.map((e) => e.name)];
    });
    expect(sent).toEqual([
      [original, ["old"]],
      ["sess_new", ["new"]],
    ]);
    b.destroy();
  });

  it("sends events kept from a failed upload on the next flush, without a new event", async () => {
    vi.useFakeTimers();
    let failing = true;
    const { calls } = stubFetch((call) =>
      failing ? new Response(JSON.stringify({ error: "down" }), { status: 503 }) : defaultReply(call)
    );
    const b = make();
    b.add(event("kept"));
    const first = b.flush();
    await vi.advanceTimersByTimeAsync(10_000);
    await first;
    expect(b.getQueueSize()).toBe(1);

    failing = false;
    await b.flush();
    expect(eventsIn(calls[calls.length - 1]).map((e) => e.name)).toEqual(["kept"]);
    expect(b.getQueueSize()).toBe(0);
    b.destroy();
  });

  it("keeps one upload in flight when onError calls flush()", async () => {
    let open = 0;
    let maxOpen = 0;
    const releases: Array<() => void> = [];
    stubFetch(
      (call) =>
        new Promise<Response>((resolve) => {
          open++;
          maxOpen = Math.max(maxOpen, open);
          releases.push(() => {
            open--;
            resolve(defaultReply(call));
          });
        })
    );
    let b: EventBatcher | null = null;
    b = make({
      onError: () => {
        b!.add(event("diagnostic"));
        void b!.flush();
      },
    });
    b.add(event("ok"));
    b.add(event("huge", { blob: noise(800 * 1024) }));
    const flushed = b.flush();
    await vi.waitFor(() => expect(releases.length).toBeGreaterThanOrEqual(1));
    while (releases.length) {
      releases.shift()!();
      await new Promise((r) => setTimeout(r, 0));
    }
    await flushed;
    expect(maxOpen).toBe(1);
    b.destroy();
  });

  it("sizes batches with the real envelope, so a long user id can't push a POST over the limit", async () => {
    const { calls } = stubFetch();
    const onError = vi.fn();
    const sessionManager = new SessionManager({ timeout: 60_000 });
    sessionManager.identify(noise(100 * 1024));
    const b = make({ sessionManager, onError });
    b.add(event("small"));
    b.add(event("big", { blob: noise(700 * 1024) }));
    await b.flush();

    for (const call of calls) expect(call.bytes).toBeLessThanOrEqual(LIMIT);
    expect(calls.flatMap(eventsIn).map((e) => e.name)).toEqual(["small"]);
    expect(onError).toHaveBeenCalled();
    b.destroy();
  });

  it("drops an event that can't be serialized, reports it, and sends the others", async () => {
    const { calls } = stubFetch();
    const onError = vi.fn();
    const b = make({ onError });
    b.add(event("good"));
    b.add(event("bad", { value: 1n }));
    await b.flush();

    expect(calls.flatMap(eventsIn).map((e) => e.name)).toEqual(["good"]);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/can't be serialized/) })
    );
    b.destroy();
  });

  it("finishes teardown even when a queued event can't be serialized", () => {
    const { calls } = stubFetch();
    const b = make();
    b.add(event("bad", { value: 1n }));
    b.add(event("good"));
    expect(() => b.destroy()).not.toThrow();
    expect(calls.flatMap(eventsIn).map((e) => e.name)).toEqual(["good"]);
    b.add(event("late"));
    expect(b.getQueueSize()).toBe(0);
  });

  it("falls back to a synchronous XHR on unload when fetch is missing", () => {
    const sent: string[] = [];
    class FakeXHR {
      status = 200;
      open() {}
      setRequestHeader() {}
      send(body: string) {
        sent.push(body);
      }
    }
    vi.stubGlobal("fetch", undefined);
    vi.stubGlobal("XMLHttpRequest", FakeXHR);
    const b = make();
    b.add(event("last"));
    b.destroy();

    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]).events.map((e: { name: string }) => e.name)).toEqual(["last"]);
  });

  it("on unload, uses keepalive only while the bodies fit the shared quota", () => {
    const { calls } = stubFetch();
    const b = make();
    // About 3 × 25 KiB small enough for keepalive, then more that is not
    for (let i = 0; i < 12; i++) b.add(event(`e${i}`, { blob: noise(25 * 1024) }));
    b.destroy();

    const keepaliveBytes = calls.filter((c) => c.keepalive).reduce((sum, c) => sum + c.bytes, 0);
    expect(keepaliveBytes).toBeLessThanOrEqual(KEEPALIVE_MAX_BYTES);
    expect(calls.flatMap(eventsIn)).toHaveLength(12);
  });
});

// ---------------------------------------------------------------------------
// RecordingManager
// ---------------------------------------------------------------------------

describe("RecordingManager", () => {
  let t = 1_000;
  const rr = (data: Record<string, unknown> = {}, type = 3): eventWithTime =>
    ({ type, data, timestamp: (t += 10) }) as unknown as eventWithTime;

  async function started(extra: Partial<ConstructorParameters<typeof RecordingManager>[0]> = {}) {
    const rm = new RecordingManager({
      apiKey: API_KEY,
      baseUrl: BASE,
      sessionManager: new SessionManager({ timeout: 60_000 }),
      maxDurationMinutes: 30,
      flushInterval: 60_000,
      ...extra,
    });
    await rm.start();
    expect(rrweb.emit).toBeTypeOf("function");
    return rm;
  }

  const play = (...events: eventWithTime[]) => events.forEach((e) => rrweb.emit!(e));

  const chunkOf = (call: Call) =>
    JSON.parse(call.body) as {
      sessionId: string;
      chunkIndex: number;
      events: string;
      eventCount: number;
      startTime: number;
      endTime: number;
      isLast: boolean;
    };

  const decoded = async (call: Call) =>
    JSON.parse(await decompressFromBase64(chunkOf(call).events)) as Array<{ data: { n?: number } }>;

  it("uploads a small chunk with keepalive", async () => {
    const { calls } = stubFetch();
    const rm = await started();
    play(rr({ n: 1 }), rr({ n: 2 }));
    await rm.flush();

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(recordingsUrl);
    expect(calls[0].keepalive).toBe(true);
    expect((await decoded(calls[0])).map((e) => e.data.n)).toEqual([1, 2]);
    rm.destroy();
  });

  it("splits a chunk over 768 KiB into numbered chunks without keepalive, keeping every event in order", async () => {
    const { calls } = stubFetch();
    const rm = await started();
    for (let n = 0; n < 8; n++) play(rr({ n, blob: noise(100 * 1024) }));
    await rm.stop();

    expect(calls.length).toBeGreaterThan(1);
    const chunks = calls.map(chunkOf);
    expect(chunks.map((c) => c.chunkIndex)).toEqual(chunks.map((_, i) => i));
    expect(chunks.map((c) => c.isLast)).toEqual(chunks.map((_, i) => i === chunks.length - 1));
    for (const call of calls) {
      expect(call.bytes).toBeLessThanOrEqual(LIMIT);
      expect(call.keepalive).toBe(false);
    }
    const all = (await Promise.all(calls.map(decoded))).flat();
    expect(all.map((e) => e.data.n)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    // Chunk times are ascending and don't overlap
    for (let i = 1; i < chunks.length; i++) {
      expect(chunks[i].startTime).toBeGreaterThanOrEqual(chunks[i - 1].endTime);
    }
  });

  it("stops the replay at an event too large to upload: what came before is sent and marked last, nothing after", async () => {
    const { calls } = stubFetch();
    const onError = vi.fn();
    const rm = await started({ onError });
    play(rr({ n: 1 }), rr({ n: 2, blob: noise(900 * 1024) }), rr({ n: 3 }));
    await rm.flush();

    const all = (await Promise.all(calls.map(decoded))).flat();
    expect(all.map((e) => e.data.n)).toEqual([1]);
    expect(chunkOf(calls[calls.length - 1]).isLast).toBe(true);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/Stopped the session replay/) })
    );
    expect(rm.getIsRecording()).toBe(false);

    // Later events of this replay are not sent without the lost snapshot
    play(rr({ n: 4 }));
    await rm.flush();
    expect((await Promise.all(calls.map(decoded))).flat().map((e) => e.data.n)).toEqual([1]);
    rm.destroy();
  });

  it("waits for an upload in flight, then uploads what came in meanwhile", async () => {
    const releases: Array<() => void> = [];
    const { calls } = stubFetch(
      (call) => new Promise<Response>((resolve) => releases.push(() => resolve(defaultReply(call))))
    );
    const rm = await started();
    play(rr({ n: 1 }));
    const first = rm.flush();
    await vi.waitFor(() => expect(releases).toHaveLength(1));

    play(rr({ n: 2 }));
    let done = false;
    const second = rm.flush().then(() => {
      done = true;
    });
    releases[0]();
    await first;
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    expect(done).toBe(false);
    releases[1]();
    await second;

    expect(calls.map((c) => chunkOf(c).chunkIndex)).toEqual([0, 1]);
    expect((await decoded(calls[1])).map((e) => e.data.n)).toEqual([2]);
    rm.destroy();
  });

  it("keeps a failed chunk and retries it with the same index", async () => {
    let n = 0;
    const { calls } = stubFetch((call) =>
      ++n === 1 ? new Response(JSON.stringify({ error: "busy" }), { status: 503 }) : defaultReply(call)
    );
    const onError = vi.fn();
    const rm = await started({ onError });
    play(rr({ n: 1 }));
    await rm.flush();
    expect(onError).toHaveBeenCalledTimes(1);

    play(rr({ n: 2 }));
    await rm.flush();
    expect(calls.map((c) => chunkOf(c).chunkIndex)).toEqual([0, 0]);
    expect((await decoded(calls[1])).map((e) => e.data.n)).toEqual([1, 2]);
    rm.destroy();
  });

  it("uploads what is still buffered when destroyed, compressed and marked last", async () => {
    const { calls } = stubFetch();
    const rm = await started();
    play(rr({ n: 1 }), rr({ n: 2 }));
    rm.destroy();

    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(chunkOf(calls[0]).isLast).toBe(true);
    expect((await decoded(calls[0])).map((e) => e.data.n)).toEqual([1, 2]);
    // Destroyed: later events and flushes do nothing
    play(rr({ n: 3 }));
    await rm.flush();
    expect(calls).toHaveLength(1);
  });

  it("keeps the final flag when the last chunk fails, so the retry is still marked last", async () => {
    let n = 0;
    const { calls } = stubFetch((call) =>
      ++n === 1 ? new Response(JSON.stringify({ error: "busy" }), { status: 503 }) : defaultReply(call)
    );
    const rm = await started({ onError: vi.fn() });
    play(rr({ n: 1 }));
    await rm.stop();
    expect(chunkOf(calls[0]).isLast).toBe(true);

    await rm.flush();
    expect(calls).toHaveLength(2);
    expect(chunkOf(calls[1]).isLast).toBe(true);
    expect((await decoded(calls[1])).map((e) => e.data.n)).toEqual([1]);
  });

  it("uploads every part of a split drain under the session it started with", async () => {
    const releases: Array<() => void> = [];
    const { calls } = stubFetch(
      (call) => new Promise<Response>((resolve) => releases.push(() => resolve(defaultReply(call))))
    );
    const sessionManager = new SessionManager({ timeout: 60_000 });
    const original = sessionManager.getSessionId();
    const rm = await started({ sessionManager });
    for (let n = 0; n < 8; n++) play(rr({ n, blob: noise(100 * 1024) }));
    const flushed = rm.flush();
    await vi.waitFor(() => expect(releases).toHaveLength(1));

    vi.spyOn(sessionManager, "getSessionId").mockReturnValue("sess_new");
    while (releases.length) {
      releases.shift()!();
      await new Promise((r) => setTimeout(r, 0));
    }
    await flushed;

    expect(calls.length).toBeGreaterThan(1);
    expect(new Set(calls.map((c) => chunkOf(c).sessionId))).toEqual(new Set([original]));
    rm.destroy();
  });

  it("never rejects flush() when the upload fails", async () => {
    stubFetch(() => "refuse");
    const onError = vi.fn();
    const rm = await started({ onError });
    play(rr({ n: 1 }));
    await expect(rm.flush()).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalled();
    rm.destroy();
  });
});

// ---------------------------------------------------------------------------
// Providers: feedback flushes events and replay, and survives teardown
// ---------------------------------------------------------------------------

describe("feedback with EchoesAnalyticsProvider", () => {
  const analyticsConfig = {
    apiKey: API_KEY,
    baseUrl: BASE,
    trackClicks: false,
    trackScroll: false,
    trackPageViews: false,
    trackErrors: false,
    batchInterval: 60_000,
  };

  function routes(overrides: { recordings?: Handler } = {}) {
    return stubFetch((call) => {
      if (call.url === `${BASE}/api/v1/feedback`) {
        return new Response(JSON.stringify({ success: true, feedbackId: "fb_1" }), { status: 201 });
      }
      if (call.url === recordingsUrl && overrides.recordings) return overrides.recordings(call);
      return defaultReply(call);
    });
  }

  function wrapperFor(config = analyticsConfig) {
    return ({ children }: { children: ReactNode }) => (
      <EchoesAnalyticsProvider config={config}>
        <EchoesProvider config={{ apiKey: API_KEY, baseUrl: BASE }}>{children}</EchoesProvider>
      </EchoesAnalyticsProvider>
    );
  }

  it("flush() sends both analytics events and buffered replay data", async () => {
    const { calls } = routes();
    const { result } = renderHook(() => useEchoesAnalytics(), { wrapper: wrapperFor() });
    await vi.waitFor(() => expect(rrweb.emit).toBeTypeOf("function"));

    act(() => {
      result.current.track("opened_help");
      rrweb.emit!({ type: 3, data: { n: 1 }, timestamp: Date.now() });
    });
    await act(() => result.current.flush());

    expect(calls.some((c) => c.url === eventsUrl)).toBe(true);
    expect(calls.some((c) => c.url === recordingsUrl)).toBe(true);
  });

  it("uploads the last replay data before the feedback, and the marker right after", async () => {
    const { calls } = routes();
    const { result } = renderHook(() => useFeedback(), { wrapper: wrapperFor() });
    await vi.waitFor(() => expect(rrweb.emit).toBeTypeOf("function"));

    // The click on "Send" reaches rrweb before the app's handler runs
    rrweb.emit!({ type: 3, data: { source: 2, type: 2 }, timestamp: Date.now() });
    await act(() => result.current.bug("Render is black"));

    const urls = calls.map((c) => c.url);
    const feedbackAt = urls.indexOf(`${BASE}/api/v1/feedback`);
    const recordingAt = urls.indexOf(recordingsUrl);
    expect(recordingAt).toBeGreaterThanOrEqual(0);
    expect(recordingAt).toBeLessThan(feedbackAt);
    await vi.waitFor(() =>
      expect(
        calls.some((c) => c.url === eventsUrl && eventsIn(c).some((e) => e.name === "feedback_submitted"))
      ).toBe(true)
    );
  });

  it("does not let a failing replay upload block the feedback", async () => {
    const { calls } = routes({ recordings: () => "refuse" });
    const { result } = renderHook(() => useFeedback(), { wrapper: wrapperFor() });
    await vi.waitFor(() => expect(rrweb.emit).toBeTypeOf("function"));

    rrweb.emit!({ type: 3, data: {}, timestamp: Date.now() });
    await act(async () => {
      await expect(result.current.bug("x")).resolves.toEqual({ success: true, feedbackId: "fb_1" });
    });
    expect(calls.some((c) => c.url === `${BASE}/api/v1/feedback`)).toBe(true);
  });

  it("sends the feedback_submitted marker with keepalive when the app unmounts right after", async () => {
    const { calls } = routes();
    let send: ((message: string) => Promise<unknown>) | null = null;
    function Form() {
      send = useFeedback().bug;
      return null;
    }
    const view = render(<Form />, { wrapper: wrapperFor() });
    await act(() => send!("x"));
    view.unmount();

    await vi.waitFor(() => {
      const marker = calls.filter(
        (c) => c.url === eventsUrl && eventsIn(c).some((e) => e.name === "feedback_submitted")
      );
      expect(marker).toHaveLength(1);
      // keepalive lets it outlive the page if the app navigates away
      expect(marker[0].keepalive).toBe(true);
    });
  });
});
