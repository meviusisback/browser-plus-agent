/**
 * Browse Plus Agent - side panel controller.
 *
 * Loads T3 Code in an iframe, probes the configured server, and keeps the
 * toolbar in sync with chrome.storage.
 */

import { DEFAULTS, ACTIVE_TAB_KEY } from "./lib/config.js";

const PROBE_TIMEOUT_MS = 2500;
const PROBE_RETRY_MS = 15000;
const TOAST_MS = 2600;

const ui = {
  toolbar: document.getElementById("toolbar"),
  expand: document.getElementById("expand"),
  collapse: document.getElementById("collapse"),
  autoSync: document.getElementById("autoSync"),
  insertNow: document.getElementById("insertNow"),
  openOptions: document.getElementById("openOptions"),
  offlineOptions: document.getElementById("offlineOptions"),
  retry: document.getElementById("retry"),
  frame: document.getElementById("t3Frame"),
  offline: document.getElementById("offline"),
  offlineUrl: document.getElementById("offlineUrl"),
  syncDot: document.getElementById("syncDot"),
  toast: document.getElementById("toast"),
};

const state = {
  settings: { ...DEFAULTS },
  online: false,
  probeTimer: 0,
  toastTimer: 0,
  toolbarCollapsed: false,
};

init();

async function init() {
  try {
    state.settings = { ...DEFAULTS, ...(await chrome.storage.sync.get(DEFAULTS)) };
  } catch (error) {
    console.warn("[Browse Plus Agent] Could not read settings:", error);
  }

  renderSettings();
  bindEvents();

  chrome.storage.onChanged.addListener(onStorageChanged);
  chrome.runtime.onMessage.addListener(onRuntimeMessage);

  await probeServer({ loadFrame: true });
}

// ---------------------------------------------------------------------------
// Settings / toolbar
// ---------------------------------------------------------------------------

function renderSettings() {
  ui.autoSync.checked = Boolean(state.settings.autoSync);
}

function bindEvents() {
  ui.autoSync.addEventListener("change", async () => {
    const autoSync = ui.autoSync.checked;
    state.settings.autoSync = autoSync;
    await chrome.storage.sync.set({ autoSync });
    toast(autoSync ? "Auto-sync attivo." : "Auto-sync in pausa.");
  });

  ui.insertNow.addEventListener("click", publishManualTab);
  ui.openOptions.addEventListener("click", openOptions);
  ui.offlineOptions.addEventListener("click", openOptions);
  ui.retry.addEventListener("click", () => probeServer({ loadFrame: true }));

  ui.collapse.addEventListener("click", () => setToolbarCollapsed(true));
  ui.expand.addEventListener("click", () => setToolbarCollapsed(false));
}

function setToolbarCollapsed(collapsed) {
  state.toolbarCollapsed = collapsed;
  ui.toolbar.hidden = collapsed;
  ui.expand.hidden = !collapsed;
}

function openOptions() {
  chrome.runtime.openOptionsPage();
}

function onStorageChanged(changes, area) {
  if (area === "sync") {
    for (const [key, { newValue }] of Object.entries(changes)) {
      if (key in DEFAULTS) state.settings[key] = newValue;
    }
    renderSettings();

    if (changes.t3Url) {
      // Point the iframe at the new server.
      ui.frame.dataset.url = "";
      probeServer({ loadFrame: true });
    }
    return;
  }

  if (area === "local" && changes[ACTIVE_TAB_KEY]) {
    flashDot();
  }
}

function onRuntimeMessage(message) {
  if (message?.type === "ACTIVE_TAB_CHANGED") {
    flashDot();
    return;
  }

  if (message?.type === "CONTENT_INJECT_STATUS") {
    if (!message.ok) {
      toast("Prompt non trovato in T3 Code: apri una chat e riprova.", true);
    } else if (message.reason === "manual") {
      toast("Scheda attiva inserita nel prompt.");
    }
    return;
  }
}

function flashDot() {
  ui.syncDot.classList.remove("is-flash");
  // Force a reflow so the animation restarts on rapid updates.
  void ui.syncDot.offsetWidth;
  ui.syncDot.classList.add("is-flash");
}

// ---------------------------------------------------------------------------
// Server probing
// ---------------------------------------------------------------------------

/**
 * Check whether T3 Code answers. Any HTTP response means the server is up;
 * only network errors (server not started) count as offline.
 */
async function probeServer({ loadFrame = false } = {}) {
  clearTimeout(state.probeTimer);

  const url = state.settings.t3Url;
  ui.offlineUrl.textContent = url;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);

  let reachable = false;
  try {
    await fetch(url, {
      method: "GET",
      cache: "no-store",
      redirect: "follow",
      signal: controller.signal,
    });
    reachable = true;
  } catch (error) {
    // TypeError / AbortError => connection refused or timed out.
    reachable = false;
  } finally {
    clearTimeout(timeout);
  }

  if (reachable && loadFrame) {
    // Ensure T3 session cookies are marked SameSite=None; Secure before the iframe loads
    // so both HTTP API calls and the /ws WebSocket authenticate inside the side panel.
    await chrome.runtime.sendMessage({ type: "SYNC_T3_COOKIES", url }).catch(() => {});
  }

  setOnline(reachable, { loadFrame });

  if (!reachable) {
    // Gentle auto-retry while the panel stays open; the Riprova button is immediate.
    state.probeTimer = setTimeout(() => probeServer({ loadFrame: true }), PROBE_RETRY_MS);
  }
}

function setOnline(online, { loadFrame = false } = {}) {
  state.online = online;
  ui.offline.hidden = online;
  ui.frame.hidden = !online;
  ui.syncDot.classList.toggle("is-offline", !online);
  ui.syncDot.title = online ? "T3 Code connesso" : "T3 Code offline";

  if (online && loadFrame) {
    const url = state.settings.t3Url;
    if (ui.frame.dataset.url !== url) {
      ui.frame.dataset.url = url;
      ui.frame.src = url;
    }
  }
}

// ---------------------------------------------------------------------------
// Manual insert
// ---------------------------------------------------------------------------

async function publishManualTab() {
  ui.insertNow.disabled = true;
  try {
    const response = await chrome.runtime.sendMessage({
      type: "PUBLISH_ACTIVE_TAB",
      reason: "manual",
    });

    if (response?.ok) {
      toast("Scheda attiva inviata al prompt.");
    } else {
      toast(response?.error || "Nessuna scheda valida da inserire.", true);
    }
  } catch (error) {
    toast("Service worker non raggiungibile. Riapri il pannello.", true);
  } finally {
    ui.insertNow.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// Toast
// ---------------------------------------------------------------------------

function toast(message, isError = false) {
  clearTimeout(state.toastTimer);
  ui.toast.textContent = message;
  ui.toast.classList.toggle("is-error", isError);
  ui.toast.classList.add("is-visible");
  state.toastTimer = setTimeout(() => ui.toast.classList.remove("is-visible"), TOAST_MS);
}
