/**
 * Browse Plus Agent - options page controller.
 *
 * Handles:
 *   - Switching between Native Multi-Agent Chat and Embedded Web UI modes
 *   - Auto-discovering & auto-configuring installed agents via the local bridge
 *     (plus direct HTTP probes for T3 Code, Ollama, and Browse relay when offline)
 *   - Checking Browse CLI / relay / browser pairing / MCP status + 1-click setup
 *   - Persisting endpoints and tab context template in chrome.storage.sync
 */

import {
  AGENT_CATALOG,
  API_KEYS_KEY,
  BRIDGE_TOKEN_KEY,
  DEFAULTS,
  PROFILE_DEFAULTS,
  USER_PROFILE_KEY,
  buildBridgeHeaders,
  formatTag,
  isPlaintextRemoteUrl,
  normalizeOllamaNumCtx,
  normalizeT3Url,
  sameOrigin,
} from "./lib/config.js";
import { WEB_SEARCH_PROVIDERS } from "./lib/web-tools.js";
import {
  SHORTCUT_ACTIONS,
  SHORTCUT_DEFAULTS,
  formatShortcut,
  mergeShortcuts,
  shortcutFromKeyboardEvent,
  validateShortcut,
} from "./lib/shortcuts.js";
import {
  ARDIA_OLD_BRIDGE_MESSAGE,
  ARDIA_OLD_BRIDGE_RESTART_HINT,
  ARDIA_QUICK_COMMANDS_TEXT,
  ARDIA_SETUP_GUIDANCE_LINE,
  BROWSER_CONTROL_AUTO_DESCRIPTION,
  BROWSER_CONTROL_PROVIDER_LABELS,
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
  shouldShowArdiaUi,
} from "./lib/ardia.js";

const BRIDGE_ONBOARDING_DISMISSED_KEY = "bridgeOnboardingDismissed";
const LAST_SESSION_KEY = "lastChatSession";

// ---------------------------------------------------------------------------
// Secrets storage lockdown
// ---------------------------------------------------------------------------

/**
 * chrome.storage.local holds secrets: API keys, the bridge token and the user
 * profile. They must never be readable by content scripts, so the area is
 * pinned to TRUSTED_CONTEXTS before every secrets write.
 *
 * Fail closed: if the access level cannot be enforced, the value is NOT stored
 * and the caller reports the error in the UI.
 */
