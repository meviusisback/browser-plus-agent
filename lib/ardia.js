/**
 * Shared, DOM-free helpers for the native Ardia CLI browser-control provider.
 *
 * Used by both the Side Panel and the Options page so provider selection,
 * inside-Ardia detection and status copy stay identical in both surfaces.
 */

export const BROWSER_CONTROL_PROVIDER_VALUES = Object.freeze(["auto", "ardia", "opencode"]);

export const BROWSER_CONTROL_PROVIDER_LABELS = Object.freeze({
  auto: "Auto",
  ardia: "Ardia CLI",
  opencode: "OpenCode Browse",
});

export const BROWSER_CONTROL_AUTO_DESCRIPTION =
  "Use Ardia CLI inside Ardia browser, otherwise OpenCode Browse (default)";

export const ARDIA_CLI_CONTROL_TOGGLE = "Let the ardia command control Ardia";

export const ARDIA_SETUP_STEPS = Object.freeze([
  "Open Ardia → Settings",
  `Enable "${ARDIA_CLI_CONTROL_TOGGLE}"`,
  "Click Refresh status",
]);

export const ARDIA_SETUP_GUIDANCE_LINE =
  `Open Ardia → Settings and enable "${ARDIA_CLI_CONTROL_TOGGLE}", then click Refresh status.`;

export const ARDIA_OLD_BRIDGE_MESSAGE =
  "Bridge is running an old build — restart the bridge service, then Refresh.";

export const ARDIA_OLD_BRIDGE_RESTART_HINT =
  "Restart the bridge service (for example: systemctl --user restart browse-plus-agent-bridge.service), then click Refresh.";

export const ARDIA_AGENT_SNIPPET = `Use the native \`ardia\` CLI when running inside Ardia (no MCP config needed):
- \`ardia browse here\` — pick the active tab and list interactive refs
- \`ardia browse read <url>\` — read a page (or \`ardia browse snapshot\`)
- \`ardia tabs --flat --json\` — list tabs; \`ardia tabs activate --json <tab-id>\` focuses one
- Install the skill once with \`ardia skills install\`
If \`ardia\` exits with status 2, open Ardia → Settings and enable "${ARDIA_CLI_CONTROL_TOGGLE}".`;

export const ARDIA_QUICK_COMMANDS = Object.freeze([
  "ardia skills install",
  "ardia browse here",
  "ardia tabs --flat --json",
]);

export const ARDIA_QUICK_COMMANDS_TEXT = ARDIA_QUICK_COMMANDS.join("\n");

export const ARDIA_ENV_INSIDE = "Inside Ardia browser";
export const ARDIA_ENV_OUTSIDE = "Ardia browser not detected";

/** Normalize a stored provider preference; unknown values fall back to "auto". */
export function normalizeBrowserControlProvider(value) {
  const raw = String(value ?? "").trim().toLowerCase();
  return BROWSER_CONTROL_PROVIDER_VALUES.includes(raw) ? raw : "auto";
}

/**
 * Resolve the effective browser-control provider.
 * - auto: Ardia only when running inside Ardia and Ardia status is ready; else OpenCode Browse.
 * - ardia: honoured even when not ready (the UI shows setup/refresh guidance).
 * - opencode: OpenCode Browse (existing flow stays intact).
 */
export function resolveEffectiveBrowserControlProvider({
  preference,
  insideArdia = false,
  ardiaStatus = null,
} = {}) {
  const pref = normalizeBrowserControlProvider(preference);
  if (pref === "ardia") return "ardia";
  if (pref === "opencode") return "opencode";
  return insideArdia && ardiaStatus?.status === "ready" ? "ardia" : "opencode";
}

/** True for empty/internal browser URLs that cannot identify the Ardia browser. */
export function isInternalBrowserUrl(url) {
  const value = String(url ?? "").trim();
  if (!value) return true;
  return /^(?:about|chrome|chrome-extension|edge|data):/i.test(value);
}

function normalizeCompareTitle(value) {
  return String(value ?? "").trim().toLowerCase();
}

/**
 * Detect whether this browser is Ardia by comparing its live tabs with the
 * Ardia tab list. Ardia's UA is plain Chromium, so tab overlap is the signal:
 * - active browser tab URL + title matches an Ardia tab, or
 * - at least two distinct non-internal browser tab URLs match Ardia tabs.
 * Internal/empty URLs are ignored. Returns false when Ardia status is missing,
 * not ready, or has no usable tabs.
 */
