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

import { ACTIVE_TAB_KEY, DEFAULTS, T3_KNOWN_ORIGINS, isT3Url } from "./lib/config.js";

/** Schemes that are browser internals and never useful as context. */
const INTERNAL_URL = /^(chrome|edge|about|brave|opera|vivaldi|devtools|chrome-extension|moz-extension|view-source):/i;

/** Coalesce bursts of tab events (onUpdated fires several times per load). */
const DEBOUNCE_MS = 150;

let settings = { ...DEFAULTS };
let debounceTimer = 0;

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
  } catch (error) {
    console.warn("[Browse Plus Agent] Could not read settings:", error);
  }
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "sync") return;
  for (const [key, { newValue }] of Object.entries(changes)) {
    if (key in DEFAULTS) settings[key] = newValue;
  }
  if (changes.t3Url) {
    syncT3Cookies(settings.t3Url).catch(() => {});
  }
});

// ---------------------------------------------------------------------------
// T3 Code iframe cookie sync (SameSite=None; Secure on trustworthy origins)
// ---------------------------------------------------------------------------

/**
 * Chromium treats https:// and loopback origins (127.0.0.1, localhost, ::1)
 * as potentially trustworthy contexts, where SameSite=None; Secure cookies
 * are accepted and sent inside cross-origin extension iframes (including WS).
 */
function isTrustworthyUrl(rawUrl) {
  try {
    const { protocol, hostname } = new URL(rawUrl);
    if (protocol === "https:") return true;
    return (
      hostname === "127.0.0.1" ||
      hostname === "localhost" ||
      hostname === "[::1]" ||
      hostname === "::1" ||
      hostname.endsWith(".localhost")
    );
  } catch {
    return false;
  }
}

function cookieMatchesT3Host(cookie) {
  const cookieHost = String(cookie?.domain || "").replace(/^\./, "").toLowerCase();
  if (!cookieHost) return false;

  const hosts = new Set(["127.0.0.1", "localhost", "app.t3.codes"]);
  try {
    hosts.add(new URL(settings.t3Url).hostname.toLowerCase());
  } catch {
    /* ignore invalid configured URL */
  }
  return hosts.has(cookieHost);
}

function isT3AuthCookie(cookie) {
  if (!cookie || !cookie.name) return false;
  if (/^t3_session/i.test(cookie.name)) return true;
  const cookieHost = String(cookie.domain || "").replace(/^\./, "").toLowerCase();
  return cookieHost === "app.t3.codes";
}

function buildCookieUrl(cookie, fallbackOrigin) {
  const path = cookie.path && cookie.path.startsWith("/") ? cookie.path : "/";
  if (fallbackOrigin) {
    try {
      return new URL(path, fallbackOrigin).href;
    } catch {
      /* fall through */
    }
  }
  const host = String(cookie.domain || "").replace(/^\./, "");
  const protocol = cookie.secure || host === "app.t3.codes" ? "https:" : "http:";
  return `${protocol}//${host}${path}`;
}

async function upgradeCookieForIframe(cookie, fallbackOrigin) {
  if (!chrome.cookies) return false;
  if (cookie.sameSite === "no_restriction" && cookie.secure) return false;

  const targetUrl = buildCookieUrl(cookie, fallbackOrigin);
  if (!isTrustworthyUrl(targetUrl)) return false;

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
    return true;
  } catch (error) {
    console.warn("[Browse Plus Agent] Could not upgrade cookie:", cookie.name, error);
    return false;
  }
}

async function syncT3Cookies(explicitUrl) {
  if (!chrome.cookies) return { ok: false, upgraded: 0 };

  const urls = Array.from(new Set([explicitUrl || settings.t3Url, ...T3_KNOWN_ORIGINS].filter(Boolean)));
  let upgraded = 0;

  for (const url of urls) {
    if (!isTrustworthyUrl(url)) continue;
    let cookies = [];
    try {
      cookies = await chrome.cookies.getAll({ url });
    } catch {
      continue;
    }
    for (const cookie of cookies) {
      if (!isT3AuthCookie(cookie)) continue;
      if (await upgradeCookieForIframe(cookie, url)) upgraded += 1;
    }
  }

  return { ok: true, upgraded };
}

