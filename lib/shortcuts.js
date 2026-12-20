/**
 * Shared keyboard-shortcut model for the Side Panel and the Options page.
 *
 * Shortcuts are stored as canonical strings such as "Alt+I" or "Ctrl+Shift+K"
 * (modifier order: Ctrl, Alt, Shift, Meta; the last token is the key). The same
 * helpers parse stored values, match keyboard events, validate conflicts and
 * render labels, so the Side Panel and Options page can never disagree.
 */

/** Every configurable Side Panel action, in display order. */
export const SHORTCUT_ACTIONS = Object.freeze([
  {
    id: "focus-composer",
    label: "Focus message input",
    description: "Jump to the prompt box at the bottom of the Side Panel.",
    defaultShortcut: "Alt+I",
  },
  {
    id: "send-or-stop",
    label: "Send / stop reply",
    description: "Send the current message, or stop the reply while it streams.",
    defaultShortcut: "Alt+Enter",
  },
  {
    id: "new-chat",
    label: "New chat",
    description: "Start a fresh projectless conversation.",
    defaultShortcut: "Alt+N",
  },
  {
    id: "attach-tab",
    label: "Attach / detach active tab",
    description: "Toggle the active browser tab as context for the next message.",
    defaultShortcut: "Alt+A",
  },
  {
    id: "screenshot",
    label: "Capture screenshot",
    description: "Capture a region of the active tab and add it to the message.",
    defaultShortcut: "Alt+Shift+S",
  },
  {
    id: "toggle-toolbar",
    label: "Show / hide toolbar",
    description: "Collapse or expand the toolbar at the top of the Side Panel.",
    defaultShortcut: "Alt+Shift+H",
  },
  {
    id: "toggle-theme",
    label: "Toggle light / dark theme",
    description: "Switch the Side Panel between light and dark mode.",
    defaultShortcut: "Alt+Shift+D",
  },
  {
    id: "refresh-panel",
    label: "Refresh panel",
    description: "Reconnect the bridge and refresh models and status.",
    defaultShortcut: "Alt+R",
  },
  {
    id: "open-settings",
    label: "Open settings",
    description: "Open the extension settings page.",
    defaultShortcut: "Alt+Shift+P",
  },
  {
    id: "close-or-stop",
    label: "Close menu / stop reply",
    description: "Close an open menu or popover, or stop a streaming reply.",
    defaultShortcut: "Escape",
  },
]);

/** Default map of action id -> shortcut string. */
export const SHORTCUT_DEFAULTS = Object.freeze(
  Object.fromEntries(SHORTCUT_ACTIONS.map((action) => [action.id, action.defaultShortcut])),
);

const MODIFIER_ORDER = Object.freeze(["Ctrl", "Alt", "Shift", "Meta"]);

const MODIFIER_ALIASES = new Map([
  ["ctrl", "Ctrl"],
  ["control", "Ctrl"],
  ["ctl", "Ctrl"],
  ["alt", "Alt"],
  ["option", "Alt"],
  ["opt", "Alt"],
  ["shift", "Shift"],
  ["meta", "Meta"],
  ["cmd", "Meta"],
  ["command", "Meta"],
  ["super", "Meta"],
  ["win", "Meta"],
  ["windows", "Meta"],
]);

const NAMED_KEYS = Object.freeze([
  "Escape",
  "Enter",
  "Space",
  "Tab",
  "Backspace",
  "Delete",
  "Insert",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
]);

const KEY_ALIASES = new Map([
  ["esc", "Escape"],
  ["spacebar", "Space"],
  ["return", "Enter"],
  ["del", "Delete"],
  ["left", "ArrowLeft"],
  ["right", "ArrowRight"],
  ["up", "ArrowUp"],
  ["down", "ArrowDown"],
  ["pgup", "PageUp"],
  ["pgdn", "PageDown"],
  ["pageup", "PageUp"],
  ["pagedown", "PageDown"],
  ["slash", "/"],
  ["comma", ","],
  ["period", "."],
  ["semicolon", ";"],
  ["quote", "'"],
  ["backslash", "\\"],
  ["bracketleft", "["],
  ["bracketright", "]"],
  ["backquote", "`"],
  ["minus", "-"],
  ["equal", "="],
  ["equals", "="],
]);