export function detectInsideArdia({ browserTabs = [], ardiaStatus = null } = {}) {
  if (!ardiaStatus || typeof ardiaStatus !== "object" || ardiaStatus.status !== "ready") {
    return false;
  }
  const ardiaTabs = Array.isArray(ardiaStatus.tabs) ? ardiaStatus.tabs : [];
  if (ardiaTabs.length === 0) return false;

  const ardiaByUrl = new Map();
  for (const tab of ardiaTabs) {
    if (!tab || typeof tab !== "object") continue;
    const url = String(tab.url ?? "").trim();
    if (isInternalBrowserUrl(url)) continue;
    const title = normalizeCompareTitle(tab.title);
    const titles = ardiaByUrl.get(url) || new Set();
    if (title) titles.add(title);
    ardiaByUrl.set(url, titles);
  }
  if (ardiaByUrl.size === 0) return false;

  const tabs = Array.isArray(browserTabs) ? browserTabs : [];
  const matchingUrls = new Set();
  let activeMatches = false;

  for (const tab of tabs) {
    if (!tab || typeof tab !== "object") continue;
    const url = String(tab.url ?? "").trim();
    if (isInternalBrowserUrl(url)) continue;
    const titles = ardiaByUrl.get(url);
    if (!titles) continue;
    matchingUrls.add(url);
    if (tab.active) {
      const title = normalizeCompareTitle(tab.title);
      if (title && titles.has(title)) activeMatches = true;
    }
  }

  return activeMatches || matchingUrls.size >= 2;
}

/** Human-readable detection label shared by Side Panel and Options. */
export function formatDetectedEnvironment(insideArdia) {
  return insideArdia ? ARDIA_ENV_INSIDE : ARDIA_ENV_OUTSIDE;
}

/**
 * Pure status view for the Ardia provider, shared by Side Panel and Options.
 * Returns distinct state keys: old-bridge, offline, ready, cli-control-off,
 * not-installed, not-checked, error.
 */
export function getArdiaStatusView({
  ardia = null,
  oldBridge = false,
  bridgeOnline = true,
  effectiveProvider = "opencode",
} = {}) {
  const activeProvider = effectiveProvider === "ardia";
  if (oldBridge) {
    return {
      state: "old-bridge",
      tone: "warn",
      ready: false,
      activeProvider,
      pillText: "Ardia: old bridge",
      message: ARDIA_OLD_BRIDGE_MESSAGE,
      nextStep: ARDIA_OLD_BRIDGE_RESTART_HINT,
      showSetup: true,
    };
  }
  if (!bridgeOnline) {
    return {
      state: "offline",
      tone: "warn",
      ready: false,
      activeProvider,
      pillText: "Ardia",
      message: "Bridge offline — start the bridge service to check Ardia CLI status.",
      nextStep: "Run `npm run bridge` or restart the bridge service, then Refresh status.",
      showSetup: true,
    };
  }
  if (!ardia || typeof ardia !== "object") {
    return {
      state: "not-checked",
      tone: "warn",
      ready: false,
      activeProvider,
      pillText: activeProvider ? "Ardia setup" : "Ardia",
      message: "Ardia status is not available yet.",
      nextStep: "Click Refresh status to check the Ardia CLI.",
      showSetup: true,
    };
  }

  const message = String(ardia.message || "").trim();
  const nextStep = String(ardia.nextStep || "").trim();

  if (ardia.status === "ready") {
    const count = Number.isFinite(Number(ardia.tabCount))
      ? Number(ardia.tabCount)
      : Array.isArray(ardia.tabs)
        ? ardia.tabs.length
        : 0;
    const tabLabel = `${count} Ardia tab${count === 1 ? "" : "s"}`;
    return {
      state: "ready",
      tone: "ok",
      ready: true,
      activeProvider,
      pillText: activeProvider ? "Ardia active" : "Ardia",
      message: activeProvider
        ? `Ardia CLI is the active browser-control provider (${tabLabel} available).`
        : `Ardia CLI is ready (${tabLabel} available), but OpenCode Browse is the effective provider.`,
      nextStep: "",
      showSetup: false,
    };
  }

  if (ardia.status === "cli-control-off") {
    return {
      state: "cli-control-off",
      tone: "warn",
      ready: false,
      activeProvider,
      pillText: "Ardia off",
      message: message || `Ardia CLI control is off or Ardia is unreachable. ${ARDIA_SETUP_GUIDANCE_LINE}`,
      nextStep: nextStep || ARDIA_SETUP_GUIDANCE_LINE,
      showSetup: true,
    };
  }

  if (!ardia.installed || ardia.status === "not-installed") {
    return {
      state: "not-installed",
      tone: "warn",
      ready: false,
      activeProvider,
      pillText: "Ardia Setup",
      message: message || "Ardia CLI not found. Install Ardia or add the `ardia` command to PATH.",
      nextStep: nextStep || "Install Ardia and make sure `ardia` is on PATH or in ~/.local/bin.",
      showSetup: true,
    };
  }

  if (!ardia.status || (ardia.status === "unreachable" && !/timed out/i.test(message))) {
    return {
      state: "not-checked",
      tone: "warn",
      ready: false,
      activeProvider,
      pillText: activeProvider ? "Ardia setup" : "Ardia",
      message: "Ardia CLI is installed but its status has not been checked yet.",
      nextStep: "Click Refresh status to check the Ardia CLI.",
      showSetup: true,
    };
  }

  return {
    state: "error",
    tone: "error",
    ready: false,
    activeProvider,
    pillText: "Ardia error",
    message: message || "Ardia CLI status unavailable.",
    nextStep: nextStep || ARDIA_SETUP_GUIDANCE_LINE,
    showSetup: true,
  };
}
