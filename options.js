/**
 * Browse Plus Agent - options page controller.
 *
 * Persists the T3 Code URL, the context-tag template and the auto-sync default
 * in chrome.storage.sync (the same keys the service worker and content script
 * read).
 */

import { DEFAULTS, formatTag, normalizeT3Url } from "./lib/config.js";

const PREVIEW_TAB = {
  title: "Example page - Browse Plus Agent",
  url: "https://example.com/docs",
};

const ui = {
  form: document.getElementById("settingsForm"),
  t3Url: document.getElementById("t3Url"),
  tagTemplate: document.getElementById("tagTemplate"),
  autoSync: document.getElementById("autoSync"),
  previewTag: document.getElementById("previewTag"),
  status: document.getElementById("status"),
  testConnection: document.getElementById("testConnection"),
  resetDefaults: document.getElementById("resetDefaults"),
};

init();

async function init() {
  let settings = { ...DEFAULTS };
  try {
    settings = { ...DEFAULTS, ...(await chrome.storage.sync.get(DEFAULTS)) };
  } catch (error) {
    setStatus("Could not read saved settings.", "error");
  }

  ui.t3Url.value = settings.t3Url;
  ui.tagTemplate.value = settings.tagTemplate;
  ui.autoSync.checked = Boolean(settings.autoSync);
  renderPreview();

  ui.tagTemplate.addEventListener("input", renderPreview);
  ui.form.addEventListener("submit", onSave);
  ui.testConnection.addEventListener("click", onTestConnection);
  ui.resetDefaults.addEventListener("click", onResetDefaults);
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function renderPreview() {
  ui.previewTag.textContent = `${formatTag(ui.tagTemplate.value || DEFAULTS.tagTemplate, PREVIEW_TAB)}\n`;
}

function setStatus(message, kind = "success") {
  ui.status.textContent = message;
  ui.status.classList.toggle("is-error", kind === "error");
  ui.status.classList.toggle("is-info", kind === "info");
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

async function onSave(event) {
  event.preventDefault();

  let t3Url;
  try {
    t3Url = normalizeT3Url(ui.t3Url.value);
  } catch (error) {
    setStatus(error.message, "error");
    ui.t3Url.focus();
    return;
  }

  const tagTemplate = ui.tagTemplate.value.trim();
  if (!tagTemplate) {
    setStatus("Tag format cannot be empty.", "error");
    ui.tagTemplate.focus();
    return;
  }

  const autoSync = ui.autoSync.checked;

  try {
    await chrome.storage.sync.set({ t3Url, tagTemplate, autoSync });
    ui.t3Url.value = t3Url;
    setStatus("Settings saved.");
  } catch (error) {
    setStatus(`Save failed: ${error.message || error}`, "error");
  }
}

async function onTestConnection() {
  let url;
  try {
    url = normalizeT3Url(ui.t3Url.value);
  } catch (error) {
    setStatus(error.message, "error");
    return;
  }

  ui.testConnection.disabled = true;
  setStatus("Checking...", "info");

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3000);

  try {
    await fetch(url, { cache: "no-store", signal: controller.signal });
    setStatus(`Server reachable at ${url}.`);
  } catch {
    setStatus(`No response from ${url}. Is T3 Code running?`, "error");
  } finally {
    clearTimeout(timeout);
    ui.testConnection.disabled = false;
  }
}

function onResetDefaults() {
  ui.t3Url.value = DEFAULTS.t3Url;
  ui.tagTemplate.value = DEFAULTS.tagTemplate;
  ui.autoSync.checked = DEFAULTS.autoSync;
  renderPreview();
  setStatus("Defaults restored in the form. Click Save to apply.", "info");
}
