/**
 * Browse Plus Agent - service worker.
 *
 * Responsibilities:
 *  - open the side panel when the toolbar action is clicked
 *  - watch tab/window changes
 *  - publish the active tab (title, url, tabId) on two channels:
 *      1. chrome.storage.local  -> durable event bus for content scripts
 *      2. chrome.runtime        -> live updates for the side panel UI
 *
 * Content scripts live inside the T3 Code iframe and cannot be addressed with
 * chrome.tabs.sendMessage reliably (the iframe belongs to the side panel), so
 * storage.local is the delivery channel. It also survives service-worker
 * restarts and T3 Code loading after the event happened.
 */

import {
  ACTIVE_TAB_KEY,
  AGENT_CATALOG,
  ALLOWED_FILL_INPUT_TYPES,
  BRIDGE_TOKEN_KEY,
  DEFAULTS,
  SENSITIVE_AUTOCOMPLETE_SOURCE,
  SENSITIVE_FIELD_NAME_SOURCE,
  SENSITIVE_NUMERIC_CODE_SOURCE,
  buildBridgeHeaders,
  isLoopbackUrl,
  isT3Url,
} from "./lib/config.js";
import {
  getActiveArdiaTab,
  matchActiveArdiaTab,
  readArdiaBrowserConfirmation,
} from "./lib/ardia.js";
import {
  APPROVED_FINGERPRINT_REQUIRED_ERROR,
  buildElementFingerprint,
  resolveConfirmedTab,
  verifyElementFingerprint,
} from "./lib/direct-llm.js";
import {
  OVERLAY_AGENTS_KEY,
  PENDING_SCREENSHOT_KEY,
  computeCropRegion,
  formatCaptureVisibleTabError,
  sanitizeScreenshotAttachment,
} from "./lib/screenshot.js";
import { runScreenshotOverlay } from "./lib/screenshot-overlay.js";
import { runTakeoverOverlay } from "./lib/takeover-overlay.js";
import {
  DEFAULT_TAKEOVER_ACTIVITY,
  activityForBackgroundTool,
  sanitizeTakeoverActivity,
} from "./lib/takeover-activity.js";

/** Schemes that are browser internals and never useful as context. */
const INTERNAL_URL = /^(chrome|edge|about|brave|opera|vivaldi|devtools|chrome-extension|moz-extension|view-source):/i;

/** Blank / new-tab placeholders that browser automation creates before navigating. */
const BLANK_TAB_URL = /^(about:blank|(chrome|edge|brave|opera|vivaldi):\/\/(newtab|new-tab-page|startpage)\/?)$/i;

/** Session storage key so active agent-run state survives MV3 service-worker restarts. */
const AGENT_RUN_KEY = "browsePlusAgentRun";
/** Session storage key for tabs currently showing the Browser Plus takeover highlight. */
const TAKEOVER_TABS_KEY = "browsePlusTakeoverTabs";
/** Self-expiry window for the on-page highlight; refreshed by the 20 s run heartbeat. */
const TAKEOVER_OVERLAY_TTL_MS = 45_000;
const UPGRADED_COOKIES_KEY = "upgradedT3Cookies";
const COOKIE_RESTORE_ALARM = "restoreT3CookiesFallback";
const HISTORY_PURGE_ALARM = "purgeExpiredChatHistory";
const LAST_SESSION_KEY = "lastChatSession";
const CHAT_HISTORY_TTL_MS = 24 * 60 * 60 * 1000;
const EMBED_DNR_RULE_ID = 1001;
const EMBED_CONTENT_SCRIPT_ID = "t3-embed-content";
const sessionStorageArea = chrome.storage.session || chrome.storage.local;
const SELF_EXT_PREFIX = chrome.runtime.getURL("");

/** Coalesce bursts of tab events (onUpdated fires several times per load). */
const DEBOUNCE_MS = 150;
/** Poll interval while the Side Panel is open (Ardia does not emit tab-switch events). */
const ACTIVE_TAB_POLL_MS = 1000;
/**
 * Ardia status is refreshed by the CLI at most this often from the active-tab
 * poll; between refreshes the last status is reused so the 1 s poll does not
 * force `ardia tabs --flat --json` on every tick.
 */
const ARDIA_ACTIVE_TAB_REFRESH_MS = 10_000;

let settings = { ...DEFAULTS };
let bridgeToken = "";
let debounceTimer = 0;
let activeTabPollTimer = 0;
let restoringCookies = false;
const ardiaActiveTabState = { attemptedAt: 0, checkedAt: 0, status: null, inflight: null };
const embedPanelPorts = new Set();
const embedContentPorts = new Set();
const agentRunPorts = new Set();
const sidePanelPorts = new Set();
let latestPublishedTab = null;

// ---------------------------------------------------------------------------
// Secrets storage lockdown
// ---------------------------------------------------------------------------

/**
 * chrome.storage.local holds secrets: API keys, the bridge token, the user
 * profile and T3 cookie backups. They must never be readable by content
 * scripts, so the area is pinned to TRUSTED_CONTEXTS.
 *
 * Fail closed: the level is enforced AND verified, and every secrets write
 * below refuses to persist when the lockdown could not be applied.
 *
 * Enforce + verify TRUSTED_CONTEXTS. Never throws; resolves to `{ ok, error }`.
 */
async function checkTrustedStorageAccess() {
  const area = chrome.storage?.local;
  const setAccessLevel = area?.setAccessLevel?.bind(area);
  if (typeof setAccessLevel !== "function") {
    return {
      ok: false,
      error:
        "chrome.storage.local.setAccessLevel is unavailable, so stored secrets cannot be hidden from content scripts.",
    };
  }
  try {
    await setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
  } catch (error) {
    return {
      ok: false,
      error: `chrome.storage.local could not be restricted to trusted contexts: ${error?.message || error}`,
    };
  }
  if (typeof area.getAccessLevel === "function") {
    let level = "";
    try {
      level = await area.getAccessLevel();
    } catch {
      level = "";
    }
    if (typeof level === "string" && level && level !== "TRUSTED_CONTEXTS") {
      return {
        ok: false,
        error: `chrome.storage.local access level is ${level}, not TRUSTED_CONTEXTS.`,
      };
    }
  }
  return { ok: true, error: "" };
}

async function ensureSecretsStorageAccess() {
  const state = await checkTrustedStorageAccess();
  if (!state.ok) {
    console.error("[Browse Plus Agent] Secrets storage is not locked down:", state.error);
  }
  return state;
}

// Verify the lockdown at startup so a failure is reported immediately instead
// of at the first secrets write (or never).
ensureSecretsStorageAccess().catch((error) => {
  console.error("[Browse Plus Agent] Secrets storage check failed:", error);
});

// ---------------------------------------------------------------------------
// Side panel behaviour
// ---------------------------------------------------------------------------

// Clicking the toolbar icon opens the side panel instead of a popup.
chrome.sidePanel
  ?.setPanelBehavior({ openPanelOnActionClick: true })
  .catch((error) => console.warn("[Browse Plus Agent] setPanelBehavior failed:", error));

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

async function loadSettings() {
  try {
    settings = { ...DEFAULTS, ...(await chrome.storage.sync.get(DEFAULTS)) };
    const local = await chrome.storage.local.get(BRIDGE_TOKEN_KEY).catch(() => ({}));
    bridgeToken = String(local?.[BRIDGE_TOKEN_KEY] || "").trim();
  } catch (error) {
    console.warn("[Browse Plus Agent] Could not read settings:", error);
  }
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local") {
    if (Object.prototype.hasOwnProperty.call(changes, BRIDGE_TOKEN_KEY)) {
      bridgeToken = String(changes[BRIDGE_TOKEN_KEY].newValue || "").trim();
    }
    return;
  }
  if (area !== "sync") return;
  const prevT3Url = settings.t3Url;
  const prevMode = settings.mode;
  for (const [key, { newValue }] of Object.entries(changes)) {
    if (key in DEFAULTS) settings[key] = newValue;
  }
  if (changes.mode || changes.t3Url || changes.allowRemoteEmbedCookies) {
    syncEmbedEnvironment({ previousT3Url: prevT3Url, previousMode: prevMode }).catch(() => {});
  }
});

// ---------------------------------------------------------------------------
// Scoped Embedded Web UI support (extension-only DNR, dynamic content script,
// and temporary T3 session cookie upgrade with automatic restore)
// ---------------------------------------------------------------------------

function isEmbedSessionActive() {
  return settings.mode === "embed" && embedPanelPorts.size > 0;
}

/**
 * Install a session-scoped framing rule ONLY while Embedded Web UI mode is active.
 *
 * Tight-scoping invariants (do not loosen any of them):
 *  - `initiatorDomains: [chrome.runtime.id]` — only requests started by this
 *    extension's own pages (the side-panel iframe), never by a web page.
 *  - `urlFilter: "|<t3Url origin>/"` — only the exact configured T3 origin, not
 *    a domain wildcard and not every loopback port.
 *  - `resourceTypes: ["sub_frame"]` — only the embedded frame document; top-level
 *    navigations, scripts, XHR, etc. keep their CSP/XFO headers untouched.
 *  - installed with `updateSessionRules` and removed on every re-sync, so the rule
 *    exists only while embed mode is active and never survives a browser restart.
 *
 * I2 note: Chrome MV3 `declarativeNetRequest.modifyHeaders` can only `set`,
 * `remove`, or `append` a whole header — there is no directive-level rewrite.
 * `frame-ancestors` therefore cannot be stripped surgically, and `set` would
 * overwrite T3's own CSP directives/nonces, so this rule removes the entire
 * `content-security-policy` response header for that one sub_frame request only.
 * The remaining invariants above (extension initiator, exact origin, sub_frame,
 * session-only) are what keep that removal harmless.
 */
async function syncEmbedDnrRules() {
  const dnr = chrome.declarativeNetRequest;
  if (!dnr) return;
  const removeRuleIds = [EMBED_DNR_RULE_ID];
  const addRules = [];

  // Clean up any legacy persistent dynamic rule from earlier versions.
  if (dnr.updateDynamicRules) {
    await dnr.updateDynamicRules({ removeRuleIds }).catch(() => {});
  }

  if (settings.mode === "embed") {
    try {
      const parsed = new URL(settings.t3Url || DEFAULTS.t3Url);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        addRules.push({
          id: EMBED_DNR_RULE_ID,
          priority: 1,
          action: {
            type: "modifyHeaders",
            responseHeaders: [
              { header: "x-frame-options", operation: "remove" },
              // Removes the full CSP header: DNR has no per-directive rewrite, and
              // `set` would clobber T3's other directives (see the I2 note above).
              { header: "content-security-policy", operation: "remove" },
            ],
          },
          condition: {
            // Exact origin (no wildcard) + extension-only initiator + sub_frame only.
            urlFilter: `|${parsed.origin}/`,
            initiatorDomains: [chrome.runtime.id],
            resourceTypes: ["sub_frame"],
          },
        });
      }
    } catch {
      /* invalid t3Url: install no rule */
    }
  }

  const updateFn = dnr.updateSessionRules
    ? dnr.updateSessionRules.bind(dnr)
    : dnr.updateDynamicRules?.bind(dnr);
  if (!updateFn) return;

  try {
    await updateFn({ removeRuleIds, addRules });
  } catch (error) {
    console.warn("[Browse Plus Agent] Could not update session DNR rules:", error);
  }
}

