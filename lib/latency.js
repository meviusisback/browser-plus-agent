/**
 * Shared latency-tuning helpers (zero dependencies, no DOM / Node globals).
 *
 * Used by the Side Panel, the Direct LLM client and the bridge so every agent
 * path gets the same bounded history and reasoning-effort behaviour. Keeping
 * these pure makes the guard testable without a browser or a live backend.
 */

/**
 * Default reasoning effort. This is a computer-use plugin (waits on page loads,
 * clicks and form fills), so default to the lightest thinking level; agents
 * that do not offer `minimal` get their lowest allowed level instead.
 */
export const DEFAULT_REASONING_EFFORT = "minimal";

/**
 * Lower bound defaults for per-turn context. The newest messages are kept in
 * full (up to the per-message cap) and older context is dropped or truncated
 * once the request budget is exhausted.
 */
export const TURN_CONTEXT_LIMITS = Object.freeze({
  maxHistoryMessages: 12,
  maxHistoryChars: 8000,
  maxHistoryMessageChars: 1600,
  maxHistoryImages: 4,
  maxBranchedMessages: 6,
  maxBranchedChars: 2400,
  maxBranchedMessageChars: 400,
});

const FAST_EFFORT_PREFERENCE = Object.freeze([
  "off",
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

/**
 * Resolve a reasoning effort for an agent while respecting its allowed levels.
 *
 * - `fast: true` picks the lowest allowed non-empty level (used for quick
 *   navigation / lookup-style turns). Agents with no effort levels get "".
 * - Explicit valid levels are preserved as-is (user choice).
 * - The default level (`minimal`) on an agent that does not offer it resolves
 *   to the lowest level the agent allows (e.g. `low`), so the default stays
 *   the lightest thinking mode each agent can actually do.
 * - Auto / explicit `""` returns `""` unless `applyDefault` is true (used when
 *   an API caller omitted the field entirely): then the default level if
 *   allowed, else the lowest level the agent supports.
 */
export function resolveReasoningEffort(
  agentId,
  requested,
  { levels = [], fast = false, applyDefault = false } = {},
) {
  const allowed = Array.isArray(levels)
    ? Array.from(
        new Set(
          levels
            .map((level) => String(level ?? "").trim().toLowerCase())
            .filter(Boolean),
        ),
      )
    : [];
  const lowest = FAST_EFFORT_PREFERENCE.find((level) => allowed.includes(level)) || allowed[0] || "";
  if (!lowest) return "";
  if (fast) return lowest;

  const raw = String(requested ?? "").trim().toLowerCase();
  if (raw) {
    if (allowed.includes(raw)) return raw;
    // Unsupported default-level request: use the lightest allowed level.
    return raw === DEFAULT_REASONING_EFFORT ? lowest : "";
  }
  if (applyDefault) {
    return allowed.includes(DEFAULT_REASONING_EFFORT) ? DEFAULT_REASONING_EFFORT : lowest;
  }
  return "";
}

function positiveInt(value, fallback) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? Math.floor(numeric) : fallback;
}

/** Truncate text for a context budget, preserving the head and marking overflow once. */
export function truncateContextText(value, maxChars) {
  const text = typeof value === "string" ? value : "";
  const limit = positiveInt(maxChars, 0);
  if (!limit || text.length <= limit) return text;
  if (limit === 1) return "…";
  return `${text.slice(0, limit - 1).trimEnd()}…`;
}

/**
 * Bound conversation history before it is replayed to a model/bridge.
 *
 * Accepts messages with `{ role, text, images? }` (Direct API / Side Panel) or
 * `{ role, content, images? }` (Ollama / llama.cpp bridge). The result keeps the
 * newest entries within the message, character and image budgets without
 * mutating the input. Unknown fields are preserved on kept messages.
 */
export function boundTurnHistory(history, options = {}) {
  if (!Array.isArray(history) || history.length === 0) return [];
  const maxMessages = positiveInt(options.maxHistoryMessages, TURN_CONTEXT_LIMITS.maxHistoryMessages);
  const maxChars = positiveInt(options.maxHistoryChars, TURN_CONTEXT_LIMITS.maxHistoryChars);
  const maxMessageChars = positiveInt(
    options.maxHistoryMessageChars,
    TURN_CONTEXT_LIMITS.maxHistoryMessageChars,
  );
  const maxImages = positiveInt(options.maxHistoryImages, TURN_CONTEXT_LIMITS.maxHistoryImages);

  let charsLeft = maxChars;
  let imagesLeft = maxImages;
  const kept = [];

  for (let index = history.length - 1; index >= 0 && kept.length < maxMessages; index -= 1) {
    const entry = history[index];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;

    const textKey = typeof entry.text === "string" || (entry.text !== undefined && entry.content === undefined)
      ? "text"
      : "content";
    const rawText = typeof entry[textKey] === "string" ? entry[textKey] : "";
    const hasImages = Array.isArray(entry.images) && entry.images.length > 0;

    if (rawText && charsLeft <= 0 && !(hasImages && imagesLeft > 0)) continue;

    const textLimit = Math.min(maxMessageChars, Math.max(0, charsLeft));
    let nextText = rawText;
    if (rawText && textLimit < rawText.length) {
      nextText = truncateContextText(rawText, textLimit);
    }
    if (rawText && charsLeft <= 0) nextText = "";

    let nextImages;
    if (Array.isArray(entry.images)) {
      if (hasImages && imagesLeft > 0) {
        const take = Math.min(entry.images.length, imagesLeft);
        nextImages = entry.images.slice(0, take);
        imagesLeft -= take;
      } else {
        nextImages = [];
      }
    }

    const next = { ...entry };
    if (typeof entry[textKey] === "string" || textKey in entry) next[textKey] = nextText;
    if (Array.isArray(entry.images)) {
      if (nextImages.length > 0) next.images = nextImages;
      else delete next.images;
    }

    charsLeft -= nextText.length;
    kept.unshift(next);
    if (charsLeft <= 0 && imagesLeft <= 0) break;
  }

  return kept;
}