async function ensureSecretsStorageAccess() {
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

/** Persist secrets only once content scripts can no longer read them. */
async function writeSecretsLocal(patch) {
  const access = await ensureSecretsStorageAccess();
  if (!access.ok) return access;
  try {
    await chrome.storage.local.set(patch);
  } catch (error) {
    return { ok: false, error: `Could not save locally: ${error?.message || error}` };
  }
  return { ok: true, error: "" };
}

const EXTENSION_ID = chrome.runtime?.id || "<your-32-char-extension-id>";

const AGENT_SETUP_PROMPT = `Install and start the Browse Plus Agent local bridge on this machine:

1. Check that Node.js 18+ is installed (\`node -v\`). If missing or older than 18, install or switch to Node.js 18+.
2. Locate the \`browse-plus-agent\` / \`browser-plus-agent\` repository on disk (or clone \`https://github.com/meviusisback/browser-plus-agent.git\` into a permanent folder if it is not cloned yet). No \`npm install\` is needed — the bridge has zero dependencies.
3. Start the bridge (\`npm run bridge\` or \`node bridge/server.mjs\`) in the background with \`BPA_ALLOWED_EXTENSION_ID=${EXTENSION_ID}\` so this extension is allowed to talk to it (or set up a user service such as \`systemd --user\` on Linux / \`launchd\` on macOS if I want it to auto-start on login) so it stays running on \`http://127.0.0.1:4773\`. It creates a bearer auth token at \`~/.config/browse-plus-agent/bridge.token\`.
4. Verify it is healthy by checking \`curl -fsS -H "Authorization: Bearer $(cat ~/.config/browse-plus-agent/bridge.token)" http://127.0.0.1:4773/api/discover\` and confirm \`"ok":true\`.
5. Tell me the repo path, whether it is running as a background service or foreground process, which agents were discovered, and remind me to paste the token from \`~/.config/browse-plus-agent/bridge.token\` into Extension Settings -> Local Bridge Token.`;

const SYSTEMD_UNIT_TEMPLATE = `[Unit]
Description=Browse Plus Agent Local Bridge
After=network.target

[Service]
Type=simple
WorkingDirectory=/path/to/browser-plus-agent
Environment=BPA_ALLOWED_EXTENSION_ID=${EXTENSION_ID}
ExecStart=/usr/bin/node bridge/server.mjs
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target`;

const PROFILE_INPUTS = {
  firstName: "profileFirstName",
  lastName: "profileLastName",
  email: "profileEmail",
  phone: "profilePhone",
  company: "profileCompany",
  address1: "profileAddress1",
  address2: "profileAddress2",
  city: "profileCity",
  state: "profileState",
  postalCode: "profilePostalCode",
  country: "profileCountry",
  notes: "profileNotes",
};

const PREVIEW_TAB = {
  title: "Example page - Browse Plus Agent",
  url: "https://example.com/docs",
};

const ui = {
  themeLight: document.getElementById("themeLight"),
  themeDark: document.getElementById("themeDark"),
  radioNative: document.getElementById("radioNative"),
  radioEmbed: document.getElementById("radioEmbed"),
  cardModeNative: document.getElementById("cardModeNative"),
  cardModeEmbed: document.getElementById("cardModeEmbed"),
  scanBtn: document.getElementById("scanBtn"),
  bridgeNotice: document.getElementById("bridgeNotice"),
  scanStatus: document.getElementById("scanStatus"),
  favouriteAgent: document.getElementById("favouriteAgent"),
  agentList: document.getElementById("agentList"),
  // Browse health check
  configureBrowseBtn: document.getElementById("configureBrowseBtn"),
  chkCliBadge: document.getElementById("chkCliBadge"),
  chkCliDetail: document.getElementById("chkCliDetail"),
  chkRelayBadge: document.getElementById("chkRelayBadge"),
  chkRelayDetail: document.getElementById("chkRelayDetail"),
  chkExtBadge: document.getElementById("chkExtBadge"),
  chkExtDetail: document.getElementById("chkExtDetail"),
  chkAgentsBadge: document.getElementById("chkAgentsBadge"),
  chkAgentsDetail: document.getElementById("chkAgentsDetail"),
  browseActionStatus: document.getElementById("browseActionStatus"),
  browseGuide: document.getElementById("browseGuide"),
  // Ardia native CLI provider
  ardiaProvider: document.getElementById("ardia-provider"),
  chkArdiaCliBadge: document.getElementById("chkArdiaCliBadge"),
  chkArdiaCliDetail: document.getElementById("chkArdiaCliDetail"),
  chkArdiaCtlBadge: document.getElementById("chkArdiaCtlBadge"),
  chkArdiaCtlDetail: document.getElementById("chkArdiaCtlDetail"),
  ardiaGuide: document.getElementById("ardiaGuide"),
  browserControlProvider: document.getElementById("browserControlProvider"),
  browserControlProviderDetail: document.getElementById("browserControlProviderDetail"),
  browserControlProviderStatus: document.getElementById("browserControlProviderStatus"),
  refreshArdiaBtn: document.getElementById("refreshArdiaBtn"),
  focusArdiaTabBtn: document.getElementById("focusArdiaTabBtn"),
  copyArdiaSnippetBtn: document.getElementById("copyArdiaSnippetBtn"),
  copyArdiaCommandsBtn: document.getElementById("copyArdiaCommandsBtn"),
  copyArdiaSetupBtn: document.getElementById("copyArdiaSetupBtn"),
  ardiaActionStatus: document.getElementById("ardiaActionStatus"),
  ardiaSetupBox: document.getElementById("ardiaSetupBox"),
  ardiaSetupLine: document.getElementById("ardiaSetupLine"),
  ardiaSnippetText: document.getElementById("ardiaSnippetText"),
  ardiaCommandsText: document.getElementById("ardiaCommandsText"),
  ardiaCopySnippetInline: document.getElementById("ardiaCopySnippetInline"),
  ardiaCopyCommandsInline: document.getElementById("ardiaCopyCommandsInline"),
  mcpSnippet: document.getElementById("mcpSnippet"),
  copyMcpSnippet: document.getElementById("copyMcpSnippet"),
  // Direct API keys (stored locally)
  openaiKey: document.getElementById("openaiKey"),
  openaiBaseUrl: document.getElementById("openaiBaseUrl"),
  anthropicKey: document.getElementById("anthropicKey"),
  geminiKey: document.getElementById("geminiKey"),
  webLookupEnabled: document.getElementById("webLookupEnabled"),
  webSearchProvider: document.getElementById("webSearchProvider"),
  webSearchKey: document.getElementById("webSearchKey"),
  searxngUrl: document.getElementById("searxngUrl"),
  fastLookupModel: document.getElementById("fastLookupModel"),
  saveKeysBtn: document.getElementById("saveKeysBtn"),
  clearKeysBtn: document.getElementById("clearKeysBtn"),
  keysStatus: document.getElementById("keysStatus"),
  // Personal details for form autofill (stored locally)
  profileEnabled: document.getElementById("profileEnabled"),
  saveProfileBtn: document.getElementById("saveProfileBtn"),
  clearProfileBtn: document.getElementById("clearProfileBtn"),
  profileStatus: document.getElementById("profileStatus"),
  // Onboarding card
  onboardingCard: document.getElementById("onboardingCard"),
  onboardingBridgeBadge: document.getElementById("onboardingBridgeBadge"),
  copyAgentPromptBtn: document.getElementById("copyAgentPromptBtn"),
  toggleAgentPromptBtn: document.getElementById("toggleAgentPromptBtn"),
  agentPromptBox: document.getElementById("agentPromptBox"),
  copySystemdUnitBtn: document.getElementById("copySystemdUnitBtn"),
  toggleSystemdUnitBtn: document.getElementById("toggleSystemdUnitBtn"),
  systemdUnitBox: document.getElementById("systemdUnitBox"),
  dismissOnboardingBtn: document.getElementById("dismissOnboardingBtn"),
  onboardingScanLink: document.getElementById("onboardingScanLink"),
  onboardingApiKeysLink: document.getElementById("onboardingApiKeysLink"),
  showOnboardingBtn: document.getElementById("showOnboardingBtn"),
  // Form
  form: document.getElementById("settingsForm"),
  bridgeUrl: document.getElementById("bridgeUrl"),
  bridgeToken: document.getElementById("bridgeToken"),
  clearBridgeTokenBtn: document.getElementById("clearBridgeTokenBtn"),
  t3Url: document.getElementById("t3Url"),
  allowRemoteEmbedCookies: document.getElementById("allowRemoteEmbedCookies"),
  ollamaUrl: document.getElementById("ollamaUrl"),
  ollamaNumCtx: document.getElementById("ollamaNumCtx"),
  llamaCppUrl: document.getElementById("llamaCppUrl"),
  opencodeServeUrl: document.getElementById("opencodeServeUrl"),
  tagTemplate: document.getElementById("tagTemplate"),
  autoSync: document.getElementById("autoSync"),
  includePageContext: document.getElementById("includePageContext"),
  persistChatHistory: document.getElementById("persistChatHistory"),
  conciseMode: document.getElementById("conciseMode"),
  reasoningEffort: document.getElementById("reasoningEffort"),
  previewTag: document.getElementById("previewTag"),
  shortcutsSection: document.getElementById("shortcuts"),
  shortcutList: document.getElementById("shortcutList"),
  resetShortcuts: document.getElementById("resetShortcuts"),
  shortcutsStatus: document.getElementById("shortcutsStatus"),
  status: document.getElementById("status"),
  testConnection: document.getElementById("testConnection"),
  clearHistoryBtn: document.getElementById("clearHistoryBtn"),
  resetDefaults: document.getElementById("resetDefaults"),
};

let settings = { ...DEFAULTS };
let savedBridgeUrl = DEFAULTS.bridgeUrl;
let savedOpenAiBaseUrl = DEFAULTS.openaiBaseUrl;
let apiKeys = {};
let bridgeToken = "";
let userProfile = { ...PROFILE_DEFAULTS };
let lastScan = null;
let renderedAgents = [];
let bridgeOnline = false;
let ardiaBridgeOld = false;
let currentArdiaStatus = null;
let insideArdia = false;
const ardiaProbeState = {
  ardiaProbeNonce: "",
  ardiaProbeWritten: false,
  ardiaProbeResolved: false,
  ardiaProbeCachedResult: null,
  ardiaProbeInFlight: null,
  ardiaDetectionSettled: false,
  ardiaDetectionInFlight: null,
  insideArdia: false,
};

init();

async function init() {
  try {
    settings = { ...DEFAULTS, ...(await chrome.storage.sync.get(DEFAULTS)) };
    savedBridgeUrl = settings.bridgeUrl || DEFAULTS.bridgeUrl;
    savedOpenAiBaseUrl = settings.openaiBaseUrl || DEFAULTS.openaiBaseUrl;
    const local = await chrome.storage.local.get([
      API_KEYS_KEY,
      BRIDGE_TOKEN_KEY,
      USER_PROFILE_KEY,
      BRIDGE_ONBOARDING_DISMISSED_KEY,
    ]);
    apiKeys = local[API_KEYS_KEY] || {};
    bridgeToken = String(local[BRIDGE_TOKEN_KEY] || "").trim();
    userProfile = { ...PROFILE_DEFAULTS, ...(local[USER_PROFILE_KEY] || {}) };
    await cleanupArdiaProbeStorageKeys({ storageLocal: chrome.storage?.local });
    const isOnboardingParam = new URLSearchParams(location.search).get("onboarding") === "1";
    const dismissed = Boolean(local[BRIDGE_ONBOARDING_DISMISSED_KEY]);
    setOnboardingVisible(isOnboardingParam || !dismissed);
  } catch {
    setStatus(ui.status, "Could not read saved settings.", "error");
  }

  hydrateForm();
  renderShortcutList();
  hydrateOnboarding();
  bindEvents();
  await scanAndAutoConfigure({ autoSave: false });
  if (location.hash === "#ardia-provider" || location.hash === "#shortcuts") {
    requestAnimationFrame(() => {
      document.querySelector(location.hash)?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }
}

function hydrateSecretInput(inputEl, hasSaved, emptyPlaceholder) {
  if (!inputEl) return;
  // Never project stored plaintext secrets back into the DOM input value.
  inputEl.value = "";
  inputEl.placeholder = hasSaved
    ? "Saved locally (leave blank to keep, or paste new value)"
    : emptyPlaceholder;
}

function hydrateForm() {
  const isNative = settings.mode === "native";
  ui.radioNative.checked = isNative;
  ui.radioEmbed.checked = !isNative;
  ui.cardModeNative.classList.toggle("is-selected", isNative);
  ui.cardModeEmbed.classList.toggle("is-selected", !isNative);

  ui.themeLight.classList.toggle("is-active", settings.theme !== "dark");
  ui.themeDark.classList.toggle("is-active", settings.theme === "dark");
  document.documentElement.dataset.theme = settings.theme === "dark" ? "dark" : "light";

  ui.bridgeUrl.value = settings.bridgeUrl || DEFAULTS.bridgeUrl;
  hydrateSecretInput(ui.bridgeToken, Boolean(bridgeToken), "Paste token from ~/.config/browse-plus-agent/bridge.token");
  ui.t3Url.value = settings.t3Url || DEFAULTS.t3Url;
  if (ui.allowRemoteEmbedCookies) ui.allowRemoteEmbedCookies.checked = Boolean(settings.allowRemoteEmbedCookies);
  ui.ollamaUrl.value = settings.ollamaUrl || DEFAULTS.ollamaUrl;
  ui.ollamaNumCtx.value = String(normalizeOllamaNumCtx(settings.ollamaNumCtx));
  ui.llamaCppUrl.value = settings.llamaCppUrl || DEFAULTS.llamaCppUrl;
  ui.opencodeServeUrl.value = settings.opencodeServeUrl || DEFAULTS.opencodeServeUrl;
  ui.openaiBaseUrl.value = settings.openaiBaseUrl || DEFAULTS.openaiBaseUrl;
  hydrateSecretInput(ui.openaiKey, Boolean(apiKeys["openai-api"]), "sk-... (OpenAI, OpenRouter, Groq)");
  hydrateSecretInput(ui.anthropicKey, Boolean(apiKeys["anthropic-api"]), "sk-ant-...");
  hydrateSecretInput(ui.geminiKey, Boolean(apiKeys["gemini-api"]), "AIza...");
  hydrateSecretInput(ui.webSearchKey, Boolean(apiKeys["web-search"]), "Optional for DuckDuckGo / SearXNG");
  if (ui.webLookupEnabled) ui.webLookupEnabled.checked = Boolean(settings.webLookupEnabled);
  if (ui.webSearchProvider) {
    ui.webSearchProvider.value = WEB_SEARCH_PROVIDERS.includes(settings.webSearchProvider)
      ? settings.webSearchProvider
      : DEFAULTS.webSearchProvider;
  }
  if (ui.searxngUrl) ui.searxngUrl.value = settings.searxngUrl || DEFAULTS.searxngUrl;
  if (ui.fastLookupModel) ui.fastLookupModel.value = settings.fastLookupModel || "";
  ui.profileEnabled.checked = Boolean(userProfile.enabled);
  for (const [key, id] of Object.entries(PROFILE_INPUTS)) {
    const el = document.getElementById(id);
    if (el) el.value = userProfile[key] || "";
  }
  ui.tagTemplate.value = settings.tagTemplate || DEFAULTS.tagTemplate;
  ui.autoSync.checked = Boolean(settings.autoSync);
  ui.includePageContext.checked = Boolean(settings.includePageContext);
  if (ui.persistChatHistory) ui.persistChatHistory.checked = Boolean(settings.persistChatHistory);
  ui.conciseMode.checked = Boolean(settings.conciseMode);
  if (ui.reasoningEffort) {
    const effort = String(settings.reasoningEffort ?? DEFAULTS.reasoningEffort).trim().toLowerCase();
    ui.reasoningEffort.value = effort;
    if (ui.reasoningEffort.value !== effort) ui.reasoningEffort.value = DEFAULTS.reasoningEffort;
  }
  hydrateProviderControl();
  renderFavouriteSelect(renderedAgents.length > 0 ? renderedAgents : AGENT_CATALOG);
  renderPreview();
}

function hydrateProviderControl() {
  if (ui.browserControlProvider) {
    ui.browserControlProvider.value = normalizeBrowserControlProvider(settings.browserControlProvider);
  }
  if (ui.ardiaCommandsText) ui.ardiaCommandsText.textContent = ARDIA_QUICK_COMMANDS_TEXT;
  renderProviderControls();
}

function getEffectiveProviderForUi() {
  return resolveEffectiveBrowserControlProvider({
    preference: settings.browserControlProvider,
    insideArdia,
    ardiaStatus: currentArdiaStatus,
  });
}

function renderProviderControls() {
  if (ui.ardiaProvider) ui.ardiaProvider.hidden = !shouldShowArdiaUi(insideArdia);
  // Ardia's shell does not deliver these keybindings, so don't offer them there.
  if (ui.shortcutsSection) ui.shortcutsSection.hidden = insideArdia;
  const preference = normalizeBrowserControlProvider(settings.browserControlProvider);
  if (ui.browserControlProvider && ui.browserControlProvider.value !== preference) {
    ui.browserControlProvider.value = preference;
  }
  const effective = getEffectiveProviderForUi();
  const provider = effective === "ardia" ? "ardia" : "opencode";
  if (ui.ardiaSnippetText) ui.ardiaSnippetText.textContent = getProviderAgentSnippet(provider);
  const snippetLabel = getProviderSnippetButtonLabel(provider);
  if (ui.copyArdiaSnippetBtn) ui.copyArdiaSnippetBtn.textContent = snippetLabel;
  if (ui.ardiaCopySnippetInline) ui.ardiaCopySnippetInline.textContent = snippetLabel;
  if (!ui.browserControlProviderDetail) return;
  const effectiveLabel = BROWSER_CONTROL_PROVIDER_LABELS[effective] || effective;
  const envLabel = formatDetectedEnvironment(insideArdia, {
    ardiaReady: currentArdiaStatus?.status === "ready",
  });
  ui.browserControlProviderDetail.textContent = `Effective provider: ${effectiveLabel} · ${envLabel}${preference === "auto" ? ` · Auto = ${BROWSER_CONTROL_AUTO_DESCRIPTION}` : ""}`;
}

async function updateProviderEnvironment({ force = false } = {}) {
  insideArdia = await detectInsideArdiaForPage({
    fetchJson: fetchBridgeJson,
    storageLocal: chrome.storage?.local,
    bridgeUrl: getSavedBridgeBaseUrl(),
    state: ardiaProbeState,
    force,
  });
  renderProviderControls();
}

// ---------------------------------------------------------------------------
// Keyboard shortcuts
// ---------------------------------------------------------------------------

function renderShortcutList() {
  if (!ui.shortcutList) return;
  const shortcuts = mergeShortcuts(settings.shortcuts);
  ui.shortcutList.textContent = "";

  for (const action of SHORTCUT_ACTIONS) {
    const row = document.createElement("div");
    row.className = "shortcut-row";

    const copy = document.createElement("div");
    copy.className = "shortcut-copy";
    const label = document.createElement("span");
    label.className = "shortcut-label";
    label.textContent = action.label;
    const description = document.createElement("span");
    description.className = "hint";
    description.textContent = action.description;
    copy.append(label, description);

    const input = document.createElement("input");
    input.type = "text";
    input.readOnly = true;
    input.className = "input input-mono shortcut-input";
    input.dataset.action = action.id;
    input.value = formatShortcut(shortcuts[action.id]);
    input.setAttribute("aria-label", `Shortcut for ${action.label}`);
    input.addEventListener("focus", () => {
      input.value = "Press keys…";
    });
    input.addEventListener("blur", () => {
      input.value = formatShortcut(mergeShortcuts(settings.shortcuts)[action.id]);
    });
    input.addEventListener("keydown", (event) => onShortcutCapture(event, action.id));

    row.append(copy, input);
    ui.shortcutList.append(row);
  }
}

async function onShortcutCapture(event, actionId) {
  if (event.key === "Tab") return;
  event.preventDefault();
  event.stopPropagation();

  if (event.key === "Backspace" || event.key === "Delete") {
    await saveShortcut(actionId, "");
    event.target.blur();
    return;
  }

  const combo = shortcutFromKeyboardEvent(event);
  if (!combo) return;

  const shortcuts = mergeShortcuts(settings.shortcuts);
  const result = validateShortcut(combo, { shortcuts, exceptActionId: actionId });
  if (!result.ok) {
    setStatus(ui.shortcutsStatus, result.reason, "error");
    return;
  }
  await saveShortcut(actionId, combo);
  event.target.blur();
}

async function saveShortcut(actionId, combo) {
  const action = SHORTCUT_ACTIONS.find((entry) => entry.id === actionId);
  const shortcuts = { ...mergeShortcuts(settings.shortcuts), [actionId]: combo };
  settings.shortcuts = shortcuts;
  try {
    await chrome.storage.sync.set({ shortcuts });
    renderShortcutList();
    setStatus(
      ui.shortcutsStatus,
      combo ? `${action?.label || actionId}: ${formatShortcut(combo)}` : `${action?.label || actionId} disabled.`,
    );
  } catch (error) {
    setStatus(ui.shortcutsStatus, `Could not save shortcut: ${error.message || error}`, "error");
  }
}

async function onResetShortcuts() {
  const shortcuts = { ...SHORTCUT_DEFAULTS };
  settings.shortcuts = shortcuts;
  try {
    await chrome.storage.sync.set({ shortcuts });
    renderShortcutList();
    setStatus(ui.shortcutsStatus, "Keyboard shortcuts reset to defaults.");
  } catch (error) {
    setStatus(ui.shortcutsStatus, `Could not reset shortcuts: ${error.message || error}`, "error");
  }
}

function bindEvents() {
  ui.themeLight.addEventListener("click", () => setTheme("light"));
  ui.themeDark.addEventListener("click", () => setTheme("dark"));
  ui.radioNative.addEventListener("change", () => setMode("native"));
  ui.radioEmbed.addEventListener("change", () => setMode("embed"));

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "sync") return;
    let shouldRefreshAgents = false;
    if (changes.theme) {
      settings.theme = changes.theme.newValue;
      hydrateForm();
    }
    if (changes.shortcuts) {
      settings.shortcuts = mergeShortcuts(changes.shortcuts.newValue);
      renderShortcutList();
    }
    if (changes.activeAgent) {
      settings.activeAgent = changes.activeAgent.newValue || DEFAULTS.activeAgent;
      shouldRefreshAgents = true;
    }
    if (changes.favouriteAgent) {
      settings.favouriteAgent = changes.favouriteAgent.newValue || "";
      shouldRefreshAgents = true;
    }
    if (changes.bridgeUrl) {
      savedBridgeUrl = changes.bridgeUrl.newValue || DEFAULTS.bridgeUrl;
    }
    if (changes.openaiBaseUrl) {
      savedOpenAiBaseUrl = changes.openaiBaseUrl.newValue || DEFAULTS.openaiBaseUrl;
    }
    if (changes.browserControlProvider) {
      settings.browserControlProvider = normalizeBrowserControlProvider(changes.browserControlProvider.newValue);
      hydrateProviderControl();
      setStatus(ui.browserControlProviderStatus, "Browser control provider updated.", "info");
    }
    if (shouldRefreshAgents && renderedAgents.length > 0) {
      renderAgentList(renderedAgents);
    }
  });

  if (ui.favouriteAgent) {
    ui.favouriteAgent.addEventListener("change", async () => {
      const nextFav = ui.favouriteAgent.value;
      settings.favouriteAgent = nextFav;
      await chrome.storage.sync.set({ favouriteAgent: nextFav });
      if (renderedAgents.length > 0) renderAgentList(renderedAgents);
      const favAgent = (renderedAgents.length > 0 ? renderedAgents : AGENT_CATALOG).find((a) => a.id === nextFav);
      setStatus(
        ui.scanStatus,
        nextFav ? `Favourite agent set to ${favAgent?.name || nextFav}.` : "Favourite agent cleared.",
        "success",
      );
    });
  }

  ui.scanBtn.addEventListener("click", () => scanAndAutoConfigure({ autoSave: true }));
  ui.browserControlProvider?.addEventListener("change", async () => {
    const provider = normalizeBrowserControlProvider(ui.browserControlProvider.value);
    settings.browserControlProvider = provider;
    await chrome.storage.sync.set({ browserControlProvider: provider });
    await updateProviderEnvironment();
    const effective = resolveEffectiveBrowserControlProvider({
      preference: provider,
      insideArdia,
      ardiaStatus: currentArdiaStatus,
    });
    setStatus(
      ui.browserControlProviderStatus,
      `Saved browser control provider: ${BROWSER_CONTROL_PROVIDER_LABELS[provider]}. Effective: ${BROWSER_CONTROL_PROVIDER_LABELS[effective]}.`,
      "success",
    );
  });
  ui.refreshArdiaBtn?.addEventListener("click", onRefreshArdia);
  ui.focusArdiaTabBtn?.addEventListener("click", onFocusArdiaTab);
  ui.copyArdiaSnippetBtn?.addEventListener("click", () => copyArdiaSnippet(ui.copyArdiaSnippetBtn));
  ui.copyArdiaCommandsBtn?.addEventListener("click", () => copyArdiaCommands(ui.copyArdiaCommandsBtn));
  ui.ardiaCopySnippetInline?.addEventListener("click", () => copyArdiaSnippet(ui.ardiaCopySnippetInline));
  ui.ardiaCopyCommandsInline?.addEventListener("click", () => copyArdiaCommands(ui.ardiaCopyCommandsInline));
  ui.copyArdiaSetupBtn?.addEventListener("click", () => {
    copyText(getArdiaSetupCopyText(), ui.copyArdiaSetupBtn, ui.ardiaActionStatus, "setup guidance");
  });
  ui.configureBrowseBtn.addEventListener("click", onConfigureBrowse);
  ui.saveKeysBtn.addEventListener("click", onSaveApiKeys);
  ui.clearKeysBtn?.addEventListener("click", onClearApiKeys);
  ui.saveProfileBtn.addEventListener("click", onSaveProfile);
  ui.clearProfileBtn.addEventListener("click", onClearProfile);
  ui.clearBridgeTokenBtn?.addEventListener("click", onClearBridgeToken);

  ui.tagTemplate.addEventListener("input", renderPreview);
  ui.form.addEventListener("submit", onSave);
  ui.testConnection.addEventListener("click", onTestConnection);
  ui.clearHistoryBtn?.addEventListener("click", onClearChatHistory);
  ui.resetDefaults.addEventListener("click", onResetDefaults);
  ui.resetShortcuts?.addEventListener("click", onResetShortcuts);

  document.querySelectorAll("[data-copy]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const text = btn.getAttribute("data-copy") || "";
      await copyText(text, btn);
    });
  });

  ui.copyMcpSnippet.addEventListener("click", async () => {
    await copyText(ui.mcpSnippet.textContent || "", ui.copyMcpSnippet);
  });

  bindOnboardingEvents();
}

