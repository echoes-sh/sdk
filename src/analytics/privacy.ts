import type { eventWithTime } from "@rrweb/types";

/**
 * What the SDK keeps of URLs and of the page in a replay.
 */

/**
 * The default `sanitizeUrl`: the origin and path, without the query string or
 * hash (where tokens, emails and search terms usually are).
 */
export function defaultSanitizeUrl(url: string): string {
  try {
    const base = typeof window !== "undefined" ? window.location.href : undefined;
    const parsed = new URL(url, base);
    if (parsed.origin === "null") return `${parsed.protocol}${parsed.pathname}`;
    return parsed.origin + parsed.pathname;
  } catch {
    return "";
  }
}

/**
 * Wraps an app's sanitizer so it can never break tracking or leak the raw URL:
 * if it throws or returns a non-string, the default sanitizer is used.
 */
export function safeSanitizer(sanitize?: (url: string) => string): (url: string) => string {
  if (!sanitize) return defaultSanitizeUrl;
  return (url: string) => {
    try {
      const result = sanitize(url);
      return typeof result === "string" ? result : defaultSanitizeUrl(url);
    } catch {
      return defaultSanitizeUrl(url);
    }
  };
}

/** What `blockMedia` blocks in a replay */
export const MEDIA_BLOCK_SELECTOR = "img, picture, video, canvas, iframe, svg image";

/** Attributes `scrubAttributes` keeps: only those that lay out and draw the page */
const KEPT_ATTRIBUTES = new Set([
  "class", "style", "id", "role", "type", "rel", "media", "width", "height", "dir", "lang",
  "disabled", "checked", "selected", "hidden", "aria-hidden", "aria-expanded", "aria-selected", "data-state",
  "viewBox", "d", "fill", "stroke", "stroke-width", "points", "x", "y", "x1", "y1", "x2", "y2", "cx", "cy", "r",
  "rx", "ry", "transform", "opacity", "xmlns",
]);

