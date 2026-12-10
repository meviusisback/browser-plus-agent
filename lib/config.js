/**
 * Shared defaults and small helpers used by the extension pages and the
 * service worker.
 *
 * NOTE: content.js cannot import ES modules (Manifest V3 content scripts are
 * classic scripts), so it keeps a copy of DEFAULTS and the tag helpers.
 * If you change the defaults or the tag syntax here, update content.js too.
 */

export const DEFAULTS = Object.freeze({
  /** Frontend mode: "embed" (T3 Code / Web UI iframe) or "native" (multi-agent backend chat). */
  mode: "native",
  /** UI color theme: "light" or "dark". */
  theme: "light",
  /** Base URL of the local multi-agent discovery & streaming bridge. */
  bridgeUrl: "http://127.0.0.1:4773",
  /** Active / latest-used agent ID for native backend mode. */
  activeAgent: "opencode",
  /** Optional favourite agent ID set in Options (pinned in selector & used as fallback). */
  favouriteAgent: "",
  /** Reasoning / thinking effort: "" (agent default), "low", "medium", "high", "max". */
  reasoningEffort: "",
  /** Per-agent saved configuration: { [id]: { enabled, model, profile, name, browseConfigured, supportsNativeChat } }. */
  configuredAgents: {},
  /** Base URL of the embedded Web UI (T3 Code by default). */
  t3Url: "http://127.0.0.1:3773",
  /** When true, allow temporary SameSite=None cookie upgrade for non-loopback embed origins (opt-in). */
  allowRemoteEmbedCookies: false,
  /** Direct OpenCode Serve HTTP endpoint (works without the bridge). */
  opencodeServeUrl: "http://127.0.0.1:4096",
  /** Direct Ollama HTTP endpoint (works even without the local bridge). */
  ollamaUrl: "http://127.0.0.1:11434",
  /** Default Ollama context window (`options.num_ctx`) so page context and tools are not truncated. */
  ollamaNumCtx: 16384,
  /** Direct llama.cpp (`llama-server`) HTTP endpoint (works even without the local bridge). */
  llamaCppUrl: "http://127.0.0.1:8080",
  /** Base URL for OpenAI-compatible Direct API mode (OpenAI, OpenRouter, Groq, LM Studio...). */
  openaiBaseUrl: "https://api.openai.com/v1",
  /** When true, tab changes are synced into the prompt automatically. */
  autoSync: true,
  /** When true, also attach live page text & form fields from the active tab (opt-in). */
  includePageContext: false,
  /** When true, persist native chat history across restarts (24h TTL); false keeps it session-only. */
  persistChatHistory: false,
  /** When true, instruct agents to keep side-panel replies concise and action-focused. */
  conciseMode: true,
  /** Template for the context tag. Supported placeholders: {title}, {url}. */
  tagTemplate: '[Active Tab: "{title}" ({url})]',
});

/** chrome.storage.local key holding Direct API keys (kept local, never synced). */
export const API_KEYS_KEY = "apiKeys";

/** chrome.storage.local key holding the local bridge bearer token (kept local, never synced). */
export const BRIDGE_TOKEN_KEY = "bridgeToken";

/** chrome.storage.local key holding personal form-fill details (kept local, never synced). */
export const USER_PROFILE_KEY = "userProfile";

export const PROFILE_DEFAULTS = Object.freeze({
  enabled: false,
  firstName: "",
  lastName: "",
  email: "",
  phone: "",
  company: "",
  address1: "",
  address2: "",
  city: "",
  state: "",
  postalCode: "",
  country: "",
  notes: "",
});

const PROFILE_FIELDS = Object.freeze([
  ["firstName", "First name"],
  ["lastName", "Last name"],
  ["email", "Email"],
  ["phone", "Phone"],
  ["company", "Company"],
  ["address1", "Address"],
  ["address2", "Address line 2"],
  ["city", "City"],
  ["state", "State / Province"],
  ["postalCode", "ZIP / Postal code"],
  ["country", "Country"],
  ["notes", "Extra details"],
]);