function copyArdiaSnippet(btn) {
  const provider = getEffectiveProviderForUi();
  return copyText(
    getProviderAgentSnippet(provider),
    btn,
    ui.ardiaActionStatus,
    getProviderSnippetName(provider),
  );
}

function copyArdiaCommands(btn) {
  return copyText(ARDIA_QUICK_COMMANDS_TEXT, btn, ui.ardiaActionStatus, "quick commands");
}

function getArdiaSetupCopyText() {
  if (ardiaBridgeOld) return `${ARDIA_OLD_BRIDGE_MESSAGE} ${ARDIA_OLD_BRIDGE_RESTART_HINT}`;
  return ARDIA_SETUP_GUIDANCE_LINE;
}

function hydrateOnboarding() {
  if (ui.agentPromptBox) ui.agentPromptBox.textContent = AGENT_SETUP_PROMPT;
  if (ui.systemdUnitBox) ui.systemdUnitBox.textContent = SYSTEMD_UNIT_TEMPLATE;
}

function setOnboardingVisible(visible) {
  if (ui.onboardingCard) ui.onboardingCard.hidden = !visible;
  if (ui.showOnboardingBtn) ui.showOnboardingBtn.hidden = visible;
}

function setOnboardingTab(tabId) {
  document.querySelectorAll("[data-onboarding-tab]").forEach((tab) => {
    const active = tab.getAttribute("data-onboarding-tab") === tabId;
    tab.classList.toggle("is-active", active);
    tab.setAttribute("aria-selected", active ? "true" : "false");
  });
  document.querySelectorAll("[data-onboarding-panel]").forEach((panel) => {
    panel.hidden = panel.getAttribute("data-onboarding-panel") !== tabId;
  });
}