/**
 * Dynamically register content.js ONLY when Embedded Web UI mode is enabled,
 * scoped to the configured T3 origin's scheme + hostname (and further verified
 * inside content.js against exact origin + extension ancestorOrigins).
 */
async function syncEmbedContentScript() {
  if (!chrome.scripting?.registerContentScripts) return;
  try {
    await chrome.scripting.unregisterContentScripts({ ids: [EMBED_CONTENT_SCRIPT_ID] });
  } catch {
    /* not registered yet */
  }

  if (settings.mode !== "embed") return;

  try {
    const parsed = new URL(settings.t3Url || DEFAULTS.t3Url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return;
    const matchPattern = `${parsed.protocol}//${parsed.hostname}/*`;
    await chrome.scripting.registerContentScripts([
      {
        id: EMBED_CONTENT_SCRIPT_ID,
        matches: [matchPattern],
        js: ["content.js"],
        allFrames: true,
        runAt: "document_idle",
        persistAcrossSessions: false,
      },
    ]);
  } catch (error) {
    console.warn("[Browse Plus Agent] Could not register embed content script:", error);
  }
}

async function syncEmbedEnvironment({ previousT3Url, previousMode } = {}) {
  await Promise.all([syncEmbedDnrRules(), syncEmbedContentScript()]);
  const targetUrl = settings.t3Url || DEFAULTS.t3Url;
  if (
    settings.mode !== "embed" ||
    (previousT3Url && previousT3Url !== settings.t3Url) ||
    !isCookieUpgradeAllowed(targetUrl)
  ) {
    await restoreT3Cookies();
  }
  if (
    isEmbedSessionActive() &&
    isCookieUpgradeAllowed(targetUrl) &&
    (previousMode !== "embed" || previousT3Url !== settings.t3Url || settings.allowRemoteEmbedCookies)
  ) {
    await syncT3Cookies(settings.t3Url);
  }
}

/**
 * Chromium treats https:// and loopback origins (127.0.0.1, localhost, ::1)
 * as potentially trustworthy contexts, where SameSite=None; Secure cookies
 * are accepted and sent inside cross-origin extension iframes (including WS).
 */
function isTrustworthyUrl(rawUrl) {
  try {
    const { protocol } = new URL(rawUrl);
    return protocol === "https:" || isLoopbackUrl(rawUrl);
  } catch {
    return false;
  }
}

/**
 * Only upgrade T3 session cookies for loopback origins by default; remote
 * HTTPS origins require the explicit `allowRemoteEmbedCookies` opt-in.
 */
function isCookieUpgradeAllowed(rawUrl) {
  if (!isTrustworthyUrl(rawUrl)) return false;
  if (isLoopbackUrl(rawUrl)) return true;
  return Boolean(settings.allowRemoteEmbedCookies);
}

function scheduleCookieRestoreAlarm(delayMs = 30_000) {
  if (!chrome.alarms?.create) return;
  try {
    chrome.alarms.create(COOKIE_RESTORE_ALARM, { when: Date.now() + delayMs });
  } catch {
    /* ignore */
  }
}

function clearCookieRestoreAlarm() {
  if (!chrome.alarms?.clear) return;
  chrome.alarms.clear(COOKIE_RESTORE_ALARM).catch(() => {});
}

function configuredT3Hostname() {
  try {
    return new URL(settings.t3Url || DEFAULTS.t3Url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function cookieMatchesT3Host(cookie) {
  const cookieHost = String(cookie?.domain || "").replace(/^\./, "").toLowerCase();
  const targetHost = configuredT3Hostname();
  return Boolean(cookieHost && targetHost && cookieHost === targetHost);
}

/** Strictly match only T3 session cookies, never unrelated cookies on the host. */
function isT3AuthCookie(cookie) {
  if (!cookie || !cookie.name) return false;
  return /^t3_session/i.test(cookie.name);
}

function cookieRecordKey(cookie) {
  return `${cookie.storeId || "0"}|${cookie.domain || ""}|${cookie.path || "/"}|${cookie.name}`;
}

function buildCookieUrl(cookie, fallbackOrigin) {
  const path = cookie.path && cookie.path.startsWith("/") ? cookie.path : "/";
  const configuredHost = configuredT3Hostname();
  if (!configuredHost) return "";

  let fallbackParsed = null;
  if (fallbackOrigin) {
    try {
      const parsed = new URL(fallbackOrigin);
      if (parsed.hostname.toLowerCase() === configuredHost) {
        fallbackParsed = parsed;
      }
    } catch {
      /* ignore invalid fallback */
    }
  }

  const cookieHost = String(cookie.domain || "").replace(/^\./, "").toLowerCase();
  const host = cookieHost || fallbackParsed?.hostname.toLowerCase() || "";
  if (!host || host !== configuredHost) return "";

  const protocol =
    fallbackParsed?.protocol === "https:" || fallbackParsed?.protocol === "http:"
      ? fallbackParsed.protocol
      : cookie.secure || host === "app.t3.codes"
        ? "https:"
        : "http:";
  const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  try {
    const parsed = new URL(`${protocol}//${formattedHost}${path}`);
    if (parsed.hostname.toLowerCase() !== configuredHost) return "";
    return parsed.href;
  } catch {
    return "";
  }
}

async function getSavedCookieOriginals() {
  try {
    const stored = await chrome.storage.local.get(UPGRADED_COOKIES_KEY);
    return stored?.[UPGRADED_COOKIES_KEY] || {};
  } catch {
    return {};
  }
}

async function setSavedCookieOriginals(map) {
  const empty = !map || Object.keys(map).length === 0;
  if (!empty) {
    const access = await ensureSecretsStorageAccess();
    if (!access.ok) {
      console.warn("[Browse Plus Agent] Refusing to persist the cookie backup:", access.error);
      return false;
    }
  }
  try {
    if (empty) {
      await chrome.storage.local.remove(UPGRADED_COOKIES_KEY);
    } else {
      await chrome.storage.local.set({ [UPGRADED_COOKIES_KEY]: map });
    }
    return true;
  } catch (error) {
    console.warn("[Browse Plus Agent] Could not persist the cookie backup:", error);
    return false;
  }
}

async function upgradeCookieForIframe(cookie, fallbackOrigin) {
  if (!chrome.cookies) return false;
  if (!isEmbedSessionActive()) return false;
  if (!cookieMatchesT3Host(cookie) || !isT3AuthCookie(cookie)) return false;
  if (cookie.sameSite === "no_restriction" && cookie.secure) return false;

  const targetUrl = buildCookieUrl(cookie, fallbackOrigin);
  if (!targetUrl || !isCookieUpgradeAllowed(targetUrl)) return false;
  try {
    if (new URL(targetUrl).hostname.toLowerCase() !== configuredT3Hostname()) return false;
  } catch {
    return false;
  }

  const originals = await getSavedCookieOriginals();
  const key = cookieRecordKey(cookie);
  if (!originals[key]) {
    originals[key] = {
      url: targetUrl,
      name: cookie.name,
      domain: cookie.domain,
      hostOnly: Boolean(cookie.hostOnly),
      path: cookie.path || "/",
      secure: Boolean(cookie.secure),
      httpOnly: Boolean(cookie.httpOnly),
      sameSite: cookie.sameSite || "lax",
      session: Boolean(cookie.session),
      expirationDate: typeof cookie.expirationDate === "number" ? cookie.expirationDate : null,
      storeId: cookie.storeId,
    };
    // Never upgrade a cookie we could not back up: the restore path needs it.
    const saved = await setSavedCookieOriginals(originals);
    if (!saved) {
      console.warn("[Browse Plus Agent] Cookie upgrade aborted: the original could not be stored.");
      return false;
    }
  }

  const details = {
    url: targetUrl,
    name: cookie.name,
    value: cookie.value,
    path: cookie.path || "/",
    secure: true,
    httpOnly: Boolean(cookie.httpOnly),
    sameSite: "no_restriction",
    storeId: cookie.storeId,
  };
  // Preserve host-only cookies: passing `domain` converts them into domain cookies.
  if (!cookie.hostOnly) details.domain = cookie.domain;
  if (!cookie.session && typeof cookie.expirationDate === "number") {
    details.expirationDate = cookie.expirationDate;
  }

  try {
    await chrome.cookies.set(details);
    scheduleCookieRestoreAlarm(60_000);
    return true;
  } catch (error) {
    console.warn("[Browse Plus Agent] Could not upgrade cookie:", cookie.name, error);
    return false;
  }
}

async function restoreT3Cookies() {
  if (!chrome.cookies) return { ok: false, restored: 0 };
  const originals = await getSavedCookieOriginals();
  const entries = Object.entries(originals);
  if (entries.length === 0) {
    clearCookieRestoreAlarm();
    return { ok: true, restored: 0 };
  }

  restoringCookies = true;
  let restored = 0;
  try {
    for (const [, rec] of entries) {
      let current = null;
      try {
        current = await chrome.cookies.get({ url: rec.url, name: rec.name, storeId: rec.storeId });
      } catch {
        continue;
      }
      if (!current) continue;

      const restoreSameSite = rec.sameSite || "lax";
      const restoreSecure = restoreSameSite === "no_restriction" ? true : Boolean(rec.secure);
      const details = {
        url: rec.url,
        name: current.name,
        value: current.value,
        path: current.path || rec.path || "/",
        secure: restoreSecure,
        httpOnly: Boolean(current.httpOnly),
        sameSite: restoreSameSite,
        storeId: current.storeId || rec.storeId,
      };
      if (!current.hostOnly) details.domain = current.domain;
      if (!current.session && typeof current.expirationDate === "number") {
        details.expirationDate = current.expirationDate;
      }

      try {
        await chrome.cookies.set(details);
        restored += 1;
      } catch (error) {
        console.warn("[Browse Plus Agent] Could not restore cookie:", rec.name, error);
      }
    }
    await setSavedCookieOriginals({});
    clearCookieRestoreAlarm();
  } finally {
    restoringCookies = false;
  }

  return { ok: true, restored };
}

async function syncT3Cookies(explicitUrl) {
  if (!chrome.cookies) return { ok: false, upgraded: 0 };
  if (!isEmbedSessionActive()) return { ok: true, upgraded: 0 };

  const configuredHost = configuredT3Hostname();
  const targetUrl = explicitUrl || settings.t3Url;
  if (!configuredHost || !targetUrl || !isCookieUpgradeAllowed(targetUrl)) return { ok: true, upgraded: 0 };
  try {
    if (new URL(targetUrl).hostname.toLowerCase() !== configuredHost) {
      return { ok: true, upgraded: 0 };
    }
  } catch {
    return { ok: true, upgraded: 0 };
  }

  let upgraded = 0;
  let cookies = [];
  try {
    cookies = await chrome.cookies.getAll({ url: targetUrl });
  } catch {
    return { ok: false, upgraded: 0 };
  }

  for (const cookie of cookies) {
    if (!cookieMatchesT3Host(cookie) || !isT3AuthCookie(cookie)) continue;
    if (await upgradeCookieForIframe(cookie, targetUrl)) upgraded += 1;
  }

  return { ok: true, upgraded };
}

chrome.cookies?.onChanged.addListener(({ removed, cookie }) => {
  if (removed || restoringCookies) return;
  if (!isEmbedSessionActive()) return;
  if (!cookieMatchesT3Host(cookie) || !isT3AuthCookie(cookie)) return;
  if (cookie.sameSite === "no_restriction" && cookie.secure) return;

  let fallbackOrigin = "";
  try {
    fallbackOrigin = new URL(settings.t3Url || DEFAULTS.t3Url).origin;
  } catch {
    return;
  }
  upgradeCookieForIframe(cookie, fallbackOrigin).catch(() => {});
});

function configuredT3Origin() {
  try {
    return new URL(settings.t3Url || DEFAULTS.t3Url).origin;
  } catch {
    return "";
  }
}

function extensionOrigin() {
  // `new URL()` cannot derive an origin for the chrome-extension: scheme (it is
  // a non-special scheme per the URL spec), so derive it from runtime.getURL("").
  return String(SELF_EXT_PREFIX || "").replace(/\/+$/, "");
}

function isTrustedExtensionPage(sender) {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  if (typeof sender.url !== "string" || !sender.url.startsWith(SELF_EXT_PREFIX)) return false;
  if (sender.tab && !(typeof sender.tab.url === "string" && sender.tab.url.startsWith(SELF_EXT_PREFIX))) {
    return false;
  }
  const extOrigin = extensionOrigin();
  let senderOrigin = sender.origin;
  if (!senderOrigin) {
    if (sender.url.startsWith(SELF_EXT_PREFIX)) {
      senderOrigin = extOrigin;
    } else {
      try {
        senderOrigin = new URL(sender.url).origin;
      } catch {
        senderOrigin = "";
      }
    }
  }
  return senderOrigin === extOrigin;
}

function isTrustedEmbedContentSender(sender) {
  if (sender?.id !== chrome.runtime.id) return false;
  if (settings.mode !== "embed") return false;
  const targetOrigin = configuredT3Origin();
  if (!targetOrigin) return false;
  const senderOrigin =
    sender?.origin ||
    (() => {
      try {
        return sender?.url ? new URL(sender.url).origin : "";
      } catch {
        return "";
      }
    })();
  return senderOrigin === targetOrigin;
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === "embed-content") {
    if (!isTrustedEmbedContentSender(port.sender)) {
      port.disconnect();
      return;
    }
    embedContentPorts.add(port);
    port.onDisconnect.addListener(() => {
      embedContentPorts.delete(port);
    });
    return;
  }

  if (port.name === "agent-run") {
    if (!isTrustedExtensionPage(port.sender)) {
      port.disconnect();
      return;
    }
    agentRunPorts.add(port);
    setAgentRunState(true).catch(() => {});
    port.onDisconnect.addListener(() => {
      agentRunPorts.delete(port);
      if (agentRunPorts.size === 0) {
        setAgentRunState(false).catch(() => {});
      }
    });
    return;
  }

  if (port.name === "side-panel") {
    if (!isTrustedExtensionPage(port.sender)) {
      port.disconnect();
      return;
    }
    sidePanelPorts.add(port);
    startActiveTabPolling();
    schedule("panel-connected");
    port.onDisconnect.addListener(() => {
      sidePanelPorts.delete(port);
      if (sidePanelPorts.size === 0) stopActiveTabPolling();
    });
    return;
  }

  if (port.name !== "embed-panel") return;
  if (!isTrustedExtensionPage(port.sender)) {
    port.disconnect();
    return;
  }
  embedPanelPorts.add(port);
  loadSettings()
    .then(async () => {
      if (settings.mode === "embed") {
        await syncEmbedDnrRules();
        await syncEmbedContentScript();
        await syncT3Cookies(settings.t3Url);
      }
    })
    .catch(() => {});

  port.onDisconnect.addListener(() => {
    embedPanelPorts.delete(port);
    if (embedPanelPorts.size === 0) {
      scheduleCookieRestoreAlarm(5_000);
      restoreT3Cookies().catch(() => {});
    }
  });
});

async function purgeExpiredChatHistory() {
  try {
    const stored = await chrome.storage.local.get(LAST_SESSION_KEY);
    const session = stored?.[LAST_SESSION_KEY];
    if (!session) return;
    const expired =
      !settings.persistChatHistory ||
      !session.updatedAt ||
      Date.now() - Number(session.updatedAt) > CHAT_HISTORY_TTL_MS;
    if (expired) {
      await chrome.storage.local.remove(LAST_SESSION_KEY);
    }
  } catch {
    /* ignore */
  }
}

function ensureHistoryPurgeAlarm() {
  if (!chrome.alarms?.create) return;
  try {
    chrome.alarms.create(HISTORY_PURGE_ALARM, { periodInMinutes: 60 });
  } catch {
    /* ignore */
  }
}

chrome.alarms?.onAlarm.addListener((alarm) => {
  if (alarm?.name === HISTORY_PURGE_ALARM) {
    loadSettings()
      .then(() => purgeExpiredChatHistory())
      .catch(() => {});
    return;
  }
  if (alarm?.name !== COOKIE_RESTORE_ALARM) return;
  loadSettings()
    .then(async () => {
      if (!isEmbedSessionActive()) {
        await restoreT3Cookies();
      } else {
        // Keep a safety-net check scheduled in case the worker crashes while active.
        scheduleCookieRestoreAlarm(60_000);
      }
    })
    .catch(() => {});
});

// ---------------------------------------------------------------------------
// Publishing the active tab
// ---------------------------------------------------------------------------

/** Decide whether a tab is valid browsing context. */
function isInjectable(tab) {
  if (!tab || !tab.url) return false;
  if (INTERNAL_URL.test(tab.url)) return false;
  if (isT3Url(tab.url, settings.t3Url)) return false;
  return true;
}

/**
 * Ardia exposes every tab as its own Chromium window and never focuses them,
 * so `lastFocusedWindow` stays pinned to one stale tab. Detect that tab model
 * (or the persisted inside-Ardia proof) before asking the bridge which Ardia
 * tab is actually active.
 */
async function looksLikeArdiaTabModel() {
  try {
    const focused = await chrome.windows.getLastFocused().catch(() => null);
    if (focused?.focused === true) return false;
    const activeTabs = await chrome.tabs.query({ active: true }).catch(() => []);
    if (!Array.isArray(activeTabs) || activeTabs.length < 2) return false;
    const windows = await chrome.windows.getAll().catch(() => []);
    return Array.isArray(windows) && windows.length >= 2 && windows.every((w) => w && w.focused === false);
  } catch {
    return false;
  }
}

async function resolveArdiaActiveTab() {
  const confirmed = await readArdiaBrowserConfirmation({ storageLocal: chrome.storage.local }).catch(() => false);
  if (!confirmed && !(await looksLikeArdiaTabModel())) return null;

  const bridgeUrl = (settings.bridgeUrl || DEFAULTS.bridgeUrl).replace(/\/$/, "");
  const now = Date.now();
  const statusFresh =
    Boolean(ardiaActiveTabState.status) &&
    ardiaActiveTabState.checkedAt > 0 &&
    now - ardiaActiveTabState.checkedAt < ARDIA_ACTIVE_TAB_REFRESH_MS;
  const canAttempt =
    !statusFresh &&
    (ardiaActiveTabState.attemptedAt === 0 ||
      now - ardiaActiveTabState.attemptedAt >= ARDIA_ACTIVE_TAB_REFRESH_MS);
  if (canAttempt) {
    ardiaActiveTabState.attemptedAt = now;
    if (!ardiaActiveTabState.inflight) {
      const run = (async () => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 1500);
        try {
          const statusPath = "/api/ardia/status?refresh=1";
          const res = await fetch(`${bridgeUrl}${statusPath}`, {
            cache: "no-store",
            headers: buildBridgeHeaders(bridgeUrl, bridgeToken),
            signal: controller.signal,
          });
          if (!res.ok) return null;
          const body = await res.json();
          return body?.ardia || null;
        } catch {
          return null;
        } finally {
          clearTimeout(timer);
        }
      })();
      let tracked;
      tracked = run
        .then((status) => {
          if (status) {
            ardiaActiveTabState.status = status;
            ardiaActiveTabState.checkedAt = Date.now();
          } else {
            ardiaActiveTabState.status = null;
            ardiaActiveTabState.checkedAt = 0;
          }
          return status;
        })
        .finally(() => {
          if (ardiaActiveTabState.inflight === tracked) ardiaActiveTabState.inflight = null;
        });
      ardiaActiveTabState.inflight = tracked;
    }
  }
  if (ardiaActiveTabState.inflight) await ardiaActiveTabState.inflight;

  const statusStillFresh =
    Boolean(ardiaActiveTabState.status) &&
    ardiaActiveTabState.checkedAt > 0 &&
    Date.now() - ardiaActiveTabState.checkedAt < ARDIA_ACTIVE_TAB_REFRESH_MS;
  const active = statusStillFresh ? getActiveArdiaTab(ardiaActiveTabState.status) : null;
  if (!active) return null;
  const tabs = await chrome.tabs.query({});
  return matchActiveArdiaTab(active, tabs);
}