/** Kept only when the whole value is one `url(#fragment)`, pointing inside the page */
const FRAGMENT_ONLY_ATTRIBUTES = new Set(["clip-path", "mask"]);
const FRAGMENT_URL = /^url\(\s*(["']?)#[\w-]+\1\s*\)$/;

/**
 * Replaces each CSS `url(...)` with `none`, unless it is one of the site's
 * own files (same origin, or root-relative). A target with a backslash escape
 * is treated as external, since CSS escapes can spell another host.
 */
export function scrubCssUrls(css: string, origin: string): string {
  return css.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi, (whole, double, single, bare) => {
    const target = String(double ?? single ?? bare ?? "").trim();
    const own =
      (target.startsWith("/") && !target.startsWith("//")) || target.startsWith(origin + "/");
    return own && !target.includes("\\") ? whole : "none";
  });
}

type Attributes = Record<string, unknown>;

interface SerializedNode {
  type?: number;
  id?: number;
  tagName?: string;
  attributes?: Attributes;
  childNodes?: SerializedNode[];
  textContent?: unknown;
}

/**
 * Keeps only the attributes that draw the page (in place): layout attributes,
 * a same-origin stylesheet link's href, and clip-path/mask pointing inside the
 * page. CSS in what is kept has its external `url()`s removed.
 */
export function scrubAttributes(attributes: Attributes | undefined, origin: string, tagName?: string): void {
  if (!attributes) return;
  const css = (text: string) => scrubCssUrls(text, origin);
  for (const name of Object.keys(attributes)) {
    const value = attributes[name];
    // rrweb's own: a blocked element's size, an inlined stylesheet's text
    if (name.startsWith("rr_") || name === "_cssText") {
      if (typeof value === "string") attributes[name] = css(value);
      continue;
    }
    if (!KEPT_ATTRIBUTES.has(name)) {
      const ownStylesheet =
        name === "href" &&
        tagName === "link" &&
        attributes.rel === "stylesheet" &&
        typeof value === "string" &&
        value.startsWith(origin + "/");
      const fragment =
        FRAGMENT_ONLY_ATTRIBUTES.has(name) && typeof value === "string" && FRAGMENT_URL.test(value);
      if (!ownStylesheet && !fragment) delete attributes[name];
    } else if (name === "style") {
      if (typeof value === "string") {
        attributes[name] = css(value);
      } else if (value && typeof value === "object") {
        // A style change: { property: value | [value, priority] | false }
        const changes = value as Record<string, unknown>;
        for (const [property, part] of Object.entries(changes)) {
          if (typeof part === "string") changes[property] = css(part);
          else if (Array.isArray(part) && typeof part[0] === "string") part[0] = css(part[0]);
        }
      }
    }
  }
}

export interface ReplayPrivacyOptions {
  /** Applied to the Meta event's href */
  sanitizeUrl: (url: string) => string;
  /** Keep only layout attributes and drop external CSS url()s */
  scrubAttributes: boolean;
  /** Blank the page title's text */
  hideTitle: boolean;
  /**
   * Blank input values: the text of input events and `value` attributes.
   * rrweb's maskAllInputs leaves file, checkbox and radio values as they are.
   */
  maskInputs?: boolean;
  /** The page's origin, for telling the site's own files apart */
  origin: string;
}

const NODE_ELEMENT = 2;
const FORM_FIELDS = new Set(["input", "textarea", "select", "option"]);
const NODE_TEXT = 3;

/**
 * Cleans rrweb events before they are buffered, in place. Keeps track of the
 * <title>'s nodes across a recording so title changes can be blanked too.
 */
export class ReplayPrivacy {
  private titleIds = new Set<number>();
  private titleTextIds = new Set<number>();

  constructor(private options: ReplayPrivacyOptions) {}

  clean(event: eventWithTime): eventWithTime {
    const { options } = this;
    const data = event.data as {
      href?: unknown;
      node?: SerializedNode;
      source?: number;
      adds?: { parentId?: number; node?: SerializedNode; rule?: unknown }[];
      attributes?: { attributes?: Attributes }[];
      texts?: { id?: number; value?: unknown }[];
      set?: { value?: unknown };
      replace?: unknown;
      replaceSync?: unknown;
      styles?: { rules?: { rule?: unknown }[] }[];
    } | null;
    if (!data || typeof data !== "object") return event;
    const css = (text: unknown) =>
      options.scrubAttributes && typeof text === "string" ? scrubCssUrls(text, options.origin) : text;

    // 4: Meta, 2: full snapshot, 3: incremental (by source: 0 mutation,
    // 8 stylesheet rule, 13 style declaration, 15 adopted stylesheet)
    if (event.type === 4 && typeof data.href === "string") {
      data.href = options.sanitizeUrl(data.href);
    }
    if (event.type === 2) {
      this.titleIds.clear();
      this.titleTextIds.clear();
      this.node(data.node, false);
    }
    if (event.type === 3 && data.source === 5 && options.maskInputs) {
      const input = data as { text?: unknown };
      if ("text" in input) input.text = "";
    }
    if (event.type === 3 && data.source === 0) {
      if (options.maskInputs) {
        for (const change of data.attributes ?? []) {
          if (change.attributes && typeof change.attributes.value === "string") change.attributes.value = "";
        }
      }
      for (const add of data.adds ?? []) {
        this.node(add.node, typeof add.parentId === "number" && this.titleIds.has(add.parentId));
      }
      if (options.scrubAttributes) {
        for (const change of data.attributes ?? []) scrubAttributes(change.attributes, options.origin);
      }
      for (const text of data.texts ?? []) {
        if (options.hideTitle && typeof text.id === "number" && this.titleTextIds.has(text.id)) {
          text.value = "";
        } else {
          text.value = css(text.value);
        }
      }
    }
    if (!options.scrubAttributes || event.type !== 3) return event;
    if (data.source === 8) {
      for (const add of data.adds ?? []) add.rule = css(add.rule);
      if ("replace" in data) data.replace = css(data.replace);
      if ("replaceSync" in data) data.replaceSync = css(data.replaceSync);
    }
    if (data.source === 13 && data.set) data.set.value = css(data.set.value);
    if (data.source === 15) {
      for (const sheet of data.styles ?? []) for (const rule of sheet.rules ?? []) rule.rule = css(rule.rule);
    }
    return event;
  }

  private node(node: SerializedNode | undefined, inTitle: boolean): void {
    if (!node || typeof node !== "object") return;
    const { options } = this;
    const isTitle = node.type === NODE_ELEMENT && node.tagName === "title";
    if (isTitle && typeof node.id === "number") this.titleIds.add(node.id);
    if (
      options.maskInputs &&
      node.type === NODE_ELEMENT &&
      node.attributes &&
      typeof node.attributes.value === "string" &&
      FORM_FIELDS.has(String(node.tagName))
    ) {
      node.attributes.value = "";
    }
    if (options.hideTitle && inTitle && node.type === NODE_TEXT) {
      if (typeof node.id === "number") this.titleTextIds.add(node.id);
      node.textContent = "";
    }
    if (options.scrubAttributes) {
      scrubAttributes(node.attributes, options.origin, node.tagName);
      if (typeof node.textContent === "string") {
        node.textContent = scrubCssUrls(node.textContent, options.origin);
      }
    }
    for (const child of node.childNodes ?? []) this.node(child, isTitle);
  }
}

/** A UUID, as Echoes expects session and visitor ids to be */
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
