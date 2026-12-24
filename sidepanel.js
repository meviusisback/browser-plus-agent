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
  BRIDGE_TOKEN_KEY,
  DEFAULTS,
  PROFILE_DEFAULTS,
  USER_PROFILE_KEY,
  agentSupportsProfiles,
  buildBridgeHeaders,
  formatTag,
  formatUserProfile,
  getAgentProfileKind,
  wrapUntrustedPageSnapshot,
} from "./lib/config.js";
import {
  findShortcutAction,
  formatShortcut,
  mergeShortcuts,
  parseShortcut,
  shortcutFromKeyboardEvent,
  toAriaShortcut,
} from "./lib/shortcuts.js";
import { buildToolConfirmationView, runDirectChat } from "./lib/direct-llm.js";
import { TURN_CONTEXT_LIMITS, boundTurnHistory, resolveReasoningEffort } from "./lib/latency.js";
import { escapeHtml, renderMarkdownLite } from "./lib/markdown.js";
import {
  ARDIA_OLD_BRIDGE_MESSAGE,
  ARDIA_OLD_BRIDGE_RESTART_HINT,
  ARDIA_QUICK_COMMANDS_TEXT,
  ARDIA_TAB_ID_CLIENT_RE,
  BROWSER_CONTROL_AUTO_DESCRIPTION,
  BROWSER_CONTROL_PROVIDER_LABELS,
  buildPromptWithProviderInstruction,
  classifyArdiaStatusResponse,
  cleanupArdiaProbeStorageKeys,
  copyTextWithFallback,
  detectInsideArdiaForPage,
  formatDetectedEnvironment,
  getActiveArdiaTabId,
  getArdiaStatusView,
  getProviderAgentSnippet,
  getProviderSnippetButtonLabel,
  getProviderSnippetName,
  normalizeBrowserControlProvider,
  resolveEffectiveBrowserControlProvider,
  shouldIncludeOpenCodeMcpHint,
  shouldShowArdiaUi,
  shouldShowBrowseChip,
} from "./lib/ardia.js";
import { isWebLookupPrompt } from "./lib/web-tools.js";
import { createWorkflowUI } from "./lib/workflow-ui.js";
import { WORKFLOWS_KEY } from "./lib/workflows.js";
import {
  ALLOWED_IMAGE_MIME_TYPES,
  MAX_SCREENSHOT_ATTACHMENTS,
  MAX_SCREENSHOT_DIMENSION,
  OVERLAY_AGENTS_KEY,
  PENDING_SCREENSHOT_KEY,
  sanitizeScreenshotAttachment,
} from "./lib/screenshot.js";
import {
  activityFromPrompt,
  activityFromStatus,
  sanitizeTakeoverActivity,
} from "./lib/takeover-activity.js";

const PROBE_TIMEOUT_MS = 2500;
const PROBE_RETRY_MS = 15000;
const TOAST_MS = 2600;
const LAST_SESSION_KEY = "lastChatSession";
const FOCUS_COMPOSER_KEY = "focusComposerPending";
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_SAVED_MESSAGES = 100;

/**
 * L4: hard ceiling on one streamed assistant message.
 *
 * Generous (a 250k-character answer is far beyond any useful reply) but firm
 * enough that a runaway backend stream cannot exhaust side-panel memory or make
 * the thread impossible to re-render. Anything past it is dropped and the reply
 * ends with ASSISTANT_TRUNCATION_MARKER exactly once.
 */
const MAX_ASSISTANT_MESSAGE_CHARS = 250_000;
const ASSISTANT_TRUNCATION_MARKER = "\n\n[Response truncated: maximum message length reached]";
// Adaptive repaint window for streaming deltas (see computeStreamRenderInterval).
const STREAM_RENDER_MIN_INTERVAL_MS = 60;
const STREAM_RENDER_MAX_INTERVAL_MS = 320;
const STREAM_RENDER_MIN_CHARS = 4_000;
const STREAM_RENDER_MAX_CHARS = 200_000;
const sessionStorageArea = chrome.storage.session || null;
const overlayStorageArea = sessionStorageArea || chrome.storage.local;
const SELF_EXT_PREFIX = chrome.runtime.getURL("");

/** Active page interactions that agents can execute via `browse` MCP. */
const BROWSE_ACTIONS = [
  {
    id: "fill-form",
    eyebrow: "FORM",
    title: "Fill form",
    desc: "Inspect fields and fill inputs",
    autoSend: false,
    prompt:
      "Inspect the form on the active page, ask me for any details you need, and fill out the fields: ",
  },
  {
    id: "complete-flow",
    eyebrow: "WORKFLOW",
    title: "Complete flow",
    desc: "Step through multi-step UI",
    autoSend: false,
    prompt:
      "Walk through and complete the current flow on the active page, pausing before any final irreversible submit. Goal: ",
  },
  {
    id: "checkout",
    eyebrow: "SHOP",
    title: "Checkout / Buy",
    desc: "Prepares cart, pauses to pay",
    autoSend: false,
    prompt:
      "Review the product or cart on this page, fill in checkout steps, and STOP right before final payment confirmation so I can review and approve. Details: ",
  },
  {
    id: "extract",
    eyebrow: "DATA",
    title: "Extract data",
    desc: "Pull table, prices or links",
    autoSend: true,
    prompt:
      "Inspect the active page and extract its main structured data, prices, or links into a clean table.",
  },
  {
    id: "summarize",
    eyebrow: "READ",
    title: "Summarize",
    desc: "Concise key takeaways",
    autoSend: true,
    prompt:
      "Read the active page and give me a concise summary with the key takeaways.",
  },
  {
    id: "act",
    eyebrow: "CONTROL",
    title: "Click & navigate",
    desc: "Tell Browse what to do",
    autoSend: false,
    prompt: "On the active page, do this: ",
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
  themeToggleIcon: document.getElementById("themeToggleIcon"),
  themeToggleLabel: document.getElementById("themeToggleLabel"),
  toolbarMenuWrap: document.getElementById("toolbarMenuWrap"),
  toolbarMenuBtn: document.getElementById("toolbarMenuBtn"),
  toolbarMenu: document.getElementById("toolbarMenu"),
  toolbarMenuWorkflowDivider: document.getElementById("toolbarMenuWorkflowDivider"),
  workflowHelpBtn: document.getElementById("workflowHelpBtn"),
  openOptions: document.getElementById("openOptions"),
  openShortcuts: document.getElementById("openShortcuts"),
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
  agentIcon: document.getElementById("agentIcon"),
  agentLabel: document.getElementById("agentLabel"),
  agentMenu: document.getElementById("agentMenu"),
  profileDropdown: document.getElementById("profileDropdown"),
  profileTrigger: document.getElementById("profileTrigger"),
  profileIcon: document.getElementById("profileIcon"),
  profileLabel: document.getElementById("profileLabel"),
  profileMenu: document.getElementById("profileMenu"),
  profileMenuTitle: document.getElementById("profileMenuTitle"),
  profileCustomInput: document.getElementById("profileCustomInput"),
  profileApplyBtn: document.getElementById("profileApplyBtn"),
  profileOptions: document.getElementById("profileOptions"),
  modelDropdown: document.getElementById("modelDropdown"),
  modelTrigger: document.getElementById("modelTrigger"),
  modelIcon: document.getElementById("modelIcon"),
  modelLabel: document.getElementById("modelLabel"),
  modelMenu: document.getElementById("modelMenu"),
  modelCustomInput: document.getElementById("modelCustomInput"),
  modelApplyBtn: document.getElementById("modelApplyBtn"),
  modelOptions: document.getElementById("modelOptions"),
  effortDivider: document.getElementById("effortDivider"),
  effortSection: document.getElementById("effortSection"),
  effortPills: document.getElementById("effortPills"),
  browsePill: document.getElementById("browsePill"),
  ardiaPill: document.getElementById("ardiaPill"),
  ardiaPanel: document.getElementById("ardiaPanel"),
  ardiaPanelClose: document.getElementById("ardiaPanelClose"),
  ardiaPanelStatus: document.getElementById("ardiaPanelStatus"),
  ardiaEffectiveProvider: document.getElementById("ardiaEffectiveProvider"),
  ardiaDetectedEnv: document.getElementById("ardiaDetectedEnv"),
  ardiaProviderSelect: document.getElementById("ardiaProviderSelect"),
  ardiaProviderHint: document.getElementById("ardiaProviderHint"),
  ardiaRefreshBtn: document.getElementById("ardiaRefreshBtn"),
  ardiaFocusActiveBtn: document.getElementById("ardiaFocusActiveBtn"),
  ardiaOpenGuideBtn: document.getElementById("ardiaOpenGuideBtn"),
  ardiaOldBridge: document.getElementById("ardiaOldBridge"),
  ardiaOldBridgeMessage: document.getElementById("ardiaOldBridgeMessage"),
  ardiaOldBridgeHint: document.getElementById("ardiaOldBridgeHint"),
  ardiaSetup: document.getElementById("ardiaSetup"),
  ardiaSetupMessage: document.getElementById("ardiaSetupMessage"),
  ardiaSetupSteps: document.getElementById("ardiaSetupSteps"),
  ardiaTabsSection: document.getElementById("ardiaTabsSection"),
  ardiaTabsList: document.getElementById("ardiaTabsList"),
  ardiaCopySnippetBtn: document.getElementById("ardiaCopySnippetBtn"),
  ardiaCopyCommandsBtn: document.getElementById("ardiaCopyCommandsBtn"),
  ardiaSnippetText: document.getElementById("ardiaSnippetText"),
  ardiaCommandsText: document.getElementById("ardiaCommandsText"),
  ardiaCopyFeedback: document.getElementById("ardiaCopyFeedback"),
  newChat: document.getElementById("newChat"),
  workflowsToggle: document.getElementById("workflowsToggle"),
  workflowsRunDot: document.getElementById("workflowsRunDot"),
  workflowRunBanner: document.getElementById("workflowRunBanner"),
  workflowPanel: document.getElementById("workflowPanel"),
  bridgeBanner: document.getElementById("bridgeBanner"),
  bridgeBannerTitle: document.getElementById("bridgeBannerTitle"),
  bridgeBannerDetail: document.getElementById("bridgeBannerDetail"),
  copyBridgeCmd: document.getElementById("copyBridgeCmd"),
  retryBridge: document.getElementById("retryBridge"),
  chatMessages: document.getElementById("chatMessages"),
  toolConfirmBar: document.getElementById("toolConfirmBar"),
  toolConfirmOrigin: document.getElementById("toolConfirmOrigin"),
  toolConfirmSummary: document.getElementById("toolConfirmSummary"),
  toolConfirmDetail: document.getElementById("toolConfirmDetail"),
  toolConfirmAllow: document.getElementById("toolConfirmAllow"),
  toolConfirmDeny: document.getElementById("toolConfirmDeny"),
  tabContext: document.getElementById("tabContext"),
  tabDot: document.getElementById("tabDot"),
  tabContextText: document.getElementById("tabContextText"),
  profileContextToggle: document.getElementById("profileContextToggle"),
  tabContextToggle: document.getElementById("tabContextToggle"),
  chatForm: document.getElementById("chatForm"),
  screenshotTray: document.getElementById("screenshotTray"),
  captureScreenshotBtn: document.getElementById("captureScreenshotBtn"),
  chatInput: document.getElementById("chatInput"),
  sendBtn: document.getElementById("sendBtn"),
  imageLightbox: document.getElementById("imageLightbox"),
  imageLightboxImg: document.getElementById("imageLightboxImg"),
  imageLightboxMeta: document.getElementById("imageLightboxMeta"),
  imageLightboxClose: document.getElementById("imageLightboxClose"),
};

const state = {
  settings: { ...DEFAULTS },
  apiKeys: {},
  bridgeToken: "",
  userProfile: { ...PROFILE_DEFAULTS },
  online: false,
  bridgeOnline: false,
  bridgeAuthFailed: false,
  bridgeOriginRejected: false,
  ollamaDirectOnline: false,
  llamaCppDirectOnline: false,
  opencodeServeOnline: false,
  opencodeServeAgents: [],
  ollamaModels: [],
  llamaCppModels: [],
  discoveredAgents: [],
  backendsProbed: false,
  browseStatus: null,
  ardiaStatus: null,
  ardiaBridgeStale: false,
  ardiaRefreshing: false,
  ardiaActivatingTabId: "",
  ardiaNotice: "",
  insideArdia: false,
  ardiaProbeNonce: "",
  ardiaProbeWritten: false,
  ardiaProbeResolved: false,
  ardiaProbeCachedResult: null,
  ardiaProbeInFlight: null,
  ardiaDetectionSettled: false,
  ardiaDetectionInFlight: null,
  effectiveBrowserProvider: "opencode",
  activeTab: null,
  attachTab: true,
  attachProfile: false,
  messages: [],
  sessionId: "",
  sessionAgentId: "",
  sessionProfile: "",
  streaming: false,
  workflowUI: null,
  workflowRunning: false,
  abortController: null,
  activeRequestId: "",
  pendingToolConfirm: null,
  embedPort: null,
  panelPort: null,
  panelClosing: false,
  agentRunPort: null,
  probeTimer: 0,
  warmupSignature: "",
  warmupAt: 0,
  browsePollTimer: 0,
  runBrowsePollTimer: 0,
  agentRunHeartbeatTimer: 0,
  runStartedAt: 0,
  runStartBrowseTabs: null,
  runFocusedTabs: new Set(),
  runFocusingTabs: new Set(),
  lastAgentActivity: "",
  toastTimer: 0,
  toolbarCollapsed: false,
  pendingScreenshots: [],
  capturingScreenshot: false,
  handledCaptureIds: new Set(),
  activeTabLive: false,
  activeTabRefreshInFlight: null,
  activeTabRefreshGeneration: 0,
};

init();

async function init() {
  try {
    state.settings = { ...DEFAULTS, ...(await chrome.storage.sync.get(DEFAULTS)) };
    const local = await chrome.storage.local.get([
      API_KEYS_KEY,
      BRIDGE_TOKEN_KEY,
      USER_PROFILE_KEY,
      LAST_SESSION_KEY,
      ACTIVE_TAB_KEY,
    ]);
    state.apiKeys = local[API_KEYS_KEY] || {};
    state.bridgeToken = String(local[BRIDGE_TOKEN_KEY] || "").trim();
    state.userProfile = { ...PROFILE_DEFAULTS, ...(local[USER_PROFILE_KEY] || {}) };
    if (local[ACTIVE_TAB_KEY] && typeof local[ACTIVE_TAB_KEY] === "object") {
      state.activeTab = local[ACTIVE_TAB_KEY];
    }
    await cleanupArdiaProbeStorageKeys({ storageLocal: chrome.storage?.local });

    let savedSession = null;
    if (state.settings.persistChatHistory) {
      const candidate = local[LAST_SESSION_KEY];
      if (candidate?.updatedAt && Date.now() - candidate.updatedAt <= SESSION_TTL_MS) {
        savedSession = candidate;
      } else if (candidate) {
        chrome.storage.local.remove(LAST_SESSION_KEY).catch(() => {});
      }
    } else {
      // Ephemeral mode: purge any leftover persisted history in storage.local.
      if (local[LAST_SESSION_KEY]) {
        chrome.storage.local.remove(LAST_SESSION_KEY).catch(() => {});
      }
      if (sessionStorageArea) {
        const sess = await sessionStorageArea.get(LAST_SESSION_KEY).catch(() => ({}));
        savedSession = sess?.[LAST_SESSION_KEY] || null;
      }
    }

    if (savedSession && Array.isArray(savedSession.messages) && savedSession.messages.length > 0) {
      state.messages = savedSession.messages.map((m) => ({
        ...m,
        images: Array.isArray(m.images)
          ? m.images.map((img) => sanitizeScreenshotAttachment(img)).filter(Boolean)
          : undefined,
        streaming: false,
        status: m.streaming ? (m.text ? "" : "Interrupted.") : m.status || "",
      }));
      if (
        savedSession.sessionId &&
        savedSession.agentId === state.settings.activeAgent &&
        (savedSession.profile || "") === getAgentProfile(state.settings.activeAgent)
      ) {
        state.sessionId = savedSession.sessionId;
        state.sessionAgentId = savedSession.agentId || "";
        state.sessionProfile = savedSession.profile || "";
      }
    }
  } catch (error) {
    console.warn("[Browse Plus Agent] Could not read settings:", error);
  }

  state.attachTab = Boolean(state.settings.autoSync);
  applyTheme(state.settings.theme);

  bindEvents();
  bindTooltips();
  renderToolbar();
  applyShortcutHints();
  consumeFocusComposerPending();
  // Paint from the cached tab immediately; the live tab lookup (which may wait
  // on the bridge's Ardia status) updates in the background without blocking UI.
  renderTabContext();
  refreshActiveTab().catch(() => {});

  state.workflowUI = createWorkflowUI({
    panelEl: ui.workflowPanel,
    bannerEl: ui.workflowRunBanner,
    toggleBtnEl: ui.workflowsToggle,
    runDotEl: ui.workflowsRunDot,
    loadWorkflows: async () => {
      const stored = await chrome.storage.local.get(WORKFLOWS_KEY);
      return stored?.[WORKFLOWS_KEY] || [];
    },
    saveWorkflows: async (list) => {
      await chrome.storage.local.set({ [WORKFLOWS_KEY]: list });
    },
    getAvailableAgents: () =>
      getAvailableChatAgents().map((a) => ({ id: a.id, name: a.name || a.id })),
    getActiveTab: async () => {
      await refreshActiveTab();
      if (state.activeTab) {
        return {
          tabId: state.activeTab.tabId,
          url: state.activeTab.url || "",
          title: state.activeTab.title || "",
        };
      }
      const tabs = await chrome.tabs
        .query({ active: true, lastFocusedWindow: true })
        .catch(() => []);
      const tab = Array.isArray(tabs) ? tabs[0] : null;
      if (tab) {
        return { tabId: tab.id, url: tab.url || "", title: tab.title || "" };
      }
      return null;
    },
    isChatBusy: () => Boolean(state.streaming),
    runAgentStep: async ({
      prompt,
      attachTab,
      includeProfile,
      agentId,
      signal,
      workflow,
      stepIndex,
      totalSteps,
    }) => {
      const result = await executeAgentPromptTurn({
        rawPrompt: prompt,
        displayPrompt: prompt,
        attachTab,
        includeProfile,
        agentIdOverride: agentId,
        userLabel: `${workflow?.name || "Workflow"} · Step ${stepIndex + 1}/${totalSteps}`,
        signal,
      });
      if (result.aborted) {
        const error = new Error(result.error || "Agent step aborted.");
        error.name = "AbortError";
        throw error;
      }
      if (!result.ok) {
        throw new Error(result.error || "Agent step failed.");
      }
      return result.text;
    },
    confirmBrowserStep: async ({ tool, args, tabId }) => {
      let boundTabId = Number.isInteger(Number(tabId)) && Number(tabId) > 0 ? Number(tabId) : 0;
      if (
        !boundTabId &&
        Number.isInteger(Number(state.activeTab?.tabId)) &&
        Number(state.activeTab.tabId) > 0
      ) {
        boundTabId = Number(state.activeTab.tabId);
      }
      if (!boundTabId) {
        const tabs = await chrome.tabs
          .query({ active: true, lastFocusedWindow: true })
          .catch(() => []);
        const tab = Array.isArray(tabs) ? tabs[0] : null;
        if (tab && Number.isInteger(Number(tab.id)) && Number(tab.id) > 0) {
          boundTabId = Number(tab.id);
        }
      }
      return requestToolConfirmation({ tool, args, tabId: boundTabId || null });
    },
    runBrowserTool: async ({ tool, args, tabId, confirmation }) => {
      const res = await chrome.runtime
        .sendMessage({
          type: "EXECUTE_BROWSER_TOOL",
          tool,
          args,
          tabId,
          confirmation,
        })
        .catch((error) => ({ ok: false, error: error?.message || String(error) }));
      if (tool === "navigate_tab" && res?.ok) {
        await refreshActiveTab();
      }
      return res;
    },
    onRunStateChange: (runState) => {
      const active =
        runState?.status === "running" || runState?.status === "paused";
      state.workflowRunning = active;
      if (active) {
        connectAgentRunPort();
        chrome.runtime.sendMessage({ type: "AGENT_RUN_STATE", active: true }).catch(() => {});
      } else if (!state.streaming) {
        disconnectAgentRunPort();
        state.lastAgentActivity = "";
        chrome.runtime.sendMessage({ type: "AGENT_RUN_STATE", active: false }).catch(() => {});
      }
    },
    toast,
  });
  await state.workflowUI.init();

  connectPanelPort();
  chrome.storage.onChanged.addListener(onStorageChanged);
  chrome.runtime.onMessage.addListener(onRuntimeMessage);

  document.addEventListener("visibilitychange", () => {
    if (state.settings.mode === "native") {
      if (!document.hidden) {
        refreshActiveTab().catch(() => {});
        refreshBrowseStatus().catch(() => {});
      }
      return;
    }
    if (state.settings.mode !== "embed") return;
    if (document.hidden) {
      disconnectEmbedPort();
      chrome.runtime.sendMessage({ type: "RESTORE_T3_COOKIES" }).catch(() => {});
    } else {
      connectEmbedPort();
      chrome.runtime
        .sendMessage({ type: "SYNC_T3_COOKIES", url: state.settings.t3Url || DEFAULTS.t3Url })
        .catch(() => {});
    }
  });

  const releasePanelLeases = () => {
    state.workflowUI?.abortRun("Panel closed.");
    disconnectPanelPort();
    disconnectEmbedPort();
    disconnectAgentRunPort();
    if (state.streaming) {
      chrome.runtime.sendMessage({ type: "AGENT_RUN_STATE", active: false }).catch(() => {});
    }
    if (state.settings.mode === "embed") {
      chrome.runtime.sendMessage({ type: "RESTORE_T3_COOKIES" }).catch(() => {});
    }
    if (!state.settings.persistChatHistory) {
      clearLastSession();
    }
  };

  window.addEventListener("pagehide", releasePanelLeases);
  window.addEventListener("beforeunload", releasePanelLeases);

  await applyMode();
  await consumePendingScreenshot();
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
  ui.openShortcuts?.addEventListener("click", () => {
    chrome.tabs
      .create({ url: chrome.runtime.getURL("options.html#shortcuts") })
      .catch(() => openOptions());
  });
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
  ui.ardiaPill?.addEventListener("click", (event) => {
    event.stopPropagation();
    if (!ui.ardiaPanel) return;
    const opening = ui.ardiaPanel.hidden;
    closePopovers();
    ui.ardiaPanel.hidden = !opening;
    ui.ardiaPill.setAttribute("aria-expanded", String(opening));
    if (opening) renderArdiaPanel();
  });
  ui.ardiaPanelClose?.addEventListener("click", () => closeArdiaPanel());
  ui.ardiaProviderSelect?.addEventListener("change", async () => {
    const provider = normalizeBrowserControlProvider(ui.ardiaProviderSelect.value);
    state.settings.browserControlProvider = provider;
    await chrome.storage.sync.set({ browserControlProvider: provider });
    await refreshArdiaEnvironment();
  });
  ui.ardiaRefreshBtn?.addEventListener("click", () => refreshArdiaStatus());
  ui.ardiaFocusActiveBtn?.addEventListener("click", () => {
    const targetId = getActiveArdiaTabId(state.ardiaStatus);
    if (targetId) activateArdiaTab(targetId);
  });
  ui.ardiaOpenGuideBtn?.addEventListener("click", openArdiaOptions);
  ui.ardiaCopySnippetBtn?.addEventListener("click", () => copyCurrentProviderSnippet());
  ui.ardiaCopyCommandsBtn?.addEventListener("click", () => copyArdiaText(ARDIA_QUICK_COMMANDS_TEXT, "quick commands"));
  ui.retry.addEventListener("click", () => probeEmbedServer({ loadFrame: true }));

  ui.toolbarMenuBtn?.addEventListener("click", (event) => {
    event.stopPropagation();
    const open = ui.toolbarMenu.hidden;
    closePopovers();
    if (open) {
      ui.toolbarMenu.hidden = false;
      ui.toolbarMenuBtn.setAttribute("aria-expanded", "true");
      ui.toolbarMenuBtn.classList.add("is-open");
    }
  });

  ui.toolbarMenu?.addEventListener("click", (event) => {
    if (event.target instanceof Element && event.target.closest(".toolbar-menu-item")) {
      closeToolbarMenu();
    }
  });

  ui.workflowHelpBtn?.addEventListener("click", () => state.workflowUI?.openHelp());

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

  ui.profileTrigger.addEventListener("click", (event) => {
    event.stopPropagation();
    const open = ui.profileMenu.hidden;
    closePopovers();
    if (open) renderProfileMenu();
    ui.profileMenu.hidden = !open;
    ui.profileTrigger.setAttribute("aria-expanded", String(open));
  });

  ui.profileApplyBtn.addEventListener("click", () => applyProfileChoice(ui.profileCustomInput.value));
  ui.profileCustomInput.addEventListener("input", () => {
    renderProfileOptionsList(ui.profileCustomInput.value.trim());
  });
  ui.profileCustomInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      applyProfileChoice(ui.profileCustomInput.value);
    }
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
    if (
      !ui.agentDropdown.contains(event.target) &&
      !ui.profileDropdown.contains(event.target) &&
      !ui.modelDropdown.contains(event.target) &&
      !ui.toolbarMenuWrap?.contains(event.target) &&
      !ui.ardiaPanel?.contains(event.target) &&
      !ui.ardiaPill?.contains(event.target)
    ) {
      closePopovers();
    }
  });

  ui.newChat.addEventListener("click", () => {
    abortActiveStream();
    state.workflowUI?.abortRun("New chat started.");
    state.workflowUI?.close();
    state.messages = [];
    state.pendingScreenshots = [];
    renderScreenshotTray();
    clearActiveSessionId();
    clearLastSession();
    ui.chatMessages.innerHTML = "";
    renderMessages();
    ui.chatInput.focus();
    // Rotate to a fresh warm CLI worker now, so the first New-chat turn is
    // isolated from the old conversation without paying a cold start.
    warmupActiveAgent({ fresh: true });
  });

  ui.copyBridgeCmd.addEventListener("click", async () => {
    if (state.bridgeAuthFailed) {
      openOptions();
      return;
    }
    if (state.bridgeOriginRejected) {
      const envLine = `Environment=BPA_ALLOWED_EXTENSION_ID=${chrome.runtime.id}`;
      try {
        await navigator.clipboard.writeText(envLine);
        toast("Copied systemd env line.");
      } catch {
        toast(`Set ${envLine} in the bridge service.`);
      }
      return;
    }
    try {
      await navigator.clipboard.writeText("npm run bridge");
      toast("Copied `npm run bridge`.");
    } catch {
      toast("Run `npm run bridge` in the extension folder.");
    }
  });

  ui.retryBridge.addEventListener("click", () => probeNativeBackends({ forceRefresh: true }));

  ui.toolConfirmAllow?.addEventListener("click", async () => {
    const pending = state.pendingToolConfirm;
    // H1: site access is requested for the tab the approval is bound to, not for
    // whichever tab happens to be active while the dialog is open.
    const approvedUrl = pending?.confirmation?.url || "";
    const granted = /^https?:/i.test(approvedUrl) ? await ensureTabHostPermission(approvedUrl) : true;
    // H1: the permission prompt can outlive the confirmation it was opened for. A
    // stale Allow click must never resolve (or deny) a superseding confirmation.
    if (state.pendingToolConfirm !== pending) return;
    if (!granted) {
      resolveToolConfirmation(false, "Site access was not granted for the confirmed tab.");
      return;
    }
    resolveToolConfirmation(true);
  });
  ui.toolConfirmDeny?.addEventListener("click", () => resolveToolConfirmation(false, "Action denied by user."));

  async function toggleFullPageContext() {
    if (!state.attachTab || !state.activeTab?.url) return;
    const next = !state.settings.includePageContext;
    if (next && state.activeTab?.url) {
      await ensureTabHostPermission(state.activeTab.url);
    }
    state.settings.includePageContext = next;
    await chrome.storage.sync.set({ includePageContext: next });
    renderTabContext();
    if (next) triggerTabPagePulse();
    toast(next ? "Live page text & forms included." : "URL & title only.");
  }

  ui.tabContext.addEventListener("click", (event) => {
    if (event.target.closest("button")) return;
    if (!state.attachTab || !state.activeTab?.url) return;
    toggleFullPageContext();
  });

  ui.tabContext.addEventListener("keydown", (event) => {
    if (event.target !== ui.tabContext) return;
    if (event.key !== "Enter" && event.key !== " ") return;
    if (!state.attachTab || !state.activeTab?.url) return;
    event.preventDefault();
    toggleFullPageContext();
  });

  ui.profileContextToggle?.addEventListener("click", () => {
    state.attachProfile = !state.attachProfile;
    renderTabContext();
    toast(
      state.attachProfile
        ? "Personal details will be attached to this next message only."
        : "Personal details detached.",
    );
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
    if (event.key === "Enter" && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
      event.preventDefault();
      if (!state.streaming) sendMessage();
    }
  });

  ui.chatInput.addEventListener("input", autoSizeInput);

  ui.captureScreenshotBtn?.addEventListener("click", (event) => {
    captureScreenshotFromTab({ full: Boolean(event.shiftKey) });
  });

  ui.chatInput.addEventListener("paste", async (event) => {
    const items = Array.from(event.clipboardData?.items || []);
    const imageItems = items.filter(
      (item) => item.kind === "file" && ALLOWED_IMAGE_MIME_TYPES.has(String(item.type || "").toLowerCase()),
    );
    if (imageItems.length === 0) return;
    event.preventDefault();
    for (const item of imageItems) {
      const file = item.getAsFile();
      if (!file) continue;
      const att = await imageFileToAttachment(file, "paste").catch(() => null);
      if (!att) {
        toast("Could not process pasted image.", true);
        continue;
      }
      if (!addPendingScreenshot(att)) break;
    }
  });

  ui.chatForm.addEventListener("dragover", (event) => {
    if (!Array.from(event.dataTransfer?.types || []).includes("Files")) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    ui.chatForm.classList.add("is-dragover");
  });

  ui.chatForm.addEventListener("dragleave", (event) => {
    if (event.relatedTarget && ui.chatForm.contains(event.relatedTarget)) return;
    ui.chatForm.classList.remove("is-dragover");
  });

  ui.chatForm.addEventListener("drop", async (event) => {
    ui.chatForm.classList.remove("is-dragover");
    const files = Array.from(event.dataTransfer?.files || []);
    const imageFiles = files.filter((f) =>
      ALLOWED_IMAGE_MIME_TYPES.has(String(f.type || "").toLowerCase()),
    );
    if (imageFiles.length === 0) {
      if (files.length > 0) {
        event.preventDefault();
        toast("Only PNG, JPEG, and WebP images are supported.", true);
      }
      return;
    }
    event.preventDefault();
    for (const file of imageFiles) {
      const att = await imageFileToAttachment(file, "drop").catch(() => null);
      if (!att) {
        toast(`Could not load ${file.name || "image"}.`, true);
        continue;
      }
      if (!addPendingScreenshot(att)) break;
    }
  });

  ui.imageLightboxClose?.addEventListener("click", closeImageLightbox);
  ui.imageLightbox?.addEventListener("click", (event) => {
    if (event.target === ui.imageLightbox) closeImageLightbox();
  });
  bindShortcutKeys();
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
  await consumePendingScreenshot();
}

