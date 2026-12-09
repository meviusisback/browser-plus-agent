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

import { ACTIVE_TAB_KEY, DEFAULTS, isT3Url } from "./lib/config.js";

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
  if (!force && !settings.autoSync) return { ok: false, error: "Auto-sync è disattivato." };

  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!isInjectable(tab)) {
    return { ok: false, error: "La scheda attiva non è utilizzabile come contesto." };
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
  loadSettings().then(() => schedule("installed"));
});

chrome.runtime.onStartup.addListener(() => {
  loadSettings().then(() => schedule("startup"));
});

/**
 * Messages from the side panel:
 *  - PUBLISH_ACTIVE_TAB: manual "Insert tab now" (bypasses autoSync)
 *  - GET_ACTIVE_TAB:    snapshot for UI/debugging
 */
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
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

  return false;
});

// Restore settings as soon as the worker wakes up.
loadSettings();