async function resolveActiveTab() {
  const ardiaTab = await resolveArdiaActiveTab();
  if (ardiaTab) return ardiaTab;
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab || null;
}

function samePublishedTab(a, b) {
  return Boolean(
    a &&
      b &&
      a.tabId === b.tabId &&
      (a.url || "") === (b.url || "") &&
      (a.title || "") === (b.title || ""),
  );
}

function startActiveTabPolling() {
  if (activeTabPollTimer) return;
  activeTabPollTimer = setInterval(() => {
    publishActiveTab("poll").catch(() => {});
  }, ACTIVE_TAB_POLL_MS);
}

function stopActiveTabPolling() {
  if (!activeTabPollTimer) return;
  clearInterval(activeTabPollTimer);
  activeTabPollTimer = 0;
}

/**
 * Read the active tab and publish it.
 * @param {string} reason  "tab-activated" | "tab-updated" | "window-focused" | "poll" | "manual" | ...
 * @param {boolean} force  ignore the autoSync setting (manual button)
 */
async function publishActiveTab(reason, force = false) {
  if (!force && !settings.autoSync) return { ok: false, error: "Auto-sync is paused." };

  const tab = await resolveActiveTab();
  if (!isInjectable(tab)) {
    return { ok: false, error: "The active tab cannot be used as context." };
  }

  const payload = {
    tabId: tab.id,
    title: tab.title || "",
    url: tab.url || "",
    stamp: Date.now(),
    reason,
    force: Boolean(force),
  };
  if (!force && samePublishedTab(latestPublishedTab, payload)) {
    return { ok: true, tab: latestPublishedTab, unchanged: true };
  }

  // Channel 1: trusted local cache for extension pages (side panel).
  latestPublishedTab = payload;
  await chrome.storage.local.set({ [ACTIVE_TAB_KEY]: payload });

  // Channel 2: best-effort live notification for the side panel.
  chrome.runtime.sendMessage({ type: "ACTIVE_TAB_CHANGED", tab: payload }).catch(() => {
    /* No listener (panel closed) is perfectly normal. */
  });

  // Channel 3: direct delivery to the embed content script (since storage.local is trusted-only).
  for (const port of embedContentPorts) {
    try {
      port.postMessage({ type: "INJECT_ACTIVE_TAB", tab: payload, force: Boolean(force) });
    } catch {
      embedContentPorts.delete(port);
    }
  }
  if (settings.mode === "embed") {
    const t3Origin = configuredT3Origin();
    if (t3Origin) {
      chrome.tabs
        .query({ url: `${t3Origin}/*` })
        .then((tabs) => {
          for (const t of tabs) {
            if (typeof t.id === "number") {
              chrome.tabs
                .sendMessage(t.id, { type: "INJECT_ACTIVE_TAB", tab: payload, force: Boolean(force) })
                .catch(() => {});
            }
          }
        })
        .catch(() => {});
    }
  }

  return { ok: true, tab: payload };
}