chrome.cookies?.onChanged.addListener(({ removed, cookie }) => {
  if (removed) return;
  if (!cookieMatchesT3Host(cookie) || !isT3AuthCookie(cookie)) return;
  if (cookie.sameSite === "no_restriction" && cookie.secure) return;

  let fallbackOrigin = "";
  try {
    const configured = new URL(settings.t3Url);
    if (configured.hostname.toLowerCase() === String(cookie.domain || "").replace(/^\./, "").toLowerCase()) {
      fallbackOrigin = configured.origin;
    }
  } catch {
    /* ignore */
  }
  upgradeCookieForIframe(cookie, fallbackOrigin).catch(() => {});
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
 * Read the active tab and publish it.
 * @param {string} reason  "tab-activated" | "tab-updated" | "window-focused" | "manual" | ...
 * @param {boolean} force  ignore the autoSync setting (manual button)
 */
async function publishActiveTab(reason, force = false) {
  if (!force && !settings.autoSync) return { ok: false, error: "Auto-sync is paused." };

  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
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

  // Channel 1: durable bus consumed by content.js.
  await chrome.storage.local.set({ [ACTIVE_TAB_KEY]: payload });

  // Channel 2: best-effort live notification for the side panel.
  chrome.runtime.sendMessage({ type: "ACTIVE_TAB_CHANGED", tab: payload }).catch(() => {
    /* No listener (panel closed) is perfectly normal. */
  });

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

let agentRunUntil = 0;

// When an agent opens a new background tab during an active prompt run,
// bring focus straight to that newly created tab.
chrome.tabs.onCreated.addListener((tab) => {
  if (Date.now() > agentRunUntil) return;
  const targetUrl = tab.pendingUrl || tab.url || "";
  if (targetUrl && INTERNAL_URL.test(targetUrl)) return;
  if (targetUrl && isT3Url(targetUrl, settings.t3Url)) return;

  chrome.tabs.update(tab.id, { active: true }).catch(() => {});
  if (typeof tab.windowId === "number") {
    chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  }
});

chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
  if (!tab.active) return;
  if (changeInfo.url || changeInfo.title || changeInfo.status === "complete") {
    schedule("tab-updated");
  }
});

chrome.windows.onFocusChanged.addListener((windowId) => {
  // WINDOW_ID_NONE means Chrome lost focus to another application.
  if (windowId === chrome.windows.WINDOW_ID_NONE) return;
  schedule("window-focused");
});

chrome.runtime.onInstalled.addListener(() => {
  loadSettings().then(() => {
    syncT3Cookies().catch(() => {});
    schedule("installed");
  });
});

chrome.runtime.onStartup.addListener(() => {
  loadSettings().then(() => {
    syncT3Cookies().catch(() => {});
    schedule("startup");
  });
});

/**
 * Messages from the side panel:
 *  - PUBLISH_ACTIVE_TAB: manual "Insert tab now" (bypasses autoSync)
 *  - GET_ACTIVE_TAB:    snapshot for UI/debugging
 *  - SYNC_T3_COOKIES:   ensure T3 session cookies work inside the side panel iframe
 */
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "SYNC_T3_COOKIES") {
    syncT3Cookies(message.url)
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
    chrome.tabs
      .query({ active: true, lastFocusedWindow: true })
      .then(([tab]) => {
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
    agentRunUntil = message.active ? Date.now() + 120_000 : Date.now() + 4_000;
    sendResponse({ ok: true });
    return false;
  }

  return false;
});

// ---------------------------------------------------------------------------
// Live page snapshot extractor (runs in active tab on send)
// ---------------------------------------------------------------------------

async function extractTabContext(requestedTabId, { compact = false } = {}) {
  let tab = null;
  if (typeof requestedTabId === "number") {
    tab = await chrome.tabs.get(requestedTabId).catch(() => null);
  }
  if (!tab) {
    [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  }
  if (!isInjectable(tab)) {
    return { ok: false, error: "Active tab cannot be inspected." };
  }

  const maxText = compact ? 1500 : 3500;
  const maxFields = compact ? 15 : 30;

  const results = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    args: [maxText, maxFields],
    func: (MAX_TEXT, MAX_FIELDS) => {
      const collapse = (s) => String(s || "").replace(/\s+/g, " ").trim();

      const selection = collapse(window.getSelection?.()?.toString()).slice(0, 1000);

      const headings = Array.from(document.querySelectorAll("h1, h2"))
        .map((h) => collapse(h.innerText))
        .filter(Boolean)
        .slice(0, 8);

      const fields = [];
      const controls = document.querySelectorAll(
        'input:not([type="hidden"]), textarea, select, button[type="submit"]',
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

        let value = "";
        if (type === "password") {
          value = el.value ? "[redacted]" : "";
        } else if (type === "checkbox" || type === "radio") {
          value = el.checked ? "checked" : "unchecked";
        } else if (tag === "select") {
          value = collapse(el.options?.[el.selectedIndex]?.text || el.value);
        } else if (tag !== "button") {
          value = collapse(el.value).slice(0, 120);
        }

        fields.push({ type, name: el.name || "", label: label.slice(0, 80), value });
      }

      const rawText = String(document.body?.innerText || "").replace(/\n{3,}/g, "\n\n").trim();
      const text = rawText.slice(0, MAX_TEXT);
      const truncated = rawText.length > MAX_TEXT;

      return { selection, headings, fields, text, truncated };
    },
  });

  const snap = results?.[0]?.result;
  if (!snap) return { ok: false, error: "Could not extract page content." };

  const parts = [];
  if (snap.selection) parts.push(`Selected text: ${snap.selection}`);
  if (snap.headings?.length) parts.push(`Headings: ${snap.headings.join(" | ")}`);
  if (snap.fields?.length) {
    const lines = snap.fields.map((f) => {
      const id = f.label || f.name || f.type;
      const val = f.value ? ` = "${f.value}"` : "";
      return `- [${f.type}] ${id}${val}`;
    });
    parts.push(`Visible form controls:\n${lines.join("\n")}`);
  }
  if (snap.text) {
    parts.push(
      `Page text${snap.truncated ? " (truncated)" : ""}:\n${snap.text}`,
    );
  }

  return { ok: true, formatted: parts.join("\n\n") };
}

// Restore settings and ensure T3 cookies work in the side panel as soon as the worker wakes up.
loadSettings().then(() => syncT3Cookies().catch(() => {}));
