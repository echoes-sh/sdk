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

export interface PostOptions {
  /** Use keepalive when the body is small enough (for sends that may outlive the page) */
  keepalive?: boolean;
  /** Abort after this many ms; 0 for no timeout */
  timeoutMs?: number;
}

/**
 * POST a JSON body. keepalive is only used when asked for and the body is at
 * most KEEPALIVE_MAX_BYTES, since a larger keepalive request is rejected.
 */
export async function postJson(
  url: string,
  apiKey: string,
  body: string,
  options: PostOptions = {}
): Promise<Response> {
  const keepalive = options.keepalive === true && byteLength(body) <= KEEPALIVE_MAX_BYTES;
  const timeoutMs = options.timeoutMs ?? UPLOAD_TIMEOUT_MS;

  const controller =
    timeoutMs > 0 && typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : undefined;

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

  try {
    if (!keepalive) return await send(false);
    try {
      return await send(true);
    } catch (error) {
      // The keepalive quota is shared by every in-flight keepalive request,
      // so a small body can still be refused: send it again without.
      if (error instanceof Error && error.name === "AbortError") throw error;
      return await send(false);
    }
  } finally {
    clearTimeout(timer);
  }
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