function schedule(reason) {
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => publishActiveTab(reason), DEBOUNCE_MS);
}

// ---------------------------------------------------------------------------
// Chrome event listeners
// ---------------------------------------------------------------------------

chrome.tabs.onActivated.addListener(() => schedule("tab-activated"));

let agentRunState = { active: false, until: 0 };
let agentRunLoaded = false;
/** Background tab IDs created during an active agent run (tabId -> createdAt). */
const pendingAgentTabs = new Map();

// Browser Plus takeover highlight (glowing frame + "Browser plus <activity>" chip).
const takeoverTabIds = new Set();
let takeoverTabsLoaded = false;
let takeoverGeneration = 0;
let takeoverActivity = DEFAULT_TAKEOVER_ACTIVITY;

function takeoverOverlayArgs(action) {
  if (action === "hide") return { action: "hide" };
  return {
    action: "show",
    brand: "Browser plus",
    activity: takeoverActivity || DEFAULT_TAKEOVER_ACTIVITY,
    iconUrl: chrome.runtime.getURL("icons/icon48.png"),
    ttlMs: TAKEOVER_OVERLAY_TTL_MS,
  };
}

async function loadTakeoverTabs() {
  if (takeoverTabsLoaded) return;
  takeoverTabsLoaded = true;
  try {
    const stored = await sessionStorageArea.get(TAKEOVER_TABS_KEY);
    const ids = stored?.[TAKEOVER_TABS_KEY];
    if (Array.isArray(ids)) {
      for (const id of ids) {
        if (Number.isInteger(id) && id > 0) takeoverTabIds.add(id);
      }
    }
  } catch {
    /* ignore */
  }
}

async function persistTakeoverTabs() {
  await sessionStorageArea
    .set({ [TAKEOVER_TABS_KEY]: Array.from(takeoverTabIds) })
    .catch(() => {});
}

async function executeTakeoverOverlay(tabId, action) {
  if (typeof tabId !== "number" || tabId <= 0) return false;
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: runTakeoverOverlay,
      args: [takeoverOverlayArgs(action)],
    });
    return true;
  } catch {
    // No host permission yet, restricted page, or tab already gone: best effort.
    return false;
  }
}

async function showTakeoverOverlay(tab) {
  await loadTakeoverTabs();
  if (!tab || typeof tab.id !== "number" || !isInjectable(tab)) return false;
  if (!(await isAgentRunActive())) return false;

  const generation = takeoverGeneration;
  const wasTracked = takeoverTabIds.has(tab.id);
  takeoverTabIds.add(tab.id);
  if (!wasTracked) await persistTakeoverTabs();

  const ok = await executeTakeoverOverlay(tab.id, "show");
  if (generation !== takeoverGeneration || !(await isAgentRunActive())) {
    takeoverTabIds.delete(tab.id);
    await persistTakeoverTabs();
    await executeTakeoverOverlay(tab.id, "hide");
    return false;
  }
  return ok;
}

async function hideTakeoverOverlay(tabId) {
  await loadTakeoverTabs();
  const had = takeoverTabIds.delete(tabId);
  if (had) await persistTakeoverTabs();
  await executeTakeoverOverlay(tabId, "hide");
}

async function clearTakeoverOverlays() {
  await loadTakeoverTabs();
  takeoverGeneration += 1;
  const ids = Array.from(takeoverTabIds);
  takeoverTabIds.clear();
  await persistTakeoverTabs();
  await Promise.all(ids.map((id) => executeTakeoverOverlay(id, "hide")));
}

async function refreshTakeoverOverlays() {
  await loadTakeoverTabs();
  if (takeoverTabIds.size === 0) return;
  if (!(await isAgentRunActive())) {
    await clearTakeoverOverlays();
    return;
  }
  const ids = Array.from(takeoverTabIds);
  for (const id of ids) {
    const tab = await chrome.tabs.get(id).catch(() => null);
    if (!tab) {
      takeoverTabIds.delete(id);
      continue;
    }
    if (isInjectable(tab)) {
      await executeTakeoverOverlay(id, "show");
    }
  }
  await persistTakeoverTabs();
}

async function refreshTakeoverOverlayForTab(tab) {
  await loadTakeoverTabs();
  if (!tab || typeof tab.id !== "number" || !takeoverTabIds.has(tab.id)) return;
  if (!isInjectable(tab)) {
    await executeTakeoverOverlay(tab.id, "hide");
    return;
  }
  if (!(await isAgentRunActive())) {
    await hideTakeoverOverlay(tab.id);
    return;
  }
  await executeTakeoverOverlay(tab.id, "show");
}

async function setTakeoverActivity(rawActivity) {
  const next = sanitizeTakeoverActivity(rawActivity) || DEFAULT_TAKEOVER_ACTIVITY;
  if (next === takeoverActivity) return;
  takeoverActivity = next;
  await refreshTakeoverOverlays();
}

async function setAgentRunState(active) {
  if (!agentRunLoaded) {
    try {
      const stored = await sessionStorageArea.get(AGENT_RUN_KEY);
      if (stored?.[AGENT_RUN_KEY]) agentRunState = stored[AGENT_RUN_KEY];
    } catch {
      /* ignore */
    }
    agentRunLoaded = true;
  }
  const now = Date.now();
  const wasActive = Boolean(agentRunState.active) && now <= (agentRunState.until || 0);
  agentRunState = {
    active: Boolean(active),
    until: active ? now + 35_000 : 0,
  };
  agentRunLoaded = true;
  if (!active) {
    pendingAgentTabs.clear();
    takeoverActivity = DEFAULT_TAKEOVER_ACTIVITY;
    clearTakeoverOverlays().catch(() => {});
  } else {
    if (!wasActive) takeoverActivity = DEFAULT_TAKEOVER_ACTIVITY;
    refreshTakeoverOverlays().catch(() => {});
  }
  await sessionStorageArea.set({ [AGENT_RUN_KEY]: agentRunState }).catch(() => {});
}

async function isAgentRunActive() {
  if (agentRunPorts.size > 0) return true;
  if (!agentRunLoaded) {
    try {
      const stored = await sessionStorageArea.get(AGENT_RUN_KEY);
      if (stored?.[AGENT_RUN_KEY]) {
        agentRunState = stored[AGENT_RUN_KEY];
      }
    } catch {
      /* ignore */
    }
    agentRunLoaded = true;
  }
  return Boolean(agentRunState.active) && Date.now() <= (agentRunState.until || 0);
}

function shouldIgnoreAgentTabUrl(targetUrl) {
  if (!targetUrl) return false;
  if (targetUrl.startsWith(SELF_EXT_PREFIX)) return true;
  if (BLANK_TAB_URL.test(targetUrl)) return false;
  if (INTERNAL_URL.test(targetUrl)) return true;
  if (isT3Url(targetUrl, settings.t3Url)) return true;
  return false;
}

async function focusNewAgentTab(tab, { retry = true } = {}) {
  if (!tab || typeof tab.id !== "number") return;
  try {
    await chrome.tabs.update(tab.id, { active: true });
    if (typeof tab.windowId === "number") {
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    }
  } catch {
    /* tab may still be initializing or closed */
  }
  const initialUrl = tab.pendingUrl || tab.url || "";
  if (!shouldIgnoreAgentTabUrl(initialUrl)) {
    showTakeoverOverlay(tab).catch(() => {});
  }
  if (retry) {
    // Some extensions (e.g. Browse MCP) attach debugger / group / navigate right after
    // tabs.create(), which can race with or revert an immediate activation.
    for (const delayMs of [250, 800]) {
      setTimeout(async () => {
        try {
          const current = await chrome.tabs.get(tab.id);
          if (!current || current.active) return;
          const url = current.pendingUrl || current.url || "";
          if (shouldIgnoreAgentTabUrl(url)) return;
          await chrome.tabs.update(current.id, { active: true });
          if (typeof current.windowId === "number") {
            await chrome.windows.update(current.windowId, { focused: true }).catch(() => {});
          }
          showTakeoverOverlay(current).catch(() => {});
        } catch {
          /* tab closed */
        }
      }, delayMs);
    }
  }
}

