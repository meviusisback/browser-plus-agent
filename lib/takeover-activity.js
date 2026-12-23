/**
 * Human-readable activity text for the on-page takeover chip.
 *
 * The chip has a fixed brand ("Browser plus") plus one short phrase describing
 * the current step, e.g. `is thinking…`, `is opening example.com…`, or
 * `is working on “Book a stay”`. Everything here is pure and safe to use from
 * both the service worker and the Side Panel.
 */

export const DEFAULT_TAKEOVER_ACTIVITY = "is working";
export const MAX_TAKEOVER_ACTIVITY_LENGTH = 80;

/** Collapse whitespace/control characters and cap the visible phrase length. */
export function sanitizeTakeoverActivity(raw, maxLength = MAX_TAKEOVER_ACTIVITY_LENGTH) {
  const cleaned = String(raw ?? "")
    .replace(/[\u0000-\u001F\u007F]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  const limit =
    Number.isFinite(maxLength) && maxLength > 0 ? Math.floor(maxLength) : MAX_TAKEOVER_ACTIVITY_LENGTH;
  if (cleaned.length <= limit) return cleaned;
  const cut = cleaned.slice(0, Math.max(1, limit - 1)).trimEnd();
  return `${cut}…`;
}

function shortToolName(rawName) {
  return String(rawName ?? "")
    .trim()
    .toLowerCase()
    .replace(/^mcp__[a-z0-9_-]+__/, "")
    .replace(/^(?:opencode[-_]?browse|browser|browse|bpa|browseruse|playwright)[._-]/, "");
}

/** Map tool identifiers from Browse MCP / built-in tools to plain-English actions. */
export function activityForTool(rawName) {
  const name = shortToolName(rawName);
  if (!name) return "";
  if (/navigate|goto|open|visit/.test(name)) return "is opening a page…";
  if (/click|tap|press|submit/.test(name)) return "is clicking on the page…";
  if (/fill|type|input|form|field|key/.test(name)) return "is filling a form field…";
  if (/select|option|check|radio/.test(name)) return "is selecting an option…";
  if (/scroll/.test(name)) return "is scrolling the page…";
  if (/screenshot|capture/.test(name)) return "is taking a screenshot…";
  if (/search|find|query/.test(name)) return "is searching…";
  if (/extract|snapshot|read|content|text|get|inspect|describe/.test(name)) return "is reading the page…";
  if (/tab|window|focus/.test(name)) return "is switching tabs…";
  if (/wait|sleep|idle/.test(name)) return "is waiting for the page…";
  if (/eval|script|execute|code|run/.test(name)) return "is interacting with the page…";
  if (name === "browse" || name === "browser" || name === "browser_tools") return "is browsing the page…";
  const readable = sanitizeTakeoverActivity(name.replace(/[_-]+/g, " "), 36);
  return readable ? `is using ${readable}…` : "";
}

/** Convert an agent status line (e.g. "Using tool: browser_navigate") to chip text. */
export function activityFromStatus(rawStatus) {
  const text = sanitizeTakeoverActivity(rawStatus, 120);
  if (!text) return DEFAULT_TAKEOVER_ACTIVITY;

  const toolMatch = /^using tool:\s*(.+)$/i.exec(text);
  if (toolMatch) return activityForTool(toolMatch[1]) || DEFAULT_TAKEOVER_ACTIVITY;

  const runningMatch = /^running\s+(.+?)(?:\s*(?:…|\.{3}))?$/i.exec(text);
  if (runningMatch) return activityForTool(runningMatch[1]) || DEFAULT_TAKEOVER_ACTIVITY;

  if (/^working(?:…|\.{3})?$/i.test(text)) return DEFAULT_TAKEOVER_ACTIVITY;
  if (/^thinking/i.test(text)) return "is thinking…";
  if (/^searching the web/i.test(text)) return "is searching the web…";
  if (/^reading page/i.test(text)) return "is reading the page…";
  if (/^switching to structured json/i.test(text)) return "is preparing a response…";
  if (/^stopped/i.test(text)) return "stopped";
  return sanitizeTakeoverActivity(text, MAX_TAKEOVER_ACTIVITY_LENGTH);
}

/** Initial chip activity for a new turn, derived from the user's request. */
export function activityFromPrompt(rawPrompt) {
  const text = sanitizeTakeoverActivity(rawPrompt, 240);
  if (!text) return "is working on your request…";
  // Drop a leading polite prefix and bracket-only prefixes so short requests read cleanly.
  const withoutPoliteness = text.replace(/^(?:please|can you|could you|would you)\s+/i, "").trim() || text;
  const short = sanitizeTakeoverActivity(withoutPoliteness, 56);
  return `is working on “${short}”`;
}

/** More specific activity for the extension's built-in browser tools. */
export function activityForBackgroundTool(toolName, args = {}) {
  if (toolName === "navigate_tab") {
    let host = "";
    try {
      const parsed = new URL(String(args?.url || ""));
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        host = parsed.hostname.replace(/^www\./i, "");
      }
    } catch {
      /* keep generic label */
    }
    const safeHost = sanitizeTakeoverActivity(host, 40);
    return safeHost ? `is opening ${safeHost}…` : "is opening a page…";
  }
  if (toolName === "click_element") return "is clicking on the page…";
  if (toolName === "fill_field") return "is filling a form field…";
  if (toolName === "scroll_page") return "is scrolling the page…";
  if (toolName === "get_active_page") return "is reading the page…";
  return activityForTool(toolName) || DEFAULT_TAKEOVER_ACTIVITY;
}