function bindOnboardingEvents() {
  document.querySelectorAll("[data-onboarding-tab]").forEach((tab) => {
    tab.addEventListener("click", () => {
      const tabId = tab.getAttribute("data-onboarding-tab");
      if (tabId) setOnboardingTab(tabId);
    });
  });

  ui.copyAgentPromptBtn?.addEventListener("click", () => {
    const label = ui.copyAgentPromptBtn.querySelector("span") || ui.copyAgentPromptBtn;
    copyText(AGENT_SETUP_PROMPT, label);
  });

  ui.toggleAgentPromptBtn?.addEventListener("click", () => {
    const nextHidden = !ui.agentPromptBox.hidden;
    ui.agentPromptBox.hidden = nextHidden;
    ui.toggleAgentPromptBtn.setAttribute("aria-expanded", String(!nextHidden));
    ui.toggleAgentPromptBtn.textContent = nextHidden ? "Preview ▾" : "Hide ▴";
  });

  ui.copySystemdUnitBtn?.addEventListener("click", () => {
    copyText(SYSTEMD_UNIT_TEMPLATE, ui.copySystemdUnitBtn);
  });

  ui.toggleSystemdUnitBtn?.addEventListener("click", () => {
    const nextHidden = !ui.systemdUnitBox.hidden;
    ui.systemdUnitBox.hidden = nextHidden;
    ui.toggleSystemdUnitBtn.setAttribute("aria-expanded", String(!nextHidden));
    ui.toggleSystemdUnitBtn.textContent = nextHidden ? "Preview ▾" : "Hide ▴";
  });

  document.querySelectorAll("[data-onboarding-scan]").forEach((btn) => {
    btn.addEventListener("click", () => scanAndAutoConfigure({ autoSave: true }));
  });

  ui.onboardingScanLink?.addEventListener("click", () => {
    scanAndAutoConfigure({ autoSave: true });
  });

  ui.onboardingApiKeysLink?.addEventListener("click", () => {
    const card = document.getElementById("directApiCard");
    card?.scrollIntoView({ behavior: "smooth", block: "start" });
    ui.openaiKey?.focus({ preventScroll: true });
  });

  ui.dismissOnboardingBtn?.addEventListener("click", async () => {
    setOnboardingVisible(false);
    await chrome.storage.local.set({ [BRIDGE_ONBOARDING_DISMISSED_KEY]: true }).catch(() => {});
  });

  ui.showOnboardingBtn?.addEventListener("click", async () => {
    setOnboardingVisible(true);
    await chrome.storage.local.set({ [BRIDGE_ONBOARDING_DISMISSED_KEY]: false }).catch(() => {});
    ui.onboardingCard?.scrollIntoView({ behavior: "smooth", block: "start" });
  });
}

async function ensureOriginPermission(rawUrl) {
  if (!chrome.permissions?.contains || !chrome.permissions?.request) return true;
  let pattern = "";
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    pattern = `${parsed.origin}/*`;
  } catch {
    return false;
  }
  try {
    const has = await chrome.permissions.contains({ origins: [pattern] });
    if (has) return true;
    return await chrome.permissions.request({ origins: [pattern] });
  } catch {
    return false;
  }
}

/**
 * Host access for read-only fetch_url in Direct API mode. Optional at install;
 * requested only when the user enables web lookup in Settings. Scoped to https.
 */
async function ensurePublicHttpsPermission() {
  if (!chrome.permissions?.contains || !chrome.permissions?.request) return true;
  const origins = ["https://*/*"];
  try {
    const has = await chrome.permissions.contains({ origins });
    if (has) return true;
    return await chrome.permissions.request({ origins });
  } catch {
    return false;
  }
}

function confirmOriginChange(fieldLabel, secretLabel, previousUrl, nextUrl) {
  if (!sameOrigin(previousUrl, nextUrl)) {
    let newOrigin = nextUrl;
    try {
      newOrigin = new URL(nextUrl).origin;
    } catch {
      /* keep raw string */
    }
    const okOrigin = window.confirm(
      `${fieldLabel} origin will change to ${newOrigin}.\n\nYour locally stored ${secretLabel} will be sent to ${newOrigin}. Continue?`,
    );
    if (!okOrigin) return false;
  }

  if (isPlaintextRemoteUrl(nextUrl)) {
    const okPlaintext = window.confirm(
      `WARNING: ${fieldLabel} (${nextUrl}) uses unencrypted HTTP on a non-loopback host.\n\nSending ${secretLabel} over plaintext HTTP exposes it on the network. Use https:// for remote endpoints instead.\n\nContinue anyway?`,
    );
    if (!okPlaintext) return false;
  }

  return true;
}

async function onSaveApiKeys() {
  let openaiBaseUrl;
  try {
    openaiBaseUrl = normalizeT3Url(ui.openaiBaseUrl.value || DEFAULTS.openaiBaseUrl);
  } catch (error) {
    setStatus(ui.keysStatus, error.message, "error");
    return;
  }

  if (!confirmOriginChange("OpenAI-Compatible Base URL", "OpenAI API key", savedOpenAiBaseUrl, openaiBaseUrl)) {
    setStatus(ui.keysStatus, "Save cancelled.", "info");
    return;
  }

  if (!(await ensureOriginPermission(openaiBaseUrl))) {
    setStatus(
      ui.keysStatus,
      `Host permission for ${openaiBaseUrl} is required to save this base URL. Nothing was saved - allow access and save again.`,
      "error",
    );
    return;
  }

  const nextOpenAi = ui.openaiKey.value.trim();
  const nextAnthropic = ui.anthropicKey.value.trim();
  const nextGemini = ui.geminiKey.value.trim();

  const webLookupEnabled = Boolean(ui.webLookupEnabled?.checked);
  const providerOptions = ["duckduckgo", "brave", "tavily", "searxng"];
  const rawProvider = String(ui.webSearchProvider?.value || settings.webSearchProvider || DEFAULTS.webSearchProvider);
  const webSearchProvider = providerOptions.includes(rawProvider) ? rawProvider : DEFAULTS.webSearchProvider;
  const nextWebSearchKey = String(ui.webSearchKey?.value || "").trim();
  const rawSearxngUrl = String(ui.searxngUrl?.value || settings.searxngUrl || DEFAULTS.searxngUrl).trim();
  let searxngUrl = settings.searxngUrl || DEFAULTS.searxngUrl;
  if (rawSearxngUrl) {
    try {
      searxngUrl = normalizeT3Url(rawSearxngUrl);
    } catch (error) {
      setStatus(ui.keysStatus, `SearXNG URL: ${error.message}`, "error");
      return;
    }
  }
  const fastLookupModel = String(ui.fastLookupModel?.value || "").trim();

  if (webLookupEnabled) {
    if ((webSearchProvider === "brave" || webSearchProvider === "tavily") && !nextWebSearchKey && !apiKeys["web-search"]) {
      setStatus(
        ui.keysStatus,
        `${webSearchProvider === "brave" ? "Brave" : "Tavily"} requires a Web Search API key. Add it above and save again.`,
        "error",
      );
      return;
    }
    if (webSearchProvider === "searxng" && !(await ensureOriginPermission(searxngUrl))) {
      setStatus(ui.keysStatus, `Host permission for ${searxngUrl} was denied. Nothing was saved.`, "error");
      return;
    }
    if (!(await ensurePublicHttpsPermission())) {
      setStatus(
        ui.keysStatus,
        "Host permission for public https pages is required to enable fetch_url. Nothing was saved - allow access and save again.",
        "error",
      );
      return;
    }
  }

  const nextApiKeys = {
    "openai-api": nextOpenAi || apiKeys["openai-api"] || "",
    "anthropic-api": nextAnthropic || apiKeys["anthropic-api"] || "",
    "gemini-api": nextGemini || apiKeys["gemini-api"] || "",
    "web-search": nextWebSearchKey || apiKeys["web-search"] || "",
  };

  try {
    const written = await writeSecretsLocal({ [API_KEYS_KEY]: nextApiKeys });
    if (!written.ok) {
      setStatus(ui.keysStatus, `Not saved: ${written.error}`, "error");
      return;
    }
    apiKeys = nextApiKeys;
    settings = {
      ...settings,
      openaiBaseUrl,
      webLookupEnabled,
      webSearchProvider,
      searxngUrl,
      fastLookupModel,
    };
    savedOpenAiBaseUrl = openaiBaseUrl;
    await chrome.storage.sync.set({
      openaiBaseUrl,
      webLookupEnabled,
      webSearchProvider,
      searxngUrl,
      fastLookupModel,
    });
    hydrateForm();
    setStatus(
      ui.keysStatus,
      webLookupEnabled
        ? `API settings saved locally (unencrypted, never synced). Web lookup tools enabled via ${webSearchProvider}.`
        : "API keys saved locally (unencrypted, never synced).",
    );
    await scanAndAutoConfigure({ autoSave: false });
  } catch (error) {
    setStatus(ui.keysStatus, `Save failed: ${error.message || error}`, "error");
  }
}

