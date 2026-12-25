import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Echoes,
  EchoesError,
  EventBatcher,
  FEEDBACK_SUBMITTED_EVENT,
  SessionManager,
} from "../src";
import type { FeedbackSessionSource } from "../src";
import { mockFetch } from "./helpers";

const API_KEY = "ek_test_abc123";
const BASE = "https://echoes.test";

function source(overrides: Partial<FeedbackSessionSource> = {}) {
  return {
    getSessionId: vi.fn(() => "sess_1" as string | null),
    getVisitorId: vi.fn(() => "vis_1" as string | null),
    flush: vi.fn(async () => {}),
    track: vi.fn(),
    ...overrides,
  };
}

const client = (analytics?: FeedbackSessionSource) =>
  new Echoes({ apiKey: API_KEY, baseUrl: BASE, analytics });

const accepted = { status: 201, json: { success: true, feedbackId: "fb_1" } };

afterEach(() => {
  vi.useRealTimers();
});

describe("send() with an analytics session", () => {
  it("adds metadata._session and keeps the caller's metadata", async () => {
    const { calls } = mockFetch(accepted);
    await client(source()).send({
      category: "bug",
      message: "Render is black",
      userIdentifier: "user_42",
      metadata: { page: "/rooms/3" },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${BASE}/api/v1/feedback`);
    expect(calls[0].body).toEqual({
      category: "bug",
      message: "Render is black",
      userIdentifier: "user_42",
      metadata: { page: "/rooms/3", _session: { sessionId: "sess_1", visitorId: "vis_1" } },
    });
  });

  it("flushes before posting the feedback, and again after tracking the marker", async () => {
    const order: string[] = [];
    const { fn } = mockFetch(accepted);
    fn.mockImplementationOnce(async () => {
      order.push("feedback");
      return new Response(JSON.stringify(accepted.json), { status: 201 });
    });
    const analytics = source({
      flush: vi.fn(async () => {
        order.push("flush");
      }),
      track: vi.fn(() => {
        order.push("track");
      }),
    });

    await client(analytics).bug("broken");
    expect(order).toEqual(["flush", "feedback", "track", "flush"]);
  });

  it("does not wait for the flush after the feedback", async () => {
    mockFetch(accepted);
    let calls = 0;
    const analytics = source({
      // The first flush (before sending) resolves; the second never does
      flush: vi.fn(() => (++calls === 1 ? Promise.resolve() : new Promise<void>(() => {}))),
    });
    await expect(client(analytics).bug("x")).resolves.toEqual({ success: true, feedbackId: "fb_1" });
    expect(analytics.flush).toHaveBeenCalledTimes(2);
  });

  it("tracks feedback_submitted with the feedback id once it is accepted", async () => {
    mockFetch(accepted);
    const analytics = source();
    const result = await client(analytics).question("How do I share a board?");

    expect(result).toEqual({ success: true, feedbackId: "fb_1" });
    expect(FEEDBACK_SUBMITTED_EVENT).toBe("feedback_submitted");
    expect(analytics.track).toHaveBeenCalledTimes(1);
    expect(analytics.track).toHaveBeenCalledWith("feedback_submitted", {
      feedbackId: "fb_1",
      category: "question",
    });
  });

  it("skips the marker when the session rolled over while the feedback was sent", async () => {
    const { calls } = mockFetch(accepted);
    const ids = ["sess_1", "sess_2"];
    const analytics = source({ getSessionId: vi.fn(() => ids.shift() ?? "sess_2") });
    await client(analytics).bug("x");

    expect((calls[0].body as { metadata: { _session: unknown } }).metadata._session).toEqual({
      sessionId: "sess_1",
      visitorId: "vis_1",
    });
    expect(analytics.track).not.toHaveBeenCalled();
  });

  it("sends what was validated, even if the caller changes params while analytics flushes", async () => {
    const { calls } = mockFetch(accepted);
    const params = { category: "bug" as const, message: "Render is black" };
    const analytics = source({
      flush: vi.fn(async () => {
        Object.assign(params, { category: "praise", message: "" });
      }),
    });
    await client(analytics).send(params);

    expect(calls[0].body).toMatchObject({ category: "bug", message: "Render is black" });
    expect(analytics.track).toHaveBeenCalledWith("feedback_submitted", {
      feedbackId: "fb_1",
      category: "bug",
    });
  });

  it("does not track anything when the feedback is refused", async () => {
    mockFetch({ status: 400, json: { error: "Message too long" } });
    const analytics = source();
    await expect(client(analytics).bug("x")).rejects.toBeInstanceOf(EchoesError);
    expect(analytics.track).not.toHaveBeenCalled();
    expect(analytics.flush).toHaveBeenCalledTimes(1);
  });

  it("leaves out visitorId when there is none", async () => {
    const { calls } = mockFetch(accepted);
    await client(source({ getVisitorId: () => null })).bug("x");
    expect((calls[0].body as { metadata: unknown }).metadata).toEqual({
      _session: { sessionId: "sess_1" },
    });
  });

  it("sends plain feedback when there is no session yet", async () => {
    const { calls } = mockFetch(accepted);
    const analytics = source({ getSessionId: vi.fn(() => null) });
    await client(analytics).bug("x");

    expect((calls[0].body as { metadata: unknown }).metadata).toEqual({});
    expect(analytics.flush).not.toHaveBeenCalled();
    expect(analytics.track).not.toHaveBeenCalled();
  });

  it("sends the feedback anyway when reading the session throws", async () => {
    const { calls } = mockFetch(accepted);
    await client(
      source({
        getSessionId: () => {
          throw new Error("storage blocked");
        },
      })
    ).bug("x");
    expect((calls[0].body as { metadata: unknown }).metadata).toEqual({});
  });

  it("sends the feedback anyway when the flush fails", async () => {
    const { calls } = mockFetch(accepted);
    await client(source({ flush: vi.fn(async () => Promise.reject(new Error("down"))) })).bug("x");
    expect(calls).toHaveLength(1);
  });

  it("waits at most 2 seconds for a slow flush", async () => {
    vi.useFakeTimers();
    const { calls } = mockFetch(accepted);
    const pending = client(source({ flush: () => new Promise<void>(() => {}) })).bug("x");

    await vi.advanceTimersByTimeAsync(1999);
    expect(calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toEqual({ success: true, feedbackId: "fb_1" });
    expect(calls).toHaveLength(1);
  });

  it("keeps the analytics source through withUser and withMetadata", async () => {
    const { calls } = mockFetch(accepted);
    const analytics = source();
    await client(analytics).withUser("user_42").withMetadata({ app: "ours" }).bug("x");

    expect(calls[0].body).toMatchObject({
      userIdentifier: "user_42",
      metadata: { app: "ours", _session: { sessionId: "sess_1", visitorId: "vis_1" } },
    });
    expect(analytics.track).toHaveBeenCalled();
  });

  it("withAnalytics() returns a linked copy and leaves the original alone", async () => {
    const { calls } = mockFetch(accepted);
    const plain = client();
    const linked = plain.withAnalytics(source());

    expect(plain.getAnalytics()).toBeUndefined();
    expect(linked.getAnalytics()).toBeDefined();
    await plain.bug("x");
    await linked.bug("y");
    expect((calls[0].body as { metadata: unknown }).metadata).toEqual({});
    expect((calls[1].body as { metadata: { _session?: unknown } }).metadata._session).toEqual({
      sessionId: "sess_1",
      visitorId: "vis_1",
    });
  });

  it("does not change rate()", async () => {
    const { calls } = mockFetch({ status: 201, json: { success: true, ratingId: "r_1", updated: false } });
    const analytics = source();
    await client(analytics).rate({ subject: { type: "room", id: "r1" }, stars: 5 });
    expect((calls[0].body as { metadata: unknown }).metadata).toEqual({});
    expect(analytics.flush).not.toHaveBeenCalled();
  });
});

describe("EventBatcher.flush()", () => {
  function deferredFetch() {
    const bodies: Array<{ events: Array<{ name?: string }> }> = [];
    const releases: Array<() => void> = [];
    const fn = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Promise<Response>((resolve) => {
        releases.push(() =>
          resolve(new Response(JSON.stringify({ success: true, accepted: 1 }), { status: 200 }))
        );
      });
    });
    vi.stubGlobal("fetch", fn);
    return { bodies, releases, fn };
  }

  function batcher() {
    return new EventBatcher({
      apiKey: API_KEY,
      baseUrl: BASE,
      batchSize: 100,
      batchInterval: 60_000,
      sessionManager: new SessionManager({ timeout: 60_000 }),
    });
  }

  const event = (name: string) => ({
    type: "custom" as const,
    name,
    timestamp: Date.now(),
    url: "https://app.test/",
  });

  it("waits for an in-flight flush, then sends what was queued meanwhile", async () => {
    const { bodies, releases } = deferredFetch();
    const b = batcher();

    b.add(event("first"));
    const first = b.flush();
    b.add(event("second"));
    let done = false;
    const second = b.flush().then(() => {
      done = true;
    });

    await vi.waitFor(() => expect(bodies).toHaveLength(1));
    expect(done).toBe(false);

    releases[0]();
    await first;
    await vi.waitFor(() => expect(bodies).toHaveLength(2));
    expect(bodies[1].events.map((e) => e.name)).toEqual(["second"]);
    expect(done).toBe(false);

    releases[1]();
    await second;
    expect(done).toBe(true);
    b.destroy();
  });

  it("shares one follow-up flush between calls made during the same flight", async () => {
    const { bodies, releases } = deferredFetch();
    const b = batcher();

    b.add(event("a"));
    void b.flush();
    b.add(event("b"));
    const x = b.flush();
    const y = b.flush();
    expect(x).toBe(y);

    await vi.waitFor(() => expect(releases).toHaveLength(1));
    releases[0]();
    await vi.waitFor(() => expect(bodies).toHaveLength(2));
    releases[1]();
    await x;
    expect(bodies).toHaveLength(2);
    b.destroy();
  });

  it("resolves at once when there is nothing to send", async () => {
    const { fn } = deferredFetch();
    const b = batcher();
    await b.flush();
    expect(fn).not.toHaveBeenCalled();
    b.destroy();
  });
});