function renderToolbar() {
  const isNative = state.settings.mode === "native";
  ui.autoSync.checked = Boolean(state.settings.autoSync);

  // Keep toolbar lean: + Tab is only needed in Embedded Web UI mode; + New is Chat-only.
  ui.insertNow.hidden = isNative;
  ui.newChat.hidden = !isNative;
  if (ui.workflowsToggle) ui.workflowsToggle.hidden = !isNative;
  if (ui.workflowHelpBtn) ui.workflowHelpBtn.hidden = !isNative;
  if (ui.toolbarMenuWorkflowDivider) ui.toolbarMenuWorkflowDivider.hidden = !isNative;
}

const SUN_ICON_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" /></svg>';
const MOON_ICON_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" /></svg>';

function applyTheme(theme) {
  const value = theme === "dark" ? "dark" : "light";
  document.documentElement.dataset.theme = value;
  if (ui.themeToggle) {
    if (ui.themeToggleIcon) {
      ui.themeToggleIcon.innerHTML = value === "dark" ? SUN_ICON_SVG : MOON_ICON_SVG;
    }
    if (ui.themeToggleLabel) {
      ui.themeToggleLabel.textContent = value === "dark" ? "Light mode" : "Dark mode";
    }
    ui.themeToggle.title = value === "dark" ? "Switch to light mode" : "Switch to dark mode";
  }
  syncOverlayAgentsMeta();
}

function connectPanelPort() {
  if (state.panelPort || state.panelClosing) return;
  try {
    const port = chrome.runtime.connect({ name: "side-panel" });
    state.panelPort = port;
    port.onDisconnect.addListener(() => {
      if (state.panelPort === port) state.panelPort = null;
      if (!state.panelClosing) {
        setTimeout(() => {
          if (!state.panelClosing) connectPanelPort();
        }, 500);
      }
    });
  } catch {
    state.panelPort = null;
  }
}

function disconnectPanelPort() {
  state.panelClosing = true;
  const port = state.panelPort;
  state.panelPort = null;
  if (port) {
    try {
      port.disconnect();
    } catch {
      /* ignore */
    }
  }
}

function connectEmbedPort() {
  if (state.embedPort) return;
  try {
    const port = chrome.runtime.connect({ name: "embed-panel" });
    state.embedPort = port;
    port.onDisconnect.addListener(() => {
      if (state.embedPort === port) state.embedPort = null;
      if (state.settings.mode === "embed" && !document.hidden) {
        setTimeout(() => {
          if (state.settings.mode === "embed") connectEmbedPort();
        }, 500);
      }
    });
  } catch {
    state.embedPort = null;
  }
}

function disconnectEmbedPort() {
  const port = state.embedPort;
  state.embedPort = null;
  if (port) {
    try {
      port.disconnect();
    } catch {
      /* ignore */
    }
  }
}

async function applyMode() {
  clearTimeout(state.probeTimer);
  clearInterval(state.browsePollTimer);
  const isNative = state.settings.mode === "native";

  ui.nativeView.hidden = !isNative;
  if (isNative) {
    disconnectEmbedPort();
    ui.frame.hidden = true;
    ui.frame.dataset.url = "";
    if (ui.frame.src && ui.frame.src !== "about:blank") ui.frame.src = "about:blank";
    ui.offline.hidden = true;
    // Fire warmup immediately so the bridge can pre-spawn the CLI worker while
    // backend discovery (/api/discover) is still in flight.
    warmupActiveAgent({ eager: true });
    renderAgentSelect();
    renderTabContext();
    renderMessages();
    // Fast local/health probes paint immediately; slow /api/discover finishes in
    // the background instead of blocking the first usable frame of the panel.
    probeNativeBackends({ nonBlocking: true }).catch(() => {});
    state.browsePollTimer = setInterval(() => {
      if (!document.hidden) refreshBrowseStatus().catch(() => {});
    }, 2000);
  } else {
    state.workflowUI?.close();
    connectEmbedPort();
    if (state.bridgeOnline) warmupActiveAgent();
    await probeEmbedServer({ loadFrame: true });
  }
}

