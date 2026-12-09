/**
 * Browse Plus Agent - dual-mode side panel controller.
 *
 * Modes:
 *   1. Native Multi-Agent Chat (backend-only via local bridge or direct Ollama)
 *      with active Browse page interaction presets (fill forms, complete flows,
 *      checkout/purchase with human approval before payment, extract, summarize).
 *   2. Embedded Web UI (T3 Code / any configured web UI in an iframe).
 */

import {
  ACTIVE_TAB_KEY,
  AGENT_CATALOG,
  API_KEYS_KEY,
  DEFAULTS,
  PROFILE_DEFAULTS,
  USER_PROFILE_KEY,
  formatTag,
  formatUserProfile,
} from "./lib/config.js";
import { runDirectChat } from "./lib/direct-llm.js";

const PROBE_TIMEOUT_MS = 2500;
const PROBE_RETRY_MS = 15000;
const TOAST_MS = 2600;

/** Active page interactions that agents can execute via `browse` MCP. */
const BROWSE_ACTIONS = [
  {
    id: "fill-form",
    eyebrow: "FORM",
    title: "Fill form",
    desc: "Inspect fields and fill inputs",
    autoSend: false,
    prompt:
      "Use browse to inspect the form on the active page, ask me for any details you need, and fill out the fields: ",
  },
  {
    id: "complete-flow",
    eyebrow: "WORKFLOW",
    title: "Complete flow",
    desc: "Step through multi-step UI",
    autoSend: false,
    prompt:
      "Use browse to walk through and complete the current flow on the active page, pausing before any final irreversible submit. Goal: ",
  },
  {
    id: "checkout",
    eyebrow: "SHOP",
    title: "Checkout / Buy",
    desc: "Prepares cart, pauses to pay",
    autoSend: false,
    prompt:
      "Use browse to review the product or cart on this page, fill in checkout steps, and STOP right before final payment confirmation so I can review and approve. Details: ",
  },
  {
    id: "extract",
    eyebrow: "DATA",
    title: "Extract data",
    desc: "Pull table, prices or links",
    autoSend: true,
    prompt:
      "Use browse to inspect the active page and extract its main structured data, prices, or links into a clean table.",
  },
  {
    id: "summarize",
    eyebrow: "READ",
    title: "Summarize",
    desc: "Concise key takeaways",
    autoSend: true,
    prompt:
      "Use browse to read the active page and give me a concise summary with the key takeaways.",
  },
  {
    id: "act",
    eyebrow: "CONTROL",
    title: "Click & navigate",
    desc: "Tell Browse what to do",
    autoSend: false,
    prompt: "Use browse on the active page to: ",
  },
];

const ui = {
  toolbar: document.getElementById("toolbar"),
  expand: document.getElementById("expand"),
  collapse: document.getElementById("collapse"),
  autoSync: document.getElementById("autoSync"),
  insertNow: document.getElementById("insertNow"),
  refreshPanel: document.getElementById("refreshPanel"),
  themeToggle: document.getElementById("themeToggle"),
  openOptions: document.getElementById("openOptions"),
  offlineOptions: document.getElementById("offlineOptions"),
  switchToNative: document.getElementById("switchToNative"),
  retry: document.getElementById("retry"),
  frame: document.getElementById("t3Frame"),
  offline: document.getElementById("offline"),
  offlineUrl: document.getElementById("offlineUrl"),
  syncDot: document.getElementById("syncDot"),
  toast: document.getElementById("toast"),
  customTooltip: document.getElementById("customTooltip"),
  // Native chat UI
  nativeView: document.getElementById("nativeView"),
  agentDropdown: document.getElementById("agentDropdown"),
  agentTrigger: document.getElementById("agentTrigger"),
  agentLabel: document.getElementById("agentLabel"),
  agentMenu: document.getElementById("agentMenu"),
  modelDropdown: document.getElementById("modelDropdown"),
  modelTrigger: document.getElementById("modelTrigger"),
  modelLabel: document.getElementById("modelLabel"),
  modelMenu: document.getElementById("modelMenu"),
  modelCustomInput: document.getElementById("modelCustomInput"),
  modelApplyBtn: document.getElementById("modelApplyBtn"),
  modelOptions: document.getElementById("modelOptions"),
  effortDivider: document.getElementById("effortDivider"),
  effortSection: document.getElementById("effortSection"),
  effortPills: document.getElementById("effortPills"),
  browsePill: document.getElementById("browsePill"),
  newChat: document.getElementById("newChat"),
  bridgeBanner: document.getElementById("bridgeBanner"),
  copyBridgeCmd: document.getElementById("copyBridgeCmd"),
  retryBridge: document.getElementById("retryBridge"),
  chatMessages: document.getElementById("chatMessages"),
  tabContext: document.getElementById("tabContext"),
  tabDot: document.getElementById("tabDot"),
  tabContextText: document.getElementById("tabContextText"),
  pageContextToggle: document.getElementById("pageContextToggle"),
  tabContextToggle: document.getElementById("tabContextToggle"),
  chatForm: document.getElementById("chatForm"),
  chatInput: document.getElementById("chatInput"),
  sendBtn: document.getElementById("sendBtn"),
};

const state = {
  settings: { ...DEFAULTS },
  apiKeys: {},
  userProfile: { ...PROFILE_DEFAULTS },
  online: false,
  bridgeOnline: false,
  ollamaDirectOnline: false,
  opencodeServeOnline: false,
  ollamaModels: [],
  discoveredAgents: [],
  browseStatus: null,
  activeTab: null,
  attachTab: true,
  messages: [],
  sessionId: "",
  streaming: false,
  abortController: null,
  activeRequestId: "",
  probeTimer: 0,
  browsePollTimer: 0,
  toastTimer: 0,
  toolbarCollapsed: false,
};

init();

async function init() {
  try {
    state.settings = { ...DEFAULTS, ...(await chrome.storage.sync.get(DEFAULTS)) };
    const local = await chrome.storage.local.get([API_KEYS_KEY, USER_PROFILE_KEY]);
    state.apiKeys = local[API_KEYS_KEY] || {};
    state.userProfile = { ...PROFILE_DEFAULTS, ...(local[USER_PROFILE_KEY] || {}) };
  } catch (error) {
    console.warn("[Browse Plus Agent] Could not read settings:", error);
  }

  state.attachTab = Boolean(state.settings.autoSync);
  applyTheme(state.settings.theme);

  bindEvents();
  bindTooltips();
  renderToolbar();
  await refreshActiveTab();

  chrome.storage.onChanged.addListener(onStorageChanged);
  chrome.runtime.onMessage.addListener(onRuntimeMessage);

  await applyMode();
}

// ---------------------------------------------------------------------------
// Events & toolbar
// ---------------------------------------------------------------------------