async function onClearApiKeys() {
  apiKeys = { "openai-api": "", "anthropic-api": "", "gemini-api": "", "web-search": "" };
  try {
    await chrome.storage.local.remove(API_KEYS_KEY);
    hydrateForm();
    setStatus(ui.keysStatus, "All saved API keys cleared.", "info");
    await scanAndAutoConfigure({ autoSave: false });
  } catch (error) {
    setStatus(ui.keysStatus, `Clear failed: ${error.message || error}`, "error");
  }
}

async function onClearBridgeToken() {
  bridgeToken = "";
  try {
    await chrome.storage.local.remove(BRIDGE_TOKEN_KEY);
    hydrateForm();
    setStatus(ui.status, "Local Bridge Token cleared.", "info");
    await scanAndAutoConfigure({ autoSave: false });
  } catch (error) {
    setStatus(ui.status, `Clear failed: ${error.message || error}`, "error");
  }
}

async function onClearChatHistory() {
  try {
    await chrome.storage.local.remove(LAST_SESSION_KEY);
    await chrome.storage.session?.remove(LAST_SESSION_KEY);
    setStatus(ui.status, "Saved chat history cleared.", "info");
  } catch (error) {
    setStatus(ui.status, `Clear failed: ${error.message || error}`, "error");
  }
}

async function onSaveProfile() {
  const next = {
    enabled: Boolean(ui.profileEnabled.checked),
  };
  for (const [key, id] of Object.entries(PROFILE_INPUTS)) {
    const el = document.getElementById(id);
    next[key] = el ? el.value.trim() : "";
  }
  userProfile = { ...PROFILE_DEFAULTS, ...next };
  try {
    const written = await writeSecretsLocal({ [USER_PROFILE_KEY]: userProfile });
    if (!written.ok) {
      setStatus(ui.profileStatus, `Not saved: ${written.error}`, "error");
      return;
    }
    setStatus(ui.profileStatus, "Personal details saved locally (never synced).");
  } catch (error) {
    setStatus(ui.profileStatus, `Save failed: ${error.message || error}`, "error");
  }
}

async function onClearProfile() {
  userProfile = { ...PROFILE_DEFAULTS };
  hydrateForm();
  try {
    await chrome.storage.local.set({ [USER_PROFILE_KEY]: userProfile });
    setStatus(ui.profileStatus, "Personal details cleared.", "info");
  } catch (error) {
    setStatus(ui.profileStatus, `Clear failed: ${error.message || error}`, "error");
  }
}

async function setTheme(theme) {
  settings.theme = theme === "dark" ? "dark" : "light";
  hydrateForm();
  await chrome.storage.sync.set({ theme: settings.theme });
}

async function setMode(mode) {
  settings.mode = mode;
  hydrateForm();
  await chrome.storage.sync.set({ mode });
  setStatus(
    ui.status,
    mode === "native" ? "Switched to Native Multi-Agent Chat." : "Switched to Embedded Web UI.",
  );
}

// ---------------------------------------------------------------------------
// Auto-discovery & Auto-configuration
// ---------------------------------------------------------------------------