function onStorageChanged(changes, area) {
  if (area === "sync") {
    let modeChanged = false;
    let embedUrlChanged = false;
    let bridgeChanged = false;
    let providerChanged = false;
    let reasoningChanged = false;

    for (const [key, { newValue }] of Object.entries(changes)) {
      if (key in DEFAULTS) state.settings[key] = newValue;
      if (key === "shortcuts") applyShortcutHints();
      if (key === "browserControlProvider") {
        state.settings.browserControlProvider = normalizeBrowserControlProvider(newValue);
        providerChanged = true;
      }
      if (key === "theme") applyTheme(newValue);
      if (key === "reasoningEffort") reasoningChanged = true;
      if (key === "includePageContext") renderTabContext();
      if (key === "persistChatHistory" && !newValue) {
        chrome.storage.local.remove(LAST_SESSION_KEY).catch(() => {});
      }
      if (key === "autoSync") {
        state.attachTab = Boolean(newValue);
        renderTabContext();
      }
      if (key === "mode") modeChanged = true;
      if (key === "t3Url") embedUrlChanged = true;
      if (key === "bridgeUrl" || key === "configuredAgents" || key === "activeAgent" || key === "favouriteAgent") {
        bridgeChanged = true;
      }
    }

    renderToolbar();
    if (reasoningChanged) {
      renderModelMenu();
      if (state.settings.mode === "native" && state.bridgeOnline) warmupActiveAgent();
    }
    if (providerChanged) {
      refreshArdiaEnvironment().catch(() => {});
    }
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

  if (area === "local" && changes[WORKFLOWS_KEY]) {
    state.workflowUI?.reloadWorkflows(changes[WORKFLOWS_KEY].newValue || []);
  }

  if (area === "local" && changes[USER_PROFILE_KEY]) {
    state.userProfile = { ...PROFILE_DEFAULTS, ...(changes[USER_PROFILE_KEY].newValue || {}) };
    if (!formatUserProfile(state.userProfile)) state.attachProfile = false;
    renderTabContext();
    return;
  }

  if (area === "local" && changes[BRIDGE_TOKEN_KEY]) {
    state.bridgeToken = String(changes[BRIDGE_TOKEN_KEY].newValue || "").trim();
    if (state.settings.mode === "native") {
      probeNativeBackends({ forceRefresh: true });
    }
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

/** `chrome-extension://<id>` for this extension (URL.origin cannot derive it). */
function extensionOrigin() {
  return String(SELF_EXT_PREFIX || "").replace(/\/+$/, "");
}

/** Origin of a sender, tolerating the chrome-extension: scheme and missing urls. */
function senderOrigin(sender) {
  if (typeof sender?.origin === "string" && sender.origin) return sender.origin;
  if (typeof sender?.url !== "string" || !sender.url) return "";
  if (sender.url.startsWith(SELF_EXT_PREFIX)) return extensionOrigin();
  try {
    return new URL(sender.url).origin;
  } catch {
    return "";
  }
}

/** Target origin of the configured embedded Web UI. */
function configuredT3Origin() {
  try {
    return new URL(state.settings.t3Url || DEFAULTS.t3Url).origin;
  } catch {
    return "";
  }
}

/**
 * Privileged channels (SCREENSHOT_CAPTURED / ACTIVE_TAB_CHANGED) are only ever
 * sent by this extension's own pages or its service worker. Content scripts
 * always arrive with a `sender.tab`, and Chrome omits `sender.url` for messages
 * sent by the extension service worker - so an absent url is trusted only when
 * the sender is not a tab sender.
 */
function isTrustedExtensionPage(sender) {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  if (sender.tab && !(typeof sender.tab.url === "string" && sender.tab.url.startsWith(SELF_EXT_PREFIX))) {
    return false;
  }
  if (typeof sender.url === "string" && sender.url) {
    if (!sender.url.startsWith(SELF_EXT_PREFIX)) return false;
  } else if (sender.tab) {
    return false;
  }
  const origin = senderOrigin(sender);
  return !origin || origin === extensionOrigin();
}

/**
 * Only the embedded T3 page's content script may report CONTENT_INJECT_STATUS:
 * it must carry this extension's id and come from the exact configured origin.
 */
function isTrustedEmbedContentSender(sender) {
  if (sender?.id !== chrome.runtime.id) return false;
  if (state.settings.mode !== "embed") return false;
  const targetOrigin = configuredT3Origin();
  if (!targetOrigin) return false;
  return senderOrigin(sender) === targetOrigin;
}

function onRuntimeMessage(message, sender) {
  const type = message?.type;
  if (typeof type !== "string") return false;

  // The embed content script is the only non-extension context allowed to post
  // here, and only for its own status channel.
  if (type === "CONTENT_INJECT_STATUS") {
    if (!isTrustedEmbedContentSender(sender)) return false;
    if (!message.ok) {
      toast("Prompt not found in Web UI: open a chat and try again.", true);
    } else if (message.reason === "manual") {
      toast("Active tab inserted into prompt.");
    }
    return false;
  }

  // Everything else is a privileged background -> side panel channel.
  if (!isTrustedExtensionPage(sender)) return false;

  if (type === "FOCUS_COMPOSER") {
    chrome.storage.session?.remove(FOCUS_COMPOSER_KEY).catch(() => {});
    focusComposer();
    return false;
  }

  if (type === "SCREENSHOT_CAPTURED") {
    overlayStorageArea.remove(PENDING_SCREENSHOT_KEY).catch(() => {});
    handleCapturedScreenshotPayload(message.payload);
    return false;
  }

  if (type === "ACTIVE_TAB_CHANGED") {
    state.activeTab = message.tab || null;
    if (state.settings.autoSync) state.attachTab = true;
    renderTabContext();
    renderBrowsePill();
    flashDot();
    return false;
  }

  return false;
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

async function refreshActiveTab({ strict = false } = {}) {
  // Single-flight: concurrent paint/turn refreshes share one IPC lookup so an
  // older response can never overlap and overwrite a newer live tab.
  if (state.activeTabRefreshInFlight) return state.activeTabRefreshInFlight;
  const generation = (Number(state.activeTabRefreshGeneration) || 0) + 1;
  state.activeTabRefreshGeneration = generation;
  const run = (async () => {
    let liveTab = null;
    let live = false;
    let fallbackTab = null;
    try {
      const res = await chrome.runtime.sendMessage({ type: "GET_ACTIVE_TAB" });
      if (res?.injectable && res.tab) {
        liveTab = res.tab;
        live = true;
      } else if (!strict) {
        const local = await chrome.storage.local.get(ACTIVE_TAB_KEY).catch(() => ({}));
        fallbackTab = local?.[ACTIVE_TAB_KEY] || null;
      }
    } catch {
      if (!strict) {
        const local = await chrome.storage.local.get(ACTIVE_TAB_KEY).catch(() => ({}));
        fallbackTab = local?.[ACTIVE_TAB_KEY] || null;
      }
    }
    // Generation guard: only the newest refresh may publish state.
    if (generation !== state.activeTabRefreshGeneration) return false;
    if (live && liveTab) {
      state.activeTab = liveTab;
      state.activeTabLive = true;
    } else if (strict) {
      state.activeTab = null;
      state.activeTabLive = false;
    } else {
      state.activeTab = fallbackTab;
      state.activeTabLive = false;
    }
    renderTabContext();
    return live;
  })();
  const tracked = run.finally(() => {
    if (state.activeTabRefreshInFlight === tracked) state.activeTabRefreshInFlight = null;
  });
  state.activeTabRefreshInFlight = tracked;
  return tracked;
}

/**
 * Resolve a live active tab for the send path (never the paint-only cache).
 * Awaits the in-flight startup refresh; otherwise performs a strict refresh.
 * On failure clears the tab context so the turn is sent without stale tab data.
 */
async function resolveLiveTabForSend() {
  const inflight = state.activeTabRefreshInFlight;
  if (inflight) {
    const ok = await inflight.catch(() => false);
    if (ok && state.activeTabLive && state.activeTab) return state.activeTab;
    state.activeTab = null;
    state.activeTabLive = false;
    renderTabContext();
    return null;
  }
  const ok = await refreshActiveTab({ strict: true }).catch(() => false);
  if (ok && state.activeTabLive && state.activeTab) return state.activeTab;
  state.activeTab = null;
  state.activeTabLive = false;
  renderTabContext();
  return null;
}

/**
 * Capture one live tab for a turn: needed when the prompt attaches the tab or
 * when built-in tools will bind to it (even if tab attachment is off). Returns
 * a local bound tab/id so later state refreshes cannot swap the turn target.
 */
async function resolveTurnTab({ attachTab = false, needsTools = false } = {}) {
  const wantsAttach = Boolean(attachTab);
  if (!wantsAttach && !needsTools) {
    return { attachTab: false, boundTab: null, boundTabId: null };
  }
  const liveTab = await resolveLiveTabForSend();
  if (!liveTab) {
    state.activeTab = null;
    state.activeTabLive = false;
    return { attachTab: false, boundTab: null, boundTabId: null };
  }
  state.activeTab = liveTab;
  state.activeTabLive = true;
  const numericId = Number(liveTab.tabId);
  const boundTabId = Number.isInteger(numericId) && numericId > 0 ? numericId : null;
  return { attachTab: wantsAttach, boundTab: liveTab, boundTabId };
}

function triggerTabPagePulse() {
  ui.tabContext.classList.remove("is-page-pulse");
  void ui.tabContext.offsetWidth;
  ui.tabContext.classList.add("is-page-pulse");
}

ui.tabContext?.addEventListener("animationend", (event) => {
  if (event.target === ui.tabContext && event.animationName === "tabBloom") {
    ui.tabContext.classList.remove("is-page-pulse");
  }
});

function renderTabContext() {
  const attached = Boolean(state.attachTab && state.activeTab?.url);
  const includePage = Boolean(state.settings.includePageContext);
  const hasSavedProfile = Boolean(formatUserProfile(state.userProfile));
  ui.tabContext.classList.toggle("is-attached", attached);
  ui.tabContext.classList.toggle("is-page-on", attached && includePage);
  if (!attached || !includePage) {
    ui.tabContext.classList.remove("is-page-pulse");
  }
  ui.tabDot.hidden = !attached;
  ui.tabContextText.hidden = !attached;

  if (ui.profileContextToggle) {
    ui.profileContextToggle.hidden = !hasSavedProfile;
    ui.profileContextToggle.classList.toggle("is-on", state.attachProfile && hasSavedProfile);
    ui.profileContextToggle.textContent = state.attachProfile ? "Profile" : "+Profile";
    ui.profileContextToggle.dataset.tooltip = state.attachProfile
      ? "Saved personal details WILL be attached to your next message (resets to OFF after sending).\n\nClick to detach."
      : "Personal details are NOT attached (safe default).\n\nClick to explicitly include saved personal details in your next message only.";
    ui.profileContextToggle.removeAttribute("title");
  }

  if (attached) {
    let host = "";
    try {
      host = new URL(state.activeTab.url).hostname;
    } catch {
      host = state.activeTab.url;
    }
    const label = state.activeTab.title ? `${state.activeTab.title} · ${host}` : host;
    ui.tabContextText.textContent = label;
    delete ui.tabContextText.dataset.tooltip;
    ui.tabContextText.removeAttribute("title");
    ui.tabContext.setAttribute("role", "button");
    ui.tabContext.setAttribute("tabindex", "0");
    ui.tabContext.setAttribute("aria-pressed", String(includePage));
    ui.tabContext.dataset.tooltip = includePage
      ? `${state.activeTab.url}\n\nFull Page Snapshot is ON:\nSends visible text, headings, selection, and non-sensitive form controls.\n\nClick this tab to send URL & title only.`
      : `${state.activeTab.url}\n\nURL & title only (default).\n\nClick this tab to send the full page text, selection, and form controls.`;
    ui.tabContext.removeAttribute("title");
    ui.tabContextToggle.textContent = "×";
    ui.tabContextToggle.dataset.tooltip = "Detach active tab";
    ui.tabContextToggle.removeAttribute("title");
  } else {
    ui.tabContextText.textContent = "";
    delete ui.tabContextText.dataset.tooltip;
    delete ui.tabContext.dataset.tooltip;
    ui.tabContext.removeAttribute("role");
    ui.tabContext.removeAttribute("tabindex");
    ui.tabContext.removeAttribute("aria-pressed");
    ui.tabContextToggle.textContent = "Attach tab";
    ui.tabContextToggle.dataset.tooltip = "Attach active browser tab";
    ui.tabContextToggle.removeAttribute("title");
  }
}

// ---------------------------------------------------------------------------
// Native multi-agent backend mode
// ---------------------------------------------------------------------------

function bridgeHeaders(targetUrl, extra = {}) {
  return buildBridgeHeaders(targetUrl, state.bridgeToken, extra);
}

async function fetchBridgeJson(url, timeoutMs = 2000, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      cache: "no-store",
      method: options.method || "GET",
      headers: bridgeHeaders(url, options.headers || {}),
      body: options.body,
      signal: controller.signal,
    });
    if (res.status === 401) {
      return { ok: false, unauthorized: true };
    }
    if (res.status === 403) {
      return { ok: false, forbidden: true };
    }
    if (!res.ok) {
      // Preserve a structured error body (e.g. Ardia CLI control off) and the HTTP status.
      const body = await res.json().catch(() => null);
      if (body && typeof body === "object" && !Array.isArray(body)) {
        return { ...body, ok: false, httpStatus: res.status };
      }
      return { ok: false, error: `HTTP ${res.status}`, httpStatus: res.status };
    }
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const FAST_BACKEND_PROBE_TIMEOUT_MS = 900;
const FULL_DISCOVERY_TIMEOUT_MS = 12000;

async function probeNativeBackends({ forceRefresh = false, nonBlocking = false } = {}) {
  const wasBridgeOnline = state.bridgeOnline;
  const bridgeUrl = (state.settings.bridgeUrl || DEFAULTS.bridgeUrl).replace(/\/$/, "");
  const ollamaUrl = (state.settings.ollamaUrl || DEFAULTS.ollamaUrl).replace(/\/$/, "");
  const llamaCppUrl = (state.settings.llamaCppUrl || DEFAULTS.llamaCppUrl).replace(/\/$/, "");
  const opencodeUrl = (state.settings.opencodeServeUrl || DEFAULTS.opencodeServeUrl).replace(/\/$/, "");
  const discoverUrl = `${bridgeUrl}/api/discover${forceRefresh ? "?refresh=1" : ""}`;

  // Kick off the potentially slow CLI/model discovery immediately, but never
  // make the first usable UI frame wait for it: fast health + local probes paint
  // the panel while `/api/discover` settles in the background.
  const discoverPromise = fetchBridgeJson(discoverUrl, FULL_DISCOVERY_TIMEOUT_MS);
  const [healthRes, ollamaRes, llamaCppRes, opencodeHealth, opencodeAgentsRes] = await Promise.all([
    fetchBridgeJson(`${bridgeUrl}/api/health`, FAST_BACKEND_PROBE_TIMEOUT_MS),
    fetchJson(`${ollamaUrl}/api/tags`, FAST_BACKEND_PROBE_TIMEOUT_MS),
    fetchJson(`${llamaCppUrl}/v1/models`, FAST_BACKEND_PROBE_TIMEOUT_MS),
    fetchJson(`${opencodeUrl}/global/health`, FAST_BACKEND_PROBE_TIMEOUT_MS),
    fetchJson(`${opencodeUrl}/agent`, FAST_BACKEND_PROBE_TIMEOUT_MS),
  ]);

  state.ollamaDirectOnline = Boolean(ollamaRes && Array.isArray(ollamaRes.models));
  state.llamaCppDirectOnline = Boolean(llamaCppRes && (Array.isArray(llamaCppRes.data) || Array.isArray(llamaCppRes.models)));
  state.opencodeServeOnline = Boolean(opencodeHealth);
  state.opencodeServeAgents = Array.isArray(opencodeAgentsRes)
    ? opencodeAgentsRes
        .filter((a) => a && (a.name || a.id) && a.mode !== "subagent")
        .map((a) => ({
          id: String(a.name || a.id).trim(),
          label: String(a.name || a.id).trim(),
          description: String(a.description || "").trim(),
        }))
    : [];
  state.ollamaModels = state.ollamaDirectOnline
    ? ollamaRes.models.map((m) => m.name).filter(Boolean)
    : [];
  state.llamaCppModels = state.llamaCppDirectOnline
    ? (llamaCppRes.data || llamaCppRes.models).map((m) => m.id || m.name).filter(Boolean)
    : [];

  const buildDirectApiAgents = () =>
    AGENT_CATALOG.filter((a) => a.directApi).map((a) => ({
      ...a,
      installed: Boolean(state.apiKeys?.[a.id]),
      running: Boolean(state.apiKeys?.[a.id]),
      models: a.suggestedModels || [],
      browseConfigured: Boolean(state.apiKeys?.[a.id]),
    }));

  const showBridgeUnavailable = (probeResult, directApiAgents) => {
    const hasZeroBridgeBackend =
      directApiAgents.some((a) => a.installed) ||
      state.ollamaDirectOnline ||
      state.llamaCppDirectOnline ||
      state.opencodeServeOnline;
    state.bridgeAuthFailed = Boolean(probeResult?.unauthorized);
    state.bridgeOriginRejected = Boolean(probeResult?.forbidden);
    state.bridgeOnline = false;
    state.discoveredAgents = directApiAgents;
    state.browseStatus = null;
    state.ardiaStatus = null;
    state.ardiaBridgeStale = false;
    if (state.bridgeAuthFailed) {
      ui.bridgeBanner.hidden = false;
      if (ui.bridgeBannerTitle) ui.bridgeBannerTitle.textContent = "Bridge token required";
      if (ui.bridgeBannerDetail) {
        ui.bridgeBannerDetail.textContent = "Paste the token from ~/.config/browse-plus-agent/bridge.token in Settings.";
      }
      if (ui.copyBridgeCmd) ui.copyBridgeCmd.textContent = "Settings";
      setStatusDot("warn", "Bridge running — paste auth token in Settings");
      return;
    }
    if (state.bridgeOriginRejected) {
      const envLine = `Environment=BPA_ALLOWED_EXTENSION_ID=${chrome.runtime.id}`;
      ui.bridgeBanner.hidden = false;
      if (ui.bridgeBannerTitle) ui.bridgeBannerTitle.textContent = "Bridge rejected extension origin";
      if (ui.bridgeBannerDetail) {
        ui.bridgeBannerDetail.textContent = `Add ${envLine} to the bridge service and restart it.`;
      }
      if (ui.copyBridgeCmd) ui.copyBridgeCmd.textContent = "Copy env line";
      setStatusDot("warn", "Bridge rejected this extension's origin (HTTP 403)");
      return;
    }
    if (ui.bridgeBannerTitle) ui.bridgeBannerTitle.textContent = "Bridge offline";
    if (ui.bridgeBannerDetail) {
      ui.bridgeBannerDetail.innerHTML = "Run <code>npm run bridge</code> in the extension folder.";
    }
    if (ui.copyBridgeCmd) ui.copyBridgeCmd.textContent = "Copy";
    // Standard users using Direct API keys, Ollama, or OpenCode Serve don't need the bridge banner.
    ui.bridgeBanner.hidden = hasZeroBridgeBackend;
    setStatusDot(
      hasZeroBridgeBackend ? "online" : "offline",
      hasZeroBridgeBackend ? "Direct backend ready (no bridge needed)" : "No backend connected",
    );
  };

  const fastDirectApiAgents = buildDirectApiAgents();
  if (healthRes?.ok) {
    state.bridgeAuthFailed = false;
    state.bridgeOriginRejected = false;
    state.bridgeOnline = true;
    ui.bridgeBanner.hidden = true;
    setStatusDot("online", `Bridge connected (${bridgeUrl})`);
  } else {
    showBridgeUnavailable(healthRes, fastDirectApiAgents);
    state.backendsProbed = true;
  }
  renderAgentSelect();
  renderBrowsePill();

  const applyDiscovery = async (bridgeRes) => {
    const directApiAgents = buildDirectApiAgents();
    if (bridgeRes?.ok) {
      state.bridgeAuthFailed = false;
      state.bridgeOriginRejected = false;
      state.bridgeOnline = true;
      state.discoveredAgents = [...directApiAgents, ...(bridgeRes.agents || [])];
      state.browseStatus = bridgeRes.browse || null;
      const hasArdiaField = Object.prototype.hasOwnProperty.call(bridgeRes, "ardia");
      state.ardiaStatus = bridgeRes.ardia || null;
      state.ardiaBridgeStale = !hasArdiaField;
      state.ardiaNotice = "";
      ui.bridgeBanner.hidden = true;
      setStatusDot("online", `Bridge connected (${bridgeUrl})`);
    } else {
      showBridgeUnavailable(bridgeRes, directApiAgents);
      if (bridgeRes?.unauthorized || bridgeRes?.forbidden) state.backendsProbed = true;
    }

    state.backendsProbed = true;
    renderAgentSelect();
    renderBrowsePill();
    try {
      await refreshArdiaEnvironment({
        force: forceRefresh || (!wasBridgeOnline && state.bridgeOnline),
      });
    } catch {
      /* Ardia probe failure must never block the panel */
    }
    if (state.messages.length === 0) renderMessages();
    if (state.bridgeOnline) warmupActiveAgent();
  };

  if (nonBlocking) {
    discoverPromise
      .then((bridgeRes) => applyDiscovery(bridgeRes))
      .catch(() => {});
    return { pending: true };
  }
  await applyDiscovery(await discoverPromise);
  return { pending: false };
}

function getEffectiveActiveAgentId() {
  const agents = getAvailableChatAgents();
  const desired = state.settings.activeAgent;
  if (desired && agents.some((a) => a.id === desired)) return desired;
  // Before initial backend discovery finishes, keep the saved agent so it isn't clobbered.
  if (!state.backendsProbed && desired && AGENT_CATALOG.some((a) => a.id === desired)) {
    return desired;
  }
  const fav = state.settings.favouriteAgent;
  if (fav && agents.some((a) => a.id === fav)) return fav;
  return agents[0]?.id || "opencode";
}

const WARMUP_DEDUPE_MS = 5000;

/**
 * Resolve which CLI/local agent should be pre-warmed, or "" for direct backends.
 * `eager` mode runs before discovery finishes, so it trusts the saved agent ids
 * instead of the (not yet probed) availability list.
 */
function resolveWarmupAgentId({ eager = false } = {}) {
  if (state.settings.mode !== "native") return "";
  const activeId = eager
    ? state.settings.activeAgent || state.settings.favouriteAgent || ""
    : getEffectiveActiveAgentId();
  if (!activeId) return "";
  const agent =
    getAvailableChatAgents().find((a) => a.id === activeId) ||
    AGENT_CATALOG.find((a) => a.id === activeId);
  if (!agent || agent.directApi) return "";
  return activeId;
}

function clearWarmupDedupe(signature) {
  if (state.warmupSignature !== signature) return;
  state.warmupSignature = "";
  state.warmupAt = 0;
}

function warmupActiveAgent({ eager = false, fresh = false } = {}) {
  // Eager warmup intentionally does not wait for discovery, but still needs a token.
  if (eager ? !state.bridgeToken : !state.bridgeOnline) return;
  const bridgeUrl = (state.settings.bridgeUrl || DEFAULTS.bridgeUrl).replace(/\/$/, "");
  const agentId = resolveWarmupAgentId({ eager });
  const model = agentId ? getAgentModel(agentId) : "";
  const profile = agentId ? getAgentProfile(agentId) : "";
  const level = state.settings.reasoningEffort || "";
  const reasoning = agentId
    ? resolveReasoningEffort(agentId, level, { levels: getAgentReasoningLevels(agentId) })
    : "";
  const ollamaNumCtx = state.settings.ollamaNumCtx || DEFAULTS.ollamaNumCtx;

  // Collapse the eager call and the post-discovery call into one request.
  const signature = `${agentId}|${model}|${profile}|${reasoning}|${ollamaNumCtx}${fresh ? "|fresh" : ""}`;
  const now = Date.now();
  if (signature === state.warmupSignature && now - state.warmupAt < WARMUP_DEDUPE_MS) return;
  state.warmupSignature = signature;
  state.warmupAt = now;

  fetch(`${bridgeUrl}/api/warmup`, {
    method: "POST",
    headers: bridgeHeaders(bridgeUrl, { "Content-Type": "application/json" }),
    body: JSON.stringify({ agentId, model, profile, reasoning, ollamaNumCtx, fresh }),
  })
    .then((res) => {
      // A failed warmup must not block the next attempt (bridge may still be booting).
      if (!res.ok) clearWarmupDedupe(signature);
    })
    .catch(() => clearWarmupDedupe(signature));
}

function getAvailableChatAgents() {
  const saved = state.settings.configuredAgents || {};
  const source = state.discoveredAgents.length > 0 ? state.discoveredAgents : AGENT_CATALOG;

  const list = source
    .filter((a) => a.supportsNativeChat)
    .filter((a) => {
      if (saved[a.id] && saved[a.id].enabled === false) return false;
      if (a.directApi) return Boolean(state.apiKeys?.[a.id]);
      if (state.bridgeOnline && !state.backendsProbed) return true;
      if (state.bridgeOnline) return Boolean(a.installed);
      if (a.id === "ollama") return state.ollamaDirectOnline;
      if (a.id === "llamacpp") return state.llamaCppDirectOnline;
      if (a.id === "opencode") return state.opencodeServeOnline;
      return false;
    });

  if (list.length > 0) return list;
  // When nothing is configured yet, offer the zero-bridge Direct API options + OpenCode.
  return AGENT_CATALOG.filter((a) => a.directApi || a.id === "opencode");
}

function closeToolbarMenu() {
  if (ui.toolbarMenu) ui.toolbarMenu.hidden = true;
  if (ui.toolbarMenuBtn) {
    ui.toolbarMenuBtn.setAttribute("aria-expanded", "false");
    ui.toolbarMenuBtn.classList.remove("is-open");
  }
}

function closeArdiaPanel() {
  if (ui.ardiaPanel) ui.ardiaPanel.hidden = true;
  ui.ardiaPill?.setAttribute("aria-expanded", "false");
}

function closePopovers() {
  ui.agentMenu.hidden = true;
  ui.agentTrigger.setAttribute("aria-expanded", "false");
  ui.profileMenu.hidden = true;
  ui.profileTrigger.setAttribute("aria-expanded", "false");
  ui.modelMenu.hidden = true;
  ui.modelTrigger.setAttribute("aria-expanded", "false");
  closeArdiaPanel();
  closeToolbarMenu();
}

// ---------------------------------------------------------------------------
// Keyboard shortcuts
// ---------------------------------------------------------------------------

function getShortcuts() {
  return mergeShortcuts(state.settings.shortcuts);
}

function sendButtonTitle() {
  const shortcut = getShortcuts()["send-or-stop"];
  const hint = shortcut ? ` (${formatShortcut(shortcut)})` : "";
  return state.streaming ? `Stop response${hint}` : `Send message${hint}`;
}

/** Move focus to the composer, closing any open menu first. */
function focusComposer() {
  if (state.settings.mode !== "native" || !ui.chatInput) return;
  closePopovers();
  ui.chatInput.focus();
  const end = ui.chatInput.value.length;
  ui.chatInput.setSelectionRange(end, end);
}

/**
 * The browser-wide command opens the panel and leaves a flag for it; consume
 * it once the panel is ready so a command that raced page load still focuses.
 */
async function consumeFocusComposerPending() {
  const area = chrome.storage.session;
  if (!area) return;
  const stored = await area.get(FOCUS_COMPOSER_KEY).catch(() => null);
  if (!stored?.[FOCUS_COMPOSER_KEY]) return;
  await area.remove(FOCUS_COMPOSER_KEY).catch(() => {});
  focusComposer();
}

function isTypingTarget(target) {
  if (!(target instanceof Element)) return false;
  const field = target.closest("input, textarea, select, [contenteditable]");
  if (!field) return false;
  if (field instanceof HTMLInputElement) {
    const type = (field.type || "text").toLowerCase();
    if (["button", "checkbox", "radio", "submit", "reset", "range", "color", "file"].includes(type)) {
      return false;
    }
  }
  return true;
}

function bindShortcutKeys() {
  document.addEventListener("keydown", onGlobalShortcutKeydown, true);
  // Entering the Side Panel with the keyboard (e.g. Shift+F6 in Ardia) should
  // land in the composer instead of on whatever control was focused last.
  window.addEventListener("focus", () => setTimeout(onPanelWindowFocus, 0));
}

function hasOpenPopover() {
  return Boolean(
    (ui.agentMenu && !ui.agentMenu.hidden) ||
      (ui.profileMenu && !ui.profileMenu.hidden) ||
      (ui.modelMenu && !ui.modelMenu.hidden) ||
      (ui.ardiaPanel && !ui.ardiaPanel.hidden),
  );
}

function onPanelWindowFocus() {
  if (state.settings.mode !== "native") return;
  if (ui.toolConfirmBar && !ui.toolConfirmBar.hidden) return;
  if (ui.imageLightbox && !ui.imageLightbox.hidden) return;
  if ((ui.toolbarMenu && !ui.toolbarMenu.hidden) || hasOpenPopover()) return;
  const active = document.activeElement;
  if (active === ui.chatInput) return;
  if (active instanceof HTMLElement && active.closest("input, textarea, select, [contenteditable]")) return;
  focusComposer();
}

function onGlobalShortcutKeydown(event) {
  if (event.defaultPrevented || event.isComposing || event.repeat) return;
  const combo = shortcutFromKeyboardEvent(event);
  if (!combo) return;
  const shortcuts = getShortcuts();
  const actionId = findShortcutAction(combo, shortcuts);
  if (!actionId) return;

  if (actionId === "close-or-stop") {
    if (handleEscapeShortcut()) {
      event.preventDefault();
      event.stopPropagation();
    }
    return;
  }

  const parsed = parseShortcut(shortcuts[actionId]);
  // Bare-key shortcuts should never steal keystrokes while typing.
  if (
    isTypingTarget(event.target) &&
    parsed &&
    !parsed.ctrl &&
    !parsed.alt &&
    !parsed.meta &&
    parsed.key !== "Escape"
  ) {
    return;
  }

  event.preventDefault();
  event.stopPropagation();
  runShortcutAction(actionId);
}

function handleEscapeShortcut() {
  if (ui.toolbarMenu && !ui.toolbarMenu.hidden) {
    closeToolbarMenu();
    ui.toolbarMenuBtn?.focus();
    return true;
  }
  if (ui.imageLightbox && !ui.imageLightbox.hidden) {
    closeImageLightbox();
    return true;
  }
  if (hasOpenPopover()) {
    closePopovers();
    return true;
  }
  if (state.streaming) {
    abortActiveStream();
    toast("Stopped.");
    return true;
  }
  return false;
}

function runShortcutAction(actionId) {
  switch (actionId) {
    case "focus-composer":
      focusComposer();
      return;
    case "send-or-stop":
      if (state.streaming) abortActiveStream();
      else sendMessage().catch((error) => toast(error?.message || String(error), true));
      return;
    case "new-chat":
      ui.newChat.click();
      return;
    case "attach-tab":
      ui.tabContextToggle.click();
      return;
    case "screenshot":
      captureScreenshotFromTab({ full: false }).catch(() => {});
      return;
    case "toggle-toolbar":
      setToolbarCollapsed(!state.toolbarCollapsed);
      return;
    case "toggle-theme":
      ui.themeToggle.click();
      return;
    case "refresh-panel":
      ui.refreshPanel.click();
      return;
    case "open-settings":
      openOptions();
      return;
    default:
  }
}

function setAriaShortcut(el, shortcut) {
  if (!el) return;
  const aria = toAriaShortcut(shortcut);
  if (aria) el.setAttribute("aria-keyshortcuts", aria);
  else el.removeAttribute("aria-keyshortcuts");
}

/** Reflect the current bindings in tooltips and ARIA attributes. */
function applyShortcutHints() {
  const shortcuts = getShortcuts();
  const label = (id) => (shortcuts[id] ? formatShortcut(shortcuts[id]) : "");

  if (ui.chatInput) {
    setAriaShortcut(ui.chatInput, shortcuts["focus-composer"]);
    ui.chatInput.title = label("focus-composer")
      ? `Message input (${label("focus-composer")} to focus)`
      : "Message input";
  }
  if (ui.sendBtn) {
    setAriaShortcut(ui.sendBtn, shortcuts["send-or-stop"]);
    ui.sendBtn.title = sendButtonTitle();
  }
  if (ui.captureScreenshotBtn) setAriaShortcut(ui.captureScreenshotBtn, shortcuts["screenshot"]);
  if (ui.newChat && label("new-chat")) {
    ui.newChat.title = `Start a fresh projectless chat (${label("new-chat")})`;
  }
  if (ui.tabContextToggle && label("attach-tab")) {
    ui.tabContextToggle.title = `Attach active tab (${label("attach-tab")})`;
  }
  if (ui.openShortcuts && label("open-settings")) {
    ui.openShortcuts.title = `Manage keyboard shortcuts (settings: ${label("open-settings")})`;
  }
}

function getAgentModel(agentId) {
  return state.settings.configuredAgents?.[agentId]?.model || "";
}

function getAgentProfile(agentId) {
  return state.settings.configuredAgents?.[agentId]?.profile || "";
}

function flashTriggerPicked(el) {
  if (!el) return;
  el.classList.remove("is-just-picked");
  void el.offsetWidth;
  el.classList.add("is-just-picked");
  clearTimeout(el._pickTimer);
  el._pickTimer = setTimeout(() => el.classList.remove("is-just-picked"), 480);
}

async function applyModelChoice(rawModel) {
  const agentId = getEffectiveActiveAgentId();
  const model = String(rawModel || "").trim();
  const prev = state.settings.configuredAgents?.[agentId] || {};
  state.settings.configuredAgents = {
    ...(state.settings.configuredAgents || {}),
    [agentId]: { ...prev, model },
  };
  await chrome.storage.sync.set({ configuredAgents: state.settings.configuredAgents });
  renderModelMenu();
  flashTriggerPicked(ui.modelTrigger);
  closePopovers();
  if (state.messages.length === 0) renderMessages();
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

const EFFORT_PILL_SUFFIX = {
  low: "L",
  medium: "M",
  high: "H",
  xhigh: "XH",
  max: "Max",
  minimal: "Min",
  off: "Off",
  none: "Off",
};

const AGENT_SHORT_NAMES = {
  opencode: "OpenCode",
  hermes: "Hermes",
  pi: "Pi",
  omp: "OMP",
  claude: "Claude",
  codex: "Codex",
  agy: "Antigravity",
  gemini: "Gemini",
  ollama: "Ollama",
  llamacpp: "llama.cpp",
  "openai-api": "OpenAI",
  "anthropic-api": "Anthropic",
  "gemini-api": "Gemini",
};

const BRAND_SVGS = {
  agy: `<img src="icons/antigravity.svg" alt="" />`,
  gemini: `<img src="icons/gemini.svg" alt="" />`,
  claude: `<svg viewBox="0 0 24 24" fill="none"><path d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z" fill="#D97757" fill-rule="nonzero"/></svg>`,
  openai: `<svg viewBox="0 0 24 24" fill="currentColor" fill-rule="evenodd"><path d="M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z"/></svg>`,
  opencode: `<svg viewBox="0 0 256 320" fill="none"><path fill="currentColor" opacity="0.32" d="M192 256H64V128h128z"/><path fill="currentColor" d="M192 64H64v192h128V64ZM256 320H0V0h256v320Z"/></svg>`,
  hermes: `<img src="icons/hermes.png" alt="" />`,
  pi: `<svg viewBox="0 0 800 800" fill="none"><path fill="#F09082" d="M165.29 165.29H517.36V400H400V282.65H165.29Z"/><path fill="#4D9ABF" d="M165.29 282.65H282.65V400H400V517.36H282.65V634.72H165.29Z"/><path fill="#F1BE58" d="M517.36 400H634.72V634.72H517.36Z"/></svg>`,
  omp: `<svg viewBox="0 0 120 90" fill="none"><rect x="10" y="8" width="100" height="12" rx="2" fill="currentColor"/><rect x="25" y="20" width="12" height="62" rx="2" fill="currentColor"/><rect x="75" y="20" width="12" height="45" rx="2" fill="currentColor"/><rect x="71" y="55" width="20" height="16" rx="3" fill="#f97316"/><rect x="76" y="59" width="3" height="8" rx="1" fill="#0d0d0d"/><rect x="82" y="59" width="3" height="8" rx="1" fill="#0d0d0d"/><circle cx="18" cy="14" r="2" fill="#f97316" opacity="0.8"/><circle cx="102" cy="14" r="2" fill="#f97316" opacity="0.8"/></svg>`,
  ollama: `<svg viewBox="0 0 24 24" fill="currentColor" fill-rule="evenodd"><path d="M7.905 1.09c.216.085.411.225.588.41.295.306.544.744.734 1.263.191.522.315 1.1.362 1.68a5.054 5.054 0 012.049-.636l.051-.004c.87-.07 1.73.087 2.48.474.101.053.2.11.297.17.05-.569.172-1.134.36-1.644.19-.52.439-.957.733-1.264a1.67 1.67 0 01.589-.41c.257-.1.53-.118.796-.042.401.114.745.368 1.016.737.248.337.434.769.561 1.287.23.934.27 2.163.115 3.645l.053.04.026.019c.757.576 1.284 1.397 1.563 2.35.435 1.487.216 3.155-.534 4.088l-.018.021.002.003c.417.762.67 1.567.724 2.4l.002.03c.064 1.065-.2 2.137-.814 3.19l-.007.01.01.024c.472 1.157.62 2.322.438 3.486l-.006.039a.651.651 0 01-.747.536.648.648 0 01-.54-.742c.167-1.033.01-2.069-.48-3.123a.643.643 0 01.04-.617l.004-.006c.604-.924.854-1.83.8-2.72-.046-.779-.325-1.544-.8-2.273a.644.644 0 01.18-.886l.009-.006c.243-.159.467-.565.58-1.12a4.229 4.229 0 00-.095-1.974c-.205-.7-.58-1.284-1.105-1.683-.595-.454-1.383-.673-2.38-.61a.653.653 0 01-.632-.371c-.314-.665-.772-1.141-1.343-1.436a3.288 3.288 0 00-1.772-.332c-1.245.099-2.343.801-2.67 1.686a.652.652 0 01-.61.425c-1.067.002-1.893.252-2.497.703-.522.39-.878.935-1.066 1.588a4.07 4.07 0 00-.068 1.886c.112.558.331 1.02.582 1.269l.008.007c.212.207.257.53.109.785-.36.622-.629 1.549-.673 2.44-.05 1.018.186 1.902.719 2.536l.016.019a.643.643 0 01.095.69c-.576 1.236-.753 2.252-.562 3.052a.652.652 0 01-1.269.298c-.243-1.018-.078-2.184.473-3.498l.014-.035-.008-.012a4.339 4.339 0 01-.598-1.309l-.005-.019a5.764 5.764 0 01-.177-1.785c.044-.91.278-1.842.622-2.59l.012-.026-.002-.002c-.293-.418-.51-.953-.63-1.545l-.005-.024a5.352 5.352 0 01.093-2.49c.262-.915.777-1.701 1.536-2.269.06-.045.123-.09.186-.132-.159-1.493-.119-2.73.112-3.67.127-.518.314-.95.562-1.287.27-.368.614-.622 1.015-.737.266-.076.54-.059.797.042zm4.116 9.09c.936 0 1.8.313 2.446.855.63.527 1.005 1.235 1.005 1.94 0 .888-.406 1.58-1.133 2.022-.62.375-1.451.557-2.403.557-1.009 0-1.871-.259-2.493-.734-.617-.47-.963-1.13-.963-1.845 0-.707.398-1.417 1.056-1.946.668-.537 1.55-.849 2.485-.849zm0 .896a3.07 3.07 0 00-1.916.65c-.461.37-.722.835-.722 1.25 0 .428.21.829.61 1.134.455.347 1.124.548 1.943.548.799 0 1.473-.147 1.932-.426.463-.28.7-.686.7-1.257 0-.423-.246-.89-.683-1.256-.484-.405-1.14-.643-1.864-.643zm.662 1.21l.004.004c.12.151.095.37-.056.49l-.292.23v.446a.375.375 0 01-.376.373.375.375 0 01-.376-.373v-.46l-.271-.218a.347.347 0 01-.052-.49.353.353 0 01.494-.051l.215.172.22-.174a.353.353 0 01.49.051zm-5.04-1.919c.478 0 .867.39.867.871a.87.87 0 01-.868.871.87.87 0 01-.867-.87.87.87 0 01.867-.872zm8.706 0c.48 0 .868.39.868.871a.87.87 0 01-.868.871.87.87 0 01-.867-.87.87.87 0 01.867-.872zM7.44 2.3l-.003.002a.659.659 0 00-.285.238l-.005.006c-.138.189-.258.467-.348.832-.17.692-.216 1.631-.124 2.782.43-.128.899-.208 1.404-.237l.01-.001.019-.034c.046-.082.095-.161.148-.239.123-.771.022-1.692-.253-2.444-.134-.364-.297-.65-.453-.813a.628.628 0 00-.107-.09L7.44 2.3zm9.174.04l-.002.001a.628.628 0 00-.107.09c-.156.163-.32.45-.453.814-.29.794-.387 1.776-.23 2.572l.058.097.008.014h.03a5.184 5.184 0 011.466.212c.086-1.124.038-2.043-.128-2.722-.09-.365-.21-.643-.349-.832l-.004-.006a.659.659 0 00-.285-.239h-.004z"/></svg>`,
  llamacpp: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="4"/><path d="M8 10.5 11 13l-3 2.5"/><path d="M13 15.5h3.5"/></svg>`,
  model: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2.2 9.4 6.6 13.8 8 9.4 9.4 8 13.8 6.6 9.4 2.2 8l4.4-1.4L8 2.2Z"/></svg>`,
  profile: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="5.2" r="2.6"/><path d="M3 13.5c.6-2.3 2.5-3.6 5-3.6s4.4 1.3 5 3.6"/></svg>`,
  bot: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="4.5" width="11" height="8.5" rx="2.5"/><path d="M8 2v2.5"/><circle cx="6" cy="8.5" r="0.8" fill="currentColor" stroke="none"/><circle cx="10" cy="8.5" r="0.8" fill="currentColor" stroke="none"/></svg>`,
};

function getAgentLogoSvg(agentId) {
  if (agentId === "agy") return BRAND_SVGS.agy;
  if (agentId === "gemini" || agentId === "gemini-api") return BRAND_SVGS.gemini;
  if (agentId === "claude" || agentId === "anthropic-api") return BRAND_SVGS.claude;
  if (agentId === "codex" || agentId === "openai-api") return BRAND_SVGS.openai;
  if (agentId === "opencode") return BRAND_SVGS.opencode;
  if (agentId === "hermes") return BRAND_SVGS.hermes;
  if (agentId === "pi") return BRAND_SVGS.pi;
  if (agentId === "omp") return BRAND_SVGS.omp;
  if (agentId === "ollama") return BRAND_SVGS.ollama;
  if (agentId === "llamacpp") return BRAND_SVGS.llamacpp;
  return BRAND_SVGS.model;
}

function getModelLogoSvg(modelId, agentId) {
  const lower = String(modelId || "").toLowerCase();
  if (!lower) return getAgentLogoSvg(agentId);
  if (lower.includes("gemini") || /^g\d/.test(lower)) return BRAND_SVGS.gemini;
  if (lower.includes("claude") || lower.includes("sonnet") || lower.includes("opus") || lower.includes("haiku")) {
    return BRAND_SVGS.claude;
  }
  if (lower.includes("gpt") || lower.includes("codex") || /\bo[134](-|$)/.test(lower)) {
    return BRAND_SVGS.openai;
  }
  if (lower.includes("llama")) {
    return BRAND_SVGS.ollama;
  }
  return BRAND_SVGS.model;
}

function titleToken(tok) {
  if (!tok) return "";
  const map = {
    gpt: "GPT",
    pro: "Pro",
    flash: "Flash",
    mini: "Mini",
    nano: "Nano",
    lite: "Lite",
    low: "Low",
    medium: "Med",
    med: "Med",
    high: "High",
    xhigh: "XH",
    max: "Max",
    codex: "Codex",
    sonnet: "Sonnet",
    opus: "Opus",
    haiku: "Haiku",
    thinking: "Think",
  };
  const low = tok.toLowerCase();
  if (map[low]) return map[low];
  if (/^\d/.test(tok)) return tok;
  return tok.charAt(0).toUpperCase() + tok.slice(1);
}

function formatModelShort(rawModel) {
  if (!rawModel) return "Default";
  let m = String(rawModel).trim().split("/").pop() || "";
  m = m.replace(/-20\d{6}\b/g, "").replace(/:latest$/i, "").replace(/:free$/i, "");

  const claudeMatch = /^(?:claude-)?(sonnet|opus|haiku)-(\d+)[-.](\d+)(?:-(.+))?$/i.exec(m);
  if (claudeMatch) {
    const [, family, maj, min, extra] = claudeMatch;
    const base = `${titleToken(family)} ${maj}.${min}`;
    return extra ? `${base} ${titleToken(extra)}` : base;
  }

  const claudeRevMatch = /^claude-(\d+)[-.](\d+)-(sonnet|opus|haiku)(?:-(.+))?$/i.exec(m);
  if (claudeRevMatch) {
    const [, maj, min, family, extra] = claudeRevMatch;
    const base = `${titleToken(family)} ${maj}.${min}`;
    return extra ? `${base} ${titleToken(extra)}` : base;
  }

  const geminiMatch = /^gemini-(\d+(?:\.\d+)?)-(.+)$/i.exec(m);
  if (geminiMatch) {
    const [, ver, rest] = geminiMatch;
    const formattedRest = rest.split("-").map(titleToken).join(" ");
    const full = `Gemini ${ver} ${formattedRest}`;
    return full.length <= 15 ? full : `G${ver} ${formattedRest}`;
  }

  const parts = m
    .replace(/-preview$/i, "")
    .replace(/-instruct$/i, "")
    .split(/[-_]/)
    .map(titleToken);
  return parts.join(" ");
}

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

function getAgentProfiles(agentId) {
  const discovered = state.discoveredAgents.find((a) => a.id === agentId);
  let profiles = Array.isArray(discovered?.profiles) ? discovered.profiles : [];
  if (agentId === "opencode" && profiles.length === 0 && Array.isArray(state.opencodeServeAgents)) {
    profiles = state.opencodeServeAgents;
  }
  const seen = new Set();
  const normalized = [];
  for (const item of profiles) {
    const id = typeof item === "string" ? item.trim() : String(item?.id || "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    normalized.push({
      id,
      label: (typeof item === "object" && item?.label ? String(item.label).trim() : "") || id,
      description: typeof item === "object" && item?.description ? String(item.description).trim() : "",
    });
  }
  return {
    profiles: normalized,
    defaultLabel: String(discovered?.defaultProfileLabel || "").trim() || "Default",
  };
}

async function applyProfileChoice(rawProfile) {
  const agentId = getEffectiveActiveAgentId();
  if (!agentSupportsProfiles(agentId, state.discoveredAgents)) return;
  const profile = String(rawProfile || "").trim();
  const prev = state.settings.configuredAgents?.[agentId] || {};
  const changed = (prev.profile || "") !== profile;
  state.settings.configuredAgents = {
    ...(state.settings.configuredAgents || {}),
    [agentId]: { ...prev, profile },
  };
  if (changed) {
    clearActiveSessionId();
    saveLastSession();
  }
  await chrome.storage.sync.set({ configuredAgents: state.settings.configuredAgents });
  renderProfileMenu();
  flashTriggerPicked(ui.profileTrigger);
  closePopovers();
  if (state.messages.length === 0) renderMessages();
  // Pre-warm the persistent CLI worker with the newly selected profile.
  warmupActiveAgent();
}

function renderProfileOptionsList(filter = "") {
  const agentId = getEffectiveActiveAgentId();
  const currentProfile = getAgentProfile(agentId);
  const kind = getAgentProfileKind(agentId, state.discoveredAgents);
  const { profiles, defaultLabel } = getAgentProfiles(agentId);
  const q = String(filter || "").toLowerCase();
  const iconSvg = kind === "agent" ? BRAND_SVGS.bot : BRAND_SVGS.profile;

  ui.profileOptions.innerHTML = "";

  const makeOption = (value, label, rawTitle = "") => {
    const btn = document.createElement("button");
    btn.type = "button";
    const isSelected = currentProfile === value;
    btn.className = `agent-option${isSelected ? " is-selected" : ""}`;
    if (rawTitle) btn.title = rawTitle;

    const main = document.createElement("span");
    main.className = "agent-option-main";

    const icon = document.createElement("span");
    icon.className = "trigger-icon";
    icon.innerHTML = iconSvg;

    const text = document.createElement("span");
    text.textContent = label;

    main.appendChild(icon);
    main.appendChild(text);
    btn.appendChild(main);

    btn.addEventListener("click", () => applyProfileChoice(value));
    return btn;
  };

  if (!q) {
    ui.profileOptions.appendChild(makeOption("", defaultLabel, defaultLabel));
  }
  const filtered = q
    ? profiles.filter((p) => p.id.toLowerCase().includes(q) || p.label.toLowerCase().includes(q))
    : profiles;

  for (const p of filtered) {
    const title = p.description ? `${p.id} — ${p.description}` : p.id;
    ui.profileOptions.appendChild(makeOption(p.id, p.label, title));
  }
}

function renderProfileMenu() {
  const agentId = getEffectiveActiveAgentId();
  const kind = getAgentProfileKind(agentId, state.discoveredAgents);
  const currentProfile = getAgentProfile(agentId);
  const { profiles, defaultLabel } = getAgentProfiles(agentId);
  if (!kind || (profiles.length === 0 && !currentProfile)) {
    ui.profileDropdown.hidden = true;
    ui.profileMenu.hidden = true;
    ui.profileTrigger.setAttribute("aria-expanded", "false");
    return;
  }

  ui.profileDropdown.hidden = false;
  const isBot = kind === "agent";
  const noun = isBot ? "Bot / Agent" : "Profile";
  const matched = profiles.find((p) => p.id === currentProfile);
  const displayLabel = currentProfile ? matched?.label || currentProfile : defaultLabel;

  ui.profileIcon.innerHTML = isBot ? BRAND_SVGS.bot : BRAND_SVGS.profile;
  ui.profileLabel.textContent = displayLabel;
  ui.profileTrigger.title = currentProfile ? `${noun}: ${currentProfile}` : `Select ${noun.toLowerCase()}`;
  ui.profileMenuTitle.textContent = noun;
  ui.profileCustomInput.placeholder = isBot ? "Default or agent name..." : "Default or profile name...";
  ui.profileCustomInput.value = currentProfile;

  renderProfileOptionsList("");
}

function renderModelOptionsList(filter = "") {
  const agentId = getEffectiveActiveAgentId();
  const currentModel = getAgentModel(agentId);
  const uniqueModels = getAgentModels(agentId);
  const q = String(filter || "").toLowerCase();

  ui.modelOptions.innerHTML = "";

  const makeOption = (value, label, rawTitle = "", providerTag = "") => {
    const btn = document.createElement("button");
    btn.type = "button";
    const isSelected = currentModel === value;
    btn.className = `agent-option${isSelected ? " is-selected" : ""}`;
    if (rawTitle) btn.title = rawTitle;

    const main = document.createElement("span");
    main.className = "agent-option-main";

    const icon = document.createElement("span");
    icon.className = "trigger-icon";
    icon.innerHTML = value ? getModelLogoSvg(value, agentId) : BRAND_SVGS.model;

    const text = document.createElement("span");
    text.textContent = label;

    main.appendChild(icon);
    main.appendChild(text);
    btn.appendChild(main);

    if (providerTag) {
      const tag = document.createElement("span");
      tag.className = "menu-option-provider";
      tag.textContent = providerTag;
      btn.appendChild(tag);
    }

    btn.addEventListener("click", () => applyModelChoice(value));
    return btn;
  };

  if (!q) {
    ui.modelOptions.appendChild(makeOption("", "Default (agent preset)"));
  }
  const filtered = q
    ? uniqueModels.filter((m) => m.toLowerCase().includes(q) || formatModelShort(m).toLowerCase().includes(q))
    : uniqueModels;

  for (const m of filtered) {
    const slashIdx = m.indexOf("/");
    const providerTag = slashIdx > 0 ? m.slice(0, slashIdx) : "";
    const short = formatModelShort(m);
    const shortDisplay = short !== m ? short : m;
    ui.modelOptions.appendChild(makeOption(m, shortDisplay, m, providerTag));
  }
}

function renderModelMenu({ animateEffort = null } = {}) {
  const agentId = getEffectiveActiveAgentId();
  const currentModel = getAgentModel(agentId);
  const levels = getAgentReasoningLevels(agentId);

  // Show the level that will actually be sent: the default (minimal) falls back
  // to the agent's lightest allowed level when the agent has no minimal level.
  const effort = resolveReasoningEffort(agentId, state.settings.reasoningEffort || "", { levels });

  const shortModel = formatModelShort(currentModel);
  const effortSuffix = EFFORT_PILL_SUFFIX[effort] || "";
  ui.modelIcon.innerHTML = getModelLogoSvg(currentModel, agentId);
  ui.modelLabel.textContent = effortSuffix ? `${shortModel} · ${effortSuffix}` : shortModel;
  ui.modelTrigger.title = currentModel
    ? `${currentModel}${effort ? ` (${EFFORT_LABELS[effort] || effort})` : ""}`
    : "Select model and reasoning effort";
  ui.modelCustomInput.value = currentModel;

  renderModelOptionsList("");

  const hasEffort = levels.length > 0;
  ui.effortDivider.hidden = !hasEffort;
  ui.effortSection.hidden = !hasEffort;
  ui.effortPills.innerHTML = "";

  for (const level of levels) {
    const pill = document.createElement("button");
    pill.type = "button";
    const isSel = effort === level;
    const justPop = isSel && animateEffort === level;
    pill.className = `effort-pill${isSel ? " is-selected" : ""}${justPop ? " is-just-selected" : ""}`;
    pill.dataset.effort = level;
    pill.textContent = EFFORT_LABELS[level] || level;
    pill.addEventListener("click", async () => {
      state.settings.reasoningEffort = level;
      await chrome.storage.sync.set({ reasoningEffort: level });
      renderModelMenu({ animateEffort: level });
      flashTriggerPicked(ui.modelTrigger);
      // Pre-warm the persistent CLI worker with the new reasoning effort.
      warmupActiveAgent();
    });
    ui.effortPills.appendChild(pill);
  }
}

function renderAgentSelect() {
  const agents = getAvailableChatAgents();
  const chosen = getEffectiveActiveAgentId();
  const favId = state.settings.favouriteAgent || "";

  const orderedAgents = favId
    ? [
        ...agents.filter((a) => a.id === favId),
        ...agents.filter((a) => a.id !== favId),
      ]
    : agents;

  const activeAgentObj =
    agents.find((a) => a.id === chosen) || AGENT_CATALOG.find((a) => a.id === chosen);
  ui.agentIcon.innerHTML = getAgentLogoSvg(chosen);
  ui.agentLabel.textContent = AGENT_SHORT_NAMES[chosen] || activeAgentObj?.name || chosen;
  ui.agentTrigger.title = activeAgentObj?.name || chosen;

  ui.agentMenu.innerHTML = "";
  for (const agent of orderedAgents) {
    const item = document.createElement("button");
    item.type = "button";
    item.role = "option";
    const isSelected = agent.id === chosen;
    const isFav = agent.id === favId;
    item.className = `agent-option${isSelected ? " is-selected" : ""}${agent.browseConfigured ? " is-browse" : ""}`;
    item.setAttribute("aria-selected", String(isSelected));
    item.title = isFav ? `${agent.name} (Favourite)` : agent.name;

    const main = document.createElement("span");
    main.className = "agent-option-main";

    const icon = document.createElement("span");
    icon.className = "trigger-icon";
    icon.innerHTML = getAgentLogoSvg(agent.id);

    const name = document.createElement("span");
    name.textContent = AGENT_SHORT_NAMES[agent.id] || agent.name;

    main.appendChild(icon);
    main.appendChild(name);

    item.appendChild(main);

    if (isFav) {
      const fav = document.createElement("span");
      fav.className = "agent-option-fav";
      fav.textContent = "★";
      fav.title = "Favourite agent";
      item.appendChild(fav);
    }

    const dot = document.createElement("span");
    dot.className = "agent-option-dot";
    dot.title = agent.browseConfigured ? "Browse MCP ready" : "";
    item.appendChild(dot);

    item.addEventListener("click", async () => {
      closePopovers();
      if (state.settings.activeAgent === agent.id) return;
      state.settings.activeAgent = agent.id;
      clearActiveSessionId();
      await chrome.storage.sync.set({ activeAgent: agent.id });
      saveLastSession();
      renderAgentSelect();
      renderProfileMenu();
      renderModelMenu();
      flashTriggerPicked(ui.agentTrigger);
      flashTriggerPicked(ui.modelTrigger);
      renderBrowsePill();
      warmupActiveAgent();
      if (state.messages.length === 0) renderMessages();
    });

    ui.agentMenu.appendChild(item);
  }
  renderProfileMenu();
  renderModelMenu();
  syncOverlayAgentsMeta();
}

function snapshotBrowseTabs(browse) {
  const map = new Map();
  const tabs = Array.isArray(browse?.tabs) ? browse.tabs : [];
  for (const t of tabs) {
    const key = String(t.id ?? t.url ?? "");
    if (!key) continue;
    map.set(key, { url: t.url || "", lastUsed: t.lastUsed || "" });
  }
  return map;
}

function requestFocusRelayTab(t, key, sig) {
  if (state.runFocusedTabs.has(sig) || state.runFocusingTabs.has(sig)) return;
  state.runFocusingTabs.add(sig);
  chrome.runtime
    .sendMessage({ type: "FOCUS_TAB", tabId: t.id, url: t.url })
    .then((res) => {
      if (res?.ok) {
        state.runFocusedTabs.add(sig);
        if (state.runStartBrowseTabs && key) {
          state.runStartBrowseTabs.set(key, { url: t.url || "", lastUsed: t.lastUsed || "" });
        }
      }
    })
    .catch(() => {})
    .finally(() => {
      state.runFocusingTabs.delete(sig);
    });
}

function maybeFocusNewRelayTab(browse, { finalCheck = false } = {}) {
  if (!state.streaming && !finalCheck) return;
  const tabs = Array.isArray(browse?.tabs) ? browse.tabs : [];
  if (!state.runStartBrowseTabs) {
    state.runStartBrowseTabs = snapshotBrowseTabs(browse);
    // If browseStatus wasn't loaded before the run started, still focus a relay tab used during this run.
    for (const t of tabs) {
      if (t.lent) continue;
      const usedAt = t.lastUsed ? Date.parse(t.lastUsed) : NaN;
      if (!Number.isFinite(usedAt) || usedAt < state.runStartedAt - 2000) continue;
      const key = String(t.id ?? t.url ?? "");
      const sig = `${key}|${t.url || ""}|${t.lastUsed || ""}`;
      requestFocusRelayTab(t, key, sig);
    }
    return;
  }

  for (const t of tabs) {
    if (t.lent) continue;
    const key = String(t.id ?? t.url ?? "");
    if (!key) continue;
    const prev = state.runStartBrowseTabs.get(key);
    const isNew = !prev;
    const isUpdated = Boolean(
      prev && ((t.url && t.url !== prev.url) || (t.lastUsed && t.lastUsed !== prev.lastUsed)),
    );
    if (!isNew && !isUpdated) continue;

    const sig = `${key}|${t.url || ""}|${t.lastUsed || ""}`;
    requestFocusRelayTab(t, key, sig);
  }
}

async function refreshBrowseStatus({ finalCheck = false } = {}) {
  if (!state.bridgeOnline || state.settings.mode !== "native") return;
  const bridgeUrl = (state.settings.bridgeUrl || DEFAULTS.bridgeUrl).replace(/\/$/, "");
  const res = await fetchBridgeJson(`${bridgeUrl}/api/browse/status`, 1800);
  if (res?.ok && res.browse) {
    state.browseStatus = res.browse;
    if (Object.prototype.hasOwnProperty.call(res, "ardia")) {
      state.ardiaBridgeStale = false;
      // The fast poll can return a transient null on the one tick after the
      // bridge's 10s status cache expires (before its fresh snapshot lands).
      // Keep the last known status so the Ardia chip doesn't flash yellow
      // green/yellow every 10 seconds; a genuine failure is a non-null status
      // object (unreachable, cli-control-off, error) and still replaces it.
      if (res.ardia && typeof res.ardia === "object") {
        state.ardiaStatus = res.ardia;
      } else if (!state.ardiaStatus) {
        state.ardiaStatus = null;
      }
    } else if (state.bridgeOnline) {
      state.ardiaBridgeStale = true;
    }
    renderBrowsePill();
    await refreshArdiaEnvironment();
    maybeFocusNewRelayTab(res.browse, { finalCheck });
  }
}

function renderBrowsePill() {
  if (!shouldShowBrowseChip(getCurrentEffectiveBrowserProvider())) {
    ui.browsePill.hidden = true;
    return;
  }
  ui.browsePill.hidden = false;
  const activeId = getEffectiveActiveAgentId();
  const agent = state.discoveredAgents.find((a) => a.id === activeId);
  const browse = state.browseStatus;

  ui.browsePill.classList.remove("is-ok", "is-warn", "is-err");
  ui.browsePill.removeAttribute("title");

  if (agent?.directApi || agent?.browseSupport === "extension") {
    ui.browsePill.textContent = "Tools";
    ui.browsePill.classList.add("is-ok");
    ui.browsePill.dataset.tooltip =
      "Built-in Browser Tools are ON:\nThis agent can read, navigate, click, and fill forms directly on your active tab with zero bridge or external extension needed.";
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
      Boolean(t.lent) &&
      ((typeof activeTabId === "number" && Number(t.id) === activeTabId) ||
        Boolean(activeUrl && t.url && t.url === activeUrl)),
  );
  const lentElsewhere = tabs.filter((t) => t.lent);

  if (isCurrentTabOn) {
    ui.browsePill.textContent = "Browse";
    ui.browsePill.classList.add("is-ok");
    ui.browsePill.dataset.tooltip = `Opencode Browse is ON for this tab (${agent.name}).`;
  } else if (lentElsewhere.length > 0) {
    const sample = lentElsewhere
      .slice(0, 2)
      .map((t) => {
        const label = t.title || t.url || "";
        return label.length > 60 ? `${label.slice(0, 57)}…` : label;
      })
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

function getCurrentEffectiveBrowserProvider() {
  return resolveEffectiveBrowserControlProvider({
    preference: state.settings.browserControlProvider,
    insideArdia: state.insideArdia,
    ardiaStatus: state.ardiaStatus,
  });
}

function renderArdiaPill() {
  if (!ui.ardiaPill) return;
  const ardia = state.ardiaStatus;
  ui.ardiaPill.classList.remove("is-ok", "is-warn", "is-err");
  ui.ardiaPill.removeAttribute("title");

  if (!shouldShowArdiaUi(state.insideArdia)) {
    ui.ardiaPill.hidden = true;
    if (ui.ardiaPanel) ui.ardiaPanel.hidden = true;
    ui.ardiaPill.setAttribute("aria-expanded", "false");
    return;
  }
  ui.ardiaPill.hidden = false;

  const view = getArdiaStatusView({
    ardia,
    oldBridge: state.ardiaBridgeStale,
    bridgeOnline: state.bridgeOnline,
    effectiveProvider: state.effectiveBrowserProvider,
  });
  ui.ardiaPill.textContent = view.pillText;
  if (view.tone === "ok") ui.ardiaPill.classList.add("is-ok");
  else if (view.tone === "warn") ui.ardiaPill.classList.add("is-warn");
  else ui.ardiaPill.classList.add("is-err");
  ui.ardiaPill.dataset.tooltip = `${view.message}${view.nextStep ? `\n${view.nextStep}` : ""}\nClick to open Ardia controls.`;
  ui.ardiaPill.setAttribute("aria-label", `Ardia browser control: ${view.pillText}`);
}

async function refreshArdiaEnvironment({ force = false } = {}) {
  const bridgeUrl = (state.settings.bridgeUrl || DEFAULTS.bridgeUrl).replace(/\/$/, "");
  state.insideArdia = await detectInsideArdiaForPage({
    fetchJson: fetchBridgeJson,
    storageLocal: chrome.storage?.local,
    bridgeUrl,
    state,
    force,
  });
  // Ardia's shell does not deliver these keybindings; hide the shortcut editor entry there too.
  if (ui.openShortcuts) ui.openShortcuts.hidden = state.insideArdia === true;
  state.effectiveBrowserProvider = getCurrentEffectiveBrowserProvider();
  renderArdiaPill();
  renderArdiaPanel();
  renderBrowsePill();
}

function openArdiaOptions() {
  try {
    const url = chrome.runtime.getURL("options.html#ardia-provider");
    if (chrome.tabs?.create) {
      const result = chrome.tabs.create({ url });
      if (result?.catch) result.catch(() => openOptions());
      return;
    }
  } catch {
    /* fall back to the standard options opener */
  }
  openOptions();
}

async function refreshArdiaStatus() {
  if (state.ardiaRefreshing) return;
  state.ardiaRefreshing = true;
  state.ardiaNotice = "";
  renderArdiaPanel();
  const bridgeUrl = (state.settings.bridgeUrl || DEFAULTS.bridgeUrl).replace(/\/$/, "");
  const res = await fetchBridgeJson(`${bridgeUrl}/api/ardia/status?refresh=1`, 5000);
  state.ardiaRefreshing = false;
  const outcome = classifyArdiaStatusResponse(res);
  if (outcome.kind === "status") {
    state.bridgeOnline = true;
    state.ardiaBridgeStale = false;
    state.ardiaStatus = outcome.ardia;
    state.ardiaNotice = "";
    toast(
      outcome.ardia.status === "ready" ? "Ardia status refreshed." : outcome.ardia.message || "Ardia status refreshed.",
      outcome.ardia.status !== "ready",
    );
  } else if (outcome.kind === "old-bridge") {
    state.ardiaBridgeStale = true;
    state.ardiaStatus = null;
    toast(ARDIA_OLD_BRIDGE_MESSAGE, true);
  } else if (outcome.kind === "unauthorized") {
    state.ardiaNotice = "Bridge token required — paste the token from ~/.config/browse-plus-agent/bridge.token in Settings.";
    toast(state.ardiaNotice, true);
  } else if (outcome.kind === "forbidden") {
    state.ardiaNotice = "Bridge rejected this extension origin. Restart the bridge with BPA_ALLOWED_EXTENSION_ID set.";
    toast(state.ardiaNotice, true);
  } else if (outcome.kind === "error") {
    state.ardiaNotice = outcome.error;
    toast(state.ardiaNotice, true);
  } else {
    state.ardiaNotice = "Could not reach the bridge. Start or restart the bridge service, then Refresh status.";
    toast(state.ardiaNotice, true);
  }
  await refreshArdiaEnvironment({ force: true });
}

async function activateArdiaTab(tabId) {
  const id = String(tabId || "").trim();
  if (!ARDIA_TAB_ID_CLIENT_RE.test(id) || state.ardiaStatus?.status !== "ready") return;
  if (state.ardiaActivatingTabId) return;
  state.ardiaActivatingTabId = id;
  renderArdiaPanel();
  const bridgeUrl = (state.settings.bridgeUrl || DEFAULTS.bridgeUrl).replace(/\/$/, "");
  const res = await fetchBridgeJson(`${bridgeUrl}/api/ardia/tabs/activate`, 5000, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tabId: id }),
  });
  state.ardiaActivatingTabId = "";
  if (res?.ok) {
    toast("Focused the Ardia tab.");
  } else {
    toast(res?.error || "Could not focus the Ardia tab.", true);
  }
  renderArdiaPanel();
}

function truncateArdiaText(value, maxLen) {
  const text = String(value ?? "");
  return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text;
}

function renderArdiaTabRows(ardia, container) {
  const allTabs = Array.isArray(ardia.tabs) ? ardia.tabs : [];
  const tabs = allTabs.slice(0, 12);
  if (tabs.length === 0) {
    const empty = document.createElement("p");
    empty.className = "ardia-hint";
    empty.textContent = "No Ardia tabs are open.";
    container.appendChild(empty);
    return;
  }
  const activeId = getActiveArdiaTabId(ardia);
  for (const tab of tabs) {
    const id = String(tab?.id || "").trim();
    if (!ARDIA_TAB_ID_CLIENT_RE.test(id)) continue;
    const isActive = id === activeId || Boolean(tab.active);
    const row = document.createElement("div");
    row.className = `ardia-tab-row${isActive ? " is-active" : ""}`;
    const text = document.createElement("div");
    text.className = "ardia-tab-text";
    const rawTitle = String(tab.title || "(untitled)");
    const rawUrl = String(tab.url || "");
    const title = document.createElement("span");
    title.className = "ardia-tab-title";
    title.textContent = `${isActive ? "● " : ""}${truncateArdiaText(rawTitle, 80)}`;
    title.title = truncateArdiaText(rawTitle, 300);
    const url = document.createElement("span");
    url.className = "ardia-tab-url";
    url.textContent = truncateArdiaText(rawUrl, 120);
    url.title = truncateArdiaText(rawUrl, 300);
    text.append(title, url);
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn btn-tonal btn-sm";
    btn.textContent = state.ardiaActivatingTabId === id ? "Focusing…" : "Focus";
    btn.disabled = Boolean(state.ardiaActivatingTabId);
    btn.addEventListener("click", () => activateArdiaTab(id));
    row.append(text, btn);
    container.appendChild(row);
  }
  if (allTabs.length > 12) {
    const more = document.createElement("p");
    more.className = "ardia-hint";
    more.textContent = `Showing first 12 of ${allTabs.length} Ardia tabs.`;
    container.appendChild(more);
  }
}

function renderArdiaPanel() {
  if (!ui.ardiaPanel) return;
  if (!shouldShowArdiaUi(state.insideArdia)) {
    ui.ardiaPanel.hidden = true;
    ui.ardiaPill?.setAttribute("aria-expanded", "false");
    return;
  }
  const ardia = state.ardiaStatus;
  const effectiveProvider = getCurrentEffectiveBrowserProvider();
  const provider = effectiveProvider === "ardia" ? "ardia" : "opencode";
  if (ui.ardiaSnippetText) ui.ardiaSnippetText.textContent = getProviderAgentSnippet(provider);
  if (ui.ardiaCommandsText) ui.ardiaCommandsText.textContent = ARDIA_QUICK_COMMANDS_TEXT;
  if (ui.ardiaCopySnippetBtn) ui.ardiaCopySnippetBtn.textContent = getProviderSnippetButtonLabel(provider);
  const preference = normalizeBrowserControlProvider(state.settings.browserControlProvider);
  if (ui.ardiaProviderSelect && ui.ardiaProviderSelect.value !== preference) {
    ui.ardiaProviderSelect.value = preference;
  }
  if (ui.ardiaProviderHint) ui.ardiaProviderHint.textContent = `Auto = ${BROWSER_CONTROL_AUTO_DESCRIPTION}`;
  const view = getArdiaStatusView({
    ardia,
    oldBridge: state.ardiaBridgeStale,
    bridgeOnline: state.bridgeOnline,
    effectiveProvider,
  });
  const effectiveLabel = BROWSER_CONTROL_PROVIDER_LABELS[effectiveProvider] || effectiveProvider;
  if (ui.ardiaEffectiveProvider) ui.ardiaEffectiveProvider.textContent = `Effective provider: ${effectiveLabel}`;
  if (ui.ardiaDetectedEnv) {
    ui.ardiaDetectedEnv.textContent = formatDetectedEnvironment(state.insideArdia, {
      ardiaReady: ardia?.status === "ready",
    });
  }
  if (ui.ardiaPanelStatus) {
    const notice = String(state.ardiaNotice || "").trim();
    ui.ardiaPanelStatus.textContent = notice || `${view.message}${view.nextStep ? ` ${view.nextStep}` : ""}`;
  }
  if (ui.ardiaOldBridge) ui.ardiaOldBridge.hidden = !state.ardiaBridgeStale;
  if (ui.ardiaOldBridgeMessage) ui.ardiaOldBridgeMessage.textContent = ARDIA_OLD_BRIDGE_MESSAGE;
  if (ui.ardiaOldBridgeHint) ui.ardiaOldBridgeHint.textContent = ARDIA_OLD_BRIDGE_RESTART_HINT;
  const showSetup = Boolean(view.showSetup);
  if (ui.ardiaSetup) ui.ardiaSetup.hidden = !showSetup;
  if (ui.ardiaSetupMessage) {
    ui.ardiaSetupMessage.textContent = showSetup ? `${view.message}${view.nextStep ? ` ${view.nextStep}` : ""}`.trim() : "";
  }
  const ready = !state.ardiaBridgeStale && ardia?.status === "ready";
  if (ui.ardiaTabsSection) ui.ardiaTabsSection.hidden = false;
  if (ui.ardiaTabsList) {
    ui.ardiaTabsList.textContent = "";
    if (ready) renderArdiaTabRows(ardia, ui.ardiaTabsList);
    else ui.ardiaTabsList.textContent = "Ardia tabs are available when Ardia CLI is ready.";
  }
  if (ui.ardiaRefreshBtn) {
    ui.ardiaRefreshBtn.disabled = state.ardiaRefreshing;
    ui.ardiaRefreshBtn.textContent = state.ardiaRefreshing ? "Refreshing…" : "Refresh status";
  }
  if (ui.ardiaFocusActiveBtn) {
    ui.ardiaFocusActiveBtn.disabled = !ready || !getActiveArdiaTabId(ardia);
    ui.ardiaFocusActiveBtn.textContent = state.ardiaActivatingTabId ? "Focusing…" : "Focus active Ardia tab";
  }
}

async function copyCurrentProviderSnippet() {
  const effectiveProvider = getCurrentEffectiveBrowserProvider();
  return copyArdiaText(getProviderAgentSnippet(effectiveProvider), getProviderSnippetName(effectiveProvider));
}

async function copyArdiaText(text, label) {
  const ok = await copyTextWithFallback(text);
  const message = ok
    ? `Copied ${label}.`
    : "Copy failed — select the text above and copy it manually.";
  if (ui.ardiaCopyFeedback) ui.ardiaCopyFeedback.textContent = message;
  toast(message, !ok);
}

function buildThinkingHtml(label = "Thinking") {
  return `<span class="msg-status"><span class="thinking-orb"></span><span class="thinking-shimmer">${escapeHtml(label)}</span><span class="thinking-dots"><span></span><span></span><span></span></span></span>`;
}

function buildEmptyBackdropHtml() {
  return `
    <div class="empty-backdrop" aria-hidden="true">
      <div class="empty-grid-bg"></div>
      <div class="empty-aurora empty-aurora-a"></div>
      <div class="empty-aurora empty-aurora-b"></div>
      <div class="empty-aurora empty-aurora-c"></div>
    </div>
  `;
}

function buildHeroOrbitalHtml(agentId) {
  return `
    <div class="empty-hero-visual" aria-hidden="true">
      <span class="empty-sonar"></span>
      <span class="empty-sonar empty-sonar-2"></span>
      <svg class="empty-orbital-svg" viewBox="0 0 128 128" fill="none">
        <defs>
          <linearGradient id="orbGradOuter" x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stop-color="var(--accent-bright)" stop-opacity="0.88" />
            <stop offset="50%" stop-color="var(--accent)" stop-opacity="0.38" />
            <stop offset="100%" stop-color="var(--accent-bright)" stop-opacity="0.1" />
          </linearGradient>
          <linearGradient id="orbGradInner" x1="100%" y1="0%" x2="0%" y2="100%">
            <stop offset="0%" stop-color="var(--accent-bright)" stop-opacity="0.92" />
            <stop offset="100%" stop-color="var(--accent)" stop-opacity="0.22" />
          </linearGradient>
        </defs>
        <g class="orbital-ring-outer">
          <circle cx="64" cy="64" r="56" stroke="url(#orbGradOuter)" stroke-width="1.3" stroke-dasharray="6 5" />
          <circle cx="64" cy="8" r="2.6" fill="var(--accent-bright)" />
          <circle cx="120" cy="64" r="1.9" fill="var(--accent)" opacity="0.85" />
        </g>
        <g class="orbital-ring-inner">
          <circle cx="64" cy="64" r="42" stroke="url(#orbGradInner)" stroke-width="1.3" stroke-dasharray="16 7 4 7" />
          <circle cx="22" cy="64" r="2.2" fill="var(--accent-bright)" />
        </g>
      </svg>
      <div class="empty-core-badge">${getAgentLogoSvg(agentId)}</div>
    </div>
  `;
}

const MSG_ICONS = {
  copy: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M3.5 10.5H3a1.5 1.5 0 0 1-1.5-1.5V3A1.5 1.5 0 0 1 3 1.5h6A1.5 1.5 0 0 1 10.5 3v.5"/></svg>`,
  check: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 8.5 6.5 11.5 12.5 4.5"/></svg>`,
  fork: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="4.5" cy="3.5" r="1.5"/><circle cx="11.5" cy="3.5" r="1.5"/><circle cx="4.5" cy="12.5" r="1.5"/><path d="M4.5 5v6M11.5 5v1.2a2.3 2.3 0 0 1-2.3 2.3H4.5"/></svg>`,
  edit: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="m10.8 2.6 2.6 2.6-7.6 7.6H3.2v-2.6l7.6-7.6Z"/></svg>`,
  retry: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9"/><path d="M13.5 2.5v3.2h-3.2"/></svg>`,
};

function formatMessageTime(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (sameDay) return time;
  const date = d.toLocaleDateString([], { month: "short", day: "numeric" });
  return `${date}, ${time}`;
}

function formatFullDateTime(ts) {
  if (!ts) return "";
  return new Date(ts).toLocaleString([], {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function makeMsgActionButton(iconKey, label, title, onClick) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "msg-action-btn";
  btn.title = title;
  btn.innerHTML = `${MSG_ICONS[iconKey] || ""}<span>${escapeHtml(label)}</span>`;
  btn.addEventListener("click", () => onClick(btn));
  return btn;
}

// ---------------------------------------------------------------------------
// Screenshot capture, tray, paste/drop & lightbox
// ---------------------------------------------------------------------------

function syncOverlayAgentsMeta() {
  const agents = getAvailableChatAgents().map((a) => ({
    id: a.id,
    label: AGENT_SHORT_NAMES[a.id] || a.name,
  }));
  overlayStorageArea
    .set({
      [OVERLAY_AGENTS_KEY]: {
        agents,
        activeAgentId: getEffectiveActiveAgentId(),
        theme: state.settings.theme,
      },
    })
    .catch(() => {});
}

function addPendingScreenshot(rawAttachment) {
  const att = sanitizeScreenshotAttachment(rawAttachment);
  if (!att) return false;
  if (state.pendingScreenshots.some((item) => item.id === att.id)) return true;
  if (state.pendingScreenshots.length >= MAX_SCREENSHOT_ATTACHMENTS) {
    toast(`You can attach up to ${MAX_SCREENSHOT_ATTACHMENTS} screenshots per message.`, true);
    return false;
  }
  state.pendingScreenshots.push(att);
  renderScreenshotTray();
  return true;
}

function renderScreenshotTray() {
  if (!ui.screenshotTray) return;
  if (state.pendingScreenshots.length === 0) {
    ui.screenshotTray.hidden = true;
    ui.screenshotTray.innerHTML = "";
    return;
  }

  ui.screenshotTray.hidden = false;
  ui.screenshotTray.innerHTML = "";

  for (const att of state.pendingScreenshots) {
    const chip = document.createElement("div");
    chip.className = "screenshot-chip";

    const previewBtn = document.createElement("button");
    previewBtn.type = "button";
    previewBtn.className = "screenshot-chip-btn";
    const dims = att.width && att.height ? `${att.width} × ${att.height}` : "Screenshot";
    previewBtn.dataset.tooltip = att.sourceTitle ? `${dims} · ${att.sourceTitle}` : dims;
    previewBtn.setAttribute("aria-label", `Preview screenshot (${dims})`);
    previewBtn.addEventListener("click", () => openImageLightbox(att));

    if (typeof att.dataUrl === "string" && att.dataUrl.startsWith("data:image/")) {
      const img = document.createElement("img");
      img.src = att.dataUrl;
      img.alt = att.sourceTitle || "Attached screenshot";
      previewBtn.appendChild(img);
    }

    chip.appendChild(previewBtn);

    if (att.width && att.height) {
      const dimBadge = document.createElement("span");
      dimBadge.className = "screenshot-chip-dim";
      dimBadge.textContent = `${att.width}×${att.height}`;
      chip.appendChild(dimBadge);
    }

    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "screenshot-chip-remove";
    removeBtn.textContent = "×";
    removeBtn.setAttribute("aria-label", "Remove screenshot");
    removeBtn.title = "Remove screenshot";
    removeBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      state.pendingScreenshots = state.pendingScreenshots.filter((item) => item.id !== att.id);
      if (ui.customTooltip) ui.customTooltip.hidden = true;
      renderScreenshotTray();
    });

    chip.appendChild(removeBtn);
    ui.screenshotTray.appendChild(chip);
  }
}

function openImageLightbox(att) {
  if (!ui.imageLightbox || !ui.imageLightboxImg) return;
  if (typeof att?.dataUrl !== "string" || !att.dataUrl.startsWith("data:image/")) return;
  ui.imageLightboxImg.src = att.dataUrl;
  ui.imageLightboxImg.alt = att.sourceTitle || "Screenshot preview";
  if (ui.imageLightboxMeta) {
    const dims = att.width && att.height ? `${att.width} × ${att.height}` : "";
    const parts = [dims, att.sourceTitle || att.sourceUrl || ""].filter(Boolean);
    ui.imageLightboxMeta.textContent = parts.join(" · ");
  }
  ui.imageLightbox.hidden = false;
  ui.imageLightboxClose?.focus();
}

function closeImageLightbox() {
  if (!ui.imageLightbox || ui.imageLightbox.hidden) return;
  ui.imageLightbox.hidden = true;
  if (ui.imageLightboxImg) ui.imageLightboxImg.removeAttribute("src");
  if (ui.imageLightboxMeta) ui.imageLightboxMeta.textContent = "";
}

async function captureScreenshotFromTab({ full = false } = {}) {
  if (state.capturingScreenshot) return;
  state.capturingScreenshot = true;
  ui.captureScreenshotBtn?.classList.add("is-active");
  try {
    // Ask only for the active tab's own origin (never <all_urls>) as the first
    // await inside the click gesture, before refreshActiveTab()'s IPC roundtrip
    // can drop user activation. The cached active tab is re-verified below.
    const captureGranted = await ensureScreenshotCapturePermission(state.activeTab?.url);
    if (!captureGranted) {
      toast("Screenshot permission needed — allow access or press Alt+Shift+S.", true);
      return;
    }

    await refreshActiveTab();
    if (!state.activeTab?.url) {
      toast("Current tab cannot be captured (internal browser page).", true);
      return;
    }

    const granted = await ensureTabHostPermission(state.activeTab.url);
    if (!granted) {
      toast("Site access permission is required to capture a screenshot.", true);
      return;
    }

    const res = await chrome.runtime
      .sendMessage({
        type: "CAPTURE_TAB_SCREENSHOT",
        mode: full ? "full" : "region",
        tabId: state.activeTab.tabId,
        agents: getAvailableChatAgents().map((a) => ({
          id: a.id,
          label: AGENT_SHORT_NAMES[a.id] || a.name,
        })),
        activeAgentId: getEffectiveActiveAgentId(),
        theme: state.settings.theme,
      })
      .catch((err) => ({ ok: false, error: err?.message || "Could not capture screenshot." }));

    if (res?.canceled) return;
    if (!res?.ok || !res?.attachment) {
      toast(res?.error || "Could not capture screenshot.", true);
      return;
    }

    await handleCapturedScreenshotPayload({
      id: res.attachment.id,
      attachment: res.attachment,
      prompt: res.prompt || "",
      agentId: res.agentId || "",
      autoSend: Boolean(res.autoSend),
      tab: state.activeTab,
    });
  } finally {
    state.capturingScreenshot = false;
    ui.captureScreenshotBtn?.classList.remove("is-active");
  }
}

async function handleCapturedScreenshotPayload(payload) {
  if (!payload?.attachment) return;

  const captureId = String(payload.id || payload.attachment.id || "");
  if (captureId && state.handledCaptureIds.has(captureId)) return;
  if (captureId) {
    state.handledCaptureIds.add(captureId);
    if (state.handledCaptureIds.size > 50) {
      const oldest = state.handledCaptureIds.values().next().value;
      state.handledCaptureIds.delete(oldest);
    }
  }

  if (state.settings.mode !== "native") {
    await setMode("native");
  }

  if (payload.agentId) {
    const validAgent = getAvailableChatAgents().some((a) => a.id === payload.agentId);
    if (validAgent && getEffectiveActiveAgentId() !== payload.agentId) {
      state.settings.activeAgent = payload.agentId;
      clearActiveSessionId();
      await chrome.storage.sync.set({ activeAgent: payload.agentId });
      saveLastSession();
      renderAgentSelect();
      renderBrowsePill();
      warmupActiveAgent();
      if (state.messages.length === 0) renderMessages();
    }
  }

  if (payload.tab?.url) {
    state.activeTab = payload.tab;
    state.attachTab = true;
    renderTabContext();
  }

  const added = addPendingScreenshot(payload.attachment);
  if (!added) return;

  if (payload.prompt) {
    ui.chatInput.value = payload.prompt;
    autoSizeInput();
  }

  if (payload.autoSend) {
    if (state.streaming) {
      toast("Screenshot attached — send when current reply finishes.");
      ui.chatInput.focus();
    } else {
      await sendMessage();
    }
  } else {
    toast("Screenshot attached.");
    ui.chatInput.focus();
  }
}

async function consumePendingScreenshot() {
  try {
    const data = await overlayStorageArea.get(PENDING_SCREENSHOT_KEY);
    const payload = data?.[PENDING_SCREENSHOT_KEY];
    if (!payload) return;
    await overlayStorageArea.remove(PENDING_SCREENSHOT_KEY).catch(() => {});
    if (payload.stamp && Date.now() - payload.stamp > 60_000) return;
    await handleCapturedScreenshotPayload(payload);
  } catch {
    /* ignore */
  }
}

async function imageFileToAttachment(file, mode = "paste") {
  if (!file) return null;
  const mime = String(file.type || "").toLowerCase();
  if (!ALLOWED_IMAGE_MIME_TYPES.has(mime)) return null;

  let bitmap = null;
  try {
    if (typeof createImageBitmap === "function") {
      bitmap = await createImageBitmap(file);
    }
  } catch {
    bitmap = null;
  }

  let source = bitmap;
  let width = bitmap?.width || 0;
  let height = bitmap?.height || 0;
  let objectUrl = "";

  if (!source) {
    objectUrl = URL.createObjectURL(file);
    try {
      source = await new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error("Could not decode image."));
        img.src = objectUrl;
      });
      width = source.naturalWidth || source.width || 0;
      height = source.naturalHeight || source.height || 0;
    } finally {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    }
  }

  try {
    if (!width || !height) return null;
    const scale = Math.min(1, MAX_SCREENSHOT_DIMENSION / Math.max(width, height));
    const targetW = Math.max(1, Math.round(width * scale));
    const targetH = Math.max(1, Math.round(height * scale));

    const canvas = document.createElement("canvas");
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(source, 0, 0, targetW, targetH);

    let dataUrl = canvas.toDataURL("image/png");
    const commaIdx = dataUrl.indexOf(",");
    const approxPngBytes = commaIdx >= 0 ? Math.floor((dataUrl.length - commaIdx - 1) * 0.75) : 0;
    if (approxPngBytes > 2.5 * 1024 * 1024) {
      dataUrl = canvas.toDataURL("image/jpeg", 0.88);
    }

    return sanitizeScreenshotAttachment({
      id: crypto.randomUUID(),
      dataUrl,
      width: targetW,
      height: targetH,
      sourceUrl: state.activeTab?.url || "",
      sourceTitle: file.name || (mode === "drop" ? "Dropped image" : "Pasted image"),
      capturedAt: Date.now(),
      mode,
    });
  } finally {
    if (bitmap && typeof bitmap.close === "function") {
      bitmap.close();
    }
  }
}