/** Physical-key fallbacks so Option/Alt dead keys and non-Latin layouts still match. */
const CODE_TO_KEY = new Map([
  ["Space", "Space"],
  ["Escape", "Escape"],
  ["Enter", "Enter"],
  ["NumpadEnter", "Enter"],
  ["Tab", "Tab"],
  ["Backspace", "Backspace"],
  ["Delete", "Delete"],
  ["Insert", "Insert"],
  ["Home", "Home"],
  ["End", "End"],
  ["PageUp", "PageUp"],
  ["PageDown", "PageDown"],
  ["ArrowUp", "ArrowUp"],
  ["ArrowDown", "ArrowDown"],
  ["ArrowLeft", "ArrowLeft"],
  ["ArrowRight", "ArrowRight"],
  ["Slash", "/"],
  ["Backslash", "\\"],
  ["Comma", ","],
  ["Period", "."],
  ["Semicolon", ";"],
  ["Quote", "'"],
  ["BracketLeft", "["],
  ["BracketRight", "]"],
  ["Minus", "-"],
  ["Equal", "="],
  ["Backquote", "`"],
]);
for (let i = 0; i < 26; i += 1) {
  const letter = String.fromCharCode(65 + i);
  CODE_TO_KEY.set(`Key${letter}`, letter);
}
for (let i = 0; i < 10; i += 1) {
  CODE_TO_KEY.set(`Digit${i}`, String(i));
}
for (let i = 1; i <= 12; i += 1) {
  CODE_TO_KEY.set(`F${i}`, `F${i}`);
}

const MODIFIER_EVENT_KEYS = new Set(["Alt", "Control", "Shift", "Meta", "CapsLock", "NumLock", "ScrollLock"]);

/**
 * Exact combinations owned by the operating system, the browser or a common
 * desktop environment. Values explain why a combination is rejected.
 */
const RESERVED_SHORTCUTS = new Map([
  ["Alt+Tab", "switches between apps"],
  ["Alt+Shift+Tab", "switches between apps"],
  ["Alt+F4", "closes the window"],
  ["Alt+Space", "opens the window menu"],
  ["Alt+ArrowLeft", "navigates back"],
  ["Alt+ArrowRight", "navigates forward"],
  ["Alt+Home", "opens the browser home page"],
  ["Alt+D", "focuses the address bar"],
  ["Alt+E", "opens the browser menu"],
  ["Alt+F", "opens the browser menu"],
  ["Alt+V", "opens the browser menu"],
  ["Alt+H", "opens the browser menu"],
  ["Alt+B", "opens the browser menu"],
  ["Alt+T", "opens the browser menu"],
  ["Alt+Shift+B", "focuses the bookmarks bar"],
  ["Alt+Shift+T", "focuses the browser toolbar"],
  ["Ctrl+Space", "switches input methods"],
  ["Ctrl+Alt+Delete", "is owned by the operating system"],
  ["Ctrl+Shift+Escape", "opens the task manager"],
  ["Ctrl+Alt+T", "opens a terminal on many desktops"],
  ["Ctrl+T", "opens a new browser tab"],
  ["Ctrl+Shift+T", "reopens a closed browser tab"],
  ["Ctrl+N", "opens a new browser window"],
  ["Ctrl+Shift+N", "opens a new incognito window"],
  ["Ctrl+W", "closes the current tab"],
  ["Ctrl+Shift+W", "closes the current window"],
  ["Ctrl+L", "focuses the address bar"],
  ["Ctrl+D", "bookmarks the current page"],
  ["Ctrl+Shift+D", "bookmarks all tabs"],
  ["Ctrl+H", "opens history"],
  ["Ctrl+J", "opens downloads"],
  ["Ctrl+Shift+J", "opens devtools console"],
  ["Ctrl+Shift+I", "opens devtools"],
  ["Ctrl+U", "views page source"],
  ["Ctrl+P", "opens print"],
  ["Ctrl+S", "saves the page"],
  ["Ctrl+O", "opens a file"],
  ["Ctrl+F", "finds in the page"],
  ["Ctrl+G", "finds the next match"],
  ["Ctrl+R", "reloads the page"],
  ["Ctrl+Shift+R", "hard-reloads the page"],
  ["Ctrl+Tab", "switches browser tabs"],
  ["Ctrl+Shift+Tab", "switches browser tabs"],
  ["Ctrl+0", "resets browser zoom"],
  ["Ctrl+=", "zooms the browser in"],
  ["Ctrl+-", "zooms the browser out"],
  ["F5", "reloads the page"],
  ["F11", "toggles full screen"],
  ["F12", "opens devtools"],
]);

