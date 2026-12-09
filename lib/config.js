/**
 * Shared defaults and small helpers used by the extension pages and the
 * service worker.
 *
 * NOTE: content.js cannot import ES modules (Manifest V3 content scripts are
 * classic scripts), so it keeps a copy of DEFAULTS and the tag helpers.
 * If you change the defaults or the tag syntax here, update content.js too.
 */

export const DEFAULTS = Object.freeze({
  /** Base URL of the T3 Code web UI. */
  t3Url: "http://127.0.0.1:3773",
  /** When true, tab changes are pushed into the prompt automatically. */
  autoSync: true,
  /** Template for the context tag. Supported placeholders: {title}, {url}. */
  tagTemplate: '[Active Tab: "{title}" ({url})]',
});

/** chrome.storage.local key holding the latest active-tab payload. */
export const ACTIVE_TAB_KEY = "activeTab";

/** T3 Code deployments we always treat as "the app itself", not as context. */
export const T3_KNOWN_ORIGINS = Object.freeze([
  "http://127.0.0.1:3773",
  "http://localhost:3773",
  "https://app.t3.codes",
]);

/**
 * Render the context tag for a tab.
 * Titles are collapsed to one line and truncated so a huge page title cannot
 * flood the prompt.
 */
export function formatTag(template, { title = "", url = "" } = {}) {
  const safeTitle = String(title).replace(/\s+/g, " ").trim().slice(0, 200);
  const safeUrl = String(url).trim();
  return String(template)
    .replaceAll("{title}", safeTitle)
    .replaceAll("{url}", safeUrl);
}

export function escapeRegExp(value) {
  // Braces are escaped too, so the {title}/{url} placeholders can be replaced
  // afterwards with a predictable \{title\} / \{url\} pattern.
  return String(value).replace(/[.*+?^${}()|[\]\\{}]/g, "\\$&");
}

/**
 * Build a RegExp matching the tag at the very start of the prompt, regardless
 * of the concrete title/URL that were inserted earlier.
 */
export function tagRegExp(template) {
  const escaped = escapeRegExp(template)
    .replace(/\\\{title\\\}/g, "[\\s\\S]*?")
    .replace(/\\\{url\\\}/g, "[\\s\\S]*?");
  return new RegExp(`^${escaped}\\s*\\n?`);
}

/**
 * Validate and normalize the T3 Code URL. Throws a user-readable error when
 * the value is not a usable http(s) URL.
 */
export function normalizeT3Url(raw) {
  const value = String(raw ?? "").trim();
  if (!value) throw new Error("Inserisci l'URL del server T3 Code.");
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("URL non valido: usa un indirizzo completo, es. http://127.0.0.1:3773");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Sono ammessi solo URL http:// o https://.");
  }
  parsed.hash = "";
  // Drop a trailing slash so http://host:3773 and http://host:3773/ compare equal.
  return parsed.href.replace(/\/$/, "");
}

/** True when both URLs share the same origin (protocol + host + port). */
export function sameOrigin(a, b) {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/**
 * True when `url` is a T3 Code page (configured server or a known deployment).
 * Those tabs are ignored: they are the agent UI, not browsing context.
 */
export function isT3Url(url, t3Url = DEFAULTS.t3Url) {
  if (!url) return false;
  if (sameOrigin(url, t3Url)) return true;
  return T3_KNOWN_ORIGINS.some((origin) => sameOrigin(url, origin));
}