function renderMessageActions(container, msg, index) {
  const text = String(msg.text || "").trim();
  const imgCount = Array.isArray(msg.images) ? msg.images.length : 0;
  const hideBar = Boolean(msg.streaming) || (!text && !msg.status && imgCount === 0);
  container.hidden = hideBar;
  if (hideBar) {
    container.dataset.rendered = "";
    return;
  }

  const stateKey = `${index}|${msg.createdAt || 0}|${msg.role}|${text.length}|${imgCount}|${Boolean(msg.isError)}`;
  if (container.dataset.rendered === stateKey) return;
  container.dataset.rendered = stateKey;
  container.innerHTML = "";

  if (text) {
    container.appendChild(
      makeMsgActionButton("copy", "Copy", "Copy text", async (btn) => {
        try {
          await navigator.clipboard.writeText(text);
          btn.classList.add("is-copied");
          btn.innerHTML = `${MSG_ICONS.check}<span>Copied</span>`;
          setTimeout(() => {
            btn.classList.remove("is-copied");
            btn.innerHTML = `${MSG_ICONS.copy}<span>Copy</span>`;
          }, 1300);
        } catch {
          toast("Could not copy to clipboard.", true);
        }
      }),
    );
  }

  if (msg.role === "user") {
    container.appendChild(
      makeMsgActionButton("edit", "Edit", "Edit prompt and branch from here", () => {
        if (state.streaming) abortActiveStream();
        state.messages = state.messages.slice(0, index);
        clearActiveSessionId();
        saveLastSession();
        state.pendingScreenshots = Array.isArray(msg.images)
          ? msg.images
              .map((img) => sanitizeScreenshotAttachment(img))
              .filter(Boolean)
              .slice(0, MAX_SCREENSHOT_ATTACHMENTS)
          : [];
        renderScreenshotTray();
        ui.chatInput.value = msg.text || "";
        autoSizeInput();
        renderMessages();
        ui.chatInput.focus();
      }),
    );
  } else {
    container.appendChild(
      makeMsgActionButton("retry", "Retry", "Regenerate response", () => {
        const wasStreaming = state.streaming;
        if (wasStreaming) abortActiveStream();
        let userIdx = index - 1;
        while (userIdx >= 0 && state.messages[userIdx]?.role !== "user") {
          userIdx -= 1;
        }
        const prevUserMsg = userIdx >= 0 ? state.messages[userIdx] : null;
        const prevPrompt = prevUserMsg?.text || "";
        const prevImages = Array.isArray(prevUserMsg?.images)
          ? prevUserMsg.images
              .map((img) => sanitizeScreenshotAttachment(img))
              .filter(Boolean)
              .slice(0, MAX_SCREENSHOT_ATTACHMENTS)
          : [];
        if (!prevPrompt && prevImages.length === 0) return;
        state.messages = state.messages.slice(0, userIdx);
        clearActiveSessionId();
        saveLastSession();
        state.pendingScreenshots = prevImages;
        renderScreenshotTray();
        renderMessages();
        ui.chatInput.value = prevPrompt;
        if (wasStreaming) {
          // Wait a tick for the aborted run's finally block to clear state.streaming.
          const waitForStop = (attempts = 0) => {
            if (!state.streaming) {
              sendMessage();
            } else if (attempts < 20) {
              setTimeout(() => waitForStop(attempts + 1), 25);
            }
          };
          setTimeout(() => waitForStop(0), 25);
        } else {
          sendMessage();
        }
      }),
    );
  }

  container.appendChild(
    makeMsgActionButton("fork", "Fork", "Fork conversation from this message", () => {
      if (state.streaming) abortActiveStream();
      state.messages = state.messages.slice(0, index + 1);
      clearActiveSessionId();
      saveLastSession();
      renderMessages();
      ui.chatInput.focus();
      toast("Forked conversation from here.");
    }),
  );
}