function bindEvents() {
  ui.switchToNative.addEventListener("click", () => setMode("native"));

  ui.autoSync.addEventListener("change", async () => {
    const autoSync = ui.autoSync.checked;
    state.settings.autoSync = autoSync;
    state.attachTab = autoSync;
    await chrome.storage.sync.set({ autoSync });
    if (autoSync) await refreshActiveTab();
    renderTabContext();
    toast(autoSync ? "Auto-attach enabled." : "Auto-attach paused.");
  });

  ui.refreshPanel.addEventListener("click", async (event) => {
    if (event.shiftKey) {
      chrome.runtime.reload();
      return;
    }
    ui.refreshPanel.disabled = true;
    try {
      if (state.settings.mode === "native") {
        await probeNativeBackends({ forceRefresh: true });
        await refreshActiveTab();
        toast(
          state.bridgeOnline
            ? "Bridge connected & models refreshed."
            : "Bridge offline — checked direct backends.",
          !state.bridgeOnline && !state.ollamaDirectOnline && !state.opencodeServeOnline,
        );
      } else {
        await probeEmbedServer({ loadFrame: true });
        toast("Web UI refreshed.");
      }
    } finally {
      ui.refreshPanel.disabled = false;
    }
  });

  ui.themeToggle.addEventListener("click", async () => {
    const next = state.settings.theme === "dark" ? "light" : "dark";
    state.settings.theme = next;
    applyTheme(next);
    await chrome.storage.sync.set({ theme: next });
  });

  ui.insertNow.addEventListener("click", publishManualTab);
  ui.openOptions.addEventListener("click", openOptions);
  ui.offlineOptions.addEventListener("click", openOptions);
  ui.browsePill.addEventListener("click", async () => {
    const lentElsewhere = (state.browseStatus?.tabs || []).filter((t) => t.lent);
    if (ui.browsePill.classList.contains("is-warn") && lentElsewhere.length > 0) {
      const target = lentElsewhere[0];
      const res = await chrome.runtime
        .sendMessage({ type: "FOCUS_TAB", tabId: target.id, url: target.url })
        .catch(() => null);
      if (res?.ok) {
        await refreshActiveTab();
        renderBrowsePill();
        return;
      }
    }
    openOptions();
  });
  ui.retry.addEventListener("click", () => probeEmbedServer({ loadFrame: true }));

  ui.collapse.addEventListener("click", () => setToolbarCollapsed(true));
  ui.expand.addEventListener("click", () => setToolbarCollapsed(false));

  ui.agentTrigger.addEventListener("click", (event) => {
    event.stopPropagation();
    const open = ui.agentMenu.hidden;
    closePopovers();
    ui.agentMenu.hidden = !open;
    ui.agentTrigger.setAttribute("aria-expanded", String(open));
  });

  ui.modelTrigger.addEventListener("click", (event) => {
    event.stopPropagation();
    const open = ui.modelMenu.hidden;
    closePopovers();
    if (open) renderModelMenu();
    ui.modelMenu.hidden = !open;
    ui.modelTrigger.setAttribute("aria-expanded", String(open));
  });

  ui.modelApplyBtn.addEventListener("click", () => applyModelChoice(ui.modelCustomInput.value));
  ui.modelCustomInput.addEventListener("input", () => {
    renderModelOptionsList(ui.modelCustomInput.value.trim());
  });
  ui.modelCustomInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      applyModelChoice(ui.modelCustomInput.value);
    }
  });

  document.addEventListener("click", (event) => {
    if (!ui.agentDropdown.contains(event.target) && !ui.modelDropdown.contains(event.target)) {
      closePopovers();
    }
  });

  ui.newChat.addEventListener("click", () => {
    abortActiveStream();
    state.messages = [];
    state.sessionId = "";
    renderMessages();
    ui.chatInput.focus();
  });

  ui.copyBridgeCmd.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText("npm run bridge");
      toast("Copied `npm run bridge`.");
    } catch {
      toast("Run `npm run bridge` in the extension folder.");
    }
  });

  ui.retryBridge.addEventListener("click", () => probeNativeBackends({ forceRefresh: true }));

  ui.pageContextToggle.addEventListener("click", async () => {
    const next = !state.settings.includePageContext;
    state.settings.includePageContext = next;
    await chrome.storage.sync.set({ includePageContext: next });
    renderTabContext();
    toast(next ? "Live page text & forms included." : "URL & title only.");
  });

  ui.tabContextText.addEventListener("click", async () => {
    const prevUrl = state.activeTab?.url || "";
    await refreshActiveTab();
    if (state.activeTab?.url) {
      state.attachTab = true;
      renderTabContext();
      toast(
        state.activeTab.url !== prevUrl
          ? "Updated to current active tab."
          : "Attached tab is already up to date.",
      );
    } else {
      toast("Current tab cannot be attached (internal browser page).", true);
    }
  });

  ui.tabContextToggle.addEventListener("click", async () => {
    if (state.attachTab && state.activeTab) {
      state.attachTab = false;
      renderTabContext();
      return;
    }
    await refreshActiveTab();
    if (state.activeTab) {
      state.attachTab = true;
      renderTabContext();
    } else {
      toast("Current tab cannot be attached (internal browser page).", true);
    }
  });

  ui.chatForm.addEventListener("submit", (event) => {
    event.preventDefault();
    if (state.streaming) {
      abortActiveStream();
      return;
    }
    sendMessage();
  });

  ui.chatInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      if (!state.streaming) sendMessage();
    }
  });

  ui.chatInput.addEventListener("input", autoSizeInput);
}

function triggerBrowseAction(action) {
  if (!state.attachTab && state.activeTab) {
    state.attachTab = true;
    renderTabContext();
  }
  ui.chatInput.value = action.prompt;
  autoSizeInput();
  if (action.autoSend) {
    sendMessage();
  } else {
    ui.chatInput.focus();
    ui.chatInput.setSelectionRange(ui.chatInput.value.length, ui.chatInput.value.length);
  }
}

function autoSizeInput() {
  ui.chatInput.style.height = "auto";
  ui.chatInput.style.height = `${Math.min(ui.chatInput.scrollHeight, 120)}px`;
}

function setToolbarCollapsed(collapsed) {
  state.toolbarCollapsed = collapsed;
  ui.toolbar.hidden = collapsed;
  ui.expand.hidden = !collapsed;
}

function openOptions() {
  chrome.runtime.openOptionsPage();
}

async function setMode(mode) {
  if (state.settings.mode === mode) return;
  state.settings.mode = mode;
  await chrome.storage.sync.set({ mode });
  renderToolbar();
  await applyMode();
}

function renderToolbar() {
  const isNative = state.settings.mode === "native";
  ui.autoSync.checked = Boolean(state.settings.autoSync);

  // Keep toolbar lean: + Tab is only needed in Embedded Web UI mode; + New is Chat-only.
  ui.insertNow.hidden = isNative;
  ui.newChat.hidden = !isNative;
}

