// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { EchoesProvider, useEchoes, useFeedback } from "../src/react";
import { AnalyticsContext } from "../src/react/analytics-provider";
import { Echoes } from "../src";
import type { AnalyticsContextValue } from "../src/analytics/types";
import { mockFetch } from "./helpers";

afterEach(cleanup);

const API_KEY = "ek_test_abc123";
const BASE = "https://echoes.test";
const accepted = { status: 201, json: { success: true, feedbackId: "fb_1" } };

function fakeAnalytics(): AnalyticsContextValue {
  return {
    track: vi.fn(),
    identify: vi.fn(),
    getSessionId: () => "sess_1",
    getVisitorId: () => "vis_1",
    isRecording: () => false,
    startRecording: vi.fn(),
    stopRecording: vi.fn(),
    flush: vi.fn(async () => {}),
  };
}

const metadataOf = (body: unknown) => (body as { metadata: Record<string, unknown> }).metadata;

describe("EchoesProvider with analytics", () => {
  it.each([
    ["analytics outside", true],
    ["analytics inside", false],
  ])("links feedback to the session (%s)", async (_label, analyticsOutside) => {
    const { calls } = mockFetch(accepted);
    const analytics = fakeAnalytics();
    const client = new Echoes({ apiKey: API_KEY, baseUrl: BASE });
    const wrapper = ({ children }: { children: ReactNode }) =>
      analyticsOutside ? (
        <AnalyticsContext.Provider value={analytics}>
          <EchoesProvider config={client}>{children}</EchoesProvider>
        </AnalyticsContext.Provider>
      ) : (
        <EchoesProvider config={client}>
          <AnalyticsContext.Provider value={analytics}>{children}</AnalyticsContext.Provider>
        </EchoesProvider>
      );

    const { result } = renderHook(() => useFeedback(), { wrapper });
    await act(async () => {
      await result.current.bug("Render is black", { userIdentifier: "user_42" });
    });

    expect(metadataOf(calls[0].body)._session).toEqual({ sessionId: "sess_1", visitorId: "vis_1" });
    // Once before sending, once after tracking the marker
    expect(analytics.flush).toHaveBeenCalledTimes(2);
    expect(analytics.track).toHaveBeenCalledWith("feedback_submitted", {
      feedbackId: "fb_1",
      category: "bug",
    });
  });

  it("sends plain feedback without an analytics provider", async () => {
    const { calls } = mockFetch(accepted);
    const client = new Echoes({ apiKey: API_KEY, baseUrl: BASE });
    const { result } = renderHook(() => useEchoes(), {
      wrapper: ({ children }) => <EchoesProvider config={client}>{children}</EchoesProvider>,
    });

    expect(result.current).toBe(client);
    await result.current.bug("x");
    expect(metadataOf(calls[0].body)).toEqual({});
  });

  it("keeps a source the client was given explicitly", async () => {
    const { calls } = mockFetch(accepted);
    const own = { getSessionId: () => "own_sess", getVisitorId: () => null };
    const client = new Echoes({ apiKey: API_KEY, baseUrl: BASE, analytics: own });
    const { result } = renderHook(() => useEchoes(), {
      wrapper: ({ children }) => (
        <AnalyticsContext.Provider value={fakeAnalytics()}>
          <EchoesProvider config={client}>{children}</EchoesProvider>
        </AnalyticsContext.Provider>
      ),
    });

    expect(result.current).toBe(client);
    await result.current.bug("x");
    expect(metadataOf(calls[0].body)._session).toEqual({ sessionId: "own_sess" });
  });

  it("returns the same linked client across renders", () => {
    const analytics = fakeAnalytics();
    const client = new Echoes({ apiKey: API_KEY, baseUrl: BASE });
    const { result, rerender } = renderHook(() => useEchoes(), {
      wrapper: ({ children }) => (
        <AnalyticsContext.Provider value={analytics}>
          <EchoesProvider config={client}>{children}</EchoesProvider>
        </AnalyticsContext.Provider>
      ),
    });
    const first = result.current;
    rerender();
    expect(result.current).toBe(first);
  });
});