/**
 * Bounded accumulator for one streamed assistant message.
 *
 * A runaway (or just very long) stream must never grow side-panel memory without
 * limit, so text stops at `maxChars`, a one-time truncation marker is appended,
 * and every later delta is ignored. Ignoring later deltas also keeps the hot
 * path from repeatedly re-copying the whole message string.
 */
function createAssistantStreamBuffer({
  maxChars = MAX_ASSISTANT_MESSAGE_CHARS,
  marker = ASSISTANT_TRUNCATION_MARKER,
} = {}) {
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : MAX_ASSISTANT_MESSAGE_CHARS;
  let text = "";
  let truncated = false;
  return {
    append(chunk) {
      if (truncated || typeof chunk !== "string" || chunk.length === 0) return false;
      const room = limit - text.length;
      if (chunk.length <= room) {
        text += chunk;
        return true;
      }
      if (room > 0) text += chunk.slice(0, room);
      text += marker;
      truncated = true;
      return true;
    },
    get text() {
      return text;
    },
    get truncated() {
      return truncated;
    },
    get length() {
      return text.length;
    },
  };
}

/**
 * Adaptive re-render interval for a streaming answer.
 *
 * Re-rendering the whole thread parses that much Markdown, so the cost per paint
 * is proportional to the text length. Holding a fixed 16 ms frame loop therefore
 * makes a long stream quadratic (and pins the CPU); scaling the interval with the
 * accumulated length keeps total paint work near-linear while small answers still
 * feel live.
 */