function applyTheme(theme) {
  const value = theme === "dark" ? "dark" : "light";
  document.documentElement.dataset.theme = value;
  if (ui.themeToggle) {
    ui.themeToggle.title = value === "dark" ? "Switch to light mode" : "Switch to dark mode";
  }
}

async function applyMode() {
  clearTimeout(state.probeTimer);
  clearInterval(state.browsePollTimer);
  const isNative = state.settings.mode === "native";

  ui.nativeView.hidden = !isNative;
  if (isNative) {
    ui.frame.hidden = true;
    ui.offline.hidden = true;
    renderAgentSelect();
    renderTabContext();
    renderMessages();
    await probeNativeBackends();
    state.browsePollTimer = setInterval(refreshBrowseStatus, 4000);
  } else {
    await probeEmbedServer({ loadFrame: true });
  }
}

function onStorageChanged(changes, area) {
  if (area === "sync") {
    let modeChanged = false;
    let embedUrlChanged = false;
    let bridgeChanged = false;

    for (const [key, { newValue }] of Object.entries(changes)) {
      if (key in DEFAULTS) state.settings[key] = newValue;
      if (key === "theme") applyTheme(newValue);
      if (key === "includePageContext") renderTabContext();
      if (key === "autoSync") {
        state.attachTab = Boolean(newValue);
        renderTabContext();
      }
      if (key === "mode") modeChanged = true;
      if (key === "t3Url") embedUrlChanged = true;
      if (key === "bridgeUrl" || key === "configuredAgents" || key === "activeAgent") {
        bridgeChanged = true;
      }
    }

    renderToolbar();
    if (modeChanged) {
      applyMode();
      return;
    }
    if (embedUrlChanged && state.settings.mode === "embed") {
      ui.frame.dataset.url = "";
      probeEmbedServer({ loadFrame: true });
    }
    if (bridgeChanged && state.settings.mode === "native") {
      renderAgentSelect();
      probeNativeBackends();
    }
    return;
  }

  if (area === "local" && changes[USER_PROFILE_KEY]) {
    state.userProfile = { ...PROFILE_DEFAULTS, ...(changes[USER_PROFILE_KEY].newValue || {}) };
    return;
  }

  if (area === "local" && changes[API_KEYS_KEY]) {
    state.apiKeys = changes[API_KEYS_KEY].newValue || {};
    if (state.settings.mode === "native") {
      probeNativeBackends();
    }
    return;
  }

  if (area === "local" && changes[ACTIVE_TAB_KEY]) {
    state.activeTab = changes[ACTIVE_TAB_KEY].newValue || null;
    if (state.settings.autoSync) state.attachTab = true;
    renderTabContext();
    renderBrowsePill();
    flashDot();
  }
}

function onRuntimeMessage(message) {
  if (message?.type === "ACTIVE_TAB_CHANGED") {
    state.activeTab = message.tab || null;
    if (state.settings.autoSync) state.attachTab = true;
    renderTabContext();
    renderBrowsePill();
    flashDot();
    return;
  }

  if (message?.type === "CONTENT_INJECT_STATUS" && state.settings.mode === "embed") {
    if (!message.ok) {
      toast("Prompt not found in Web UI: open a chat and try again.", true);
    } else if (message.reason === "manual") {
      toast("Active tab inserted into prompt.");
    }
  }
}

function flashDot() {
  ui.syncDot.classList.remove("is-flash");
  void ui.syncDot.offsetWidth;
  ui.syncDot.classList.add("is-flash");
}

function setStatusDot(kind, title) {
  ui.syncDot.classList.remove("is-offline", "is-warn");
  if (kind === "offline") ui.syncDot.classList.add("is-offline");
  if (kind === "warn") ui.syncDot.classList.add("is-warn");
  ui.syncDot.title = title;
}

// ---------------------------------------------------------------------------
// Active tab context (single unified control in Native Chat)
// ---------------------------------------------------------------------------

async function refreshActiveTab() {
  try {
    const res = await chrome.runtime.sendMessage({ type: "GET_ACTIVE_TAB" });
    if (res?.injectable && res.tab) {
      state.activeTab = res.tab;
    } else {
      const local = await chrome.storage.local.get(ACTIVE_TAB_KEY);
      state.activeTab = local[ACTIVE_TAB_KEY] || null;
    }
  } catch {
    state.activeTab = null;
  }
  renderTabContext();
}

function renderTabContext() {
  const attached = Boolean(state.attachTab && state.activeTab?.url);
  const includePage = Boolean(state.settings.includePageContext);
  ui.tabContext.classList.toggle("is-attached", attached);
  ui.tabDot.hidden = !attached;
  ui.tabContextText.hidden = !attached;
  ui.pageContextToggle.hidden = !attached;
  ui.pageContextToggle.classList.toggle("is-on", includePage);
  ui.pageContextToggle.textContent = includePage ? "Page" : "+Page";
  ui.pageContextToggle.dataset.tooltip = includePage
    ? "Live Page Snapshot is ON:\nSends this tab's visible text (up to 6,000 chars), headings, selection, and visible form fields/labels directly to the agent — no extra Browse click needed (passwords redacted).\n\nClick to send URL & title only."
    : "Live Page Snapshot is OFF:\nSends only this tab's title and URL (best when using Browse MCP tools directly or to save tokens).\n\nClick to include visible page text, selection, and form fields.";
  ui.pageContextToggle.removeAttribute("title");

  if (attached) {
    let host = "";
    try {
      host = new URL(state.activeTab.url).hostname;
    } catch {
      host = state.activeTab.url;
    }
    const label = state.activeTab.title ? `${state.activeTab.title} · ${host}` : host;
    ui.tabContextText.textContent = label;
    ui.tabContextText.dataset.tooltip = `${state.activeTab.url}\nClick to update to your current active tab`;
    ui.tabContextText.removeAttribute("title");
    ui.tabContextToggle.textContent = "×";
    ui.tabContextToggle.dataset.tooltip = "Detach active tab";
    ui.tabContextToggle.removeAttribute("title");
  } else {
    ui.tabContextText.textContent = "";
    delete ui.tabContextText.dataset.tooltip;
    ui.tabContextToggle.textContent = "+ Attach tab";
    ui.tabContextToggle.dataset.tooltip = "Attach active browser tab";
    ui.tabContextToggle.removeAttribute("title");
  }
}

// ---------------------------------------------------------------------------
// Native multi-agent backend mode
// ---------------------------------------------------------------------------