/** Format non-empty saved profile fields for prompt injection; returns "" if disabled or empty. */
export function formatUserProfile(profile) {
  if (!profile || profile.enabled === false) return "";
  const lines = [];
  for (const [key, label] of PROFILE_FIELDS) {
    const val = String(profile[key] ?? "").trim();
    if (val) lines.push(`${label}: ${val}`);
  }
  return lines.join("\n");
}

/** Static metadata for supported agents (used before bridge scan or when offline). */
export const AGENT_CATALOG = Object.freeze([
  {
    id: "openai-api",
    name: "OpenAI API",
    directApi: true,
    supportsNativeChat: true,
    browseSupport: "extension",
    suggestedModels: ["gpt-4.1-mini", "gpt-4.1", "o4-mini", "o3"],
    reasoningLevels: ["", "low", "medium", "high"],
  },
  {
    id: "anthropic-api",
    name: "Anthropic API",
    directApi: true,
    supportsNativeChat: true,
    browseSupport: "extension",
    suggestedModels: ["claude-sonnet-4-5", "claude-haiku-4-5", "claude-opus-4-5"],
    reasoningLevels: [],
  },
  {
    id: "gemini-api",
    name: "Google Gemini API",
    directApi: true,
    supportsNativeChat: true,
    browseSupport: "extension",
    suggestedModels: ["gemini-2.5-flash", "gemini-2.5-pro"],
    reasoningLevels: [],
  },
  {
    id: "opencode",
    name: "OpenCode",
    supportsNativeChat: true,
    browseSupport: "mcp",
    profileKind: "agent",
    suggestedModels: [],
    reasoningLevels: ["", "low", "medium", "high", "max"],
  },
  {
    id: "hermes",
    name: "Hermes Agent",
    supportsNativeChat: true,
    browseSupport: "builtin+mcp",
    profileKind: "profile",
    suggestedModels: [],
    reasoningLevels: ["", "low", "medium", "high"],
  },
  {
    id: "pi",
    name: "Pi",
    supportsNativeChat: true,
    browseSupport: "mcp",
    suggestedModels: [],
    reasoningLevels: ["", "off", "minimal", "low", "medium", "high", "xhigh", "max"],
  },
  {
    id: "omp",
    name: "OMP (Oh My Pi)",
    supportsNativeChat: true,
    browseSupport: "builtin+mcp",
    profileKind: "profile",
    suggestedModels: [],
    reasoningLevels: ["", "off", "minimal", "low", "medium", "high", "xhigh", "max"],
  },
  {
    id: "claude",
    name: "Claude Code",
    supportsNativeChat: true,
    browseSupport: "mcp",
    profileKind: "agent",
    suggestedModels: ["sonnet", "opus", "haiku"],
    reasoningLevels: ["", "low", "medium", "high"],
  },
  {
    id: "codex",
    name: "Codex CLI",
    supportsNativeChat: true,
    browseSupport: "mcp",
    profileKind: "profile",
    suggestedModels: ["gpt-5.3-codex", "gpt-5.2", "o3"],
    reasoningLevels: ["", "low", "medium", "high", "xhigh"],
  },
  {
    id: "agy",
    name: "Antigravity (agy)",
    supportsNativeChat: true,
    browseSupport: "mcp",
    profileKind: "agent",
    suggestedModels: [],
    reasoningLevels: ["", "low", "medium", "high", "xhigh", "max"],
  },
  {
    id: "gemini",
    name: "Gemini CLI",
    supportsNativeChat: true,
    browseSupport: "mcp",
    suggestedModels: ["gemini-2.5-pro", "gemini-2.5-flash"],
    reasoningLevels: [],
  },
  {
    id: "ollama",
    name: "Ollama",
    supportsNativeChat: true,
    browseSupport: "extension",
    suggestedModels: [],
    reasoningLevels: [],
  },
  {
    id: "llamacpp",
    name: "llama.cpp",
    supportsNativeChat: true,
    browseSupport: "extension",
    suggestedModels: [],
    reasoningLevels: [],
  },
  { id: "t3", name: "T3 Code", supportsNativeChat: false, supportsEmbed: true, browseSupport: "mcp", reasoningLevels: [] },
  { id: "orca", name: "Orca", supportsNativeChat: false, browseSupport: "builtin+mcp", reasoningLevels: [] },
]);

/** chrome.storage.local key holding the latest active-tab payload. */
export const ACTIVE_TAB_KEY = "activeTab";