function bridgeHeaders(targetUrl, extra = {}) {
  const token = (ui.bridgeToken?.value.trim() || bridgeToken || "").trim();
  return buildBridgeHeaders(targetUrl, token, extra);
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
      return { ok: false, unauthorized: true, httpStatus: 401 };
    }
    if (res.status === 403) {
      return { ok: false, forbidden: true, httpStatus: 403 };
    }
    if (!res.ok) {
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

async function scanAndAutoConfigure({ autoSave = false } = {}) {
  ui.scanBtn.disabled = true;
  setStatus(ui.scanStatus, "Scanning local machine and services…", "info");

  const bridgeUrl = (ui.bridgeUrl.value.trim() || settings.bridgeUrl || DEFAULTS.bridgeUrl).replace(/\/$/, "");
  const t3Url = (ui.t3Url.value.trim() || settings.t3Url || DEFAULTS.t3Url).replace(/\/$/, "");
  const ollamaUrl = (ui.ollamaUrl.value.trim() || settings.ollamaUrl || DEFAULTS.ollamaUrl).replace(/\/$/, "");
  const llamaCppUrl = (ui.llamaCppUrl.value.trim() || settings.llamaCppUrl || DEFAULTS.llamaCppUrl).replace(/\/$/, "");

  const originChanged = !sameOrigin(savedBridgeUrl, bridgeUrl);
  if (originChanged || isPlaintextRemoteUrl(bridgeUrl)) {
    if (!autoSave) {
      // Never silently send credentials to an unconfirmed or plaintext remote bridge during auto-scan.
      ui.scanBtn.disabled = false;
      setStatus(
        ui.scanStatus,
        isPlaintextRemoteUrl(bridgeUrl)
          ? "Blocked automatic bridge scan: plaintext remote HTTP URL cannot receive the bridge token."
          : "Bridge URL origin changed — save or click Scan & Auto-Configure to confirm.",
        "info",
      );
      return;
    }
    if (!confirmOriginChange("Local Bridge URL", "Local Bridge Token", savedBridgeUrl, bridgeUrl)) {
      ui.scanBtn.disabled = false;
      setStatus(ui.scanStatus, "Scan cancelled.", "info");
      return;
    }
  }

  const bridgeData = await fetchBridgeJson(`${bridgeUrl}/api/discover`, 3000);

  if (bridgeData?.ok) {
    ui.bridgeNotice.hidden = true;
    if (ui.onboardingBridgeBadge) {
      ui.onboardingBridgeBadge.textContent = "Bridge connected";
      ui.onboardingBridgeBadge.className = "badge is-ok";
    }
    lastScan = bridgeData;

    const installedAgents = (bridgeData.agents || []).filter((a) => a.installed);

    // Auto-configure detected agents while preserving user model overrides.
    const nextConfigured = { ...(settings.configuredAgents || {}) };
    for (const agent of bridgeData.agents || []) {
      const prev = nextConfigured[agent.id] || {};
      nextConfigured[agent.id] = {
        ...prev,
        enabled: prev.enabled !== undefined ? prev.enabled : Boolean(agent.installed),
        model:
          prev.model ||
          ((agent.id === "ollama" || agent.id === "llamacpp") && agent.models?.[0] ? agent.models[0] : ""),
        profile: prev.profile || "",
        name: agent.name,
        browseConfigured: Boolean(agent.browseConfigured),
        supportsNativeChat: Boolean(agent.supportsNativeChat),
      };
    }
    settings.configuredAgents = nextConfigured;

    const directApiAgents = AGENT_CATALOG.filter((a) => a.directApi).map((a) => {
      const configured = Boolean(apiKeys[a.id]);
      return {
        ...a,
        installed: configured,
        running: configured,
        models: a.suggestedModels || [],
        statusNote: configured
          ? "Ready (built-in browser tools, zero bridge)"
          : "Add API key above to use without bridge",
        browseConfigured: configured,
      };
    });

    const allAgents = [...directApiAgents, ...(bridgeData.agents || [])];
    const readyNativeAgents = allAgents.filter((a) => a.installed && a.supportsNativeChat);

    // Keep the latest used agent if it's still available; otherwise fall back to favourite or first ready.
    const prevActive = settings.activeAgent;
    if (!readyNativeAgents.some((a) => a.id === settings.activeAgent) && readyNativeAgents.length > 0) {
      const favReady = readyNativeAgents.find((a) => a.id === settings.favouriteAgent);
      settings.activeAgent = favReady ? favReady.id : readyNativeAgents[0].id;
    }

    if (autoSave || Object.keys(settings.configuredAgents || {}).length > 0 || settings.activeAgent !== prevActive) {
      await chrome.storage.sync.set({
        configuredAgents: settings.configuredAgents,
        activeAgent: settings.activeAgent,
      });
    }

    renderAgentList(allAgents);
    renderBrowseHealth(bridgeData.browse, true);
    bridgeOnline = true;
    ardiaBridgeOld = !Object.prototype.hasOwnProperty.call(bridgeData, "ardia");
    currentArdiaStatus = bridgeData.ardia || null;
    await updateProviderEnvironment({ force: true });
    renderArdiaHealth(currentArdiaStatus, true, { oldBridge: ardiaBridgeOld });

    setStatus(
      ui.scanStatus,
      `Found ${installedAgents.length} installed agent(s) on this machine. Auto-configuration saved.`,
      "success",
    );
  } else {
    // Fallback without bridge: probe local HTTP servers directly from the browser.
    const authRequired = Boolean(bridgeData?.unauthorized);
    ui.bridgeNotice.hidden = false;
    if (ui.onboardingBridgeBadge) {
      ui.onboardingBridgeBadge.textContent = authRequired ? "Token required" : "Bridge offline";
      ui.onboardingBridgeBadge.className = "badge is-warn";
    }
    const [t3Up, ollamaData, llamaCppData, relayUp] = await Promise.all([
      probeReachable(t3Url, 1500),
      fetchJson(`${ollamaUrl}/api/tags`, 1500),
      fetchJson(`${llamaCppUrl}/v1/models`, 1500),
      probeReachable("http://127.0.0.1:19988/status", 1200),
    ]);

    const ollamaModels = Array.isArray(ollamaData?.models)
      ? ollamaData.models.map((m) => m.name).filter(Boolean)
      : [];
    const llamaCppModels = Array.isArray(llamaCppData?.data || llamaCppData?.models)
      ? (llamaCppData.data || llamaCppData.models).map((m) => m.id || m.name).filter(Boolean)
      : [];

    const fallbackAgents = AGENT_CATALOG.map((a) => {
      if (a.directApi) {
        const configured = Boolean(apiKeys[a.id]);
        return {
          ...a,
          installed: configured,
          running: configured,
          models: a.suggestedModels || [],
          statusNote: configured
            ? "Ready (built-in browser tools, zero bridge)"
            : "Add API key above to use without bridge",
          browseConfigured: configured,
        };
      }
      if (a.id === "t3") {
        return {
          ...a,
          installed: t3Up,
          running: t3Up,
          statusNote: t3Up ? `Running at ${t3Url}` : "Not reachable (start with `t3`)",
          browseConfigured: false,
        };
      }
      if (a.id === "ollama") {
        const up = Boolean(ollamaData);
        return {
          ...a,
          installed: up,
          running: up,
          models: ollamaModels,
          statusNote: up ? `Running (${ollamaModels.length} model(s))` : "Not reachable",
          browseConfigured: up,
        };
      }
      if (a.id === "llamacpp") {
        const up = Boolean(llamaCppData);
        return {
          ...a,
          installed: up,
          running: up,
          models: llamaCppModels,
          statusNote: up
            ? llamaCppModels.length > 0
              ? `Running (${llamaCppModels.length} model(s))`
              : "Server running"
            : "Not reachable",
          browseConfigured: false,
        };
      }
      return {
        ...a,
        installed: false,
        running: false,
        statusNote: "Start local bridge (`npm run bridge`) to auto-detect CLI",
        browseConfigured: false,
      };
    });

    renderAgentList(fallbackAgents);
    renderBrowseHealth(
      {
        installed: null,
        relayRunning: relayUp,
        extensionConnected: null,
        configuredAgents: [],
      },
      false,
    );
    bridgeOnline = false;
    ardiaBridgeOld = false;
    currentArdiaStatus = null;
    renderArdiaHealth(null, false);
    await updateProviderEnvironment({ force: true });

    setStatus(
      ui.scanStatus,
      authRequired
        ? "Bridge is running, but rejected authentication (401). Paste the token from ~/.config/browse-plus-agent/bridge.token (or BPA_BRIDGE_TOKEN) into Local Bridge Token below and click Save settings."
        : "Bridge offline — probed local HTTP services only. Run `npm run bridge` for full auto-discovery.",
      authRequired ? "error" : "info",
    );
  }

  ui.scanBtn.disabled = false;
}

function renderFavouriteSelect(agents) {
  if (!ui.favouriteAgent) return;
  const nativeAgents = (agents || AGENT_CATALOG).filter((a) => a.supportsNativeChat);
  const currentFav = settings.favouriteAgent || "";

  ui.favouriteAgent.innerHTML = "";
  const noneOpt = document.createElement("option");
  noneOpt.value = "";
  noneOpt.textContent = "None (use latest used)";
  ui.favouriteAgent.appendChild(noneOpt);

  for (const agent of nativeAgents) {
    const opt = document.createElement("option");
    opt.value = agent.id;
    opt.textContent = agent.installed ? agent.name : `${agent.name} (not detected)`;
    ui.favouriteAgent.appendChild(opt);
  }

  ui.favouriteAgent.value = currentFav;
}

function renderAgentList(agents) {
  renderedAgents = agents;
  renderFavouriteSelect(agents);
  ui.agentList.innerHTML = "";

  for (const agent of agents) {
    const saved = settings.configuredAgents?.[agent.id] || {};
    const isLatest = settings.activeAgent === agent.id;
    const isFavourite = settings.favouriteAgent === agent.id;

    const row = document.createElement("div");
    row.className = `agent-row${agent.installed ? "" : " is-missing"}`;

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = saved.enabled !== undefined ? Boolean(saved.enabled) : Boolean(agent.installed);
    checkbox.disabled = !agent.supportsNativeChat;
    checkbox.title = agent.supportsNativeChat
      ? `Show ${agent.name} in Native Chat selector`
      : `${agent.name} uses Embedded Web UI or external MCP`;
    checkbox.addEventListener("change", async () => {
      settings.configuredAgents = {
        ...(settings.configuredAgents || {}),
        [agent.id]: { ...saved, enabled: checkbox.checked },
      };
      await chrome.storage.sync.set({ configuredAgents: settings.configuredAgents });
    });

    const info = document.createElement("div");
    info.className = "agent-info";

    const titleLine = document.createElement("div");
    titleLine.className = "agent-title-line";

    const nameEl = document.createElement("span");
    nameEl.className = "agent-name";
    nameEl.textContent = agent.name;
    titleLine.appendChild(nameEl);

    // Install / running badge
    const stateBadge = document.createElement("span");
    if (agent.running) {
      stateBadge.className = "badge badge-ok";
      stateBadge.textContent = "Running";
    } else if (agent.installed) {
      stateBadge.className = "badge badge-ok";
      stateBadge.textContent = "Installed";
    } else {
      stateBadge.className = "badge";
      stateBadge.textContent = "Not detected";
    }
    titleLine.appendChild(stateBadge);

    // Browse badge
    const browseBadge = document.createElement("span");
    if (agent.browseSupport === "context-only") {
      browseBadge.className = "badge";
      browseBadge.textContent = "Tab context";
    } else if (agent.browseConfigured) {
      browseBadge.className = "badge badge-ok";
      browseBadge.textContent =
        agent.browseSupport === "builtin+mcp"
          ? "Browse (built-in/MCP)"
          : agent.browseSupport === "extension"
            ? "Browser tools"
            : "Browse MCP ready";
    } else if (agent.installed) {
      browseBadge.className = "badge badge-warn";
      browseBadge.textContent = "Browse not linked";
    }
    if (browseBadge.textContent) titleLine.appendChild(browseBadge);

    if (isFavourite && agent.supportsNativeChat) {
      const favBadge = document.createElement("span");
      favBadge.className = "badge badge-fav";
      favBadge.textContent = "★ Favourite";
      titleLine.appendChild(favBadge);
    }

    if (isLatest && agent.supportsNativeChat) {
      const defBadge = document.createElement("span");
      defBadge.className = "badge badge-accent";
      defBadge.textContent = "Latest";
      titleLine.appendChild(defBadge);
    }

    const descEl = document.createElement("span");
    descEl.className = "agent-desc";
    descEl.textContent = agent.statusNote || agent.description || "";

    info.appendChild(titleLine);
    info.appendChild(descEl);

    const controls = document.createElement("div");
    controls.className = "agent-controls";

    if (agent.supportsNativeChat) {
      const modelInput = document.createElement("input");
      modelInput.type = "text";
      modelInput.className = "input input-mono agent-model-input";
      modelInput.placeholder = agent.models?.[0] ? `e.g. ${agent.models[0]}` : "Default model";
      modelInput.value = saved.model || "";
      modelInput.addEventListener("change", async () => {
        settings.configuredAgents = {
          ...(settings.configuredAgents || {}),
          [agent.id]: {
            ...(settings.configuredAgents?.[agent.id] || {}),
            enabled: checkbox.checked,
            model: modelInput.value.trim(),
          },
        };
        await chrome.storage.sync.set({ configuredAgents: settings.configuredAgents });
      });
      controls.appendChild(modelInput);

      const favBtn = document.createElement("button");
      favBtn.type = "button";
      favBtn.className = isFavourite
        ? "btn btn-tonal btn-sm btn-fav-star is-active"
        : "btn btn-ghost btn-sm btn-fav-star";
      favBtn.textContent = isFavourite ? "★" : "☆";
      favBtn.title = isFavourite ? "Remove favourite" : `Set ${agent.name} as favourite`;
      favBtn.setAttribute("aria-label", favBtn.title);
      favBtn.addEventListener("click", async () => {
        const nextFav = isFavourite ? "" : agent.id;
        settings.favouriteAgent = nextFav;
        await chrome.storage.sync.set({ favouriteAgent: nextFav });
        renderAgentList(agents);
        setStatus(
          ui.scanStatus,
          nextFav ? `Favourite agent set to ${agent.name}.` : "Favourite agent cleared.",
          "success",
        );
      });
      controls.appendChild(favBtn);

      if (agent.installed && !isLatest) {
        const useBtn = document.createElement("button");
        useBtn.type = "button";
        useBtn.className = "btn btn-tonal btn-sm";
        useBtn.textContent = "Use";
        useBtn.addEventListener("click", async () => {
          settings.activeAgent = agent.id;
          settings.mode = "native";
          await chrome.storage.sync.set({ activeAgent: agent.id, mode: "native" });
          hydrateForm();
          renderAgentList(agents);
          setStatus(ui.scanStatus, `Active agent set to ${agent.name} (Native Chat).`);
        });
        controls.appendChild(useBtn);
      }
    } else if (agent.id === "t3") {
      const embedBtn = document.createElement("button");
      embedBtn.type = "button";
      embedBtn.className = "btn btn-sm";
      embedBtn.textContent = "Use Web UI";
      embedBtn.addEventListener("click", () => setMode("embed"));
      controls.appendChild(embedBtn);
    }

    row.appendChild(checkbox);
    row.appendChild(info);
    row.appendChild(controls);
    ui.agentList.appendChild(row);
  }
}

// ---------------------------------------------------------------------------
// Browse health check & 1-click configure
// ---------------------------------------------------------------------------

function setTile(badgeEl, detailEl, kind, badgeText, detailText) {
  badgeEl.className = `badge${kind ? ` badge-${kind}` : ""}`;
  badgeEl.textContent = badgeText;
  detailEl.textContent = detailText;
}

function renderBrowseHealth(browse, hasBridge) {
  if (!hasBridge) {
    setTile(ui.chkCliBadge, ui.chkCliDetail, "warn", "Needs bridge", "Run `npm run bridge` to check");
    setTile(
      ui.chkRelayBadge,
      ui.chkRelayDetail,
      browse?.relayRunning ? "ok" : "warn",
      browse?.relayRunning ? "Running" : "Not detected",
      "http://127.0.0.1:19988",
    );
    setTile(ui.chkExtBadge, ui.chkExtDetail, "warn", "Unknown", "Start bridge to inspect pairing");
    setTile(ui.chkAgentsBadge, ui.chkAgentsDetail, "warn", "Unknown", "Start bridge to inspect MCP configs");
    ui.configureBrowseBtn.hidden = true;
    ui.browseGuide.open = true;
    return;
  }

  const cliOk = Boolean(browse?.installed);
  const relayOk = Boolean(browse?.relayRunning);
  const extOk = Boolean(browse?.extensionConnected);
  const configured = browse?.configuredAgents || [];

  setTile(
    ui.chkCliBadge,
    ui.chkCliDetail,
    cliOk ? "ok" : "err",
    cliOk ? `v${browse.version || "ok"}` : "Not installed",
    cliOk ? browse.executable || "Installed" : "Run Step 1 below to install",
  );

  setTile(
    ui.chkRelayBadge,
    ui.chkRelayDetail,
    relayOk ? "ok" : "warn",
    relayOk ? "Running" : "Stopped",
    browse?.relayEndpoint || "http://127.0.0.1:19988",
  );

  const browserNames = (browse?.browsers || []).map((b) => b.name).filter(Boolean).join(", ");
  setTile(
    ui.chkExtBadge,
    ui.chkExtDetail,
    extOk ? "ok" : "warn",
    extOk ? "Connected" : "Not paired",
    extOk ? browserNames || "Browser connected" : "Run `browse install` to pair",
  );

  setTile(
    ui.chkAgentsBadge,
    ui.chkAgentsDetail,
    configured.length > 0 ? "ok" : "warn",
    `${configured.length} linked`,
    configured.length > 0
      ? configured
          .slice(0, 4)
          .map((a) => a.name)
          .join(", ") + (configured.length > 4 ? ` +${configured.length - 4}` : "")
      : "No agents configured yet",
  );

  ui.configureBrowseBtn.hidden = !cliOk;
  // Auto-collapse the guide when everything is healthy; keep open when anything needs attention.
  ui.browseGuide.open = !(cliOk && relayOk && extOk && configured.length > 0);
}

function getSavedBridgeBaseUrl() {
  return (savedBridgeUrl || settings.bridgeUrl || DEFAULTS.bridgeUrl).replace(/\/$/, "");
}

function renderArdiaHealth(ardia, hasBridge, { oldBridge = false } = {}) {
  if (!ui.chkArdiaCliBadge || !ui.chkArdiaCtlBadge) return;
  currentArdiaStatus = hasBridge ? ardia || null : null;
  if (ui.ardiaProvider) ui.ardiaProvider.hidden = !shouldShowArdiaUi(insideArdia);
  const ready = Boolean(hasBridge && !oldBridge && ardia?.status === "ready");
  if (ui.focusArdiaTabBtn) ui.focusArdiaTabBtn.disabled = !ready || !getActiveArdiaTabId(ardia);

  if (!hasBridge) {
    bridgeOnline = false;
    ardiaBridgeOld = false;
    setTile(ui.chkArdiaCliBadge, ui.chkArdiaCliDetail, "warn", "Needs bridge", "Run `npm run bridge` to check");
    setTile(ui.chkArdiaCtlBadge, ui.chkArdiaCtlDetail, "warn", "Unknown", "Start bridge to inspect Ardia CLI status");
    if (ui.ardiaGuide) ui.ardiaGuide.open = true;
    if (ui.ardiaSetupBox) ui.ardiaSetupBox.hidden = false;
    if (ui.ardiaSetupLine) ui.ardiaSetupLine.textContent = ARDIA_SETUP_GUIDANCE_LINE;
    setStatus(ui.ardiaActionStatus, "Bridge offline — start the bridge service, then Refresh Ardia status.", "info");
    return;
  }

  bridgeOnline = true;
  if (oldBridge) {
    ardiaBridgeOld = true;
    setTile(
      ui.chkArdiaCliBadge,
      ui.chkArdiaCliDetail,
      "warn",
      "Bridge old build",
      "Restart the bridge service, then Refresh Ardia status",
    );
    setTile(
      ui.chkArdiaCtlBadge,
      ui.chkArdiaCtlDetail,
      "warn",
      "Not available",
      "Old bridge build has no Ardia support",
    );
    if (ui.ardiaGuide) ui.ardiaGuide.open = true;
    if (ui.ardiaSetupBox) ui.ardiaSetupBox.hidden = false;
    if (ui.ardiaSetupLine) {
      ui.ardiaSetupLine.textContent = `${ARDIA_OLD_BRIDGE_MESSAGE} ${ARDIA_OLD_BRIDGE_RESTART_HINT}`;
    }
    setStatus(ui.ardiaActionStatus, `${ARDIA_OLD_BRIDGE_MESSAGE} ${ARDIA_OLD_BRIDGE_RESTART_HINT}`, "error");
    return;
  }

  ardiaBridgeOld = false;
  const effective = resolveEffectiveBrowserControlProvider({
    preference: settings.browserControlProvider,
    insideArdia,
    ardiaStatus: currentArdiaStatus,
  });
  const view = getArdiaStatusView({
    ardia: currentArdiaStatus,
    oldBridge: false,
    bridgeOnline: true,
    effectiveProvider: effective,
  });
  const installed = Boolean(ardia?.installed);
  setTile(
    ui.chkArdiaCliBadge,
    ui.chkArdiaCliDetail,
    installed ? "ok" : "warn",
    installed ? "Installed" : "Not installed",
    installed ? ardia?.executable || "ardia on PATH" : "Install Ardia or add `ardia` to PATH / ~/.local/bin",
  );

  if (view.state === "ready") {
    const count = Number(ardia?.tabCount) || 0;
    setTile(
      ui.chkArdiaCtlBadge,
      ui.chkArdiaCtlDetail,
      "ok",
      "Connected",
      `${count} tab${count === 1 ? "" : "s"} via Ardia CLI`,
    );
  } else if (view.state === "cli-control-off") {
    setTile(
      ui.chkArdiaCtlBadge,
      ui.chkArdiaCtlDetail,
      "warn",
      "CLI control off",
      'Enable "Let the ardia command control Ardia" in Ardia Settings, then Refresh',
    );
  } else if (view.state === "not-installed") {
    setTile(ui.chkArdiaCtlBadge, ui.chkArdiaCtlDetail, "warn", "Not available", "Install Ardia first");
  } else if (view.state === "not-checked") {
    setTile(
      ui.chkArdiaCtlBadge,
      ui.chkArdiaCtlDetail,
      "warn",
      "Not checked",
      "Click Refresh Ardia status to check the CLI",
    );
  } else {
    setTile(
      ui.chkArdiaCtlBadge,
      ui.chkArdiaCtlDetail,
      "err",
      "Error",
      view.message || "Ardia CLI did not respond",
    );
  }

  if (ui.ardiaGuide) ui.ardiaGuide.open = view.state !== "ready";
  const showSetup = Boolean(view.showSetup);
  if (ui.ardiaSetupBox) ui.ardiaSetupBox.hidden = !showSetup;
  if (ui.ardiaSetupLine) {
    ui.ardiaSetupLine.textContent = showSetup
      ? `${view.message}${view.nextStep ? ` ${view.nextStep}` : ""}`.trim()
      : ARDIA_SETUP_GUIDANCE_LINE;
  }
  const statusText = `${view.message}${view.nextStep ? ` ${view.nextStep}` : ""}`.trim();
  setStatus(
    ui.ardiaActionStatus,
    statusText,
    view.state === "ready" ? "success" : view.state === "cli-control-off" || view.state === "not-checked" ? "info" : "error",
  );
}

async function onRefreshArdia() {
  if (ui.refreshArdiaBtn?.disabled) return;
  if (ui.refreshArdiaBtn) {
    ui.refreshArdiaBtn.disabled = true;
    ui.refreshArdiaBtn.textContent = "Refreshing…";
  }
  setStatus(ui.ardiaActionStatus, "Refreshing Ardia status…", "info");
  const bridgeUrl = getSavedBridgeBaseUrl();
  const res = await fetchBridgeJson(`${bridgeUrl}/api/ardia/status?refresh=1`, 5000);
  if (ui.refreshArdiaBtn) {
    ui.refreshArdiaBtn.disabled = false;
    ui.refreshArdiaBtn.textContent = "Refresh Ardia status";
  }
  const outcome = classifyArdiaStatusResponse(res);
  if (outcome.kind === "status") {
    bridgeOnline = true;
    ardiaBridgeOld = false;
    currentArdiaStatus = outcome.ardia;
    await updateProviderEnvironment({ force: true });
    renderArdiaHealth(outcome.ardia, true, { oldBridge: false });
    if (outcome.ardia.status === "ready") {
      setStatus(ui.ardiaActionStatus, outcome.ardia.message || "Ardia status refreshed.", "success");
    } else {
      const suffix = outcome.ardia.nextStep ? ` ${outcome.ardia.nextStep}` : "";
      setStatus(ui.ardiaActionStatus, `${outcome.ardia.message || "Ardia status refreshed."}${suffix}`.trim(), "info");
    }
  } else if (outcome.kind === "old-bridge") {
    renderArdiaHealth(null, true, { oldBridge: true });
    await updateProviderEnvironment({ force: true });
  } else if (outcome.kind === "unauthorized") {
    setStatus(
      ui.ardiaActionStatus,
      "Bridge rejected authentication (401). Paste the bridge token in Local Bridge Token and save settings.",
      "error",
    );
  } else if (outcome.kind === "forbidden") {
    setStatus(
      ui.ardiaActionStatus,
      "Bridge rejected this extension origin (403). Restart the bridge with BPA_ALLOWED_EXTENSION_ID set.",
      "error",
    );
  } else if (outcome.kind === "error") {
    setStatus(ui.ardiaActionStatus, outcome.error, "error");
  } else {
    renderArdiaHealth(null, false);
    await updateProviderEnvironment({ force: true });
    setStatus(
      ui.ardiaActionStatus,
      "Could not reach the bridge. Start or restart the bridge service, then Refresh Ardia status.",
      "error",
    );
  }
}

async function onFocusArdiaTab() {
  const id = getActiveArdiaTabId(currentArdiaStatus);
  if (!id || currentArdiaStatus?.status !== "ready") return;
  if (ui.focusArdiaTabBtn) ui.focusArdiaTabBtn.disabled = true;
  const bridgeUrl = getSavedBridgeBaseUrl();
  const res = await fetchBridgeJson(`${bridgeUrl}/api/ardia/tabs/activate`, 5000, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tabId: id }),
  });
  if (res?.ok) {
    setStatus(ui.ardiaActionStatus, "Focused the active Ardia tab.", "success");
  } else {
    setStatus(ui.ardiaActionStatus, res?.error || "Could not focus the Ardia tab.", "error");
  }
  if (ui.focusArdiaTabBtn) {
    ui.focusArdiaTabBtn.disabled = !(currentArdiaStatus?.status === "ready" && getActiveArdiaTabId(currentArdiaStatus));
  }
}