async function probeNativeBackends({ forceRefresh = false } = {}) {
  const bridgeUrl = (state.settings.bridgeUrl || DEFAULTS.bridgeUrl).replace(/\/$/, "");
  const ollamaUrl = (state.settings.ollamaUrl || DEFAULTS.ollamaUrl).replace(/\/$/, "");
  const opencodeUrl = (state.settings.opencodeServeUrl || DEFAULTS.opencodeServeUrl).replace(/\/$/, "");
  const discoverUrl = `${bridgeUrl}/api/discover${forceRefresh ? "?refresh=1" : ""}`;

  const [bridgeRes, ollamaRes, opencodeHealth] = await Promise.all([
    fetchJson(discoverUrl, 3000),
    fetchJson(`${ollamaUrl}/api/tags`, 1500),
    fetchJson(`${opencodeUrl}/global/health`, 1200),
  ]);

  state.bridgeOnline = Boolean(bridgeRes?.ok);
  state.ollamaDirectOnline = Boolean(ollamaRes && Array.isArray(ollamaRes.models));
  state.opencodeServeOnline = Boolean(opencodeHealth);
  state.ollamaModels = state.ollamaDirectOnline
    ? ollamaRes.models.map((m) => m.name).filter(Boolean)
    : [];

  const directApiAgents = AGENT_CATALOG.filter((a) => a.directApi).map((a) => ({
    ...a,
    installed: Boolean(state.apiKeys?.[a.id]),
    running: Boolean(state.apiKeys?.[a.id]),
    models: a.suggestedModels || [],
    browseConfigured: Boolean(state.apiKeys?.[a.id]),
  }));

  const hasZeroBridgeBackend =
    directApiAgents.some((a) => a.installed) || state.ollamaDirectOnline || state.opencodeServeOnline;

  if (state.bridgeOnline) {
    state.discoveredAgents = [...directApiAgents, ...(bridgeRes.agents || [])];
    state.browseStatus = bridgeRes.browse || null;
    ui.bridgeBanner.hidden = true;
    setStatusDot("online", `Bridge connected (${bridgeUrl})`);
  } else {
    state.discoveredAgents = directApiAgents;
    state.browseStatus = null;
    // Standard users using Direct API keys, Ollama, or OpenCode Serve don't need the bridge banner.
    ui.bridgeBanner.hidden = hasZeroBridgeBackend;
    setStatusDot(
      hasZeroBridgeBackend ? "online" : "offline",
      hasZeroBridgeBackend ? "Direct backend ready (no bridge needed)" : "No backend connected",
    );
  }

  renderAgentSelect();
  renderBrowsePill();
  if (state.messages.length === 0) renderMessages();
  if (state.bridgeOnline) warmupActiveAgent();
}