/** T3 Code deployments we always treat as "the app itself", not as context. */
export const T3_KNOWN_ORIGINS = Object.freeze([
  "http://127.0.0.1:3773",
  "http://localhost:3773",
  "https://app.t3.codes",
]);

/**
 * Sanitize a tab title before embedding in a prompt tag so page-controlled
 * titles cannot break out of quotes/brackets, inject a fake "(...)" URL group,
 * or inject newlines.
 */
export function sanitizeTabTitle(title, maxLen = 200) {
  return String(title ?? "")
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/["()[\]\\]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

/**
 * Sanitize a tab URL before embedding in a prompt tag. Only http(s) URLs are
 * permitted and delimiter characters are percent-encoded so they cannot close
 * the tag or inject instructions.
 */
export function sanitizeTabUrl(url) {
  const raw = String(url ?? "").replace(/[\u0000-\u0020\u007F]+/g, "").trim();
  if (!raw) return "";
  let normalized;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    normalized = parsed.href;
  } catch {
    return "";
  }
  return normalized
    .replaceAll('"', "%22")
    .replaceAll("(", "%28")
    .replaceAll(")", "%29")
    .replaceAll("[", "%5B")
    .replaceAll("]", "%5D");
}

/**
 * Render the context tag for a tab.
 * Titles and URLs are sanitized to a single line with tag delimiters neutralized.
 */
export function formatTag(template, { title = "", url = "" } = {}) {
  const safeTitle = sanitizeTabTitle(title, 200);
  const safeUrl = sanitizeTabUrl(url);
  const safeTemplate = String(template || DEFAULTS.tagTemplate).replace(/[\r\n]+/g, " ");
  return safeTemplate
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
  const safeTemplate = String(template || DEFAULTS.tagTemplate).replace(/[\r\n]+/g, " ");
  const escaped = escapeRegExp(safeTemplate)
    .replace(/\\\{title\\\}/g, "[^\\n]*?")
    .replace(/\\\{url\\\}/g, "[^\\n]*?");
  return new RegExp(`^${escaped}[ \\t]*\\n?`);
}

/**
 * Validate and normalize the T3 Code URL. Throws a user-readable error when
 * the value is not a usable http(s) URL.
 */
export function normalizeT3Url(raw) {
  const value = String(raw ?? "").trim();
  if (!value) throw new Error("Enter the T3 Code server URL.");
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("Invalid URL: use a full address, e.g. http://127.0.0.1:3773");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only http:// or https:// URLs are allowed.");
  }
  parsed.hash = "";
  // Drop a trailing slash so http://host:3773 and http://host:3773/ compare equal.
  return parsed.href.replace(/\/$/, "");
}

/** True when hostname refers to the local loopback interface. */
export function isLoopbackHostname(hostname) {
  const host = String(hostname || "").toLowerCase();
  return (
    host === "127.0.0.1" ||
    host === "localhost" ||
    host === "::1" ||
    host === "[::1]" ||
    host.endsWith(".localhost")
  );
}

/** True when `rawUrl` is an http(s) URL pointing to a loopback host. */
export function isLoopbackUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return isLoopbackHostname(parsed.hostname);
  } catch {
    return false;
  }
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

/** Return the profile/bot kind ("profile" or "agent") if the agent supports multiple profiles/bots, else "". */
export function getAgentProfileKind(agentId, discoveredAgents = null) {
  const discovered = Array.isArray(discoveredAgents)
    ? discoveredAgents.find((a) => a.id === agentId)
    : null;
  if (discovered && typeof discovered.profileKind === "string") {
    return discovered.profileKind;
  }
  const catalog = AGENT_CATALOG.find((a) => a.id === agentId);
  return catalog?.profileKind || "";
}

/** True only for agents that support picking a specific profile or bot/agent. */
export function agentSupportsProfiles(agentId, discoveredAgents = null) {
  return Boolean(getAgentProfileKind(agentId, discoveredAgents));
}

/** Clamp Ollama num_ctx to a safe integer range (2048..262144), defaulting to 16384. */
export function normalizeOllamaNumCtx(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULTS.ollamaNumCtx;
  return Math.max(2048, Math.min(262144, Math.round(n)));
}