function computeStreamRenderInterval(charCount) {
  const length = Number.isFinite(charCount) && charCount > 0 ? charCount : 0;
  if (length <= STREAM_RENDER_MIN_CHARS) return STREAM_RENDER_MIN_INTERVAL_MS;
  if (length >= STREAM_RENDER_MAX_CHARS) return STREAM_RENDER_MAX_INTERVAL_MS;
  const t = (length - STREAM_RENDER_MIN_CHARS) / (STREAM_RENDER_MAX_CHARS - STREAM_RENDER_MIN_CHARS);
  return Math.round(STREAM_RENDER_MIN_INTERVAL_MS + t * (STREAM_RENDER_MAX_INTERVAL_MS - STREAM_RENDER_MIN_INTERVAL_MS));
}

/**
 * Per-message streaming controller: bounds the accumulated text and coalesces
 * repaints into the adaptive interval above.
 *
 *  - `append(delta)` buffers a delta and schedules at most one pending paint.
 *  - `finish()` cancels the pending paint and paints the final (possibly
 *    truncated) state exactly once, so the last deltas are never dropped.
 *  - `dispose()` cancels the pending paint without touching the message, for
 *    error/abort paths that already replaced the text.
 */
function createAssistantStreamController({
  target,
  render,
  maxChars = MAX_ASSISTANT_MESSAGE_CHARS,
  marker = ASSISTANT_TRUNCATION_MARKER,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
} = {}) {
  const buffer = createAssistantStreamBuffer({ maxChars, marker });
  let pending = 0;
  const cancelPending = () => {
    if (!pending) return;
    clearTimer(pending);
    pending = 0;
  };
  const paint = () => {
    // Never erase a fallback/error text the caller already set (empty stream).
    if (buffer.length > 0) target.text = buffer.text;
    render();
  };
  return {
    append(chunk) {
      if (!buffer.append(chunk)) return false;
      if (!pending) {
        pending = setTimer(() => {
          pending = 0;
          paint();
        }, computeStreamRenderInterval(buffer.length));
      }
      return true;
    },
    finish() {
      cancelPending();
      paint();
    },
    dispose() {
      cancelPending();
    },
    get text() {
      return buffer.text;
    },
    get truncated() {
      return buffer.truncated;
    },
  };
}

