"use client";

import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useMemo,
  useCallback,
  type ReactNode,
} from "react";
import { EchoesAnalytics } from "../analytics/analytics-client";
import type {
  AnalyticsConfig,
  AnalyticsContextValue,
  AnalyticsControls,
  PageViewOptions,
  AnalyticsTrackOptions,
} from "../analytics/types";

// ============================================================================
// CONTEXT
// ============================================================================

/** @internal Read by EchoesProvider's useEchoes() to link feedback to the session */
export const AnalyticsContext = createContext<AnalyticsContextValue | null>(null);

// ============================================================================
// PROVIDER PROPS
// ============================================================================

export interface EchoesAnalyticsProviderProps {
  /**
   * Analytics configuration
   */
  config: AnalyticsConfig;
  /**
   * Whether analytics run, such as the visitor's consent. While false nothing
   * runs, is stored or is sent. Turning it from true to false opts out: the
   * same as calling `optOut()` (everything stops and the visitor and session
   * ids are removed from the browser).
   * @default true
   */
  enabled?: boolean;
  /**
   * Children to render
   */
  children: ReactNode;
}

// ============================================================================
// PROVIDER COMPONENT
// ============================================================================

/**
 * Provider component for Echoes Analytics
 *
 * @example
 * ```tsx
 * import { EchoesAnalyticsProvider } from "@echoessh/sdk/react";
 *
 * export default function RootLayout({ children }) {
 *   return (
 *     <html>
 *       <body>
 *         <EchoesAnalyticsProvider
 *           config={{ apiKey: "ek_live_xxx", privacy: "strict" }}
 *           enabled={consent === "yes"}
 *         >
 *           {children}
 *         </EchoesAnalyticsProvider>
 *       </body>
 *     </html>
 *   );
 * }
 * ```
 */
export function EchoesAnalyticsProvider({
  config,
  enabled = true,
  children,
}: EchoesAnalyticsProviderProps) {
  const clientRef = useRef<EchoesAnalytics | null>(null);
  // Read by the effect's cleanup: true → false opts out instead of flushing
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  // optOut() from the context: stays off until `enabled` goes false and back
  const optedOutRef = useRef(false);

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!enabled) {
      optedOutRef.current = false;
      return;
    }
    if (optedOutRef.current) return;

    const client = new EchoesAnalytics(config);
    clientRef.current = client;

    return () => {
      if (clientRef.current === client) clientRef.current = null;
      if (!enabledRef.current) client.optOut();
      else client.destroy();
    };
  }, [config, enabled]);

  const track = useCallback(
    (eventName: string, properties?: Record<string, unknown>, options?: AnalyticsTrackOptions) => {
      clientRef.current?.track(eventName, properties, options);
    },
    []
  );

  const identify = useCallback((userId: string | null, traits?: Record<string, unknown>) => {
    clientRef.current?.identify(userId, traits);
  }, []);

  const getSessionId = useCallback(() => clientRef.current?.getSessionId() ?? null, []);

  const getVisitorId = useCallback(() => clientRef.current?.getVisitorId() ?? null, []);

  const isRecording = useCallback(() => clientRef.current?.isRecording() ?? false, []);

  const startRecording = useCallback(() => {
    clientRef.current?.startRecording();
  }, []);

  const stopRecording = useCallback(() => {
    clientRef.current?.stopRecording();
  }, []);

  const flush = useCallback(async () => {
    await clientRef.current?.flush();
  }, []);

  const pageview = useCallback((url?: string, options?: PageViewOptions) => {
    clientRef.current?.pageview(url, options);
  }, []);

  const optOut = useCallback(() => {
    optedOutRef.current = true;
    const client = clientRef.current;
    clientRef.current = null;
    client?.optOut();
  }, []);

  const contextValue = useMemo<AnalyticsControls>(
    () => ({
      track,
      identify,
      getSessionId,
      getVisitorId,
      isRecording,
      startRecording,
      stopRecording,
      flush,
      pageview,
      optOut,
    }),
    [track, identify, getSessionId, getVisitorId, isRecording, startRecording, stopRecording, flush, pageview, optOut]
  );

  return (
    <AnalyticsContext.Provider value={contextValue}>
      {children}
    </AnalyticsContext.Provider>
  );
}

// ============================================================================
// HOOK
// ============================================================================

/**
 * Hook to access Echoes Analytics functions
 *
 * @example
 * ```tsx
 * import { useEchoesAnalytics } from "@echoessh/sdk/react";
 *
 * function CheckoutButton() {
 *   const { track, identify } = useEchoesAnalytics();
 *
 *   const handlePurchase = async () => {
 *     track("purchase_completed", { value: 99.99, currency: "USD" });
 *   };
 *
 *   return <button onClick={handlePurchase}>Complete Purchase</button>;
 * }
 * ```
 */
export function useEchoesAnalytics(): AnalyticsControls {
  const context = useContext(AnalyticsContext);

  if (!context) {
    throw new Error(
      "useEchoesAnalytics must be used within an EchoesAnalyticsProvider"
    );
  }

  return useComplete(context);
}

const noop = () => {};

/** The context with the 1.3.1 members filled in, if a value built elsewhere lacks them */
function useComplete(context: AnalyticsContextValue): AnalyticsControls {
  return useMemo(
    () =>
      context.pageview && context.optOut
        ? (context as AnalyticsControls)
        : { ...context, pageview: context.pageview ?? noop, optOut: context.optOut ?? noop },
    [context]
  );
}

// ============================================================================
// OPTIONAL: NO-OP HOOK FOR SSR
// ============================================================================

/**
 * Safe version of useEchoesAnalytics that returns no-op functions
 * when used outside of EchoesAnalyticsProvider (useful for SSR)
 */
export function useEchoesAnalyticsSafe(): AnalyticsControls {
  const context = useContext(AnalyticsContext);
  const complete = useComplete(context ?? SAFE_NOOP);
  return complete;
}

const SAFE_NOOP: AnalyticsControls = {
  track: () => {},
  identify: () => {},
  getSessionId: () => null,
  getVisitorId: () => null,
  isRecording: () => false,
  startRecording: () => {},
  stopRecording: () => {},
  flush: async () => {},
  pageview: () => {},
  optOut: () => {},
};
