/**
 * Tests for the shared keyboard-shortcut model (lib/shortcuts.js).
 *
 * Usage: node --test scripts/test-shortcuts.mjs
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  SHORTCUT_ACTIONS,
  SHORTCUT_DEFAULTS,
  findShortcutAction,
  formatShortcut,
  matchesShortcut,
  mergeShortcuts,
  normalizeShortcut,
  parseShortcut,
  reservedShortcutReason,
  shortcutFromKeyboardEvent,
  toAriaShortcut,
  validateShortcut,
} from "../lib/shortcuts.js";

function keyEvent({ key = "", code = "", ctrlKey = false, altKey = false, shiftKey = false, metaKey = false } = {}) {
  return { key, code, ctrlKey, altKey, shiftKey, metaKey };
}

describe("shortcut normalization", () => {
  it("canonicalizes aliases and modifier order", () => {
    assert.equal(normalizeShortcut("alt+i"), "Alt+I");
    assert.equal(normalizeShortcut("CTRL + shift + k"), "Ctrl+Shift+K");
    assert.equal(normalizeShortcut("option+esc"), "Alt+Escape");
    assert.equal(normalizeShortcut("cmd+k"), "Meta+K");
    assert.equal(normalizeShortcut("shift+ctrl+alt+space"), "Ctrl+Alt+Shift+Space");
  });

  it("rejects empty or modifier-only values", () => {
    assert.equal(normalizeShortcut(""), "");
    assert.equal(normalizeShortcut("Alt"), "");
    assert.equal(normalizeShortcut(null), "");
    assert.equal(parseShortcut("Shift+"), null);
  });

  it("parses modifiers and key separately", () => {
    assert.deepEqual(parseShortcut("Ctrl+Alt+ArrowUp"), {
      ctrl: true,
      alt: true,
      shift: false,
      meta: false,
      key: "ArrowUp",
    });
  });
});

describe("keyboard events", () => {
  it("builds canonical combos", () => {
    assert.equal(shortcutFromKeyboardEvent(keyEvent({ key: "i", code: "KeyI", altKey: true })), "Alt+I");
    assert.equal(
      shortcutFromKeyboardEvent(keyEvent({ key: "K", code: "KeyK", ctrlKey: true, shiftKey: true })),
      "Ctrl+Shift+K",
    );
    assert.equal(shortcutFromKeyboardEvent(keyEvent({ key: "Escape", code: "Escape" })), "Escape");
    assert.equal(shortcutFromKeyboardEvent(keyEvent({ key: " ", code: "Space", ctrlKey: true })), "Ctrl+Space");
  });

  it("falls back to the physical key for Alt dead keys", () => {
    assert.equal(
      shortcutFromKeyboardEvent(keyEvent({ key: "Dead", code: "KeyI", altKey: true })),
      "Alt+I",
    );
  });

  it("ignores modifier-only presses", () => {
    assert.equal(shortcutFromKeyboardEvent(keyEvent({ key: "Alt", code: "AltLeft", altKey: true })), "");
  });

  it("matches exactly, including modifiers", () => {
    const event = keyEvent({ key: "n", code: "KeyN", altKey: true });
    assert.equal(matchesShortcut(event, "Alt+N"), true);
    assert.equal(matchesShortcut(event, "Alt+Shift+N"), false);
    assert.equal(matchesShortcut(event, "N"), false);
  });

  it("finds the action bound to a combo", () => {
    assert.equal(findShortcutAction("Alt+I", SHORTCUT_DEFAULTS), "focus-composer");
    assert.equal(findShortcutAction("ctrl+q", SHORTCUT_DEFAULTS), "");
  });
});

describe("stored settings", () => {
  it("merges partial maps with defaults", () => {
    const merged = mergeShortcuts({ "focus-composer": "Ctrl+K" });
    assert.equal(merged["focus-composer"], "Ctrl+K");
    assert.equal(merged["new-chat"], SHORTCUT_DEFAULTS["new-chat"]);
  });

  it("keeps an explicit empty value as disabled", () => {
    const merged = mergeShortcuts({ "new-chat": "" });
    assert.equal(merged["new-chat"], "");
    assert.equal(merged["focus-composer"], SHORTCUT_DEFAULTS["focus-composer"]);
  });

  it("ignores unknown ids and repairs invalid values", () => {
    const merged = mergeShortcuts({ "not-an-action": "Alt+X", "new-chat": "garbage" });
    assert.equal("not-an-action" in merged, false);
    assert.equal(merged["new-chat"], SHORTCUT_DEFAULTS["new-chat"]);
  });
});

describe("validation", () => {
  it("requires a modifier unless the key is Escape", () => {
    assert.equal(validateShortcut("K").ok, false);
    assert.equal(validateShortcut("Alt+K").ok, true);
    assert.equal(validateShortcut("Escape").ok, true);
  });

  it("rejects OS and browser combinations", () => {
    for (const combo of ["Alt+Tab", "Alt+F4", "Ctrl+Space", "Ctrl+W", "Ctrl+T", "Alt+Left", "F11"]) {
      assert.equal(validateShortcut(combo).ok, false, combo);
    }
    assert.match(reservedShortcutReason("Alt+Tab"), /switches between apps/);
  });

  it("rejects Super/Meta combinations", () => {
    assert.equal(validateShortcut("Meta+K").ok, false);
  });

  it("rejects duplicates unless editing the same action", () => {
    assert.equal(
      validateShortcut("Alt+N", { shortcuts: SHORTCUT_DEFAULTS, exceptActionId: "new-chat" }).ok,
      true,
    );
    const result = validateShortcut("Alt+N", { shortcuts: SHORTCUT_DEFAULTS, exceptActionId: "focus-composer" });
    assert.equal(result.ok, false);
    assert.match(result.reason, /New chat/);
  });
});

describe("defaults", () => {
  it("are unique and usable", () => {
    const seen = new Set();
    for (const action of SHORTCUT_ACTIONS) {
      const shortcut = SHORTCUT_DEFAULTS[action.id];
      assert.ok(shortcut, `${action.id} has a default`);
      assert.equal(seen.has(shortcut), false, `${shortcut} is unique`);
      seen.add(shortcut);
      const result = validateShortcut(shortcut, {
        shortcuts: SHORTCUT_DEFAULTS,
        exceptActionId: action.id,
      });
      assert.equal(result.ok, true, `${action.id}: ${result.reason}`);
    }
  });

  it("focuses the composer with an easy one-modifier combo", () => {
    assert.equal(SHORTCUT_DEFAULTS["focus-composer"], "Alt+I");
  });
});

describe("labels", () => {
  it("formats friendly and ARIA labels", () => {
    assert.equal(formatShortcut("Alt+ArrowUp"), "Alt + ↑");
    assert.equal(formatShortcut("Escape"), "Esc");
    assert.equal(formatShortcut(""), "Disabled");
    assert.equal(toAriaShortcut("Ctrl+Shift+K"), "Control+Shift+K");
  });
});