/**
 * Normalize a single key token to its canonical label (letters uppercase,
 * named keys capitalized, aliases resolved).
 */
export function normalizeKeyToken(token) {
  const raw = String(token ?? "").trim();
  if (!raw) return "";
  const lower = raw.toLowerCase();
  if (KEY_ALIASES.has(lower)) return KEY_ALIASES.get(lower);
  if (/^f([1-9]|1[0-2])$/.test(lower)) return lower.toUpperCase();
  if (raw.length === 1) return /[a-z]/i.test(raw) ? raw.toUpperCase() : raw;
  const named = NAMED_KEYS.find((name) => name.toLowerCase() === lower);
  // Unknown multi-character keys (e.g. "garbage") are rejected so a typo in
  // storage falls back to the default instead of creating a dead binding.
  return named || "";
}

/** Parse a shortcut string into modifiers + key, or null when unusable. */
export function parseShortcut(shortcut) {
  if (typeof shortcut !== "string") return null;
  const trimmed = shortcut.trim();
  if (!trimmed) return null;
  const parts = trimmed.split("+").map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) return null;

  let ctrl = false;
  let alt = false;
  let shift = false;
  let meta = false;
  let key = "";

  for (const part of parts) {
    const modifier = MODIFIER_ALIASES.get(part.toLowerCase());
    if (modifier === "Ctrl") ctrl = true;
    else if (modifier === "Alt") alt = true;
    else if (modifier === "Shift") shift = true;
    else if (modifier === "Meta") meta = true;
    else key = normalizeKeyToken(part);
  }

  if (!key) return null;
  return { ctrl, alt, shift, meta, key };
}

/** Canonical storage/display-independent form, e.g. "Ctrl+Shift+K". */
export function normalizeShortcut(shortcut) {
  const parsed = parseShortcut(shortcut);
  if (!parsed) return "";
  const parts = [];
  if (parsed.ctrl) parts.push("Ctrl");
  if (parsed.alt) parts.push("Alt");
  if (parsed.shift) parts.push("Shift");
  if (parsed.meta) parts.push("Meta");
  parts.push(parsed.key);
  return parts.join("+");
}

const KEY_LABELS = Object.freeze({
  Escape: "Esc",
  Enter: "Enter",
  Space: "Space",
  Tab: "Tab",
  Backspace: "Backspace",
  Delete: "Del",
  Insert: "Ins",
  ArrowUp: "↑",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
  PageUp: "PgUp",
  PageDown: "PgDn",
});

/** Friendly label for the settings UI. Empty shortcuts read "Disabled". */
export function formatShortcut(shortcut) {
  const parsed = parseShortcut(shortcut);
  if (!parsed) return "Disabled";
  const parts = [];
  if (parsed.ctrl) parts.push("Ctrl");
  if (parsed.alt) parts.push("Alt");
  if (parsed.shift) parts.push("Shift");
  if (parsed.meta) parts.push("⌘");
  parts.push(KEY_LABELS[parsed.key] || parsed.key);
  return parts.join(" + ");
}

/** aria-keyshortcuts syntax ("Control+Alt+K"), or "" when unset. */
export function toAriaShortcut(shortcut) {
  const parsed = parseShortcut(shortcut);
  if (!parsed) return "";
  const parts = [];
  if (parsed.ctrl) parts.push("Control");
  if (parsed.alt) parts.push("Alt");
  if (parsed.shift) parts.push("Shift");
  if (parsed.meta) parts.push("Meta");
  parts.push(parsed.key);
  return parts.join("+");
}

/** Key token for a keyboard event, resilient to Alt dead keys and layouts. */
export function eventKeyFromEvent(event) {
  if (!event || typeof event !== "object") return "";
  const code = typeof event.code === "string" ? event.code : "";
  if (code && CODE_TO_KEY.has(code)) return CODE_TO_KEY.get(code);
  const key = typeof event.key === "string" ? event.key : "";
  if (!key || MODIFIER_EVENT_KEYS.has(key)) return "";
  if (key === " " || key === "Spacebar") return "Space";
  if (key === "Esc") return "Escape";
  if (key === "Del") return "Delete";
  if (key === "Left") return "ArrowLeft";
  if (key === "Right") return "ArrowRight";
  if (key === "Up") return "ArrowUp";
  if (key === "Down") return "ArrowDown";
  return normalizeKeyToken(key);
}