// When an agent opens a new background tab during an active prompt run
// (e.g. Browse MCP opening an about:blank or web tab while Browse is OFF),
// bring focus straight to that newly created tab.
chrome.tabs.onCreated.addListener(async (tab) => {
  if (!(await isAgentRunActive())) return;
  if (typeof tab?.id !== "number") return;

  const targetUrl = tab.pendingUrl || tab.url || "";
  if (targetUrl.startsWith(SELF_EXT_PREFIX) || isT3Url(targetUrl, settings.t3Url)) return;

  // Track every tab created during an active run (even if its initial URL is an extension
  // placeholder page) so onUpdated can still focus it once it navigates to a web URL.
  pendingAgentTabs.set(tab.id, Date.now());

  if (!shouldIgnoreAgentTabUrl(targetUrl)) {
    await focusNewAgentTab(tab);
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  const trackedAt = pendingAgentTabs.get(tabId);
  if (trackedAt) {
    const expired = Date.now() - trackedAt > 20_000;
    const targetUrl = changeInfo.url || tab.pendingUrl || tab.url || "";
    if (expired) {
      pendingAgentTabs.delete(tabId);
    } else if (!tab.active && targetUrl && !BLANK_TAB_URL.test(targetUrl) && !shouldIgnoreAgentTabUrl(targetUrl)) {
      isAgentRunActive().then((active) => {
        if (active) focusNewAgentTab(tab);
      });
    } else if (tab.active && targetUrl && !BLANK_TAB_URL.test(targetUrl)) {
      pendingAgentTabs.delete(tabId);
      showTakeoverOverlay(tab).catch(() => {});
    }
  }

  // Re-apply the takeover highlight after navigation / reload while the run is active.
  if (changeInfo.url || changeInfo.status === "complete") {
    refreshTakeoverOverlayForTab(tab).catch(() => {});
  }

  if (!tab.active) return;
  if (changeInfo.url || changeInfo.title || changeInfo.status === "complete") {
    schedule("tab-updated");
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  pendingAgentTabs.delete(tabId);
  hideTakeoverOverlay(tabId).catch(() => {});
});

chrome.windows.onFocusChanged.addListener((windowId) => {
  // WINDOW_ID_NONE means Chrome lost focus to another application.
  if (windowId === chrome.windows.WINDOW_ID_NONE) return;
  schedule("window-focused");
});

chrome.runtime.onInstalled.addListener((details) => {
  loadSettings().then(async () => {
    await syncEmbedDnrRules();
    await syncEmbedContentScript();
    if (!isEmbedSessionActive()) await restoreT3Cookies();
    schedule("installed");
  });
  if (details?.reason === "install") {
    chrome.tabs.create({ url: chrome.runtime.getURL("options.html?onboarding=1") }).catch(() => {});
  }
});

chrome.runtime.onStartup.addListener(() => {
  loadSettings().then(async () => {
    await syncEmbedDnrRules();
    await syncEmbedContentScript();
    if (!isEmbedSessionActive()) await restoreT3Cookies();
    schedule("startup");
  });
});

/**
 * Messages from the extension's own pages (side panel / options):
 *  - PUBLISH_ACTIVE_TAB: manual "Insert tab now" (bypasses autoSync)
 *  - GET_ACTIVE_TAB:    snapshot for UI/debugging
 *  - SYNC_T3_COOKIES:   temporarily adjust T3 session cookies while embed iframe is open
 *  - RESTORE_T3_COOKIES: restore original cookie attributes when leaving embed mode
 */
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Allow the embed content script to read ONLY the active tab context (no privileged actions).
  if (message?.type === "GET_ACTIVE_TAB" && isTrustedEmbedContentSender(sender)) {
    (async () => {
      const tab = await resolveActiveTab();
      if (isInjectable(tab)) {
        const current = {
          tabId: tab.id,
          title: tab.title || "",
          url: tab.url || "",
          stamp: Date.now(),
          reason: "init",
          force: false,
        };
        sendResponse({ tab: current, injectable: true });
        return;
      }
      if (latestPublishedTab) {
        sendResponse({ tab: latestPublishedTab, injectable: true });
        return;
      }
      const stored = await chrome.storage.local.get(ACTIVE_TAB_KEY).catch(() => ({}));
      const fallback = stored?.[ACTIVE_TAB_KEY] || null;
      sendResponse({ tab: fallback, injectable: Boolean(fallback?.url) });
    })().catch((error) => sendResponse({ tab: null, injectable: false, error: String(error) }));
    return true;
  }

  // Only accept privileged runtime messages from this extension's own pages (never content scripts).
  if (!isTrustedExtensionPage(sender)) {
    return false;
  }

  if (message?.type === "SYNC_T3_COOKIES") {
    syncT3Cookies(message.url)
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }

  if (message?.type === "RESTORE_T3_COOKIES") {
    restoreT3Cookies()
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }

  if (message?.type === "PUBLISH_ACTIVE_TAB") {
    publishActiveTab(message.reason || "manual", true)
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: String(error) }));
    return true; // keep the channel open for the async response
  }

  if (message?.type === "GET_ACTIVE_TAB") {
    resolveActiveTab()
      .then((tab) => {
        sendResponse({
          tab: tab ? { tabId: tab.id, title: tab.title || "", url: tab.url || "" } : null,
          injectable: isInjectable(tab),
        });
      })
      .catch((error) => sendResponse({ tab: null, injectable: false, error: String(error) }));
    return true;
  }

  if (message?.type === "EXTRACT_TAB_CONTEXT") {
    extractTabContext(message.tabId, { compact: Boolean(message.compact) })
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }

  if (message?.type === "AGENT_RUN_STATE") {
    setAgentRunState(Boolean(message.active))
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }

  if (message?.type === "AGENT_ACTIVITY") {
    setTakeoverActivity(message.activity)
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }

  if (message?.type === "EXECUTE_BROWSER_TOOL") {
    executeBrowserTool(message.tool, message.args || {}, message.tabId, message.confirmation || null)
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }

  if (message?.type === "DESCRIBE_ELEMENT") {
    describeElement(message.tool, message.args || {}, message.tabId)
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }

  if (message?.type === "FOCUS_TAB") {
    focusTab(message.tabId, message.url)
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }

  if (message?.type === "CAPTURE_TAB_SCREENSHOT") {
    captureTabScreenshot({
      mode: message.mode || "region",
      tabId: message.tabId,
      agents: message.agents,
      activeAgentId: message.activeAgentId,
      theme: message.theme,
      deliverToSidePanel: Boolean(message.deliverToSidePanel),
    })
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }

  return false;
});

chrome.commands?.onCommand?.addListener((command, tab) => {
  if (command === "capture-screenshot") {
    if (typeof tab?.windowId === "number") {
      // Call synchronously before any await to preserve the user gesture for sidePanel.open().
      chrome.sidePanel?.open?.({ windowId: tab.windowId }).catch(() => {});
    }
    captureTabScreenshot({
      mode: "region",
      tabId: tab?.id,
      deliverToSidePanel: true,
    }).catch((error) => {
      console.warn("[Browse Plus Agent] Screenshot shortcut failed:", error);
    });
    return;
  }

  if (command === "focus-sidebar") {
    if (typeof tab?.windowId === "number") {
      // Synchronous call keeps the command's user gesture for sidePanel.open().
      chrome.sidePanel?.open?.({ windowId: tab.windowId }).catch(() => {});
    }
    // The panel may still be loading; leave a flag it consumes on init, and
    // also message an already-open panel for an immediate focus.
    chrome.storage.session?.set({ focusComposerPending: Date.now() })?.catch(() => {});
    chrome.runtime.sendMessage({ type: "FOCUS_COMPOSER" }).catch(() => {});
  }
});

// ---------------------------------------------------------------------------
// Live page snapshot extractor (runs in active tab on send)
// ---------------------------------------------------------------------------

async function extractTabContext(requestedTabId, { compact = false, strict = false } = {}) {
  let tab = null;
  if (typeof requestedTabId === "number") {
    tab = await chrome.tabs.get(requestedTabId).catch(() => null);
  }
  if (!tab) {
    // H1: a confirmed read may not silently slide to whichever tab is active now.
    if (strict) {
      return {
        ok: false,
        error:
          "Action refused: the tab this action was approved for is no longer open. Nothing was read.",
      };
    }
    [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  }
  if (!isInjectable(tab)) {
    return {
      ok: false,
      error: strict
        ? "The tab this action was approved for cannot be inspected."
        : "Active tab cannot be inspected.",
    };
  }

  const maxText = compact ? 1500 : 3500;
  const maxFields = compact ? 15 : 30;
  const maxInteractive = compact ? 30 : 60;

  const results = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    args: [
      maxText,
      maxFields,
      maxInteractive,
      SENSITIVE_AUTOCOMPLETE_SOURCE,
      SENSITIVE_FIELD_NAME_SOURCE,
      SENSITIVE_NUMERIC_CODE_SOURCE,
    ],
    func: (MAX_TEXT, MAX_FIELDS, MAX_INTERACTIVE, acSource, nameSource, numericCodeSource) => {
      const collapse = (s) => String(s || "").replace(/\s+/g, " ").trim();
      const sensitiveAcRe = new RegExp(acSource);
      const sensitiveNameRe = new RegExp(nameSource, "i");
      const sensitiveNumericRe = new RegExp(numericCodeSource, "i");
      const isSensitiveEl = (el, type, labelText) => {
        const ac = String(el.getAttribute("autocomplete") || "").toLowerCase();
        const inputMode = String(el.getAttribute("inputmode") || "").toLowerCase();
        const ctx = `${el.name || ""} ${el.id || ""} ${labelText || ""} ${el.getAttribute("aria-label") || ""} ${el.placeholder || ""}`;
        return (
          type === "password" ||
          type === "hidden" ||
          sensitiveAcRe.test(ac) ||
          sensitiveNameRe.test(ctx) ||
          (inputMode === "numeric" && sensitiveNumericRe.test(ctx))
        );
      };

      const selection = collapse(window.getSelection?.()?.toString()).slice(0, 1000);

      const headings = Array.from(document.querySelectorAll("h1, h2"))
        .map((h) => collapse(h.innerText))
        .filter(Boolean)
        .slice(0, 8);

      const fields = [];
      const controls = document.querySelectorAll(
        'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]), textarea, select, [contenteditable="true"], [role="textbox"], button[type="submit"], input[type="checkbox"], input[type="radio"]',
      );
      for (const el of controls) {
        if (fields.length >= MAX_FIELDS) break;
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;

        const tag = el.tagName.toLowerCase();
        const type = tag === "input" ? (el.type || "text").toLowerCase() : tag;
        let label = "";
        if (el.id) {
          const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
          if (lbl) label = collapse(lbl.innerText);
        }
        if (!label) {
          const parentLabel = el.closest("label");
          if (parentLabel) label = collapse(parentLabel.innerText);
        }
        label = label || collapse(el.getAttribute("aria-label") || el.placeholder || el.name || el.innerText);

        const sensitiveField = isSensitiveEl(el, type, label);

        let value = "";
        if (sensitiveField) {
          value = el.value ? "[redacted]" : "";
        } else if (type === "checkbox" || type === "radio") {
          value = el.checked ? "checked" : "unchecked";
        } else if (tag === "select") {
          value = collapse(el.options?.[el.selectedIndex]?.text || el.value);
        } else if (tag !== "button") {
          value = collapse(el.isContentEditable ? el.textContent : el.value).slice(0, 120);
        }

        fields.push({ type, name: el.name || "", label: label.slice(0, 80), value });
      }

      const buttons = [];
      const seenButtons = new Set();
      for (const btn of document.querySelectorAll('button, [role="button"]')) {
        if (buttons.length >= 25) break;
        const rect = btn.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        const lbl = collapse(btn.innerText || btn.getAttribute("aria-label") || btn.getAttribute("data-tooltip"));
        if (!lbl || lbl.length > 48) continue;
        const key = lbl.toLowerCase();
        if (seenButtons.has(key)) continue;
        seenButtons.add(key);
        buttons.push(lbl);
      }

      const rawText = String(document.body?.innerText || "").replace(/\n{3,}/g, "\n\n").trim();
      const text = rawText.slice(0, MAX_TEXT);
      const truncated = rawText.length > MAX_TEXT;

      for (const old of document.querySelectorAll("[data-bpa-idx]")) {
        old.removeAttribute("data-bpa-idx");
      }
      const interactive = [];
      const interactiveNodes = document.querySelectorAll(
        'a[href], button, [role="button"], [role="link"], input:not([type="hidden"]), textarea, select, [contenteditable="true"], [role="textbox"], summary',
      );
      for (const el of interactiveNodes) {
        if (interactive.length >= MAX_INTERACTIVE) break;
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        const style = getComputedStyle(el);
        if (style.visibility === "hidden" || style.display === "none") continue;

        const tag = el.tagName.toLowerCase();
        const type = tag === "input" ? (el.type || "text").toLowerCase() : tag;
        let lbl = "";
        if (el.id) {
          const l = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
          if (l) lbl = collapse(l.innerText);
        }
        if (!lbl) {
          const parentLbl = el.closest("label");
          if (parentLbl) lbl = collapse(parentLbl.innerText);
        }
        lbl =
          lbl ||
          collapse(
            el.getAttribute("aria-label") ||
              el.placeholder ||
              el.getAttribute("data-tooltip") ||
              el.innerText ||
              el.value ||
              el.name,
          );
        if (!lbl && tag !== "input" && tag !== "textarea" && tag !== "select") continue;

        const sensitive = isSensitiveEl(el, type, lbl);

        let val = "";
        if (tag === "input" || tag === "textarea" || tag === "select" || el.isContentEditable) {
          if (sensitive) {
            val = el.value ? "[redacted]" : "";
          } else if (type === "checkbox" || type === "radio") {
            val = el.checked ? "checked" : "unchecked";
          } else if (tag === "select") {
            val = collapse(el.options?.[el.selectedIndex]?.text || el.value);
          } else {
            val = collapse(el.isContentEditable ? el.textContent : el.value).slice(0, 80);
          }
        }

        const idx = interactive.length + 1;
        el.setAttribute("data-bpa-idx", String(idx));
        const kind = tag === "input" ? `input:${type}` : tag;
        interactive.push({
          idx,
          kind,
          label: lbl.slice(0, 64),
          value: val,
        });
      }

      return { selection, headings, fields, buttons, interactive, text, truncated };
    },
  });

  const snap = results?.[0]?.result;
  if (!snap) return { ok: false, error: "Could not extract page content." };

  const parts = [];
  if (snap.selection) parts.push(`Selected text: ${snap.selection}`);
  if (snap.headings?.length) parts.push(`Headings: ${snap.headings.join(" | ")}`);
  if (snap.interactive?.length) {
    const lines = snap.interactive.map((it) => {
      const val = it.value ? ` = "${it.value}"` : "";
      const lbl = it.label ? ` ${it.label}` : "";
      return `[${it.idx}] <${it.kind}>${lbl}${val}`;
    });
    parts.push(`Interactive elements (pass index to click_element / fill_field):\n${lines.join("\n")}`);
  }
  if (snap.fields?.length) {
    const lines = snap.fields.map((f) => {
      const id = f.label || f.name || f.type;
      const val = f.value ? ` = "${f.value}"` : "";
      return `- [${f.type}] ${id}${val}`;
    });
    parts.push(`Visible form controls:\n${lines.join("\n")}`);
  }
  if (snap.buttons?.length) {
    parts.push(`Visible buttons: ${snap.buttons.join(" | ")}`);
  }
  if (snap.text) {
    parts.push(
      `Page text${snap.truncated ? " (truncated)" : ""}:\n${snap.text}`,
    );
  }

  return { ok: true, formatted: parts.join("\n\n") };
}