function renderMessages() {
  if (state.messages.length === 0) {
    const agentId = getEffectiveActiveAgentId();
    const key = `${agentId}`;
    const existingEmpty = ui.chatMessages.querySelector(".empty-state");
    if (existingEmpty && existingEmpty.dataset.key === key && ui.chatMessages.querySelectorAll(".empty-state").length === 1) {
      return;
    }

    ui.chatMessages.classList.add("is-empty");
    ui.chatMessages.innerHTML = buildEmptyBackdropHtml();

    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.dataset.key = key;

    const header = document.createElement("div");
    header.className = "empty-question";
    header.innerHTML = `
      ${buildHeroOrbitalHtml(agentId)}
      <h2>What should we do?</h2>
    `;

    const grid = document.createElement("div");
    grid.className = "actions-grid";
    for (const action of BROWSE_ACTIONS) {
      const card = document.createElement("button");
      card.type = "button";
      card.className = "action-card";
      card.innerHTML = `
        <div class="action-card-head">
          <strong>${escapeHtml(action.title)}</strong>
        </div>
        <span>${escapeHtml(action.desc)}</span>
      `;
      card.addEventListener("click", () => triggerBrowseAction(action));
      grid.appendChild(card);
    }

    const workflowsRow = document.createElement("div");
    workflowsRow.className = "empty-workflows-row";
    const workflowsBtn = document.createElement("button");
    workflowsBtn.type = "button";
    workflowsBtn.className = "btn btn-tonal btn-sm empty-workflows-btn";
    workflowsBtn.textContent = "Automate with Workflows";
    workflowsBtn.title = "Build multi-step workflows";
    workflowsBtn.addEventListener("click", () => state.workflowUI?.open("list"));
    workflowsRow.appendChild(workflowsBtn);

    empty.appendChild(header);
    empty.appendChild(grid);
    empty.appendChild(workflowsRow);
    ui.chatMessages.appendChild(empty);
    return;
  }

  ui.chatMessages.classList.remove("is-empty");
  ui.chatMessages.querySelector(".empty-backdrop")?.remove();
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

      const actions = document.createElement("div");
      actions.className = "msg-actions";

      wrapper.appendChild(meta);
      wrapper.appendChild(bubble);
      wrapper.appendChild(status);
      wrapper.appendChild(actions);
      ui.chatMessages.appendChild(wrapper);
    }

    wrapper.classList.toggle("is-error", Boolean(msg.isError));
    const meta = wrapper.children[0];
    const bubble = wrapper.children[1];
    const statusWrap = wrapper.children[2];
    const actionsWrap = wrapper.children[3];

    const timeShort = formatMessageTime(msg.createdAt);
    const timeFull = formatFullDateTime(msg.createdAt);
    const timeHtml = timeShort
      ? `<span class="msg-meta-time" title="${escapeHtml(timeFull)}">· ${escapeHtml(timeShort)}</span>`
      : "";

    if (msg.role === "assistant" && msg.agentId) {
      const metaKey = `${msg.agentId}|${msg.label || ""}|${msg.modelShort || ""}|${timeShort}`;
      if (meta.dataset.rendered !== metaKey) {
        const modelHtml = msg.modelShort
          ? `<span class="msg-meta-model">· ${escapeHtml(msg.modelShort)}</span>`
          : "";
        meta.innerHTML = `<span class="msg-meta-icon" aria-hidden="true">${getAgentLogoSvg(msg.agentId)}</span><span>${escapeHtml(msg.label || "Agent")}</span>${modelHtml}${timeHtml}`;
        meta.dataset.rendered = metaKey;
      }
    } else {
      const label = msg.label || (msg.role === "user" ? "You" : "Agent");
      const metaKey = `${label}|${timeShort}`;
      if (meta.dataset.rendered !== metaKey) {
        meta.innerHTML = `<span>${escapeHtml(label)}</span>${timeHtml}`;
        meta.dataset.rendered = metaKey;
      }
    }

    const images = Array.isArray(msg.images)
      ? msg.images.filter((img) => typeof img?.dataUrl === "string" && img.dataUrl.startsWith("data:image/"))
      : [];
    const imageIdsKey = images
      .map((img) => img.id || `${img.width || 0}x${img.height || 0}:${img.capturedAt || 0}`)
      .join(",");

    if (msg.streaming && !msg.text && images.length === 0) {
      bubble.innerHTML = buildThinkingHtml(msg.status || "Thinking");
      bubble.dataset.rendered = "";
      statusWrap.innerHTML = "";
    } else if (!msg.streaming && !msg.text && msg.status && images.length === 0) {
      bubble.innerHTML = `<span style="color:var(--ink-subtle)">${escapeHtml(msg.status)}</span>`;
      bubble.dataset.rendered = "";
      statusWrap.innerHTML = "";
    } else {
      const nextHtml = msg.text ? renderMarkdownLite(msg.text) : "";
      const renderKey = `${imageIdsKey}|${nextHtml}`;
      if (bubble.dataset.rendered !== renderKey) {
        bubble.innerHTML = "";
        if (images.length > 0) {
          const imagesWrap = document.createElement("div");
          imagesWrap.className = "msg-images";
          for (const img of images) {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "msg-image-btn";
            const dims = img.width && img.height ? `${img.width}×${img.height}` : "";
            btn.title = dims ? `View screenshot (${dims})` : "View screenshot";
            btn.setAttribute("aria-label", btn.title);
            const imgEl = document.createElement("img");
            imgEl.src = img.dataUrl;
            imgEl.alt = img.sourceTitle || "Attached screenshot";
            btn.appendChild(imgEl);
            btn.addEventListener("click", () => openImageLightbox(img));
            imagesWrap.appendChild(btn);
          }
          bubble.appendChild(imagesWrap);
          if (nextHtml) {
            const textEl = document.createElement("div");
            textEl.className = "msg-text";
            textEl.innerHTML = nextHtml;
            bubble.appendChild(textEl);
          }
        } else {
          bubble.innerHTML = nextHtml;
        }
        bubble.dataset.rendered = renderKey;
      }
      statusWrap.innerHTML = msg.status
        ? msg.streaming
          ? buildThinkingHtml(msg.status)
          : `<span class="msg-status" style="color:var(--ink-subtle)">${escapeHtml(msg.status)}</span>`
        : "";
    }

    renderMessageActions(actionsWrap, msg, index);
  });

  ui.chatMessages.scrollTop = ui.chatMessages.scrollHeight;
}

function isQuickNavPrompt(text) {
  const isNav = /\b(open|go\s+to|move\s+to|navigate|show\s+me|switch\s+to|visit|click|scroll)\b/i.test(text);
  const wantsRead = /\b(summar|read|extract|list|explain|analyz|review|tell me about|what is|find)\b/i.test(text);
  return isNav && !wantsRead;
}

function resolveToolConfirmation(allowed, reason = "") {
  const pending = state.pendingToolConfirm;
  state.pendingToolConfirm = null;
  if (ui.toolConfirmBar) ui.toolConfirmBar.hidden = true;
  // H1: a blocked Allow from a previous target must not stay disabled for the next one.
  if (ui.toolConfirmAllow) {
    ui.toolConfirmAllow.disabled = false;
    ui.toolConfirmAllow.title = "";
  }
  if (pending) {
    pending.resolve({
      allowed: Boolean(allowed),
      reason,
      // H1: the approval carries the exact tab + element it was shown for.
      confirmation: allowed ? pending.confirmation : null,
    });
  }
}

async function requestToolConfirmation({ tool, args, tabId }) {
  if (!ui.toolConfirmBar) {
    return { allowed: false, reason: "Confirmation UI unavailable." };
  }
  if (state.pendingToolConfirm) {
    resolveToolConfirmation(false, "Superseded by another action.");
  }

  // H1: describe the tab the action will actually run on. The id was captured when
  // the message was sent; it must never be re-read from the user's current tab.
  const boundTabId = Number.isInteger(Number(tabId)) && Number(tabId) > 0 ? Number(tabId) : null;
  if (boundTabId === null) {
    return {
      allowed: false,
      reason: "Action refused: no target tab was bound to this action, so it will not run on the active tab.",
    };
  }
  const targetTab = await chrome.tabs.get(boundTabId).catch(() => null);
  if (!targetTab) {
    return {
      allowed: false,
      reason: "Action refused: the tab this action was requested for is no longer open.",
    };
  }

  let resolved = null;
  if (tool === "click_element" || tool === "fill_field") {
    resolved = await chrome.runtime
      .sendMessage({
        type: "DESCRIBE_ELEMENT",
        tool,
        args: args || {},
        tabId: boundTabId,
      })
      .catch(() => null);
  }

  const view = buildToolConfirmationView({ tool, args, resolved, tab: targetTab });
  if (ui.toolConfirmOrigin) ui.toolConfirmOrigin.textContent = view.origin || "unknown origin";
  if (ui.toolConfirmSummary) ui.toolConfirmSummary.textContent = view.summary;
  if (ui.toolConfirmDetail) {
    ui.toolConfirmDetail.textContent = view.detail;
    ui.toolConfirmDetail.hidden = !view.detail;
  }
  // H1: an element action whose target could not be inspected may not be approved
  // blind — the detail explains why and Allow stays disabled (Deny still cancels).
  if (ui.toolConfirmAllow) {
    ui.toolConfirmAllow.disabled = Boolean(view.allowBlocked);
    ui.toolConfirmAllow.title = view.allowBlocked
      ? "Allow is disabled: the target element could not be verified."
      : "";
  }
  ui.toolConfirmBar.hidden = false;
  ui.toolConfirmDeny?.focus();

  const confirmation = {
    tool,
    tabId: boundTabId,
    url: resolved?.url || targetTab.url || "",
    origin: resolved?.origin || view.origin || "",
    fingerprint: resolved?.fingerprint || null,
  };
  setAgentActivity("is waiting for your approval…");

  return new Promise((resolve) => {
    state.pendingToolConfirm = { resolve, confirmation };
  });
}

async function buildOptimizedPrompt(
  rawPrompt,
  agentId,
  { includeProfile = false, attachTab = state.attachTab, skipPageSnapshot = false, activeTab = state.activeTab } = {},
) {
  const agent = getAvailableChatAgents().find((a) => a.id === agentId);
  const agentMeta = agent || AGENT_CATALOG.find((a) => a.id === agentId) || null;
  const effectiveProvider = getCurrentEffectiveBrowserProvider();
  const browseMcpConfigured =
    agent && (agent.browseSupport === "mcp" || agent.browseSupport === "builtin+mcp") && Boolean(agent.browseConfigured);
  const usesBrowseMcp = browseMcpConfigured && shouldIncludeOpenCodeMcpHint(effectiveProvider);
  const quickNav = isQuickNavPrompt(rawPrompt);

  const hints = [];
  if (state.settings.conciseMode) {
    hints.push(
      quickNav
        ? "[Style: 1-2 short sentences in the user's language (confirm action + final URL only). No extra notes.]"
        : "[Style: Concise, direct reply in the user's language for a narrow side panel.]",
    );
  }
  if (usesBrowseMcp) {
    hints.push(
      '[Browser: Use the "browse" MCP tools on the user\'s lent tab (`execute({ tab, code })`), never a separate headless browser. While the Side Panel is open, `fill`/`type` do not insert characters; set text/select/checkbox fields in one `execute` `page.evaluate` call with native value setters + input/change/blur events (match <select> by value/text) and return each read-back value.]',
    );
  }

  let header = "";
  if (attachTab && activeTab?.url) {
    const tag = formatTag(state.settings.tagTemplate || DEFAULTS.tagTemplate, activeTab);
    let pageBlock = "";
    // Live page content is strictly opt-in via includePageContext (defaults to false).
    const shouldExtract =
      Boolean(state.settings.includePageContext) && !skipPageSnapshot && !(quickNav && browseMcpConfigured);
    if (shouldExtract) {
      const extracted = await chrome.runtime
        .sendMessage({
          type: "EXTRACT_TAB_CONTEXT",
          tabId: activeTab.tabId,
          compact: quickNav,
        })
        .catch(() => null);
      if (extracted?.ok && extracted.formatted) {
        const boundedSnapshot = String(extracted.formatted).slice(0, 4000);
        pageBlock = `\n${wrapUntrustedPageSnapshot(boundedSnapshot)}`;
      }
    }
    header = `${tag}${pageBlock}\n`;
  }

  // Never auto-inject saved PII based on page content; require explicit per-message opt-in (+Profile).
  const profileBlock = includeProfile ? formatUserProfile(state.userProfile) : "";
  if (profileBlock) {
    hints.push(
      `[Saved User Details (user explicitly attached for this message; do not invent missing fields)]\n${profileBlock}\n[/Saved User Details]`,
    );
  }

  // When continuing from a forked/edited branch without a backend session ID, carry
  // only a small bounded window of recent turns (newest first, then restored to order).
  const isDirectApi = Boolean(agent?.directApi);
  const boundSessionId = getBoundSessionId(agentId, getAgentProfile(agentId));
  if (!isDirectApi && !boundSessionId && state.messages.length > 0) {
    const priorLines = [];
    let priorChars = 0;
    for (let i = state.messages.length - 1; i >= 0 && priorLines.length < 6; i -= 1) {
      const m = state.messages[i];
      if (!m || m.isError || m.streaming) continue;
      if (!m.text && !(Array.isArray(m.images) && m.images.length > 0)) continue;
      const content = m.text || "[Attached screenshot]";
      const line = `${m.role === "user" ? "User" : "Assistant"}: ${String(content).slice(0, 400)}`;
      if (priorLines.length > 0 && priorChars + line.length > 2400) break;
      priorLines.unshift(line);
      priorChars += line.length + 1;
    }
    if (priorLines.length > 0) {
      hints.push(`[Conversation History (Branched)]\n${priorLines.join("\n")}\n[/Conversation History]`);
    }
  }

  const hintBlock = hints.length > 0 ? `${hints.join("\n")}\n` : "";
  return buildPromptWithProviderInstruction({
    header,
    body: `${hintBlock}${rawPrompt}`,
    effectiveProvider,
    agentId,
    agent: agentMeta,
    insideArdia: state.insideArdia === true,
  });
}