/** Canonical shortcut for a keyboard event, or "" for modifier-only presses. */
export function shortcutFromKeyboardEvent(event) {
  const key = eventKeyFromEvent(event);
  if (!key) return "";
  const parts = [];
  if (event.ctrlKey) parts.push("Ctrl");
  if (event.altKey) parts.push("Alt");
  if (event.shiftKey) parts.push("Shift");
  if (event.metaKey) parts.push("Meta");
  parts.push(key);
  return parts.join("+");
}

/** True when a keyboard event is exactly the given shortcut. */
export function matchesShortcut(event, shortcut) {
  const canonical = normalizeShortcut(shortcut);
  if (!canonical) return false;
  return shortcutFromKeyboardEvent(event) === canonical;
}

/** Action id bound to a key combination, or "" when unbound. */
export function findShortcutAction(combo, shortcuts) {
  const canonical = normalizeShortcut(combo);
  if (!canonical) return "";
  const map = shortcuts && typeof shortcuts === "object" ? shortcuts : {};
  for (const action of SHORTCUT_ACTIONS) {
    if (normalizeShortcut(map[action.id]) === canonical) return action.id;
  }
  return "";
}

/**
 * Merge a stored (possibly partial or stale) shortcut map with the defaults.
 * An explicitly empty string disables an action; a missing id keeps its default.
 */
export function mergeShortcuts(value) {
  const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const merged = {};
  for (const action of SHORTCUT_ACTIONS) {
    const raw = source[action.id];
    if (typeof raw !== "string") {
      merged[action.id] = action.defaultShortcut;
    } else if (!raw.trim()) {
      merged[action.id] = "";
    } else {
      merged[action.id] = normalizeShortcut(raw) || action.defaultShortcut;
    }
  }
  return merged;
}

/** Why an OS/browser combination cannot be used, or "" when it is free. */
export function reservedShortcutReason(shortcut) {
  const parsed = parseShortcut(shortcut);
  if (!parsed) return "Press a key combination.";
  if (parsed.meta) return "⌘ / Super combinations are owned by the operating system.";
  const canonical = normalizeShortcut(shortcut);
  if (RESERVED_SHORTCUTS.has(canonical)) {
    return `That combination is reserved: it ${RESERVED_SHORTCUTS.get(canonical)}.`;
  }
  if (parsed.ctrl && parsed.alt && /^F\d{1,2}$/.test(parsed.key)) {
    return "Ctrl+Alt+F-keys switch virtual terminals on Linux.";
  }
  if (parsed.ctrl && parsed.alt && parsed.key.startsWith("Arrow")) {
    return "Ctrl+Alt+Arrow keys switch desktop workspaces.";
  }
  if (parsed.ctrl && !parsed.alt && !parsed.shift && /^[1-9]$/.test(parsed.key)) {
    return "Ctrl+number switches browser tabs.";
  }
  return "";
}

/**
 * Validate a candidate shortcut against the platform rules and the other
 * actions. Returns { ok, reason }.
 */
export function validateShortcut(shortcut, { shortcuts = {}, exceptActionId = "" } = {}) {
  const canonical = normalizeShortcut(shortcut);
  if (!canonical) return { ok: false, reason: "Press Ctrl or Alt plus a key (Escape may be used alone)." };
  const parsed = parseShortcut(canonical);
  if (!parsed.ctrl && !parsed.alt && !parsed.meta && parsed.key !== "Escape") {
    return { ok: false, reason: "Use Ctrl or Alt plus a key, so it cannot fire while you type. Escape may be used alone." };
  }
  const reserved = reservedShortcutReason(canonical);
  if (reserved) return { ok: false, reason: reserved };
  const map = shortcuts && typeof shortcuts === "object" ? shortcuts : {};
  for (const action of SHORTCUT_ACTIONS) {
    if (action.id === exceptActionId) continue;
    if (normalizeShortcut(map[action.id]) === canonical) {
      return { ok: false, reason: `Already used for “${action.label}”.` };
    }
  }
  return { ok: true, reason: "" };
}

/** Action metadata by id. */
export function getShortcutAction(actionId) {
  return SHORTCUT_ACTIONS.find((action) => action.id === actionId) || null;
}