// ---------------------------------------------------------------------------
// Built-in extension browser tools (for zero-bridge Direct API & Ollama mode)
// ---------------------------------------------------------------------------

async function resolveTargetTab(requestedTabId) {
  let tab = null;
  if (typeof requestedTabId === "number") {
    tab = await chrome.tabs.get(requestedTabId).catch(() => null);
  }
  if (!tab) {
    [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  }
  return tab;
}

async function focusTab(tabId, url) {
  let tab = null;
  const numericId =
    typeof tabId === "number" ? tabId : typeof tabId === "string" && /^\d+$/.test(tabId) ? Number(tabId) : null;
  if (numericId !== null) {
    tab = await chrome.tabs.get(numericId).catch(() => null);
  }
  if (!tab && url) {
    const matches = await chrome.tabs.query({}).catch(() => []);
    tab = matches.find((t) => t.url === url) || null;
  }
  if (!tab) return { ok: false, error: "Lent tab is no longer open." };

  await chrome.tabs.update(tab.id, { active: true });
  if (typeof tab.windowId === "number") {
    await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  }
  showTakeoverOverlay(tab).catch(() => {});
  setTimeout(async () => {
    try {
      const current = await chrome.tabs.get(tab.id);
      if (!current || current.active) return;
      await chrome.tabs.update(current.id, { active: true });
      if (typeof current.windowId === "number") {
        await chrome.windows.update(current.windowId, { focused: true }).catch(() => {});
      }
      showTakeoverOverlay(current).catch(() => {});
    } catch {
      /* tab closed */
    }
  }, 250);
  return { ok: true, tabId: tab.id };
}

async function waitForTabLoad(tabId, timeoutMs = 8000) {
  const current = await chrome.tabs.get(tabId).catch(() => null);
  if (!current || current.status === "complete") return;
  await new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      clearTimeout(timer);
      resolve();
    };
    const onUpdated = (id, info) => {
      if (id === tabId && info.status === "complete") finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
  });
}

/** Look a tab up by id, treating a closed/missing tab as `null`. */
function getTabById(tabId) {
  return chrome.tabs.get(tabId).catch(() => null);
}

/** Origin label for the confirmation dialog (http/https only). */
function tabOrigin(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ""));
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    return parsed.origin;
  } catch {
    return "";
  }
}

/**
 * Describe the element a confirmation dialog is about to approve (H1).
 *
 * The tab is resolved strictly from the requested id — the same tab the agent run
 * captured when the message was sent. A missing/closed tab is an error, never a
 * silent fallback to whichever tab is active now.
 */
async function describeElement(toolName, args, requestedTabId) {
  if (toolName !== "click_element" && toolName !== "fill_field") {
    return { ok: false };
  }
  const target = await resolveConfirmedTab({ tabId: requestedTabId, getTab: getTabById });
  if (!target.ok) return { ok: false, error: target.error };
  const tab = target.tab;
  if (!isInjectable(tab)) {
    return { ok: false, error: "The tab this action was approved for cannot be scripted." };
  }

  const idx = Number.isInteger(Number(args.index)) && Number(args.index) > 0 ? Number(args.index) : 0;
  const selector = String(args.selector || "").trim();
  const textMatch = String(args.text || "").trim().toLowerCase();
  const labelQuery = String(args.label || args.name || "").trim().toLowerCase();

  let descriptor = null;
  try {
    const res = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      args: [toolName, idx, selector, textMatch, labelQuery, ""],
      func: resolveTargetInPage,
    });
    descriptor = res?.[0]?.result || null;
  } catch (error) {
    return { ok: false, error: error?.message || "Could not describe the target element." };
  }
  if (!descriptor?.ok) return descriptor || { ok: false, error: "Matching visible element not found." };

  return {
    ...descriptor,
    tabId: tab.id,
    url: tab.url || "",
    origin: tabOrigin(tab.url),
    fingerprint: buildElementFingerprint(descriptor),
  };
}

async function executeBrowserTool(toolName, args, requestedTabId, confirmation = null) {
  const confirmed = Boolean(confirmation && typeof confirmation === "object");
  const approvedFingerprint = confirmed ? buildElementFingerprint(confirmation.fingerprint) : null;

  if (toolName === "get_active_page") {
    // H1: a confirmed read stays bound to the tab it was approved for. A closed or
    // missing tab is refused outright instead of falling back to the active tab;
    // unconfirmed reads keep the normal tab-context behaviour.
    let readTabId = requestedTabId;
    if (confirmed) {
      const bound = await resolveConfirmedTab({ tabId: requestedTabId, getTab: getTabById });
      if (!bound.ok) return { ok: false, error: bound.error };
      readTabId = bound.tabId;
    }
    const snap = await extractTabContext(readTabId, { compact: false, strict: confirmed });
    if (!snap.ok) return snap;
    const tab = confirmed ? await getTabById(readTabId) : await resolveTargetTab(requestedTabId);
    if (confirmed && !tab) {
      return {
        ok: false,
        error:
          "Action refused: the tab this action was approved for is no longer open. Nothing was read.",
      };
    }
    return {
      ok: true,
      url: tab?.url || "",
      title: tab?.title || "",
      content: snap.formatted,
    };
  }

  if (toolName === "navigate_tab") {
    const rawUrl = String(args.url || "").trim();
    if (!/^https?:\/\//i.test(rawUrl)) {
      return { ok: false, error: "Only http:// or https:// URLs are allowed." };
    }
    setTakeoverActivity(activityForBackgroundTool(toolName, args)).catch(() => {});
    let targetTab = null;
    if (args.newTab) {
      targetTab = await chrome.tabs.create({ url: rawUrl, active: true });
      if (typeof targetTab.windowId === "number") {
        await chrome.windows.update(targetTab.windowId, { focused: true }).catch(() => {});
      }
    } else {
      // H1: a confirmed navigation stays on the tab it was approved for.
      let tab = null;
      if (confirmed) {
        const bound = await resolveConfirmedTab({ tabId: requestedTabId, getTab: getTabById });
        if (!bound.ok) return { ok: false, error: bound.error };
        tab = bound.tab;
      } else {
        tab = await resolveTargetTab(requestedTabId);
      }
      targetTab = tab
        ? await chrome.tabs.update(tab.id, { url: rawUrl, active: true })
        : await chrome.tabs.create({ url: rawUrl, active: true });
    }
    await waitForTabLoad(targetTab.id, 8000);
    const updated = await chrome.tabs.get(targetTab.id).catch(() => targetTab);
    showTakeoverOverlay(updated || targetTab).catch(() => {});
    return {
      ok: true,
      tabId: targetTab.id,
      url: updated?.url || rawUrl,
      title: updated?.title || "",
    };
  }

  let tab = null;
  if (confirmed) {
    const bound = await resolveConfirmedTab({ tabId: requestedTabId, getTab: getTabById });
    if (!bound.ok) return { ok: false, error: bound.error };
    tab = bound.tab;
  } else {
    tab = await resolveTargetTab(requestedTabId);
  }
  if (!isInjectable(tab)) {
    return {
      ok: false,
      error: confirmed ? "The tab this action was approved for cannot be scripted." : "Active tab cannot be scripted.",
    };
  }

  if (toolName === "click_element" || toolName === "fill_field") {
    setTakeoverActivity(activityForBackgroundTool(toolName, args)).catch(() => {});
    showTakeoverOverlay(tab).catch(() => {});
    return runBoundElementAction({ toolName, tabId: tab.id, args, fingerprint: approvedFingerprint });
  }

  if (toolName === "scroll_page") {
    setTakeoverActivity(activityForBackgroundTool(toolName, args)).catch(() => {});
    showTakeoverOverlay(tab).catch(() => {});
    const direction = String(args.direction || "down").toLowerCase();
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      args: [direction],
      func: (dir) => {
        if (dir === "top") window.scrollTo({ top: 0, behavior: "smooth" });
        else if (dir === "bottom") window.scrollTo({ top: document.body.scrollHeight, behavior: "smooth" });
        else if (dir === "up") window.scrollBy({ top: -window.innerHeight * 0.8, behavior: "smooth" });
        else window.scrollBy({ top: window.innerHeight * 0.8, behavior: "smooth" });
      },
    });
    return { ok: true, scrolled: direction };
  }

  return { ok: false, error: `Unknown browser tool: ${toolName}` };
}

/**
 * Page-side resolver + descriptor. Pins the resolved element with an unguessable
 * binding token so execution acts on the exact node the user approved.
 * Runs inside the target tab, so it must stay self-contained.
 */