async function onConfigureBrowse() {
  ui.configureBrowseBtn.disabled = true;
  setStatus(ui.browseActionStatus, "Running `browse install -y` for all detected agents…", "info");

  const bridgeUrl = (ui.bridgeUrl.value.trim() || settings.bridgeUrl || DEFAULTS.bridgeUrl).replace(/\/$/, "");
  if (
    (!sameOrigin(savedBridgeUrl, bridgeUrl) || isPlaintextRemoteUrl(bridgeUrl)) &&
    !confirmOriginChange("Local Bridge URL", "Local Bridge Token", savedBridgeUrl, bridgeUrl)
  ) {
    ui.configureBrowseBtn.disabled = false;
    setStatus(ui.browseActionStatus, "Configuration cancelled.", "info");
    return;
  }
  try {
    const res = await fetch(`${bridgeUrl}/api/browse/configure`, {
      method: "POST",
      headers: bridgeHeaders(bridgeUrl, { "Content-Type": "application/json" }),
      body: JSON.stringify({}),
    });
    const data = await res.json();
    if (data.ok) {
      setStatus(ui.browseActionStatus, "Browse MCP configured for detected agents!", "success");
      await scanAndAutoConfigure({ autoSave: true });
    } else {
      setStatus(ui.browseActionStatus, data.error || data.stderr || "Configuration failed.", "error");
    }
  } catch (error) {
    setStatus(ui.browseActionStatus, `Could not reach bridge: ${error.message}`, "error");
  } finally {
    ui.configureBrowseBtn.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// General settings form
// ---------------------------------------------------------------------------

function renderPreview() {
  ui.previewTag.textContent = `${formatTag(ui.tagTemplate.value || DEFAULTS.tagTemplate, PREVIEW_TAB)}\n`;
}

async function onSave(event) {
  event.preventDefault();

  let bridgeUrl;
  let t3Url;
  let ollamaUrl;
  let llamaCppUrl;
  let opencodeServeUrl;
  try {
    bridgeUrl = normalizeT3Url(ui.bridgeUrl.value);
    t3Url = normalizeT3Url(ui.t3Url.value);
    ollamaUrl = normalizeT3Url(ui.ollamaUrl.value);
    llamaCppUrl = normalizeT3Url(ui.llamaCppUrl.value);
    opencodeServeUrl = normalizeT3Url(ui.opencodeServeUrl.value);
  } catch (error) {
    setStatus(ui.status, error.message, "error");
    return;
  }

  const tagTemplate = ui.tagTemplate.value.trim();
  if (!tagTemplate) {
    setStatus(ui.status, "Tag format cannot be empty.", "error");
    ui.tagTemplate.focus();
    return;
  }

  if (!confirmOriginChange("Local Bridge URL", "Local Bridge Token", savedBridgeUrl, bridgeUrl)) {
    setStatus(ui.status, "Save cancelled.", "info");
    return;
  }

  const denied = [];
  for (const endpointUrl of [bridgeUrl, t3Url, ollamaUrl, llamaCppUrl, opencodeServeUrl]) {
    if (!(await ensureOriginPermission(endpointUrl))) denied.push(endpointUrl);
  }
  if (denied.length > 0) {
    setStatus(
      ui.status,
      `Host permission was denied for ${denied.join(", ")}. Settings were not saved - allow access and save again.`,
      "error",
    );
    return;
  }

  const autoSync = ui.autoSync.checked;
  const allowRemoteEmbedCookies = Boolean(ui.allowRemoteEmbedCookies?.checked);
  const includePageContext = ui.includePageContext.checked;
  const persistChatHistory = Boolean(ui.persistChatHistory?.checked);
  const conciseMode = ui.conciseMode.checked;
  const reasoningOptions = ["", "off", "minimal", "low", "medium", "high", "xhigh", "max"];
  const rawReasoningEffort = String(
    ui.reasoningEffort?.value ?? settings.reasoningEffort ?? DEFAULTS.reasoningEffort,
  )
    .trim()
    .toLowerCase();
  const reasoningEffort = reasoningOptions.includes(rawReasoningEffort)
    ? rawReasoningEffort
    : DEFAULTS.reasoningEffort;
  const browserControlProvider = normalizeBrowserControlProvider(
    ui.browserControlProvider?.value || settings.browserControlProvider,
  );
  const enteredBridgeToken = ui.bridgeToken?.value.trim() || "";

  try {
    if (enteredBridgeToken) {
      const written = await writeSecretsLocal({ [BRIDGE_TOKEN_KEY]: enteredBridgeToken });
      if (!written.ok) {
        setStatus(ui.status, `Not saved: ${written.error}`, "error");
        return;
      }
      bridgeToken = enteredBridgeToken;
    }
    if (!persistChatHistory) {
      await chrome.storage.local.remove(LAST_SESSION_KEY).catch(() => {});
    }
    const ollamaNumCtx = normalizeOllamaNumCtx(ui.ollamaNumCtx.value);
    ui.ollamaNumCtx.value = String(ollamaNumCtx);
    settings = {
      ...settings,
      bridgeUrl,
      t3Url,
      allowRemoteEmbedCookies,
      ollamaUrl,
      ollamaNumCtx,
      llamaCppUrl,
      opencodeServeUrl,
      tagTemplate,
      autoSync,
      includePageContext,
      persistChatHistory,
      conciseMode,
      reasoningEffort,
      browserControlProvider,
    };
    await chrome.storage.sync.set({
      bridgeUrl,
      t3Url,
      allowRemoteEmbedCookies,
      ollamaUrl,
      ollamaNumCtx,
      llamaCppUrl,
      opencodeServeUrl,
      tagTemplate,
      autoSync,
      includePageContext,
      persistChatHistory,
      conciseMode,
      reasoningEffort,
      browserControlProvider,
    });
    savedBridgeUrl = bridgeUrl;
    hydrateForm();
    setStatus(ui.status, "Settings saved.");
    if (ui.browserControlProviderStatus) {
      setStatus(
        ui.browserControlProviderStatus,
        `Saved browser control provider: ${BROWSER_CONTROL_PROVIDER_LABELS[browserControlProvider]}.`,
        "success",
      );
    }
    if (enteredBridgeToken) {
      await scanAndAutoConfigure({ autoSave: false });
    }
  } catch (error) {
    setStatus(ui.status, `Save failed: ${error.message || error}`, "error");
  }
}

async function onTestConnection() {
  let url;
  try {
    url = normalizeT3Url(ui.t3Url.value);
  } catch (error) {
    setStatus(ui.status, error.message, "error");
    return;
  }

  ui.testConnection.disabled = true;
  setStatus(ui.status, "Checking…", "info");

  const ok = await probeReachable(url, 3000);
  setStatus(
    ui.status,
    ok ? `Web UI reachable at ${url}.` : `No response from ${url}. Is T3 Code running?`,
    ok ? "success" : "error",
  );
  ui.testConnection.disabled = false;
}

function onResetDefaults() {
  // Shortcuts are auto-saved in their own card and have their own Reset all.
  settings = { ...DEFAULTS, shortcuts: settings.shortcuts };
  hydrateForm();
  setStatus(ui.status, "Defaults restored in the form. Click Save settings to apply.", "info");
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function setStatus(el, message, kind = "success") {
  el.textContent = message;
  el.classList.toggle("is-error", kind === "error");
  el.classList.toggle("is-info", kind === "info");
}

async function copyText(text, btn, feedbackEl = null, label = "") {
  const ok = await copyTextWithFallback(text);
  if (!ok) {
    if (feedbackEl) setStatus(feedbackEl, "Copy failed — select the text and copy it manually.", "error");
    return false;
  }
  if (btn) {
    const prev = btn.textContent;
    btn.textContent = "Copied!";
    setTimeout(() => {
      btn.textContent = prev;
    }, 1400);
  }
  if (feedbackEl) setStatus(feedbackEl, `Copied ${label || "text"}.`, "success");
  return true;
}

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

async function probeReachable(url, timeoutMs = 1500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    await fetch(url, { cache: "no-store", signal: controller.signal });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