function warmupActiveAgent() {
  if (!state.bridgeOnline || state.settings.mode !== "native") return;
  const bridgeUrl = (state.settings.bridgeUrl || DEFAULTS.bridgeUrl).replace(/\/$/, "");
  const agentId = state.settings.activeAgent || "opencode";
  const model = getAgentModel(agentId);
  fetch(`${bridgeUrl}/api/warmup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      agentId,
      model,
      ollamaUrl: state.settings.ollamaUrl || DEFAULTS.ollamaUrl,
    }),
  }).catch(() => {});
}

function getAvailableChatAgents() {
  const saved = state.settings.configuredAgents || {};
  const source = state.discoveredAgents.length > 0 ? state.discoveredAgents : AGENT_CATALOG;

  const list = source
    .filter((a) => a.supportsNativeChat)
    .filter((a) => {
      if (saved[a.id] && saved[a.id].enabled === false) return false;
      if (a.directApi) return Boolean(state.apiKeys?.[a.id]);
      if (state.bridgeOnline) return Boolean(a.installed);
      if (a.id === "ollama") return state.ollamaDirectOnline;
      if (a.id === "opencode") return state.opencodeServeOnline;
      return false;
    });

  if (list.length > 0) return list;
  // When nothing is configured yet, offer the zero-bridge Direct API options + OpenCode.
  return AGENT_CATALOG.filter((a) => a.directApi || a.id === "opencode");
}

function closePopovers() {
  ui.agentMenu.hidden = true;
  ui.agentTrigger.setAttribute("aria-expanded", "false");
  ui.modelMenu.hidden = true;
  ui.modelTrigger.setAttribute("aria-expanded", "false");
}

function getAgentModel(agentId) {
  return state.settings.configuredAgents?.[agentId]?.model || "";
}

async function applyModelChoice(rawModel) {
  const agentId = state.settings.activeAgent || "opencode";
  const model = String(rawModel || "").trim();
  const prev = state.settings.configuredAgents?.[agentId] || {};
  state.settings.configuredAgents = {
    ...(state.settings.configuredAgents || {}),
    [agentId]: { ...prev, model },
  };
  await chrome.storage.sync.set({ configuredAgents: state.settings.configuredAgents });
  renderModelMenu();
  closePopovers();
  warmupActiveAgent();
}

const EFFORT_LABELS = {
  "": "Auto",
  none: "Off",
  off: "Off",
  minimal: "Min",
  low: "Low",
  medium: "Med",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
};

function getAgentModels(agentId) {
  const discovered = state.discoveredAgents.find((a) => a.id === agentId);
  const catalog = AGENT_CATALOG.find((a) => a.id === agentId);
  const models =
    discovered && Array.isArray(discovered.models) && discovered.models.length > 0
      ? discovered.models
      : catalog?.suggestedModels || [];
  return Array.from(new Set(models.filter(Boolean)));
}

function getAgentReasoningLevels(agentId) {
  const discovered = state.discoveredAgents.find((a) => a.id === agentId);
  const catalog = AGENT_CATALOG.find((a) => a.id === agentId);
  if (discovered && Array.isArray(discovered.reasoningLevels)) {
    return discovered.reasoningLevels;
  }
  return catalog?.reasoningLevels || [];
}

function renderModelOptionsList(filter = "") {
  const agentId = state.settings.activeAgent || "opencode";
  const currentModel = getAgentModel(agentId);
  const uniqueModels = getAgentModels(agentId);
  const q = String(filter || "").toLowerCase();

  ui.modelOptions.innerHTML = "";

  const makeOption = (value, label) => {
    const btn = document.createElement("button");
    btn.type = "button";
    const isSelected = currentModel === value;
    btn.className = `agent-option${isSelected ? " is-selected" : ""}`;
    btn.textContent = label;
    btn.addEventListener("click", () => applyModelChoice(value));
    return btn;
  };

  if (!q) {
    ui.modelOptions.appendChild(makeOption("", "Default (agent preset)"));
  }
  const filtered = q
    ? uniqueModels.filter((m) => m.toLowerCase().includes(q))
    : uniqueModels;

  for (const m of filtered) {
    ui.modelOptions.appendChild(makeOption(m, m));
  }
}

function renderModelMenu() {
  const agentId = state.settings.activeAgent || "opencode";
  const currentModel = getAgentModel(agentId);
  const levels = getAgentReasoningLevels(agentId);

  let effort = state.settings.reasoningEffort || "";
  if (!levels.includes(effort)) {
    effort = "";
  }

  const shortModel = currentModel ? currentModel.split("/").pop() : "Default";
  const effortShort = EFFORT_LABELS[effort] && effort !== "" ? EFFORT_LABELS[effort] : "";
  ui.modelLabel.textContent = effortShort ? `${shortModel} · ${effortShort}` : shortModel;
  ui.modelCustomInput.value = currentModel;

  renderModelOptionsList("");

  const hasEffort = levels.length > 0;
  ui.effortDivider.hidden = !hasEffort;
  ui.effortSection.hidden = !hasEffort;
  ui.effortPills.innerHTML = "";

  for (const level of levels) {
    const pill = document.createElement("button");
    pill.type = "button";
    pill.className = `effort-pill${effort === level ? " is-selected" : ""}`;
    pill.dataset.effort = level;
    pill.textContent = EFFORT_LABELS[level] || level;
    pill.addEventListener("click", async () => {
      state.settings.reasoningEffort = level;
      await chrome.storage.sync.set({ reasoningEffort: level });
      renderModelMenu();
    });
    ui.effortPills.appendChild(pill);
  }
}

function renderAgentSelect() {
  const agents = getAvailableChatAgents();
  const desired = state.settings.activeAgent;
  const chosen = agents.some((a) => a.id === desired) ? desired : agents[0]?.id || "opencode";
  state.settings.activeAgent = chosen;

  const activeAgentObj = agents.find((a) => a.id === chosen);
  ui.agentLabel.textContent = activeAgentObj?.name || chosen;

  ui.agentMenu.innerHTML = "";
  for (const agent of agents) {
    const item = document.createElement("button");
    item.type = "button";
    item.role = "option";
    const isSelected = agent.id === chosen;
    item.className = `agent-option${isSelected ? " is-selected" : ""}${agent.browseConfigured ? " is-browse" : ""}`;
    item.setAttribute("aria-selected", String(isSelected));

    const name = document.createElement("span");
    name.textContent = agent.name;

    const dot = document.createElement("span");
    dot.className = "agent-option-dot";
    dot.title = agent.browseConfigured ? "Browse MCP ready" : "";

    item.appendChild(name);
    item.appendChild(dot);

    item.addEventListener("click", async () => {
      closePopovers();
      if (state.settings.activeAgent === agent.id) return;
      state.settings.activeAgent = agent.id;
      state.sessionId = "";
      await chrome.storage.sync.set({ activeAgent: agent.id });
      renderAgentSelect();
      renderModelMenu();
      renderBrowsePill();
      warmupActiveAgent();
      if (state.messages.length === 0) renderMessages();
    });

    ui.agentMenu.appendChild(item);
  }
  renderModelMenu();
}

async function refreshBrowseStatus() {
  if (!state.bridgeOnline || state.settings.mode !== "native") return;
  const bridgeUrl = (state.settings.bridgeUrl || DEFAULTS.bridgeUrl).replace(/\/$/, "");
  const res = await fetchJson(`${bridgeUrl}/api/browse/status`, 1800);
  if (res?.ok && res.browse) {
    state.browseStatus = res.browse;
    renderBrowsePill();
  }
}

function renderBrowsePill() {
  const activeId = state.settings.activeAgent;
  const agent = state.discoveredAgents.find((a) => a.id === activeId);
  const browse = state.browseStatus;

  ui.browsePill.classList.remove("is-ok", "is-warn", "is-err");
  ui.browsePill.removeAttribute("title");

  if (agent?.directApi) {
    ui.browsePill.textContent = "Tools";
    ui.browsePill.classList.add("is-ok");
    ui.browsePill.dataset.tooltip =
      "Built-in Browser Tools are ON:\nThis direct API agent can read, navigate, click, and fill forms directly on your active tab with zero bridge or external extension needed.";
    return;
  }

  if (!state.bridgeOnline) {
    ui.browsePill.textContent = "Direct";
    ui.browsePill.classList.add("is-warn");
    ui.browsePill.dataset.tooltip =
      "Running without the local bridge.\nAdd an API key in Settings for built-in browser tools, or start `npm run bridge` for CLI agents + Opencode Browse.";
    return;
  }

  if (agent?.browseSupport === "context-only") {
    ui.browsePill.textContent = "Tab";
    ui.browsePill.dataset.tooltip = `${agent.name} uses attached tab + Live Page Snapshot (no MCP Browse).`;
    return;
  }

  if (!browse?.installed || !browse?.extensionConnected || !agent?.browseConfigured) {
    ui.browsePill.textContent = "Setup";
    ui.browsePill.classList.add("is-err");
    ui.browsePill.dataset.tooltip =
      "Opencode Browse is not paired or configured for this agent.\nClick to open Browse Setup in Settings.";
    return;
  }

  const tabs = Array.isArray(browse.tabs) ? browse.tabs : [];
  const activeUrl = state.activeTab?.url || "";
  const activeTabId = state.activeTab?.tabId;

  const isCurrentTabOn = tabs.some(
    (t) =>
      (typeof activeTabId === "number" && t.id === activeTabId && t.lent) ||
      (activeUrl && t.url && t.url === activeUrl && (t.lent || tabs.some((x) => x.url === activeUrl))),
  );
  const lentElsewhere = tabs.filter((t) => t.lent);

  if (isCurrentTabOn) {
    ui.browsePill.textContent = "Browse";
    ui.browsePill.classList.add("is-ok");
    ui.browsePill.dataset.tooltip = `Opencode Browse is ON for this tab (${agent.name}).`;
  } else if (lentElsewhere.length > 0) {
    const sample = lentElsewhere
      .slice(0, 2)
      .map((t) => t.title || t.url)
      .filter(Boolean)
      .join(", ");
    ui.browsePill.textContent = "Browse";
    ui.browsePill.classList.add("is-warn");
    ui.browsePill.dataset.tooltip =
      `Opencode Browse is ON in another tab${sample ? ` (${sample})` : ""}, not this tab.\nClick to jump to that tab.`;
  } else {
    ui.browsePill.textContent = "Browse";
    ui.browsePill.classList.add("is-err");
    ui.browsePill.dataset.tooltip =
      "Opencode Browse extension is NOT clicked ON in any tab.\nClick the Opencode Browse icon on the page if the agent needs to control an open tab.";
  }
}

function buildThinkingHtml(label = "Thinking") {
  return `<span class="msg-status"><span class="thinking-orb"></span><span class="thinking-shimmer">${escapeHtml(label)}</span><span class="thinking-dots"><span></span><span></span><span></span></span></span>`;
}

function renderMessages() {
  if (state.messages.length === 0) {
    const agent = getAvailableChatAgents().find((a) => a.id === state.settings.activeAgent);
    const agentName = agent?.name || state.settings.activeAgent;
    const browseReady = Boolean(
      state.browseStatus?.installed && state.browseStatus?.extensionConnected && agent?.browseConfigured,
    );
    const key = `${agentName}|${browseReady}`;
    const existingEmpty = ui.chatMessages.querySelector(".empty-state");
    if (existingEmpty && existingEmpty.dataset.key === key && ui.chatMessages.children.length === 1) {
      return;
    }

    ui.chatMessages.innerHTML = "";
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.dataset.key = key;

    const header = document.createElement("div");
    header.className = "empty-question";
    header.innerHTML = `
      <h2>What should we do?</h2>
      <p>${escapeHtml(agentName)} · ${browseReady ? "Browse MCP ready" : "Projectless session"}</p>
    `;

    const grid = document.createElement("div");
    grid.className = "actions-grid";
    for (const action of BROWSE_ACTIONS) {
      const card = document.createElement("button");
      card.type = "button";
      card.className = "action-card";
      const badge = action.id === "checkout" ? '<span class="badge-new">NEW</span>' : "";
      card.innerHTML = `
        <div class="action-card-head">
          <strong>${escapeHtml(action.title)}</strong>
          ${badge}
        </div>
        <span>${escapeHtml(action.desc)}</span>
      `;
      card.addEventListener("click", () => triggerBrowseAction(action));
      grid.appendChild(card);
    }

    empty.appendChild(header);
    empty.appendChild(grid);
    ui.chatMessages.appendChild(empty);
    return;
  }

  ui.chatMessages.querySelector(".empty-state")?.remove();

  // Remove stale DOM nodes if messages were reset/trimmed.
  while (ui.chatMessages.children.length > state.messages.length) {
    ui.chatMessages.lastElementChild?.remove();
  }

  state.messages.forEach((msg, index) => {
    let wrapper = ui.chatMessages.children[index];
    if (!wrapper) {
      wrapper = document.createElement("article");
      wrapper.className = `msg msg-${msg.role} is-entering`;

      const meta = document.createElement("div");
      meta.className = "msg-meta";

      const bubble = document.createElement("div");
      bubble.className = "msg-bubble";

      const status = document.createElement("div");
      status.className = "msg-status-wrap";

      wrapper.appendChild(meta);
      wrapper.appendChild(bubble);
      wrapper.appendChild(status);
      ui.chatMessages.appendChild(wrapper);
    }

    wrapper.classList.toggle("is-error", Boolean(msg.isError));
    const meta = wrapper.children[0];
    const bubble = wrapper.children[1];
    const statusWrap = wrapper.children[2];

    meta.textContent = msg.label || (msg.role === "user" ? "You" : "Agent");

    if (msg.streaming && !msg.text) {
      bubble.innerHTML = buildThinkingHtml(msg.status || "Thinking");
      statusWrap.innerHTML = "";
    } else if (!msg.streaming && !msg.text && msg.status) {
      bubble.innerHTML = `<span style="color:var(--ink-subtle)">${escapeHtml(msg.status)}</span>`;
      bubble.dataset.rendered = "";
      statusWrap.innerHTML = "";
    } else {
      const nextHtml = renderMarkdownLite(msg.text || "");
      if (bubble.dataset.rendered !== nextHtml) {
        bubble.innerHTML = nextHtml;
        bubble.dataset.rendered = nextHtml;
      }
      statusWrap.innerHTML = msg.status
        ? msg.streaming
          ? buildThinkingHtml(msg.status)
          : `<span class="msg-status" style="color:var(--ink-subtle)">${escapeHtml(msg.status)}</span>`
        : "";
    }
  });

  ui.chatMessages.scrollTop = ui.chatMessages.scrollHeight;
}

function isQuickNavPrompt(text) {
  const isNav = /\b(open|go\s+to|move\s+to|navigate|show\s+me|switch\s+to|visit|click|scroll)\b/i.test(text);
  const wantsRead = /\b(summar|read|extract|list|explain|analyz|review|tell me about|what is|find)\b/i.test(text);
  return isNav && !wantsRead;
}

function isFormFillPrompt(text) {
  return /\b(fill|form|checkout|address|shipping|billing|contact|detail|details|personal|profile|info|register|sign\s*up|signup|apply|order|book|reserve|subscribe|phone|email|zip|postal|city|country|state|company|vat|compila|dati|indirizzo|modulo|ordine|spedizione)\b/i.test(
    text,
  );
}

function hasMultiFieldForm(extractedFormatted) {
  const match = /Visible form controls:\n([\s\S]*?)(?:\n\n|$)/.exec(String(extractedFormatted || ""));
  if (!match) return false;
  const lines = match[1].split("\n").filter((line) => line.trim() && !/\[search\]/i.test(line));
  return lines.length >= 2;
}

async function buildOptimizedPrompt(rawPrompt, agentId) {
  const agent = getAvailableChatAgents().find((a) => a.id === agentId);
  const usesBrowseMcp = agent && agent.browseSupport !== "context-only" && Boolean(agent.browseConfigured);
  const quickNav = isQuickNavPrompt(rawPrompt);

  const hints = [];
  if (state.settings.conciseMode) {
    hints.push(
      quickNav
        ? "[Style: Reply in the user's language in 1-2 short sentences (confirm the action + final URL only). No extra notes or page dumps.]"
        : "[Style: Reply in the user's language. Be concise and direct for a narrow side panel.]",
    );
  }
  if (usesBrowseMcp) {
    hints.push(
      '[Browser: Use the "browse" MCP tools on the user\'s lent tab (`execute({ tab, code })`), never a separate headless browser. IMPORTANT: While the browser Side Panel is open, `fill`/`type`/`locator.fill` moves field focus without inserting characters. Always fill text/select/checkbox fields in one `execute({ tab, code })` call via `page.evaluate(...)` using native `HTMLInputElement`/`HTMLTextAreaElement`/`HTMLSelectElement` value setters + `input`/`change`/`blur` events (matching `<select>` options by value or text), and return every field\'s read-back `.value` to verify before replying.]',
    );
  }

  let header = "";
  let extractedText = "";
  if (state.attachTab && state.activeTab?.url) {
    const tag = formatTag(state.settings.tagTemplate || DEFAULTS.tagTemplate, state.activeTab);
    let pageBlock = "";
    // Skip heavy body text on pure navigation prompts when browse MCP handles the navigation directly.
    const shouldExtract = state.settings.includePageContext && !(quickNav && usesBrowseMcp);
    if (shouldExtract) {
      const extracted = await chrome.runtime
        .sendMessage({
          type: "EXTRACT_TAB_CONTEXT",
          tabId: state.activeTab.tabId,
          compact: quickNav,
        })
        .catch(() => null);
      if (extracted?.ok && extracted.formatted) {
        extractedText = extracted.formatted;
        pageBlock = `\n[Page Snapshot]\n${extractedText}\n[/Page Snapshot]`;
      }
    }
    header = `${tag}${pageBlock}\n`;
  }

  const profileBlock = formatUserProfile(state.userProfile);
  if (profileBlock && (isFormFillPrompt(rawPrompt) || (hasMultiFieldForm(extractedText) && !quickNav))) {
    hints.push(
      `[Saved User Details (use for form filling unless the user requests test/different values; do not invent missing fields)]\n${profileBlock}\n[/Saved User Details]`,
    );
  }

  const hintBlock = hints.length > 0 ? `${hints.join("\n")}\n` : "";
  return `${header}${hintBlock}${rawPrompt}`;
}

async function sendMessage() {
  const rawPrompt = ui.chatInput.value.trim();
  if (!rawPrompt || state.streaming) return;

  const agentId = state.settings.activeAgent || "opencode";
  const agentName = getAvailableChatAgents().find((a) => a.id === agentId)?.name || agentId;
  const savedAgent = state.settings.configuredAgents?.[agentId] || {};

  const finalPrompt = await buildOptimizedPrompt(rawPrompt, agentId);

  ui.chatInput.value = "";
  autoSizeInput();

  state.messages.push({ role: "user", label: "You", text: rawPrompt });
  const assistantMsg = {
    role: "assistant",
    label: agentName,
    text: "",
    status: "Working…",
    streaming: true,
    isError: false,
  };
  state.messages.push(assistantMsg);
  setStreaming(true);
  renderMessages();

  const isDirectApi = Boolean(AGENT_CATALOG.find((a) => a.id === agentId)?.directApi);
  if (isDirectApi) {
    state.abortController = new AbortController();
    try {
      const result = await runDirectChat({
        providerId: agentId,
        apiKey: state.apiKeys?.[agentId] || "",
        baseUrl: state.settings.openaiBaseUrl || DEFAULTS.openaiBaseUrl,
        model: savedAgent.model || "",
        reasoning: state.settings.reasoningEffort || "",
        history: state.messages.slice(0, -1),
        finalPrompt,
        tabId: state.activeTab?.tabId,
        signal: state.abortController.signal,
        onDelta: (text) => {
          assistantMsg.status = "";
          assistantMsg.text += text;
          renderMessages();
        },
        onStatus: (text) => {
          assistantMsg.status = text;
          renderMessages();
        },
      });
      if (result?.sessionId) state.sessionId = result.sessionId;
      assistantMsg.status = "";
      if (!assistantMsg.text) assistantMsg.text = "(Done.)";
    } catch (error) {
      if (error.name === "AbortError") {
        assistantMsg.status = "Stopped.";
      } else {
        assistantMsg.status = "";
        assistantMsg.isError = true;
        assistantMsg.text = error.message || "Direct API request failed.";
      }
    } finally {
      assistantMsg.streaming = false;
      state.abortController = null;
      setStreaming(false);
      renderMessages();
    }
    return;
  }

  if (!state.bridgeOnline && agentId === "opencode" && state.opencodeServeOnline) {
    state.abortController = new AbortController();
    try {
      await runDirectChat({
        providerId: "opencode-serve",
        baseUrl: state.settings.opencodeServeUrl || DEFAULTS.opencodeServeUrl,
        model: savedAgent.model || "",
        finalPrompt,
        signal: state.abortController.signal,
        onDelta: (text) => {
          assistantMsg.status = "";
          assistantMsg.text += text;
          renderMessages();
        },
        onStatus: (text) => {
          assistantMsg.status = text;
          renderMessages();
        },
      });
      assistantMsg.status = "";
      if (!assistantMsg.text) assistantMsg.text = "(No text output returned.)";
    } catch (error) {
      if (error.name !== "AbortError") {
        assistantMsg.isError = true;
        assistantMsg.text = error.message || "OpenCode Serve request failed.";
      }
    } finally {
      assistantMsg.streaming = false;
      state.abortController = null;
      setStreaming(false);
      renderMessages();
    }
    return;
  }

  if (!state.bridgeOnline && agentId === "ollama" && state.ollamaDirectOnline) {
    await streamDirectOllama(finalPrompt, savedAgent.model, assistantMsg);
    return;
  }

  if (!state.bridgeOnline) {
    assistantMsg.streaming = false;
    assistantMsg.status = "";
    assistantMsg.isError = true;
    assistantMsg.text =
      "No backend connected. Add an API key in Settings (OpenAI, Anthropic, Gemini), start Ollama / `opencode serve`, or run `npm run bridge` for CLI agents.";
    setStreaming(false);
    renderMessages();
    return;
  }

  const bridgeUrl = (state.settings.bridgeUrl || DEFAULTS.bridgeUrl).replace(/\/$/, "");
  const requestId = crypto.randomUUID();
  state.activeRequestId = requestId;
  state.abortController = new AbortController();

  try {
    const res = await fetch(`${bridgeUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        requestId,
        agentId,
        message: finalPrompt,
        sessionId: state.sessionId,
        model: savedAgent.model || "",
        reasoning: getAgentReasoningLevels(agentId).includes(state.settings.reasoningEffort || "")
          ? state.settings.reasoningEffort || ""
          : "",
        ollamaUrl: state.settings.ollamaUrl || DEFAULTS.ollamaUrl,
        history:
          agentId === "ollama"
            ? state.messages.slice(0, -1).map((m, idx, arr) => ({
                role: m.role,
                content: idx === arr.length - 1 ? finalPrompt : m.text,
              }))
            : undefined,
      }),
      signal: state.abortController.signal,
    });

    if (!res.ok || !res.body) throw new Error(`Bridge returned HTTP ${res.status}`);

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const frames = buffer.split("\n\n");
      buffer = frames.pop() || "";

      for (const frame of frames) {
        let eventName = "message";
        let dataLine = "";
        for (const line of frame.split("\n")) {
          if (line.startsWith("event:")) eventName = line.slice(6).trim();
          else if (line.startsWith("data:")) dataLine += line.slice(5).trim();
        }
        if (!dataLine) continue;

        let payload = {};
        try {
          payload = JSON.parse(dataLine);
        } catch {
          continue;
        }

        if (eventName === "delta" && payload.text) {
          assistantMsg.status = "";
          assistantMsg.text += payload.text;
          renderMessages();
        } else if (eventName === "status" && payload.text) {
          assistantMsg.status = payload.text;
          renderMessages();
        } else if (eventName === "done") {
          if (payload.sessionId) state.sessionId = payload.sessionId;
          assistantMsg.status = "";
          assistantMsg.streaming = false;
          if (!assistantMsg.text) assistantMsg.text = "(No text output returned.)";
          renderMessages();
        } else if (eventName === "error") {
          assistantMsg.status = "";
          assistantMsg.streaming = false;
          assistantMsg.isError = true;
          assistantMsg.text = payload.message || "Agent returned an error.";
          renderMessages();
        }
      }
    }
  } catch (error) {
    if (error.name === "AbortError") {
      assistantMsg.status = "Stopped.";
    } else {
      assistantMsg.status = "";
      assistantMsg.isError = true;
      assistantMsg.text = error.message || "Failed to reach local bridge.";
    }
  } finally {
    assistantMsg.streaming = false;
    state.abortController = null;
    state.activeRequestId = "";
    setStreaming(false);
    renderMessages();
  }
}