function resolveTargetInPage(tool, indexArg, sel, txt, lbl, binding) {
  const collapse = (s) => String(s || "").replace(/\s+/g, " ").trim();
  const isVis = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };

  let target = null;
  if (indexArg > 0) {
    target = document.querySelector(`[data-bpa-idx="${indexArg}"]`);
  }
  if (!target && sel) {
    try {
      const matches = Array.from(document.querySelectorAll(sel));
      target = matches.find(isVis) || matches[0] || null;
    } catch {
      target = null;
    }
  }
  if (!target && tool === "click_element" && txt) {
    const els = Array.from(
      document.querySelectorAll(
        'a, button, [role="button"], input[type="submit"], input[type="button"], summary',
      ),
    ).filter(isVis);
    const labelsOf = (el) =>
      [el.innerText, el.value, el.getAttribute("aria-label"), el.getAttribute("data-tooltip")]
        .map((s) => String(s || "").trim().toLowerCase())
        .filter(Boolean);
    target =
      els.find((el) => labelsOf(el).some((l) => l === txt)) ||
      els.find((el) => labelsOf(el).some((l) => l.includes(txt))) ||
      null;
  }
  if (!target && tool === "fill_field" && lbl) {
    const inputs = document.querySelectorAll(
      'input:not([type="hidden"]), textarea, select, [contenteditable="true"], [role="textbox"]',
    );
    for (const el of inputs) {
      if (!isVis(el)) continue;
      const name = (el.name || "").toLowerCase();
      const ph = (el.placeholder || "").toLowerCase();
      const aria = (el.getAttribute("aria-label") || "").toLowerCase();
      let textLbl = "";
      if (el.id) {
        const l = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
        if (l) textLbl = (l.innerText || "").toLowerCase();
      }
      if (name === lbl || textLbl.includes(lbl) || ph.includes(lbl) || aria.includes(lbl)) {
        target = el;
        break;
      }
    }
  }
  if (!target) {
    return {
      ok: false,
      error:
        tool === "click_element" ? "Matching visible element not found." : "Matching visible form field not found.",
    };
  }

  if (binding) {
    for (const stale of Array.from(document.querySelectorAll("[data-bpa-bind]"))) {
      stale.removeAttribute("data-bpa-bind");
    }
    target.setAttribute("data-bpa-bind", binding);
  }

  const tagName = target.tagName.toLowerCase();
  const inputType = tagName === "input" ? String(target.type || "text").toLowerCase() : "";
  let assocLabel = "";
  if (target.id) {
    const l = document.querySelector(`label[for="${CSS.escape(target.id)}"]`);
    if (l) assocLabel = collapse(l.innerText);
  }
  if (!assocLabel) {
    const parentLbl = target.closest("label");
    if (parentLbl) assocLabel = collapse(parentLbl.innerText);
  }
  const ariaLabel = collapse(target.getAttribute("aria-label") || "");
  const visibleText = collapse(
    tagName === "input" || tagName === "textarea"
      ? target.placeholder || target.name || ""
      : target.innerText || target.textContent || "",
  );
  const label = (assocLabel || ariaLabel || visibleText || target.name || "").slice(0, 120);
  const href = tagName === "a" ? String(target.getAttribute("href") || "").slice(0, 160) : "";
  const rect = target.getBoundingClientRect();

  return {
    ok: true,
    tagName,
    inputType,
    label,
    ariaLabel: ariaLabel.slice(0, 120),
    text: visibleText.slice(0, 120),
    href,
    name: String(target.name || "").slice(0, 80),
    index: indexArg > 0 ? indexArg : 0,
    selector: sel || "",
    matchedBy: indexArg > 0 ? "index" : sel ? "selector" : tool === "click_element" ? "text" : "label",
    // Document-relative geometry, so scrolling the page does not look like a change.
    rect: {
      x: Math.round(rect.left + window.scrollX),
      y: Math.round(rect.top + window.scrollY),
      w: Math.round(rect.width),
      h: Math.round(rect.height),
    },
  };
}

/**
 * Bind, verify, then act (H1 step 2/3).
 *
 * The element is resolved and pinned first; its fingerprint is compared with the
 * one the user approved before any click or keystroke happens. Anything that
 * changed in between aborts the action.
 */
async function runBoundElementAction({ toolName, tabId, args, fingerprint = null }) {
  const idx = Number.isInteger(Number(args.index)) && Number(args.index) > 0 ? Number(args.index) : 0;
  const selector = String(args.selector || "").trim();
  const textMatch = String(args.text || "").trim().toLowerCase();
  const labelQuery = String(args.label || args.name || "").trim().toLowerCase();
  const binding = `bpa-${crypto.randomUUID()}`;

  if (fingerprint === null) {
    return { ok: false, error: APPROVED_FINGERPRINT_REQUIRED_ERROR };
  }

  let prepared = null;
  try {
    const res = await chrome.scripting.executeScript({
      target: { tabId },
      args: [toolName, idx, selector, textMatch, labelQuery, binding],
      func: resolveTargetInPage,
    });
    prepared = res?.[0]?.result || null;
  } catch (error) {
    return { ok: false, error: error?.message || "Could not inspect the target element." };
  }
  if (!prepared?.ok) {
    await clearBoundTarget(tabId, binding);
    return prepared || { ok: false, error: "Matching visible element not found." };
  }

  const verdict = verifyElementFingerprint(fingerprint, prepared);
  if (!verdict.ok) {
    await clearBoundTarget(tabId, binding);
    return { ok: false, error: verdict.error };
  }

  const actArgs =
    toolName === "fill_field"
      ? [
          binding,
          fingerprint,
          String(args.value ?? ""),
          SENSITIVE_AUTOCOMPLETE_SOURCE,
          SENSITIVE_FIELD_NAME_SOURCE,
          SENSITIVE_NUMERIC_CODE_SOURCE,
          ALLOWED_FILL_INPUT_TYPES,
        ]
      : [binding, fingerprint];

  try {
    const res = await chrome.scripting.executeScript({
      target: { tabId },
      args: actArgs,
      func: toolName === "fill_field" ? fillBoundTargetInPage : clickBoundTargetInPage,
    });
    return res?.[0]?.result || { ok: false, error: "Action script failed." };
  } catch (error) {
    await clearBoundTarget(tabId, binding);
    return { ok: false, error: error?.message || "Action script failed." };
  }
}

async function clearBoundTarget(tabId, binding) {
  if (!binding) return;
  await chrome.scripting
    .executeScript({
      target: { tabId },
      args: [binding],
      func: (token) => {
        const el = document.querySelector(`[data-bpa-bind="${CSS.escape(token)}"]`);
        if (el) el.removeAttribute("data-bpa-bind");
      },
    })
    .catch(() => {});
}

/** Re-verify an approved element inside the page, immediately before acting. */
function clickBoundTargetInPage(binding, approved) {
  const collapse = (s) => String(s || "").replace(/\s+/g, " ").trim();
  const el = document.querySelector(`[data-bpa-bind="${CSS.escape(binding)}"]`);
  if (!el) {
    return {
      ok: false,
      error: "Action aborted: the approved element is no longer in the page. Nothing was executed.",
    };
  }

  const changed = [];
  if (approved && typeof approved === "object") {
    const tag = String(el.tagName || "").toLowerCase();
    if (approved.tag && tag !== approved.tag) changed.push("identity");
    if (approved.inputType && tag === "input" && String(el.type || "text").toLowerCase() !== approved.inputType) {
      changed.push("identity");
    }
    let assocLabel = "";
    if (el.id) {
      const l = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (l) assocLabel = collapse(l.innerText);
    }
    if (!assocLabel) {
      const parentLbl = el.closest("label");
      if (parentLbl) assocLabel = collapse(parentLbl.innerText);
    }
    const ariaLabel = collapse(el.getAttribute("aria-label") || "");
    const visibleText = collapse(
      tag === "input" || tag === "textarea" ? el.placeholder || el.name || "" : el.innerText || el.textContent || "",
    );
    const label = (assocLabel || ariaLabel || visibleText || el.name || "").slice(0, 120);
    if (approved.text && visibleText.slice(0, 120) !== approved.text) changed.push("text");
    if (approved.label && label !== approved.label) changed.push("text");
    if (approved.href) {
      const actualHref = collapse(el.getAttribute("href") || el.href || "").slice(0, 160);
      if (actualHref !== approved.href) changed.push("href");
    }
    const r = el.getBoundingClientRect();
    const rect = {
      x: Math.round(r.left + window.scrollX),
      y: Math.round(r.top + window.scrollY),
      w: Math.round(r.width),
      h: Math.round(r.height),
    };
    for (const key of ["x", "y", "w", "h"]) {
      const expected = approved.rect?.[key];
      if (typeof expected === "number" && Math.abs(expected - rect[key]) > 4) {
        changed.push("position");
        break;
      }
    }
  }
  if (changed.length > 0) {
    el.removeAttribute("data-bpa-bind");
    return {
      ok: false,
      error: `Action aborted: the approved element changed before execution (${[...new Set(changed)].join(
        ", ",
      )}). Nothing was executed.`,
    };
  }

  el.scrollIntoView({ block: "center", behavior: "instant" });
  const rect = el.getBoundingClientRect();
  const evtOpts = {
    bubbles: true,
    cancelable: true,
    view: window,
    clientX: rect.left + rect.width / 2,
    clientY: rect.top + rect.height / 2,
  };
  el.dispatchEvent(new PointerEvent("pointerdown", evtOpts));
  el.dispatchEvent(new MouseEvent("mousedown", evtOpts));
  el.dispatchEvent(new PointerEvent("pointerup", evtOpts));
  el.dispatchEvent(new MouseEvent("mouseup", evtOpts));
  el.click();
  el.removeAttribute("data-bpa-bind");
  return {
    ok: true,
    clicked: (el.innerText || el.getAttribute("aria-label") || el.tagName).trim().slice(0, 80),
  };
}