async function executeAgentPromptTurn({
  rawPrompt,
  displayPrompt,
  images = [],
  attachTab,
  includeProfile = false,
  agentIdOverride = "",
  userLabel = "You",
  signal = null,
}) {
  const attachedImages = Array.isArray(images) ? images.slice() : [];
  const availableAgents = getAvailableChatAgents();
  const overrideId = String(agentIdOverride || "").trim();
  let agentId;
  if (overrideId) {
    agentId = availableAgents.some((a) => a.id === overrideId)
      ? overrideId
      : getEffectiveActiveAgentId();
  } else {
    agentId = getEffectiveActiveAgentId();
    if (state.settings.activeAgent !== agentId) {
      state.settings.activeAgent = agentId;
      chrome.storage.sync.set({ activeAgent: agentId }).catch(() => {});
    }
  }
  const rawAgentName = availableAgents.find((a) => a.id === agentId)?.name || agentId;
  const agentName = AGENT_SHORT_NAMES[agentId] || rawAgentName;
  const savedAgent = state.settings.configuredAgents?.[agentId] || {};
  const activeProfile = agentSupportsProfiles(agentId, state.discoveredAgents)
    ? savedAgent.profile || ""
    : "";
  // Bind session IDs strictly to their owning agent + profile (clear on automatic fallback).
  if (state.sessionId && (state.sessionAgentId !== agentId || state.sessionProfile !== activeProfile)) {
    clearActiveSessionId();
  }
  const activeSessionId = getBoundSessionId(agentId, activeProfile);
  const useDirectLlm =
    Boolean(AGENT_CATALOG.find((a) => a.id === agentId)?.directApi) ||
    agentId === "ollama" ||
    agentId === "llamacpp";
  const usesOpenCodeServe =
    !state.bridgeOnline && agentId === "opencode" && state.opencodeServeOnline;

  const requestedAttachTab = attachTab === undefined ? state.attachTab : Boolean(attachTab);
  // Built-in tools bind to the active tab even when tab attachment is off, so
  // direct/OpenCode-Serve turns always need a live captured tab id.
  const turnTab = await resolveTurnTab({
    attachTab: requestedAttachTab,
    needsTools: useDirectLlm || usesOpenCodeServe,
  });
  const resolvedAttachTab = turnTab.attachTab;
  const boundTab = turnTab.boundTab;
  const boundTabId = turnTab.boundTabId;
  const pageContextAllowed = Boolean(state.settings.includePageContext);

  const effectivePrompt = rawPrompt || "Describe and analyze the attached screenshot.";
  // Read-only web tools for Direct API backends; auto-route detected lookups to the
  // optional fast model with a lean prompt and no page-snapshot extraction delay.
  const webToolsConfig =
    useDirectLlm && state.settings.webLookupEnabled
      ? {
          enabled: true,
          provider: state.settings.webSearchProvider || DEFAULTS.webSearchProvider,
          apiKey: state.apiKeys?.["web-search"] || "",
          searxngUrl: state.settings.searxngUrl || DEFAULTS.searxngUrl,
        }
      : null;
  const webLookupMode =
    Boolean(webToolsConfig) &&
    attachedImages.length === 0 &&
    !includeProfile &&
    isWebLookupPrompt(effectivePrompt);
  const quickNavPrompt = isQuickNavPrompt(effectivePrompt);
  const turnReasoning = resolveReasoningEffort(agentId, state.settings.reasoningEffort || "", {
    levels: getAgentReasoningLevels(agentId),
    fast: webLookupMode || quickNavPrompt,
  });
  const lookupFastModel =
    webLookupMode && String(state.settings.fastLookupModel || "").trim()
      ? String(state.settings.fastLookupModel).trim()
      : "";
  const modelShort = lookupFastModel
    ? formatModelShort(lookupFastModel)
    : savedAgent.model
      ? formatModelShort(savedAgent.model)
      : "";
  const finalPrompt = await buildOptimizedPrompt(effectivePrompt, agentId, {
    includeProfile,
    attachTab: resolvedAttachTab,
    skipPageSnapshot: webLookupMode,
    activeTab: boundTab,
  });
  const imagesPayload = attachedImages.map(({ dataUrl, mimeType, base64, width, height }) => ({
    dataUrl,
    mimeType,
    base64,
    width,
    height,
  }));

  const now = Date.now();
  state.messages.push({
    role: "user",
    label: userLabel,
    text: displayPrompt ?? rawPrompt,
    images: attachedImages,
    createdAt: now,
  });
  const assistantMsg = {
    role: "assistant",
    agentId,
    label: agentName,
    modelShort,
    text: "",
    status: "Working…",
    streaming: true,
    isError: false,
    createdAt: now,
  };
  state.messages.push(assistantMsg);
  // L4: one bounded, throttled accumulator per streamed answer.
  const stream = createAssistantStreamController({ target: assistantMsg, render: renderMessages });
  setStreaming(true);
  setAgentActivity(activityFromPrompt(displayPrompt ?? rawPrompt));
  renderMessages();
  saveLastSession();

  let aborted = false;
  let failure = "";
  let announcedStreamingActivity = false;
  const noteStreamingActivity = () => {
    if (announcedStreamingActivity) return;
    announcedStreamingActivity = true;
    setAgentActivity("is writing a response…");
  };

  let externalAbortHandler = null;
  const attachExternalAbort = (controller) => {
    state.abortController = controller;
    if (!signal) return;
    const abortTurn = () => {
      if (controller.signal.aborted) return;
      resolveToolConfirmation(false, "Stopped by user.");
      controller.abort(signal.reason);
      const reqId = state.activeRequestId;
      if (reqId && state.bridgeOnline) {
        const bridgeUrl = (state.settings.bridgeUrl || DEFAULTS.bridgeUrl).replace(/\/$/, "");
        fetch(`${bridgeUrl}/api/chat/abort`, {
          method: "POST",
          headers: bridgeHeaders(bridgeUrl, { "Content-Type": "application/json" }),
          body: JSON.stringify({ requestId: reqId }),
        }).catch(() => {});
      }
    };
    if (signal.aborted) {
      abortTurn();
    } else if (typeof signal.addEventListener === "function") {
      externalAbortHandler = abortTurn;
      signal.addEventListener("abort", externalAbortHandler, { once: true });
    }
  };
  const detachExternalAbort = () => {
    if (signal && externalAbortHandler && typeof signal.removeEventListener === "function") {
      signal.removeEventListener("abort", externalAbortHandler);
    }
    externalAbortHandler = null;
  };
  const turnResult = () => ({
    ok: !assistantMsg.isError && !aborted,
    text: assistantMsg.text || "",
    ...(failure ? { error: failure } : {}),
    ...(aborted ? { aborted: true } : {}),
  });

  if (useDirectLlm) {
    const resolvedModel =
      agentId === "ollama"
        ? savedAgent.model ||
          state.ollamaModels[0] ||
          availableAgents.find((a) => a.id === "ollama")?.models?.[0] ||
          ""
        : agentId === "llamacpp"
          ? savedAgent.model || state.llamaCppModels[0] || ""
          : savedAgent.model || "";
    const resolvedBaseUrl =
      agentId === "ollama"
        ? state.settings.ollamaUrl || DEFAULTS.ollamaUrl
        : agentId === "llamacpp"
          ? state.settings.llamaCppUrl || DEFAULTS.llamaCppUrl
          : state.settings.openaiBaseUrl || DEFAULTS.openaiBaseUrl;

    attachExternalAbort(new AbortController());
    try {
      const result = await runDirectChat({
        providerId: agentId,
        apiKey: state.apiKeys?.[agentId] || "",
        baseUrl: resolvedBaseUrl,
        model: resolvedModel,
        ollamaNumCtx: state.settings.ollamaNumCtx || DEFAULTS.ollamaNumCtx,
        reasoning: turnReasoning,
        history: boundTurnHistory(
          state.messages.slice(0, -1).map((m) => ({
            role: m.role,
            text: m.text || "",
            images: Array.isArray(m.images)
              ? m.images.map(({ dataUrl, mimeType, base64, width, height }) => ({
                  dataUrl,
                  mimeType,
                  base64,
                  width,
                  height,
                }))
              : undefined,
          })),
          TURN_CONTEXT_LIMITS,
        ),
        finalPrompt,
        images: imagesPayload,
        tabId: boundTabId,
        pageContextAllowed,
        webTools: webToolsConfig,
        webLookupMode,
        fastModel: state.settings.fastLookupModel || "",
        signal: state.abortController.signal,
        onDelta: (text) => {
          assistantMsg.status = "";
          noteStreamingActivity();
          stream.append(text);
        },
        onStatus: (text) => {
          assistantMsg.status = text;
          setAgentActivity(activityFromStatus(text));
          renderMessages();
        },
        onConfirmTool: requestToolConfirmation,
      });
      if (result?.sessionId) setActiveSessionId(result.sessionId, agentId, activeProfile);
      assistantMsg.status = "";
      if (!assistantMsg.text) assistantMsg.text = "(Done.)";
    } catch (error) {
      if (error.name === "AbortError") {
        aborted = true;
        assistantMsg.status = "Stopped.";
      } else {
        assistantMsg.status = "";
        assistantMsg.isError = true;
        assistantMsg.text = error.message || "Direct API request failed.";
        failure = assistantMsg.text;
      }
    } finally {
      detachExternalAbort();
      if (assistantMsg.isError) stream.dispose();
      else stream.finish();
      assistantMsg.streaming = false;
      state.abortController = null;
      setStreaming(false);
      renderMessages();
      saveLastSession();
    }
    return turnResult();
  }

  if (usesOpenCodeServe) {
    attachExternalAbort(new AbortController());
    try {
      const result = await runDirectChat({
        providerId: "opencode-serve",
        baseUrl: state.settings.opencodeServeUrl || DEFAULTS.opencodeServeUrl,
        model: savedAgent.model || "",
        profile: activeProfile,
        // Reuse the bound OpenCode Serve session so follow-ups keep context.
        sessionId: activeSessionId,
        // Captured once for this turn, so later state refreshes cannot swap it.
        tabId: boundTabId,
        finalPrompt,
        images: imagesPayload,
        signal: state.abortController.signal,
        onDelta: (text) => {
          assistantMsg.status = "";
          noteStreamingActivity();
          stream.append(text);
        },
        onStatus: (text) => {
          assistantMsg.status = text;
          setAgentActivity(activityFromStatus(text));
          renderMessages();
        },
        onConfirmTool: requestToolConfirmation,
      });
      if (result?.sessionId) setActiveSessionId(result.sessionId, agentId, activeProfile);
      assistantMsg.status = "";
      if (!assistantMsg.text) assistantMsg.text = "(No text output returned.)";
    } catch (error) {
      if (error.name !== "AbortError") {
        assistantMsg.isError = true;
        assistantMsg.text = error.message || "OpenCode Serve request failed.";
        failure = assistantMsg.text;
      } else {
        aborted = true;
      }
    } finally {
      detachExternalAbort();
      if (assistantMsg.isError) stream.dispose();
      else stream.finish();
      assistantMsg.streaming = false;
      state.abortController = null;
      setStreaming(false);
      renderMessages();
      saveLastSession();
    }
    return turnResult();
  }

  if (!state.bridgeOnline) {
    assistantMsg.streaming = false;
    assistantMsg.status = "";
    assistantMsg.isError = true;
    assistantMsg.text =
      "No backend connected. Add an API key in Settings (OpenAI, Anthropic, Gemini), start Ollama / llama.cpp / `opencode serve`, or run `npm run bridge` for CLI agents.";
    setStreaming(false);
    renderMessages();
    return { ok: false, text: assistantMsg.text, error: assistantMsg.text };
  }

  const bridgeUrl = (state.settings.bridgeUrl || DEFAULTS.bridgeUrl).replace(/\/$/, "");
  const requestId = crypto.randomUUID();
  state.activeRequestId = requestId;
  attachExternalAbort(new AbortController());

  try {
    const res = await fetch(`${bridgeUrl}/api/chat`, {
      method: "POST",
      headers: bridgeHeaders(bridgeUrl, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        requestId,
        agentId,
        message: finalPrompt,
        images: imagesPayload.length > 0 ? imagesPayload : undefined,
        sessionId: activeSessionId,
        model: savedAgent.model || "",
        profile: activeProfile,
        ollamaNumCtx: state.settings.ollamaNumCtx || DEFAULTS.ollamaNumCtx,
        reasoning: turnReasoning,
        fresh: !activeSessionId,
        history:
          agentId === "ollama" || agentId === "llamacpp"
            ? boundTurnHistory(
                state.messages.slice(0, -1).map((m, idx, arr) => ({
                  role: m.role,
                  content: idx === arr.length - 1 ? finalPrompt : m.text || "",
                  images:
                    Array.isArray(m.images) && m.images.length > 0
                      ? m.images.map(({ dataUrl, mimeType, base64, width, height }) => ({
                          dataUrl,
                          mimeType,
                          base64,
                          width,
                          height,
                        }))
                      : undefined,
                })),
                TURN_CONTEXT_LIMITS,
              )
            : undefined,
      }),
      signal: state.abortController.signal,
    });

    if (res.status === 401) {
      throw new Error("Bridge rejected authentication (HTTP 401). Update Local Bridge Token in Settings.");
    }
    if (res.status === 403) {
      throw new Error(
        `Bridge rejected this extension's origin (HTTP 403). Set Environment=BPA_ALLOWED_EXTENSION_ID=${chrome.runtime.id} in the bridge service and restart it.`,
      );
    }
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
          noteStreamingActivity();
          stream.append(payload.text);
        } else if (eventName === "status" && payload.text) {
          assistantMsg.status = payload.text;
          setAgentActivity(activityFromStatus(payload.text));
          renderMessages();
        } else if (eventName === "done") {
          if (payload.sessionId) setActiveSessionId(payload.sessionId, agentId, activeProfile);
          assistantMsg.status = "";
          assistantMsg.streaming = false;
          // Flush the bounded stream text before deciding on the empty fallback.
          stream.finish();
          if (!assistantMsg.text) assistantMsg.text = "(No text output returned.)";
          renderMessages();
        } else if (eventName === "error") {
          assistantMsg.status = "";
          assistantMsg.streaming = false;
          assistantMsg.isError = true;
          assistantMsg.text = payload.message || "Agent returned an error.";
          failure = assistantMsg.text;
          renderMessages();
        }
      }
    }
  } catch (error) {
    if (error.name === "AbortError") {
      aborted = true;
      assistantMsg.status = "Stopped.";
    } else {
      assistantMsg.status = "";
      assistantMsg.isError = true;
      assistantMsg.text = error.message || "Failed to reach local bridge.";
      failure = assistantMsg.text;
    }
  } finally {
    detachExternalAbort();
    if (assistantMsg.isError) stream.dispose();
    else stream.finish();
    assistantMsg.streaming = false;
    state.abortController = null;
    state.activeRequestId = "";
    setStreaming(false);
    renderMessages();
    saveLastSession();
  }
  return turnResult();
}

async function sendMessage() {
  const rawPrompt = ui.chatInput.value.trim();
  if (
    (!rawPrompt && state.pendingScreenshots.length === 0) ||
    state.streaming ||
    state.workflowRunning
  ) {
    return;
  }

  const attachedImages = state.pendingScreenshots.slice();
  state.pendingScreenshots = [];
  renderScreenshotTray();

  const includeProfile = Boolean(state.attachProfile);
  const pageContextAllowed = Boolean(state.settings.includePageContext);
  const attachTab = state.attachTab;
  state.attachProfile = false;
  renderTabContext();
  if (pageContextAllowed && attachTab && state.activeTab?.url) {
    triggerTabPagePulse();
  }

  ui.chatInput.value = "";
  autoSizeInput();

  await executeAgentPromptTurn({
    rawPrompt,
    displayPrompt: rawPrompt,
    images: attachedImages,
    attachTab,
    includeProfile,
    userLabel: "You",
  });
}

function clearActiveSessionId() {
  state.sessionId = "";
  state.sessionAgentId = "";
  state.sessionProfile = "";
}

function setActiveSessionId(sessionId, agentId, profile = "") {
  state.sessionId = String(sessionId || "").trim();
  state.sessionAgentId = state.sessionId ? String(agentId || "") : "";
  state.sessionProfile = state.sessionId ? String(profile || "") : "";
}

function getBoundSessionId(agentId, profile = "") {
  if (!state.sessionId) return "";
  if (state.sessionAgentId !== agentId || state.sessionProfile !== String(profile || "")) {
    return "";
  }
  return state.sessionId;
}

function saveLastSession() {
  if (state.messages.length === 0) {
    clearLastSession();
    return;
  }
  const activeAgentId = getEffectiveActiveAgentId();
  const activeProfile = agentSupportsProfiles(activeAgentId, state.discoveredAgents)
    ? getAgentProfile(activeAgentId)
    : "";

  const recentMessages = state.messages.slice(-MAX_SAVED_MESSAGES);
  let remainingImages = 6;
  const serializedMessages = new Array(recentMessages.length);
  for (let i = recentMessages.length - 1; i >= 0; i -= 1) {
    const m = recentMessages[i];
    let keptImages;
    if (remainingImages > 0 && Array.isArray(m.images) && m.images.length > 0) {
      const slice = m.images.slice(-remainingImages).map((img) => ({
        id: img.id || "",
        dataUrl: img.dataUrl || "",
        mimeType: img.mimeType || "",
        base64: img.base64 || "",
        width: img.width || 0,
        height: img.height || 0,
        sourceUrl: img.sourceUrl || "",
        sourceTitle: img.sourceTitle || "",
        capturedAt: img.capturedAt || 0,
        mode: img.mode || "region",
      }));
      remainingImages -= slice.length;
      keptImages = slice;
    }
    serializedMessages[i] = {
      role: m.role,
      agentId: m.agentId || "",
      label: m.label || "",
      modelShort: m.modelShort || "",
      text: m.text || "",
      ...(keptImages && keptImages.length > 0 ? { images: keptImages } : {}),
      status: m.streaming ? "" : m.status || "",
      streaming: false,
      isError: Boolean(m.isError),
      createdAt: m.createdAt || Date.now(),
    };
  }

  const payload = {
    agentId: activeAgentId,
    profile: activeProfile,
    sessionId: getBoundSessionId(activeAgentId, activeProfile),
    messages: serializedMessages,
    updatedAt: Date.now(),
  };

  const targetArea = state.settings.persistChatHistory ? chrome.storage.local : sessionStorageArea;
  if (targetArea) {
    targetArea.set({ [LAST_SESSION_KEY]: payload }).catch(() => {
      const strippedPayload = {
        ...payload,
        messages: payload.messages.map(({ images: _imgs, ...rest }) => rest),
      };
      targetArea.set({ [LAST_SESSION_KEY]: strippedPayload }).catch(() => {});
    });
  }
}

function clearLastSession() {
  chrome.storage.local.remove(LAST_SESSION_KEY).catch(() => {});
  sessionStorageArea?.remove(LAST_SESSION_KEY).catch(() => {});
}

function abortActiveStream() {
  if (!state.streaming) return;
  resolveToolConfirmation(false, "Stopped by user.");
  const reqId = state.activeRequestId;
  state.abortController?.abort();
  if (reqId && state.bridgeOnline) {
    const bridgeUrl = (state.settings.bridgeUrl || DEFAULTS.bridgeUrl).replace(/\/$/, "");
    fetch(`${bridgeUrl}/api/chat/abort`, {
      method: "POST",
      headers: bridgeHeaders(bridgeUrl, { "Content-Type": "application/json" }),
      body: JSON.stringify({ requestId: reqId }),
    }).catch(() => {});
  }
}

function connectAgentRunPort() {
  if (state.agentRunPort) return;
  try {
    const port = chrome.runtime.connect({ name: "agent-run" });
    state.agentRunPort = port;
    port.onDisconnect.addListener(() => {
      if (state.agentRunPort === port) state.agentRunPort = null;
    });
  } catch {
    state.agentRunPort = null;
  }
}

function setAgentActivity(activity) {
  const next = sanitizeTakeoverActivity(activity);
  if (!next || next === state.lastAgentActivity) return;
  state.lastAgentActivity = next;
  chrome.runtime
    .sendMessage({ type: "AGENT_ACTIVITY", activity: next })
    .catch(() => {});
}

function disconnectAgentRunPort() {
  const port = state.agentRunPort;
  state.agentRunPort = null;
  if (port) {
    try {
      port.disconnect();
    } catch {
      /* ignore */
    }
  }
}

function setStreaming(streaming) {
  state.streaming = streaming;
  ui.sendBtn.classList.toggle("is-stop", streaming);
  ui.sendBtn.setAttribute("aria-label", streaming ? "Stop response" : "Send message");
  ui.sendBtn.title = sendButtonTitle();
  // Keep focus and stray keystrokes out of the side panel composer while an agent drives the page.
  ui.chatInput.readOnly = Boolean(streaming);
  if (streaming) ui.chatInput.blur();

  clearInterval(state.agentRunHeartbeatTimer);
  state.agentRunHeartbeatTimer = 0;
  clearInterval(state.runBrowsePollTimer);
  state.runBrowsePollTimer = 0;

  const notifyRunState = (active) => {
    chrome.runtime
      .sendMessage({ type: "AGENT_RUN_STATE", active: Boolean(active) })
      .catch(() => {});
  };
  const keepRunLease = Boolean(streaming || state.workflowRunning);
  if (keepRunLease) {
    connectAgentRunPort();
  } else {
    disconnectAgentRunPort();
    state.lastAgentActivity = "";
  }
  notifyRunState(keepRunLease);

  if (streaming) {
    state.runStartedAt = Date.now();
    state.runFocusedTabs.clear();
    state.runFocusingTabs.clear();
    state.runStartBrowseTabs = state.browseStatus ? snapshotBrowseTabs(state.browseStatus) : null;
    // Keep the service worker warm and refresh the active-run window for long multi-step runs.
    state.agentRunHeartbeatTimer = setInterval(() => notifyRunState(true), 20_000);
    // Poll Browse relay tabs during the run so newly opened or reused background tabs are focused reliably.
    if (state.bridgeOnline) {
      state.runBrowsePollTimer = setInterval(() => {
        refreshBrowseStatus().catch(() => {});
      }, 1000);
    }
  } else if (state.bridgeOnline) {
    refreshBrowseStatus({ finalCheck: true })
      .catch(() => {})
      .finally(() => {
        if (!state.streaming) state.runStartBrowseTabs = null;
      });
  } else {
    state.runStartBrowseTabs = null;
  }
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
    const aboveTop = rect.top - tipRect.height - 8;
    const belowTop = rect.bottom + 8;
    // Flip below when the trigger sits near the top bar so tooltips never cover toolbar controls.
    const rawTop = aboveTop >= 8 ? aboveTop : belowTop;
    const top = Math.max(8, Math.min(rawTop, window.innerHeight - tipRect.height - 8));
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

async function requestOriginPermission(originPattern) {
  if (!chrome.permissions?.contains || !chrome.permissions?.request) return true;
  try {
    const has = await chrome.permissions.contains({ origins: [originPattern] });
    if (has) return true;
    return await chrome.permissions.request({ origins: [originPattern] });
  } catch {
    return false;
  }
}

/**
 * The single-origin host pattern for an http(s) URL (`${origin}/*`), or "" when
 * the URL is missing, unparsable, or on a non-http(s) scheme.
 */
function hostOriginPattern(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return "";
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    return `${parsed.origin}/*`;
  } catch {
    return "";
  }
}

/**
 * Host access for screenshotting the active tab (SC-1 / L2).
 *
 * `chrome.tabs.captureVisibleTab` is already covered by the `activeTab`
 * permission in manifest.json for the tab the user invoked the extension on, so
 * this path never needs `<all_urls>` and never asks for it: only the active tab's
 * own origin is requested, and nothing at all when the tab has no http(s) origin
 * (activeTab still allows the capture).
 *
 * `optional_host_permissions` in manifest.json does list `<all_urls>` (plus the
 * `http://*` and `https://*` path wildcards). MV3 requires that: Chrome only
 * permits `chrome.permissions.request({ origins })` for patterns matched by a
 * declared optional host permission, so the broad declaration is the mechanism
 * that makes per-origin dynamic grants possible. It grants zero origins at
 * install time, and every runtime request below narrows it to exactly one
 * origin. It is deliberately never listed in `host_permissions`.
 */
async function ensureScreenshotCapturePermission(rawUrl) {
  if (!chrome.permissions?.contains || !chrome.permissions?.request) return true;
  const pattern = hostOriginPattern(rawUrl);
  if (!pattern) return true;
  return requestOriginPermission(pattern);
}

async function ensureTabHostPermission(rawUrl) {
  if (!rawUrl || !chrome.permissions?.contains || !chrome.permissions?.request) return true;
  const pattern = hostOriginPattern(rawUrl);
  if (!pattern) return false;
  return requestOriginPermission(pattern);
}

function toast(message, isError = false) {
  clearTimeout(state.toastTimer);
  ui.toast.textContent = message;
  ui.toast.classList.toggle("is-error", isError);
  ui.toast.classList.add("is-visible");
  state.toastTimer = setTimeout(() => ui.toast.classList.remove("is-visible"), TOAST_MS);
}
