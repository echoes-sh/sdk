/**
 * Upload limits and a JSON POST shared by the event batcher and the
 * recording manager.
 */

/** The API accepts at most 768 KiB per POST; stay under it with headroom */
export const MAX_POST_BYTES = 720 * 1024;

/** The events endpoint accepts at most 500 events per batch */
export const MAX_EVENTS_PER_BATCH = 500;

/**
 * Browsers cap the bodies of in-flight keepalive requests at 64 KiB in total
 * and reject a request over it. Only bodies this small use keepalive.
 */
export const KEEPALIVE_MAX_BYTES = 60 * 1024;

/** Give up on an upload after this long so a hung request can't stall the queue */
export const UPLOAD_TIMEOUT_MS = 20_000;

const encoder = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;

/** Size of a string in UTF-8 bytes */
export function byteLength(text: string): number {
  if (encoder) return encoder.encode(text).length;
  return unescape(encodeURIComponent(text)).length;
}

export interface PostResult {
  ok: boolean;
  status: number;
  statusText: string;
  /** The parsed JSON body, or null when it isn't JSON */
  data: unknown;
}

export interface PostOptions {
  /** Use keepalive when the body is small enough (for sends that may outlive the page) */
  keepalive?: boolean;
  /** Abort after this many ms; 0 for no timeout */
  timeoutMs?: number;
  /** Cancels the request (opt-out): nothing is sent once it has aborted */
  signal?: AbortSignal;
}

/** The error a cancelled upload rejects with */
export function abortError(message = "The upload was cancelled"): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

/**
 * POST a JSON body and read the JSON answer. The timeout covers the whole
 * exchange, body included, so a response that stalls after its headers
 * can't hang the caller. keepalive is only used when asked for and the body
 * is at most KEEPALIVE_MAX_BYTES, since a larger keepalive request is
 * rejected.
 */
export async function postJson(
  url: string,
  apiKey: string,
  body: string,
  options: PostOptions = {}
): Promise<PostResult> {
  const outer = options.signal;
  if (outer?.aborted) throw abortError();
  const keepalive = options.keepalive === true && byteLength(body) <= KEEPALIVE_MAX_BYTES;
  const timeoutMs = options.timeoutMs ?? UPLOAD_TIMEOUT_MS;

  const controller =
    (timeoutMs > 0 || outer) && typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = controller && timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
  const onOuterAbort = () => controller?.abort();
  outer?.addEventListener("abort", onOuterAbort, { once: true });

  const send = (withKeepalive: boolean) =>
    fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
      },
      body,
      ...(withKeepalive ? { keepalive: true } : {}),
      ...(controller ? { signal: controller.signal } : {}),
    });

  const sendOnce = async (): Promise<Response> => {
    if (!keepalive) return send(false);
    try {
      return await send(true);
    } catch (error) {
      // The keepalive quota is shared by every in-flight keepalive request,
      // so a small body can still be refused: send it again without.
      if (error instanceof Error && error.name === "AbortError") throw error;
      if (outer?.aborted) throw abortError();
      return send(false);
    }
  };

  try {
    const response = await sendOnce();
    const read = response.json().catch(() => null);
    const data = controller ? await untilAborted(read, controller.signal, response) : await read;
    return { ok: response.ok, status: response.status, statusText: response.statusText, data };
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener("abort", onOuterAbort);
  }
}

/** Rejects with an AbortError when `signal` aborts before `promise` settles */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal, response: Response): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      response.body?.cancel().catch(() => {});
      const error = new Error("The upload timed out while reading the response");
      error.name = "AbortError";
      reject(error);
    };
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}

/**
 * Split items into groups of at most `maxItems` whose summed `sizeOf` stays
 * within `maxBytes`. An item larger than `maxBytes` on its own can't be sent
 * and is returned in `oversized`.
 */
export function splitBySize<T>(
  items: T[],
  maxItems: number,
  maxBytes: number,
  sizeOf: (item: T) => number
): { groups: T[][]; oversized: T[] } {
  const groups: T[][] = [];
  const oversized: T[] = [];
  let current: T[] = [];
  let currentBytes = 0;

  for (const item of items) {
    const size = sizeOf(item);
    if (size > maxBytes) {
      oversized.push(item);
      continue;
    }
    if (current.length > 0 && (current.length >= maxItems || currentBytes + size > maxBytes)) {
      groups.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(item);
    currentBytes += size;
  }
  if (current.length > 0) groups.push(current);

  return { groups, oversized };
}