/** Fill the approved field, re-verifying it inside the page first (H1). */
function fillBoundTargetInPage(binding, approved, val, acSource, nameSource, numericCodeSource, allowedInputTypes) {
  const collapse = (s) => String(s || "").replace(/\s+/g, " ").trim();
  const sensitiveAcRe = new RegExp(acSource);
  const sensitiveNameRe = new RegExp(nameSource, "i");
  const sensitiveNumericRe = new RegExp(numericCodeSource, "i");
  const allowedTypes = new Set(allowedInputTypes);

  const target = document.querySelector(`[data-bpa-bind="${CSS.escape(binding)}"]`);
  if (!target) {
    return {
      ok: false,
      error: "Action aborted: the approved field is no longer in the page. Nothing was executed.",
    };
  }

  const changed = [];
  if (approved && typeof approved === "object") {
    const tag = String(target.tagName || "").toLowerCase();
    if (approved.tag && tag !== approved.tag) changed.push("identity");
    if (
      approved.inputType &&
      tag === "input" &&
      String(target.type || "text").toLowerCase() !== approved.inputType
    ) {
      changed.push("identity");
    }
    let assocLabel = "";
    if (target.id) {
      const l = document.querySelector(`label[for="${CSS.escape(target.id)}"]`);
      if (l) assocLabel = collapse(l.innerText);
    }
    if (!assocLabel) {
      const parentLbl = target.closest("label");
      if (parentLbl) assocLabel = collapse(parentLbl.innerText);
    }
    const ariaLabel = collapse(target.getAttribute("aria-label") || "");
    const visibleText = collapse(
      tag === "input" || tag === "textarea"
        ? target.placeholder || target.name || ""
        : target.innerText || target.textContent || "",
    );
    const label = (assocLabel || ariaLabel || visibleText || target.name || "").slice(0, 120);
    if (approved.text && visibleText.slice(0, 120) !== approved.text) changed.push("text");
    if (approved.label && label !== approved.label) changed.push("text");
    if (approved.href) {
      const actualHref = collapse(el.getAttribute("href") || el.href || "").slice(0, 160);
      if (actualHref !== approved.href) changed.push("href");
    }
    const r = target.getBoundingClientRect();
    const rect = {
      x: Math.round(r.left + window.scrollX),
      y: Math.round(r.top + window.scrollY),
      w: Math.round(r.width),
      h: Math.round(r.height),
    };
    for (const key of ["x", "y", "w", "h"]) {
      const expected = approved.rect?.[key];
      if (typeof expected === "number" && Math.abs(expected - rect[key]) > 4) {
        changed.push("position");
        break;
      }
    }
  }
  if (changed.length > 0) {
    target.removeAttribute("data-bpa-bind");
    return {
      ok: false,
      error: `Action aborted: the approved field changed before execution (${[...new Set(changed)].join(
        ", ",
      )}). Nothing was executed.`,
    };
  }

  let targetLabel = "";
  if (target.id) {
    const l = document.querySelector(`label[for="${CSS.escape(target.id)}"]`);
    if (l) targetLabel = collapse(l.innerText);
  }
  if (!targetLabel) {
    const parentLabel = target.closest("label");
    if (parentLabel) targetLabel = collapse(parentLabel.innerText);
  }
  const labelContext = [
    target.name || "",
    target.id || "",
    targetLabel,
    target.getAttribute("aria-label") || "",
    target.placeholder || "",
  ].join(" ");
  const isEditableControl =
    target.isContentEditable ||
    target instanceof HTMLSelectElement ||
    target instanceof HTMLTextAreaElement ||
    (target instanceof HTMLInputElement && allowedTypes.has(String(target.type || "text").toLowerCase()));
  if (!isEditableControl) {
    target.removeAttribute("data-bpa-bind");
    return {
      ok: false,
      error: "Refusing to fill non-textual input or unsupported element type.",
    };
  }

  const ac = String(target.getAttribute("autocomplete") || "").toLowerCase();
  const inputMode = String(target.getAttribute("inputmode") || "").toLowerCase();
  if (
    target.type === "password" ||
    target.type === "hidden" ||
    sensitiveAcRe.test(ac) ||
    sensitiveNameRe.test(labelContext) ||
    (inputMode === "numeric" && sensitiveNumericRe.test(labelContext))
  ) {
    target.removeAttribute("data-bpa-bind");
    return { ok: false, error: "Refusing to auto-fill sensitive password/OTP/payment fields." };
  }
  target.scrollIntoView({ block: "center", behavior: "instant" });
  target.focus();
  target.removeAttribute("data-bpa-bind");
  if (target.isContentEditable) {
    const selection = window.getSelection();
    if (selection) {
      selection.selectAllChildren(target);
    }
    document.execCommand("insertText", false, val);
    if (val && !String(target.innerText || "").trim()) {
      target.innerText = val;
      target.dispatchEvent(new InputEvent("input", { bubbles: true, data: val, inputType: "insertText" }));
    }
    target.dispatchEvent(new Event("change", { bubbles: true }));
    const readBack = String(target.innerText || "").trim();
    if (val && !readBack) {
      return { ok: false, error: "Editable field remained empty after filling." };
    }
    return { ok: true, filled: target.getAttribute("aria-label") || target.tagName, value: readBack.slice(0, 120) };
  }
  if (target instanceof HTMLSelectElement) {
    const opt = Array.from(target.options).find(
      (o) => o.value === val || o.text.toLowerCase().includes(val.toLowerCase()),
    );
    if (!opt) return { ok: false, error: `Option "${val}" not found.` };
    target.value = opt.value;
    target.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true, filled: opt.text, value: opt.value };
  }
  const proto = target instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (setter) setter.call(target, val);
  else target.value = val;
  target.dispatchEvent(new InputEvent("input", { bubbles: true, data: val, inputType: "insertText" }));
  target.dispatchEvent(new Event("change", { bubbles: true }));
  const readBack = String(target.value ?? "");
  if (val && !readBack) {
    return { ok: false, error: "Input field remained empty after filling." };
  }
  return { ok: true, filled: target.name || target.placeholder || target.tagName, value: readBack.slice(0, 120) };
}


// ---------------------------------------------------------------------------
// Tab screenshot capture & worker-safe cropping
// ---------------------------------------------------------------------------

async function cropDataUrlInWorker(dataUrl, rect) {
  const response = await fetch(dataUrl);
  const blob = await response.blob();
  const bitmap = await createImageBitmap(blob);

  let region;
  let canvas;
  try {
    region = computeCropRegion(rect, bitmap.width, bitmap.height);
    if (!region) {
      throw new Error("Invalid screenshot crop region.");
    }
    const { sx, sy, sw, sh, outWidth, outHeight } = region;
    canvas = new OffscreenCanvas(outWidth, outHeight);
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("Could not initialize 2D canvas context.");
    }
    ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, outWidth, outHeight);
  } finally {
    bitmap.close();
  }

  let mimeType = "image/png";
  let outBlob = await canvas.convertToBlob({ type: mimeType });
  if (outBlob.size > 2.5 * 1024 * 1024) {
    mimeType = "image/jpeg";
    outBlob = await canvas.convertToBlob({ type: mimeType, quality: 0.88 });
  }

  const bytes = new Uint8Array(await outBlob.arrayBuffer());
  const chunkSize = 0x4000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  const base64 = btoa(binary);
  return {
    dataUrl: `data:${mimeType};base64,${base64}`,
    mimeType,
    width: region.outWidth,
    height: region.outHeight,
  };
}

function normalizeOverlayAgentList(list) {
  if (!Array.isArray(list) || list.length === 0) return null;
  const normalized = list
    .filter((a) => a && (typeof a.id === "string" || typeof a.label === "string" || typeof a.name === "string"))
    .map((a) => ({
      id: String(a.id ?? ""),
      label: String(a.label || a.name || a.id || "Agent"),
    }));
  return normalized.length > 0 ? normalized : null;
}

async function resolveOverlayConfig({ agents, activeAgentId, theme } = {}) {
  let cachedAgents = null;
  let cachedActiveAgentId = "";
  let cachedTheme = "";

  const needsCachedAgents = !normalizeOverlayAgentList(agents);
  const needsCachedActive = !(typeof activeAgentId === "string" && activeAgentId);
  const needsCachedTheme = !(typeof theme === "string" && theme);

  if (needsCachedAgents || needsCachedActive || needsCachedTheme) {
    try {
      const stored = await sessionStorageArea.get(OVERLAY_AGENTS_KEY);
      const cached = stored?.[OVERLAY_AGENTS_KEY];
      if (Array.isArray(cached)) {
        cachedAgents = cached;
      } else if (cached && typeof cached === "object") {
        cachedAgents = cached.agents;
        if (typeof cached.activeAgentId === "string") {
          cachedActiveAgentId = cached.activeAgentId;
        }
        if (typeof cached.theme === "string") {
          cachedTheme = cached.theme;
        }
      }
    } catch {
      /* ignore */
    }
  }

  const resolvedAgents =
    normalizeOverlayAgentList(agents) ||
    normalizeOverlayAgentList(cachedAgents) ||
    AGENT_CATALOG.filter((a) => a.supportsNativeChat).map((a) => ({
      id: a.id,
      label: a.name,
    }));

  const resolvedActiveAgentId =
    (typeof activeAgentId === "string" && activeAgentId) ||
    cachedActiveAgentId ||
    settings.activeAgent ||
    resolvedAgents[0]?.id ||
    "";

  const resolvedTheme =
    (typeof theme === "string" && theme) ||
    cachedTheme ||
    settings.theme ||
    "light";

  return {
    agents: resolvedAgents,
    activeAgentId: resolvedActiveAgentId,
    theme: resolvedTheme,
  };
}

async function captureTabScreenshot({
  mode = "region",
  tabId,
  agents,
  activeAgentId,
  theme,
  deliverToSidePanel = false,
} = {}) {
  const tab = await resolveTargetTab(tabId);
  if (!isInjectable(tab)) {
    return { ok: false, error: "Active tab cannot be captured." };
  }

  if (mode === "region") {
    const {
      agents: overlayAgents,
      activeAgentId: chosenAgentId,
      theme: chosenTheme,
    } = await resolveOverlayConfig({ agents, activeAgentId, theme });

    let execResults;
    try {
      execResults = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: runScreenshotOverlay,
        args: [{ agents: overlayAgents, activeAgentId: chosenAgentId, theme: chosenTheme }],
      });
    } catch (error) {
      return {
        ok: false,
        error: error?.message || "Could not open screenshot selector on this tab.",
      };
    }

    const overlayRes = execResults?.[0]?.result;
    if (!overlayRes || overlayRes.canceled) {
      return { ok: false, canceled: true };
    }

    let rawDataUrl;
    try {
      rawDataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
    } catch (error) {
      return {
        ok: false,
        error: formatCaptureVisibleTabError(error),
      };
    }

    const cropped = await cropDataUrlInWorker(
      rawDataUrl,
      overlayRes.mode === "full" ? null : overlayRes.rect,
    );
    const attachment = sanitizeScreenshotAttachment({
      id: crypto.randomUUID(),
      dataUrl: cropped.dataUrl,
      width: cropped.width,
      height: cropped.height,
      sourceUrl: tab.url || "",
      sourceTitle: tab.title || "",
      capturedAt: Date.now(),
      mode: overlayRes.mode || "region",
    });
    if (!attachment) {
      return { ok: false, error: "Captured screenshot is invalid or exceeds size limits." };
    }

    const prompt = overlayRes.prompt || "";
    const agentId = overlayRes.agentId || "";
    const autoSend = Boolean(overlayRes.autoSend);

    if (deliverToSidePanel) {
      const payload = {
        id: attachment.id,
        attachment,
        prompt,
        agentId,
        autoSend,
        tab: {
          tabId: tab.id,
          title: tab.title || "",
          url: tab.url || "",
        },
        stamp: Date.now(),
      };
      await sessionStorageArea.set({ [PENDING_SCREENSHOT_KEY]: payload }).catch(() => {});
      chrome.runtime.sendMessage({ type: "SCREENSHOT_CAPTURED", payload }).catch(() => {});
    }

    return { ok: true, attachment, prompt, agentId, autoSend };
  }

  if (mode === "full") {
    let rawDataUrl;
    try {
      rawDataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
    } catch (error) {
      return {
        ok: false,
        error: formatCaptureVisibleTabError(error),
      };
    }

    const cropped = await cropDataUrlInWorker(rawDataUrl, null);
    const attachment = sanitizeScreenshotAttachment({
      id: crypto.randomUUID(),
      dataUrl: cropped.dataUrl,
      width: cropped.width,
      height: cropped.height,
      sourceUrl: tab.url || "",
      sourceTitle: tab.title || "",
      capturedAt: Date.now(),
      mode: "full",
    });
    if (!attachment) {
      return { ok: false, error: "Captured screenshot is invalid or exceeds size limits." };
    }

    return { ok: true, attachment };
  }

  return { ok: false, error: `Unsupported screenshot mode: ${mode}` };
}

// Restore settings and sync extension-scoped embed rules when the worker wakes up.
ensureHistoryPurgeAlarm();
loadSettings().then(async () => {
  await syncEmbedDnrRules();
  await syncEmbedContentScript();
  await purgeExpiredChatHistory();
  if (!isEmbedSessionActive()) await restoreT3Cookies();
});