async function streamDirectOllama(finalPrompt, configuredModel, assistantMsg) {
  const ollamaUrl = (state.settings.ollamaUrl || DEFAULTS.ollamaUrl).replace(/\/$/, "");
  const model = configuredModel || state.ollamaModels[0];
  if (!model) {
    assistantMsg.streaming = false;
    assistantMsg.status = "";
    assistantMsg.isError = true;
    assistantMsg.text = "No Ollama model installed.";
    setStreaming(false);
    renderMessages();
    return;
  }

  state.abortController = new AbortController();
  try {
    const history = state.messages.slice(0, -1).map((m, i, arr) => ({
      role: m.role,
      content: i === arr.length - 1 ? finalPrompt : m.text,
    }));

    const res = await fetch(`${ollamaUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, messages: history, stream: true }),
      signal: state.abortController.signal,
    });

    if (!res.ok || !res.body) throw new Error(`Ollama returned HTTP ${res.status}`);

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const chunk = JSON.parse(line);
          if (chunk.message?.content) {
            assistantMsg.status = "";
            assistantMsg.text += chunk.message.content;
            renderMessages();
          }
        } catch {
          /* skip */
        }
      }
    }
  } catch (error) {
    if (error.name !== "AbortError") {
      assistantMsg.isError = true;
      assistantMsg.text = error.message || String(error);
    }
  } finally {
    assistantMsg.streaming = false;
    assistantMsg.status = "";
    state.abortController = null;
    setStreaming(false);
    renderMessages();
  }
}

function abortActiveStream() {
  if (!state.streaming) return;
  const reqId = state.activeRequestId;
  state.abortController?.abort();
  if (reqId && state.bridgeOnline) {
    const bridgeUrl = (state.settings.bridgeUrl || DEFAULTS.bridgeUrl).replace(/\/$/, "");
    fetch(`${bridgeUrl}/api/chat/abort`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requestId: reqId }),
    }).catch(() => {});
  }
}

function setStreaming(streaming) {
  state.streaming = streaming;
  ui.sendBtn.textContent = streaming ? "Stop" : "Send";
  ui.sendBtn.classList.toggle("is-stop", streaming);
  // Keep focus and stray keystrokes out of the side panel composer while an agent drives the page.
  ui.chatInput.readOnly = Boolean(streaming);
  if (streaming) ui.chatInput.blur();
  chrome.runtime
    .sendMessage({ type: "AGENT_RUN_STATE", active: Boolean(streaming) })
    .catch(() => {});
}

// ---------------------------------------------------------------------------
// Embedded Web UI mode (T3 Code iframe)
// ---------------------------------------------------------------------------

async function probeEmbedServer({ loadFrame = false } = {}) {
  clearTimeout(state.probeTimer);

  const url = state.settings.t3Url || DEFAULTS.t3Url;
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
  } catch {
    reachable = false;
  } finally {
    clearTimeout(timeout);
  }

  if (reachable && loadFrame) {
    await chrome.runtime.sendMessage({ type: "SYNC_T3_COOKIES", url }).catch(() => {});
  }

  setEmbedOnline(reachable, { loadFrame });

  if (!reachable && state.settings.mode === "embed") {
    state.probeTimer = setTimeout(() => probeEmbedServer({ loadFrame: true }), PROBE_RETRY_MS);
  }
}

function setEmbedOnline(online, { loadFrame = false } = {}) {
  state.online = online;
  ui.offline.hidden = online;
  ui.frame.hidden = !online;
  setStatusDot(online ? "online" : "offline", online ? "Web UI connected" : "Web UI offline");

  if (online && loadFrame) {
    const url = state.settings.t3Url || DEFAULTS.t3Url;
    if (ui.frame.dataset.url !== url) {
      ui.frame.dataset.url = url;
      ui.frame.src = url;
    }
  }
}

async function publishManualTab() {
  ui.insertNow.disabled = true;
  try {
    const response = await chrome.runtime.sendMessage({
      type: "PUBLISH_ACTIVE_TAB",
      reason: "manual",
    });
    if (response?.ok) {
      toast("Active tab sent to prompt.");
    } else {
      toast(response?.error || "No valid tab to insert.", true);
    }
  } catch {
    toast("Service worker unreachable. Reopen the side panel.", true);
  } finally {
    ui.insertNow.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function fetchJson(url, timeoutMs = 2000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { cache: "no-store", signal: controller.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function escapeHtml(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function renderMarkdownLite(text) {
  const escaped = escapeHtml(text);
  const withBlocks = escaped.replace(/```[^\n]*\n([\s\S]*?)```/g, (_m, code) => `<pre><code>${code}</code></pre>`);
  const withInline = withBlocks.replace(/`([^`\n]+)`/g, "<code>$1</code>");
  const withLinks = withInline.replace(
    /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
    '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>',
  );
  return withLinks.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
}

function bindTooltips() {
  const tip = ui.customTooltip;
  if (!tip) return;
  let activeEl = null;

  const show = (el) => {
    const text = el?.dataset?.tooltip;
    if (!text) return hide();
    activeEl = el;
    tip.textContent = text;
    tip.hidden = false;

    const rect = el.getBoundingClientRect();
    const tipRect = tip.getBoundingClientRect();
    const left = Math.max(8, Math.min(rect.left + rect.width / 2 - tipRect.width / 2, window.innerWidth - tipRect.width - 8));
    const top = Math.max(8, rect.top - tipRect.height - 8);
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
  };

  const hide = () => {
    activeEl = null;
    tip.hidden = true;
  };

  document.addEventListener("pointerover", (e) => {
    const target = e.target?.closest?.("[data-tooltip]");
    if (target) show(target);
  });
  document.addEventListener("pointerout", (e) => {
    if (!activeEl) return;
    const related = e.relatedTarget?.closest?.("[data-tooltip]");
    if (related !== activeEl) hide();
  });
  document.addEventListener("focusin", (e) => {
    const target = e.target?.closest?.("[data-tooltip]");
    if (target) show(target);
  });
  document.addEventListener("focusout", hide);
  document.addEventListener("pointerdown", hide);
}

function toast(message, isError = false) {
  clearTimeout(state.toastTimer);
  ui.toast.textContent = message;
  ui.toast.classList.toggle("is-error", isError);
  ui.toast.classList.add("is-visible");
  state.toastTimer = setTimeout(() => ui.toast.classList.remove("is-visible"), TOAST_MS);
}
