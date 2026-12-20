/**
 * Security regression tests for the extension-side gates:
 *
 *  L7 - secrets are never persisted into chrome.storage.local unless
 *       TRUSTED_CONTEXTS access has been enforced (fail closed).
 *  L6 - the side panel only reacts to runtime messages from this extension
 *       (background service worker / extension pages) or, for the embed
 *       content-script status channel, from the configured T3 origin.
 *  I4 - background privileged + embed-content sender validation has direct
 *       regression coverage, so deleting the guard cannot pass green.
 *  L3 - the options page aborts a save (leaving stored settings untouched)
 *       when the host permission for a configured endpoint is denied.
 *
 * The extension pages are browser-only modules (they touch `chrome.*` at import
 * time), so each test extracts the real function declarations from the shipped
 * source and evaluates them with stubbed chrome globals. The code under test is
 * always the code that ships.
 *
 * Usage: node --test scripts/test-security-extension-gates.mjs
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  API_KEYS_KEY,
  BRIDGE_TOKEN_KEY,
  DEFAULTS,
  USER_PROFILE_KEY,
  formatTag,
  isPlaintextRemoteUrl,
  normalizeOllamaNumCtx,
  normalizeT3Url,
  sameOrigin,
} from "../lib/config.js";
import { PENDING_SCREENSHOT_KEY } from "../lib/screenshot.js";
import {
  ARDIA_AGENT_SNIPPET,
  ARDIA_BROWSER_CONFIRMED_KEY,
  ARDIA_OLD_BRIDGE_MESSAGE,
  ARDIA_OLD_BRIDGE_RESTART_HINT,
  ARDIA_PROMPT_INSTRUCTION,
  ARDIA_QUICK_COMMANDS_TEXT,
  ARDIA_SETUP_GUIDANCE_LINE,
  BROWSER_CONTROL_AUTO_DESCRIPTION,
  BROWSER_CONTROL_PROVIDER_LABELS,
  OPENCODE_BROWSE_AGENT_SNIPPET,
  buildPromptWithProviderInstruction,
  classifyArdiaStatusResponse,
  detectInsideArdiaForPage,
  formatDetectedEnvironment,
  getActiveArdiaTabId,
  getArdiaProbeStorageKey,
  getArdiaStatusView,
  getProviderAgentSnippet,
  getProviderSnippetButtonLabel,
  normalizeBrowserControlProvider,
  resolveEffectiveBrowserControlProvider,
  shouldIncludeOpenCodeMcpHint,
  shouldShowArdiaUi,
  shouldShowBrowseChip,
} from "../lib/ardia.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readSource = (relativePath) => readFileSync(path.join(REPO_ROOT, relativePath), "utf8");

const BACKGROUND = readSource("background.js");
const SIDEPANEL = readSource("sidepanel.js");
const OPTIONS = readSource("options.js");

const EXT_ID = "abcdefghijklmnopabcdefghijklmnop";
const EXT_PREFIX = `chrome-extension://${EXT_ID}/`;
const T3_ORIGIN = "http://127.0.0.1:3773";
const COOKIE_BACKUP_KEY = "upgradedT3Cookies";

// ---------------------------------------------------------------------------
// Source extraction helpers
// ---------------------------------------------------------------------------

/** Extract a whole function declaration (signature + body) by name. */
function extractFunction(source, name) {
  const declaration = `function ${name}(`;
  let start = source.indexOf(declaration);
  assert.ok(start >= 0, `expected to find function ${name} in source`);
  if (source.slice(Math.max(0, start - 6), start) === "async ") start -= 6;
  const signatureEnd = source.indexOf(") {", start);
  assert.ok(signatureEnd >= 0, `expected to find the body of ${name}`);
  return source.slice(start, matchBlock(source, source.indexOf("{", signatureEnd)) + 1);
}

/** Extract a block starting at the `{` at/after `from`, by brace matching. */
function matchBlock(source, from) {
  let depth = 0;
  let inString = "";
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = from; i < source.length; i += 1) {
    const char = source[i];
    const next = source[i + 1];
    if (inLineComment) {
      if (char === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (char === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inString) {
      if (char === "\\") i += 1;
      else if (char === inString) inString = "";
      continue;
    }
    if (char === "/" && next === "/") {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (char === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      inString = char;
      continue;
    }
    if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  throw new Error("unbalanced block in source");
}

/**
 * Evaluate the named function declarations from `source` in one scope, so they
 * can call each other, and with `scope` injected as their globals.
 */
function loadFunctions(source, names, scope = {}) {
  const declarations = names.map((name) => extractFunction(source, name));
  const keys = Object.keys(scope);
  const factory = new Function(
    ...keys,
    `"use strict";\n${declarations.join("\n\n")}\nreturn { ${names.join(", ")} };`,
  );
  return factory(...keys.map((key) => scope[key]));
}

/** A chrome.storage.local stub that records writes. */
function makeStorageStub(overrides = {}) {
  const writes = [];
  const removals = [];
  const area = {
    set: async (patch) => {
      writes.push(patch);
    },
    remove: async (key) => {
      removals.push(key);
    },
    setAccessLevel: async () => {},
    getAccessLevel: async () => "TRUSTED_CONTEXTS",
    ...overrides,
  };
  return { area, writes, removals };
}

function makeStatusEl() {
  const el = { textContent: "", kind: "", classList: { toggle() {} } };
  return el;
}

/** Minimal chrome stub for the options page. */
function makeOptionsChrome({ local, permissions, syncWrites = [], localWrites = [] } = {}) {
  return {
    runtime: { id: EXT_ID, getURL: (p = "") => `${EXT_PREFIX}${p}` },
    storage: {
      local: local || {
        set: async (patch) => {
          localWrites.push(patch);
        },
        remove: async () => {},
        setAccessLevel: async () => {},
        getAccessLevel: async () => "TRUSTED_CONTEXTS",
      },
      sync: {
        set: async (patch) => {
          syncWrites.push(patch);
        },
        get: async () => ({}),
      },
    },
    permissions: permissions || {
      contains: async () => true,
      request: async () => true,
    },
  };
}

// ---------------------------------------------------------------------------
// L7 - secrets are only written when TRUSTED_CONTEXTS access is enforced
// ---------------------------------------------------------------------------

describe("L7 options page refuses to persist secrets when storage access cannot be locked", () => {
  const load = (chrome) =>
    loadFunctions(OPTIONS, ["ensureSecretsStorageAccess", "writeSecretsLocal"], { chrome });

  it("writes secrets when TRUSTED_CONTEXTS access is enforced", async () => {
    const { area, writes } = makeStorageStub();
    const { writeSecretsLocal } = load(makeOptionsChrome({ local: area }));

    const result = await writeSecretsLocal({ [API_KEYS_KEY]: { "openai-api": "sk-live-123" } });

    assert.equal(result.ok, true, result.error);
    assert.equal(writes.length, 1);
    assert.equal(writes[0][API_KEYS_KEY]["openai-api"], "sk-live-123");
  });

  it("never writes secrets when setAccessLevel rejects", async () => {
    const { area, writes } = makeStorageStub({
      setAccessLevel: async () => {
        throw new Error("Access level not allowed for storage.local.");
      },
    });
    const { writeSecretsLocal } = load(makeOptionsChrome({ local: area }));

    const result = await writeSecretsLocal({ [BRIDGE_TOKEN_KEY]: "bridge-token-abc" });

    assert.equal(result.ok, false);
    assert.match(result.error, /trusted|access level|permission/i);
    assert.equal(writes.length, 0, "secrets must not reach storage.local");
  });

  it("never writes secrets when setAccessLevel is unavailable", async () => {
    const { area, writes } = makeStorageStub({ setAccessLevel: undefined });
    const { writeSecretsLocal } = load(makeOptionsChrome({ local: area }));

    const result = await writeSecretsLocal({ [USER_PROFILE_KEY]: { email: "user@example.com" } });

    assert.equal(result.ok, false);
    assert.equal(writes.length, 0);
  });

  it("never writes secrets when the access level silently did not change", async () => {
    const { area, writes } = makeStorageStub({
      setAccessLevel: async () => {},
      getAccessLevel: async () => "TRUSTED_AND_UNTRUSTED_CONTEXTS",
    });
    const { writeSecretsLocal } = load(makeOptionsChrome({ local: area }));

    const result = await writeSecretsLocal({ [API_KEYS_KEY]: { "openai-api": "sk-live-123" } });

    assert.equal(result.ok, false);
    assert.equal(writes.length, 0);
  });

  it("does not fail when getAccessLevel is unavailable but setAccessLevel succeeded", async () => {
    const { area, writes } = makeStorageStub({ getAccessLevel: undefined });
    const { writeSecretsLocal } = load(makeOptionsChrome({ local: area }));

    const result = await writeSecretsLocal({ [API_KEYS_KEY]: { "openai-api": "sk-live-123" } });

    assert.equal(result.ok, true, result.error);
    assert.equal(writes.length, 1);
  });
});

describe("L7 background records a failed storage access lock instead of ignoring it", () => {
  const load = (chrome) => loadFunctions(BACKGROUND, ["checkTrustedStorageAccess"], { chrome });

  it("reports ok when the access level is enforced", async () => {
    const { area } = makeStorageStub();
    const { checkTrustedStorageAccess } = load(makeOptionsChrome({ local: area }));

    const state = await checkTrustedStorageAccess();
    assert.equal(state.ok, true, state.error);
  });

  it("reports the failure reason instead of swallowing it", async () => {
    const { area } = makeStorageStub({
      setAccessLevel: async () => {
        throw new Error("Nope.");
      },
    });
    const { checkTrustedStorageAccess } = load(makeOptionsChrome({ local: area }));

    const state = await checkTrustedStorageAccess();
    assert.equal(state.ok, false);
    assert.match(state.error, /Nope\./);
  });

  it("refuses to persist the cookie backup while the lock is not enforced", async () => {
    const { area, writes } = makeStorageStub();
    const { setSavedCookieOriginals } = loadFunctions(BACKGROUND, ["setSavedCookieOriginals"], {
      chrome: makeOptionsChrome({ local: area }),
      UPGRADED_COOKIES_KEY: COOKIE_BACKUP_KEY,
      ensureSecretsStorageAccess: async () => ({ ok: false, error: "Access level could not be set." }),
    });

    const saved = await setSavedCookieOriginals({ "127.0.0.1|sid": { name: "sid" } });

    assert.equal(saved, false);
    assert.equal(writes.length, 0);
  });

  it("persists the cookie backup once the lock is enforced", async () => {
    const { area, writes } = makeStorageStub();
    const { setSavedCookieOriginals } = loadFunctions(BACKGROUND, ["setSavedCookieOriginals"], {
      chrome: makeOptionsChrome({ local: area }),
      UPGRADED_COOKIES_KEY: COOKIE_BACKUP_KEY,
      ensureSecretsStorageAccess: async () => ({ ok: true, error: "" }),
    });

    const saved = await setSavedCookieOriginals({ "127.0.0.1|sid": { name: "sid" } });

    assert.equal(saved, true);
    assert.equal(writes.length, 1);
    assert.equal(writes[0][COOKIE_BACKUP_KEY]["127.0.0.1|sid"].name, "sid");
  });

  it("still allows clearing a stale backup when the lock failed", async () => {
    const { area, writes, removals } = makeStorageStub();
    const { setSavedCookieOriginals } = loadFunctions(BACKGROUND, ["setSavedCookieOriginals"], {
      chrome: makeOptionsChrome({ local: area }),
      UPGRADED_COOKIES_KEY: COOKIE_BACKUP_KEY,
      ensureSecretsStorageAccess: async () => ({ ok: false, error: "Access level could not be set." }),
    });

    const saved = await setSavedCookieOriginals({});

    assert.equal(saved, true);
    assert.equal(writes.length, 0);
    assert.deepEqual(removals, [COOKIE_BACKUP_KEY]);
  });
});

describe("L7 options page surfaces the failure and skips the write on save", () => {
  function loadSave({ local }) {
    const keysStatus = makeStatusEl();
    const writes = [];
    const chrome = makeOptionsChrome({
      local: {
        ...local,
        set: async (patch) => {
          writes.push(patch);
        },
      },
    });
    const functions = loadFunctions(
      OPTIONS,
      [
        "ensureSecretsStorageAccess",
        "writeSecretsLocal",
        "onSaveApiKeys",
        "confirmOriginChange",
      ],
      {
        chrome,
        ui: {
          openaiBaseUrl: { value: "https://api.example.test/v1" },
          openaiKey: { value: "sk-live-123" },
          anthropicKey: { value: "" },
          geminiKey: { value: "" },
          keysStatus,
        },
        apiKeys: {},
        settings: { ...DEFAULTS },
        savedOpenAiBaseUrl: "",
        ensureOriginPermission: async () => true,
        setStatus: (el, message, kind = "success") => {
          el.textContent = message;
          el.kind = kind;
        },
        hydrateForm: () => {},
        scanAndAutoConfigure: async () => {},
        normalizeT3Url,
        isPlaintextRemoteUrl,
        sameOrigin,
        window: { confirm: () => true },
        DEFAULTS,
        API_KEYS_KEY,
      },
    );
    return { ...functions, keysStatus, writes };
  }

  it("shows a clear error and stores nothing when the access level cannot be locked", async () => {
    const result = loadSave({
      local: {
        setAccessLevel: async () => {
          throw new Error("Access level not allowed.");
        },
        getAccessLevel: async () => "TRUSTED_CONTEXTS",
      },
    });

    assert.equal(typeof result.onSaveApiKeys, "function");

    await result.onSaveApiKeys();

    assert.equal(result.writes.length, 0, "API keys must not be persisted");
    assert.equal(result.keysStatus.kind, "error");
    assert.match(result.keysStatus.textContent, /not saved|access level/i);
  });

  it("stores the keys when the access level is locked", async () => {
    const result = loadSave({
      local: {
        setAccessLevel: async () => {},
        getAccessLevel: async () => "TRUSTED_CONTEXTS",
      },
    });

    await result.onSaveApiKeys();

    assert.equal(result.writes.length, 1);
    assert.equal(result.writes[0][API_KEYS_KEY]["openai-api"], "sk-live-123");
  });
});

// ---------------------------------------------------------------------------
// L6 - side panel validates the sender of every runtime message
// ---------------------------------------------------------------------------

function makeSidePanelHarness(settings = {}) {
  const calls = { captured: [], toasts: [], renders: 0, overlayRemovals: [] };
  const state = {
    settings: { ...DEFAULTS, mode: "native", ...settings },
    activeTab: null,
    attachTab: false,
  };
  const chrome = makeOptionsChrome();
  const functions = loadFunctions(
    SIDEPANEL,
    [
      "extensionOrigin",
      "senderOrigin",
      "configuredT3Origin",
      "isTrustedExtensionPage",
      "isTrustedEmbedContentSender",
      "onRuntimeMessage",
    ],
    {
      chrome,
      state,
      DEFAULTS,
      SELF_EXT_PREFIX: EXT_PREFIX,
      overlayStorageArea: {
        remove: async (key) => {
          calls.overlayRemovals.push(key);
        },
      },
      PENDING_SCREENSHOT_KEY,
      handleCapturedScreenshotPayload: (payload) => {
        calls.captured.push(payload);
      },
      renderTabContext: () => {
        calls.renders += 1;
      },
      renderBrowsePill: () => {},
      flashDot: () => {},
      toast: (message, isError = false) => {
        calls.toasts.push({ message, isError });
      },
    },
  );
  return { ...functions, state, calls };
}

describe("L6 side panel accepts messages from the extension's own contexts", () => {
  it("accepts the background service worker sender (no tab, no url)", () => {
    const { onRuntimeMessage, state } = makeSidePanelHarness();

    onRuntimeMessage(
      { type: "ACTIVE_TAB_CHANGED", tab: { tabId: 7, url: "https://example.test/" } },
      { id: EXT_ID },
    );

    assert.deepEqual(state.activeTab, { tabId: 7, url: "https://example.test/" });
  });

  it("accepts an extension page sender with a chrome-extension URL", () => {
    const { onRuntimeMessage, state } = makeSidePanelHarness();

    onRuntimeMessage(
      { type: "ACTIVE_TAB_CHANGED", tab: { tabId: 8, url: "https://example.test/b" } },
      { id: EXT_ID, url: `${EXT_PREFIX}sidepanel.html`, origin: `chrome-extension://${EXT_ID}` },
    );

    assert.equal(state.activeTab.tabId, 8);
  });

  it("accepts the captured-screenshot message from the background worker", () => {
    const { onRuntimeMessage, calls } = makeSidePanelHarness();

    onRuntimeMessage(
      { type: "SCREENSHOT_CAPTURED", payload: { id: "shot-1" } },
      { id: EXT_ID, url: `${EXT_PREFIX}background.js` },
    );

    assert.deepEqual(calls.captured, [{ id: "shot-1" }]);
    assert.deepEqual(calls.overlayRemovals, [PENDING_SCREENSHOT_KEY]);
  });

  it("accepts CONTENT_INJECT_STATUS from the configured T3 embed origin", () => {
    const origin = new URL(DEFAULTS.t3Url).origin;
    const { onRuntimeMessage, calls } = makeSidePanelHarness({ mode: "embed" });

    onRuntimeMessage(
      { type: "CONTENT_INJECT_STATUS", ok: true, reason: "manual" },
      {
        id: EXT_ID,
        url: `${origin}/chat/1`,
        origin,
        tab: { id: 3, url: `${origin}/chat/1` },
      },
    );

    assert.equal(calls.toasts.length, 1);
    assert.match(calls.toasts[0].message, /inserted/i);
  });
});

describe("L6 side panel ignores forged runtime messages", () => {
  it("ignores a message from a foreign extension id", () => {
    const { onRuntimeMessage, state, calls } = makeSidePanelHarness();

    onRuntimeMessage(
      { type: "ACTIVE_TAB_CHANGED", tab: { tabId: 99, url: "https://evil.example/" } },
      { id: "someotherextensionidhere", url: `chrome-extension://someotherextensionidhere/x.html` },
    );

    assert.equal(state.activeTab, null, "forged tab state must not be applied");
    assert.equal(calls.renders, 0);
  });

  it("ignores a content-script sender that reuses our extension id", () => {
    const { onRuntimeMessage, state, calls } = makeSidePanelHarness();

    onRuntimeMessage(
      { type: "ACTIVE_TAB_CHANGED", tab: { tabId: 42, url: "https://evil.example/" } },
      {
        id: EXT_ID,
        url: "https://evil.example/",
        origin: "https://evil.example",
        tab: { id: 12, url: "https://evil.example/" },
      },
    );

    assert.equal(state.activeTab, null);
    assert.equal(calls.renders, 0);
  });

  it("ignores a forged screenshot message and does not clear the pending capture", () => {
    const { onRuntimeMessage, calls } = makeSidePanelHarness();

    onRuntimeMessage(
      { type: "SCREENSHOT_CAPTURED", payload: { id: "forged" } },
      { id: EXT_ID, url: "https://evil.example/", origin: "https://evil.example", tab: { id: 1 } },
    );

    assert.deepEqual(calls.captured, []);
    assert.deepEqual(calls.overlayRemovals, [], "a forged message must not mutate session storage");
  });

  it("ignores a message with no sender at all", () => {
    const { onRuntimeMessage, state } = makeSidePanelHarness();

    onRuntimeMessage({ type: "ACTIVE_TAB_CHANGED", tab: { tabId: 5 } }, undefined);

    assert.equal(state.activeTab, null);
  });

  it("ignores CONTENT_INJECT_STATUS from a page that is not the configured T3 origin", () => {
    const { onRuntimeMessage, calls } = makeSidePanelHarness({ mode: "embed" });

    for (const sender of [
      { id: EXT_ID, url: "https://evil.example/", origin: "https://evil.example", tab: { id: 4 } },
      { id: EXT_ID, url: "https://t3.evil.example/", origin: "https://t3.evil.example", tab: { id: 4 } },
      { id: "someotherextensionidhere", url: `${new URL(DEFAULTS.t3Url).origin}/x` },
    ]) {
      onRuntimeMessage({ type: "CONTENT_INJECT_STATUS", ok: true, reason: "manual" }, sender);
    }

    assert.deepEqual(calls.toasts, []);
  });

  it("ignores CONTENT_INJECT_STATUS when embed mode is off", () => {
    const origin = new URL(DEFAULTS.t3Url).origin;
    const { onRuntimeMessage, calls } = makeSidePanelHarness({ mode: "native" });

    onRuntimeMessage(
      { type: "CONTENT_INJECT_STATUS", ok: true, reason: "manual" },
      { id: EXT_ID, url: `${origin}/chat/1`, origin, tab: { id: 3, url: `${origin}/chat/1` } },
    );

    assert.deepEqual(calls.toasts, []);
  });
});

// ---------------------------------------------------------------------------
// I4 - background sender validation regression coverage
// ---------------------------------------------------------------------------

describe("I4 background privileged extension-page sender gate", () => {
  const load = (settings = {}) =>
    loadFunctions(BACKGROUND, ["extensionOrigin", "isTrustedExtensionPage"], {
      chrome: makeOptionsChrome(),
      SELF_EXT_PREFIX: EXT_PREFIX,
      settings: { ...DEFAULTS, ...settings },
    });

  it("accepts an extension page of this extension", () => {
    const { isTrustedExtensionPage } = load();
    assert.equal(
      isTrustedExtensionPage({
        id: EXT_ID,
        url: `${EXT_PREFIX}options.html`,
        origin: `chrome-extension://${EXT_ID}`,
      }),
      true,
    );
  });

  it("accepts an extension page sender without an explicit origin", () => {
    const { isTrustedExtensionPage } = load();
    assert.equal(isTrustedExtensionPage({ id: EXT_ID, url: `${EXT_PREFIX}sidepanel.html` }), true);
  });

  it("rejects a foreign extension id", () => {
    const { isTrustedExtensionPage } = load();
    assert.equal(
      isTrustedExtensionPage({
        id: "someotherextensionidhere",
        url: `chrome-extension://someotherextensionidhere/options.html`,
      }),
      false,
    );
  });

  it("rejects content-script and web-page senders", () => {
    const { isTrustedExtensionPage } = load();
    assert.equal(
      isTrustedExtensionPage({
        id: EXT_ID,
        url: "https://evil.example/",
        origin: "https://evil.example",
        tab: { id: 3, url: "https://evil.example/" },
      }),
      false,
    );
    assert.equal(isTrustedExtensionPage({ id: EXT_ID, tab: { id: 3 } }), false);
  });

  it("rejects senders with a missing or malformed url", () => {
    const { isTrustedExtensionPage } = load();
    assert.equal(isTrustedExtensionPage(undefined), false);
    assert.equal(isTrustedExtensionPage(null), false);
    assert.equal(isTrustedExtensionPage({ id: EXT_ID }), false);
    assert.equal(isTrustedExtensionPage({ id: EXT_ID, url: 42 }), false);
    assert.equal(isTrustedExtensionPage({ id: EXT_ID, url: "not a url" }), false);
    assert.equal(isTrustedExtensionPage({ id: EXT_ID, url: `${EXT_PREFIX}x`, origin: "https://evil.example" }), false);
  });
});

describe("I4 background embed-content sender gate", () => {
  const load = (settings = { mode: "embed", t3Url: T3_ORIGIN }) =>
    loadFunctions(BACKGROUND, ["configuredT3Origin", "isTrustedEmbedContentSender"], {
      chrome: makeOptionsChrome(),
      SELF_EXT_PREFIX: EXT_PREFIX,
      settings: { ...DEFAULTS, ...settings },
      DEFAULTS,
    });

  it("accepts the exact configured T3 origin", () => {
    const { isTrustedEmbedContentSender } = load();
    assert.equal(
      isTrustedEmbedContentSender({ id: EXT_ID, url: `${T3_ORIGIN}/chat/1`, origin: T3_ORIGIN, tab: { id: 3 } }),
      true,
    );
  });

  it("rejects a wrong extension id", () => {
    const { isTrustedEmbedContentSender } = load();
    assert.equal(
      isTrustedEmbedContentSender({ id: "someotherextensionidhere", url: `${T3_ORIGIN}/`, origin: T3_ORIGIN }),
      false,
    );
  });

  it("rejects a subdomain spoof of the configured origin", () => {
    const { isTrustedEmbedContentSender } = load();
    assert.equal(
      isTrustedEmbedContentSender({ id: EXT_ID, url: "http://t3.127.0.0.1:3773.evil.example/", origin: "http://t3.127.0.0.1:3773.evil.example" }),
      false,
    );
    assert.equal(
      isTrustedEmbedContentSender({ id: EXT_ID, url: "http://127.0.0.1:3773.evil.example/", origin: "http://127.0.0.1:3773.evil.example" }),
      false,
    );
  });

  it("rejects a port mismatch", () => {
    const { isTrustedEmbedContentSender } = load();
    assert.equal(
      isTrustedEmbedContentSender({ id: EXT_ID, url: "http://127.0.0.1:4999/", origin: "http://127.0.0.1:4999" }),
      false,
    );
  });

  it("rejects an origin-less sender whose url is a different origin", () => {
    const { isTrustedEmbedContentSender } = load();
    assert.equal(isTrustedEmbedContentSender({ id: EXT_ID, url: "https://evil.example/x" }), false);
    assert.equal(isTrustedEmbedContentSender({ id: EXT_ID }), false);
  });

  it("rejects every embed sender while embed mode is off", () => {
    const { isTrustedEmbedContentSender } = load({ mode: "native", t3Url: T3_ORIGIN });
    assert.equal(
      isTrustedEmbedContentSender({ id: EXT_ID, url: `${T3_ORIGIN}/`, origin: T3_ORIGIN, tab: { id: 3 } }),
      false,
    );
  });
});

// ---------------------------------------------------------------------------
// L3 - a denied host permission aborts the save
// ---------------------------------------------------------------------------

function makeOptionsUi(overrides = {}) {
  const ui = {
    status: makeStatusEl(),
    keysStatus: makeStatusEl(),
    bridgeUrl: { value: "http://127.0.0.1:4773", focus() {} },
    t3Url: { value: "http://127.0.0.1:3773" },
    ollamaUrl: { value: "http://127.0.0.1:11434" },
    llamaCppUrl: { value: "http://127.0.0.1:8080" },
    opencodeServeUrl: { value: "http://127.0.0.1:4747" },
    openaiBaseUrl: { value: "https://api.example.test/v1" },
    openaiKey: { value: "sk-live-123" },
    anthropicKey: { value: "" },
    geminiKey: { value: "" },
    bridgeToken: { value: "" },
    tagTemplate: { value: DEFAULTS.tagTemplate },
    ollamaNumCtx: { value: "4096" },
    autoSync: { checked: true },
    allowRemoteEmbedCookies: { checked: false },
    includePageContext: { checked: true },
    persistChatHistory: { checked: true },
    conciseMode: { checked: false },
  };
  return Object.assign(ui, overrides);
}

describe("L3 options save aborts when the host permission is denied", () => {
  function loadSave(options) {
    const { chrome, ui, ensureOriginPermission } = options;
    const syncWrites = [];
    const localWrites = [];
    chrome.storage.sync.set = async (patch) => {
      syncWrites.push(patch);
    };
    chrome.storage.local.set = async (patch) => {
      localWrites.push(patch);
    };
    const functions = loadFunctions(OPTIONS, ["ensureSecretsStorageAccess", "writeSecretsLocal", "onSave"], {
      chrome,
      ui,
      ensureOriginPermission,
      settings: { ...DEFAULTS },
      savedBridgeUrl: "http://127.0.0.1:4773",
      bridgeToken: "",
      confirmOriginChange: () => true,
      normalizeT3Url,
      normalizeOllamaNumCtx,
      normalizeBrowserControlProvider,
      BROWSER_CONTROL_PROVIDER_LABELS,
      isPlaintextRemoteUrl,
      sameOrigin,
      hydrateForm: () => {},
      scanAndAutoConfigure: async () => {},
      setStatus: (el, message, kind = "success") => {
        el.textContent = message;
        el.kind = kind;
      },
      DEFAULTS,
      BRIDGE_TOKEN_KEY,
      LAST_SESSION_KEY: "lastChatSession",
    });
    return { ...functions, syncWrites, localWrites };
  }

  it("leaves stored settings untouched and explains why", async () => {
    const ui = makeOptionsUi();
    ui.bridgeToken.value = "nope-should-not-be-saved";
    const { onSave, syncWrites, localWrites } = loadSave({
      chrome: makeOptionsChrome(),
      ui,
      ensureOriginPermission: async (url) => !String(url).includes("3773"),
    });

    await onSave({ preventDefault() {} });

    assert.equal(syncWrites.length, 0, "settings must not be saved");
    assert.equal(localWrites.length, 0, "the bridge token must not be saved");
    assert.equal(ui.status.kind, "error");
    assert.match(ui.status.textContent, /permission/i);
    assert.match(ui.status.textContent, /not saved/i);
  });

  it("saves normally when every endpoint is granted", async () => {
    const ui = makeOptionsUi();
    ui.bridgeToken.value = "bridge-token-abc";
    const { onSave, syncWrites, localWrites } = loadSave({
      chrome: makeOptionsChrome(),
      ui,
      ensureOriginPermission: async () => true,
    });

    await onSave({ preventDefault() {} });

    assert.equal(syncWrites.length, 1);
    assert.equal(localWrites.length, 1);
    assert.equal(localWrites[0][BRIDGE_TOKEN_KEY], "bridge-token-abc");
  });

  it("aborts the API-key save when its base URL permission is denied", async () => {
    const keysStatus = makeStatusEl();
    const ui = makeOptionsUi({ keysStatus });
    const localWrites = [];
    const chrome = makeOptionsChrome({ local: makeStorageStub().area });
    chrome.storage.local.set = async (patch) => {
      localWrites.push(patch);
    };

    const { onSaveApiKeys } = loadFunctions(OPTIONS, ["ensureSecretsStorageAccess", "writeSecretsLocal", "onSaveApiKeys"], {
      chrome,
      ui,
      ensureOriginPermission: async () => false,
      settings: { ...DEFAULTS },
      savedOpenAiBaseUrl: "",
      apiKeys: {},
      confirmOriginChange: () => true,
      normalizeT3Url,
      isPlaintextRemoteUrl,
      sameOrigin,
      hydrateForm: () => {},
      scanAndAutoConfigure: async () => {},
      setStatus: (el, message, kind = "success") => {
        el.textContent = message;
        el.kind = kind;
      },
      DEFAULTS,
      API_KEYS_KEY,
    });

    await onSaveApiKeys();

    assert.equal(localWrites.length, 0);
    assert.equal(keysStatus.kind, "error");
    assert.match(keysStatus.textContent, /permission/i);
  });

  it("saves the API keys when the base URL permission is granted", async () => {
    const keysStatus = makeStatusEl();
    const ui = makeOptionsUi({ keysStatus });
    const localWrites = [];
    const chrome = makeOptionsChrome({ local: makeStorageStub().area });
    chrome.storage.local.set = async (patch) => {
      localWrites.push(patch);
    };

    const { onSaveApiKeys } = loadFunctions(OPTIONS, ["ensureSecretsStorageAccess", "writeSecretsLocal", "onSaveApiKeys"], {
      chrome,
      ui,
      ensureOriginPermission: async () => true,
      settings: { ...DEFAULTS },
      savedOpenAiBaseUrl: "",
      apiKeys: {},
      confirmOriginChange: () => true,
      normalizeT3Url,
      isPlaintextRemoteUrl,
      sameOrigin,
      hydrateForm: () => {},
      scanAndAutoConfigure: async () => {},
      setStatus: (el, message, kind = "success") => {
        el.textContent = message;
        el.kind = kind;
      },
      DEFAULTS,
      API_KEYS_KEY,
    });

    await onSaveApiKeys();

    assert.equal(localWrites.length, 1);
    assert.equal(localWrites[0][API_KEYS_KEY]["openai-api"], "sk-live-123");
  });
});

describe("L3 ensureOriginPermission reports denial instead of throwing", () => {
  const load = (permissions) =>
    loadFunctions(OPTIONS, ["ensureOriginPermission"], { chrome: makeOptionsChrome({ permissions }) });

  it("returns true when the permission is already granted", async () => {
    const { ensureOriginPermission } = load({
      contains: async () => true,
      request: async () => {
        throw new Error("must not be called");
      },
    });
    assert.equal(await ensureOriginPermission("https://api.example.test/v1"), true);
  });

  it("returns false when the user denies the request", async () => {
    const { ensureOriginPermission } = load({
      contains: async () => false,
      request: async () => false,
    });
    assert.equal(await ensureOriginPermission("https://api.example.test/v1"), false);
  });

  it("returns false when the request throws", async () => {
    const { ensureOriginPermission } = load({
      contains: async () => false,
      request: async () => {
        throw new Error("User gesture required.");
      },
    });
    assert.equal(await ensureOriginPermission("https://api.example.test/v1"), false);
  });

  it("returns false for a non-http endpoint", async () => {
    const { ensureOriginPermission } = load({ contains: async () => true, request: async () => true });
    assert.equal(await ensureOriginPermission("chrome-extension://abc/x"), false);
  });
});

// ---------------------------------------------------------------------------
// Round-1 provider wiring and bridge-call correctness
// ---------------------------------------------------------------------------

describe("round-1 provider wiring and bridge calls", () => {
  it("options and sidepanel fetchBridgeJson forward method/headers/body and force ok:false on error bodies (C2/S3)", async () => {
    for (const [label, source] of [
      ["options", OPTIONS],
      ["sidepanel", SIDEPANEL],
    ]) {
      const fetchCalls = [];
      const { fetchBridgeJson } = loadFunctions(source, ["fetchBridgeJson"], {
        bridgeHeaders: (targetUrl, extra = {}) => ({ ...extra, Authorization: "Bearer test-token" }),
        fetch: async (url, init) => {
          fetchCalls.push({ url, init });
          return {
            status: 400,
            ok: false,
            json: async () => ({ ok: true, error: "Bad request", extra: 7 }),
          };
        },
        AbortController,
        setTimeout,
        clearTimeout,
      });
      const body = JSON.stringify({ tabId: "tab-abc-1" });
      const result = await fetchBridgeJson("http://127.0.0.1:4773/api/ardia/tabs/activate", 1200, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      assert.equal(fetchCalls.length, 1, label);
      assert.equal(fetchCalls[0].init.method, "POST", label);
      assert.equal(fetchCalls[0].init.body, body, label);
      assert.deepEqual(
        fetchCalls[0].init.headers,
        { "Content-Type": "application/json", Authorization: "Bearer test-token" },
        label,
      );
      assert.equal(result.ok, false, `${label}: error body cannot override ok=false`);
      assert.equal(result.httpStatus, 400, label);
      assert.equal(result.extra, 7, label);
    }
  });

  function makeRefreshScope({ response, fetchCalls, renders, onUpdate }) {
    return {
      ui: {
        refreshArdiaBtn: { disabled: false, textContent: "Refresh Ardia status" },
        ardiaActionStatus: { textContent: "" },
        bridgeUrl: { value: "https://evil.example/bridge" },
      },
      settings: { bridgeUrl: "http://127.0.0.1:4773" },
      savedBridgeUrl: "http://127.0.0.1:4773",
      DEFAULTS,
      bridgeOnline: false,
      ardiaBridgeOld: false,
      currentArdiaStatus: null,
      classifyArdiaStatusResponse,
      fetchBridgeJson: async (url, timeoutMs, options) => {
        fetchCalls.push({ url, timeoutMs, options });
        return response;
      },
      renderArdiaHealth: (...args) => renders.push(args),
      updateProviderEnvironment: async () => {
        onUpdate();
      },
      setStatus: (el, message, kind) => {
        el.textContent = message;
        el.kind = kind;
      },
    };
  }

  it("options onRefreshArdia uses the saved bridge URL and treats 2xx ok with no ardia as old-bridge (C4/S2/Q1)", async () => {
    const fetchCalls = [];
    const renders = [];
    let updates = 0;
    const scope = makeRefreshScope({
      response: { ok: true },
      fetchCalls,
      renders,
      onUpdate: () => {
        updates += 1;
      },
    });
    const { onRefreshArdia } = loadFunctions(OPTIONS, ["getSavedBridgeBaseUrl", "onRefreshArdia"], scope);
    await onRefreshArdia();

    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, "http://127.0.0.1:4773/api/ardia/status?refresh=1");
    assert.deepEqual(renders, [[null, true, { oldBridge: true }]]);
    assert.equal(updates, 1, "refresh must not run a redundant second environment scan");
  });

  it("options onFocusArdiaTab sends a saved-URL POST with JSON body and Content-Type (C2/S2)", async () => {
    const fetchCalls = [];
    const readyStatus = {
      status: "ready",
      tabs: [{ id: "tab-1", title: "Docs", url: "https://docs.example.test/", active: true }],
    };
    const { onFocusArdiaTab } = loadFunctions(OPTIONS, ["getSavedBridgeBaseUrl", "onFocusArdiaTab"], {
      ui: {
        focusArdiaTabBtn: { disabled: false },
        ardiaActionStatus: { textContent: "" },
        bridgeUrl: { value: "https://evil.example/bridge" },
      },
      settings: { bridgeUrl: "http://127.0.0.1:4773" },
      savedBridgeUrl: "http://127.0.0.1:4773",
      DEFAULTS,
      currentArdiaStatus: readyStatus,
      getActiveArdiaTabId,
      fetchBridgeJson: async (url, timeoutMs, options) => {
        fetchCalls.push({ url, timeoutMs, options });
        return { ok: true };
      },
      setStatus: (el, message, kind) => {
        el.textContent = message;
        el.kind = kind;
      },
    });
    await onFocusArdiaTab();

    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, "http://127.0.0.1:4773/api/ardia/tabs/activate");
    assert.equal(fetchCalls[0].timeoutMs, 5000);
    assert.equal(fetchCalls[0].options.method, "POST");
    assert.deepEqual(fetchCalls[0].options.headers, { "Content-Type": "application/json" });
    assert.equal(fetchCalls[0].options.body, '{"tabId":"tab-1"}');
  });

  function buildOutboundPrompt(
    state,
    {
      agents = [
        { id: "opencode", name: "OpenCode", browseSupport: "mcp", browseConfigured: true, directApi: false },
      ],
      isQuickNav = false,
      runtime = {},
    } = {},
  ) {
    const scope = {
      state,
      getAvailableChatAgents: () => agents,
      isQuickNavPrompt: () => isQuickNav,
      formatTag,
      DEFAULTS,
      wrapUntrustedPageSnapshot: (text) => String(text),
      getBoundSessionId: () => "",
      getAgentProfile: () => "",
      resolveEffectiveBrowserControlProvider,
      shouldIncludeOpenCodeMcpHint,
      buildPromptWithProviderInstruction,
      chrome: { runtime },
    };
    const { buildOptimizedPrompt } = loadFunctions(
      SIDEPANEL,
      ["getCurrentEffectiveBrowserProvider", "buildOptimizedPrompt"],
      scope,
    );
    return buildOptimizedPrompt;
  }

  function makeSidebarState({
    provider = "auto",
    insideArdia = true,
    ardiaStatus = { status: "ready" },
    attachTab = false,
    activeTab = null,
    includePageContext = false,
  } = {}) {
    return {
      settings: {
        browserControlProvider: provider,
        conciseMode: false,
        includePageContext,
        tagTemplate: DEFAULTS.tagTemplate,
      },
      insideArdia,
      ardiaStatus,
      attachTab,
      activeTab,
      messages: [],
      userProfile: {},
    };
  }

  it("effective Ardia in Auto injects the static Ardia instruction and suppresses the OpenCode-only hint (C1)", async () => {
    const build = buildOutboundPrompt(makeSidebarState({ insideArdia: true, provider: "auto" }));
    const outbound = await build("Summarize this tab", "opencode", {
      attachTab: false,
      includeProfile: false,
      skipPageSnapshot: true,
    });
    assert.ok(outbound.includes(ARDIA_PROMPT_INSTRUCTION));
    assert.ok(outbound.startsWith(`${ARDIA_PROMPT_INSTRUCTION}\n`));
    assert.ok(outbound.endsWith("Summarize this tab"));
    assert.doesNotMatch(outbound, /Use the "browse" MCP tools/);
    assert.doesNotMatch(outbound, /opencode-browse/);
  });

  it("OpenCode effective (auto outside Ardia or explicit opencode) sends no Ardia instruction and keeps tag/OpenCode behavior (C1)", async () => {
    for (const state of [
      makeSidebarState({
        provider: "auto",
        insideArdia: false,
        ardiaStatus: { status: "ready" },
        attachTab: true,
        activeTab: { url: "https://docs.example.test/a", title: "Docs", tabId: 1 },
      }),
      makeSidebarState({
        provider: "opencode",
        insideArdia: true,
        ardiaStatus: { status: "ready" },
        attachTab: true,
        activeTab: { url: "https://docs.example.test/a", title: "Docs", tabId: 1 },
      }),
      makeSidebarState({
        provider: "ardia",
        insideArdia: false,
        ardiaStatus: { status: "ready" },
        attachTab: true,
        activeTab: { url: "https://docs.example.test/a", title: "Docs", tabId: 1 },
      }),
    ]) {
      const build = buildOutboundPrompt(state);
      const outbound = await build("Summarize this page", "opencode", {
        attachTab: true,
        includeProfile: false,
        skipPageSnapshot: true,
      });
      assert.ok(!outbound.includes(ARDIA_PROMPT_INSTRUCTION));
      assert.ok(!outbound.includes("[Browser Control: Ardia CLI]"));
      assert.ok(outbound.includes('[Active Tab: "Docs" (https://docs.example.test/a)]'));
      assert.match(outbound, /\[Browser: Use the "browse" MCP tools/);
      assert.ok(outbound.endsWith("Summarize this page"));
    }
  });

  it("never injects the Ardia CLI instruction outside Ardia, even with a stored ardia preference and overlapping CLI tabs", async () => {
    for (const ardiaStatus of [
      { status: "ready" },
      {
        status: "ready",
        tabs: [{ id: "tab-1", url: "https://docs.example.test/a", title: "Docs", active: true }],
      },
      { status: "cli-control-off" },
    ]) {
      const state = makeSidebarState({
        provider: "ardia",
        insideArdia: false,
        ardiaStatus,
        attachTab: true,
        activeTab: { url: "https://docs.example.test/a", title: "Docs", tabId: 1 },
      });
      const outbound = await buildOutboundPrompt(state)("Summarize this page", "opencode", {
        attachTab: true,
        includeProfile: false,
        skipPageSnapshot: true,
      });
      assert.ok(!outbound.includes(ARDIA_PROMPT_INSTRUCTION));
      assert.ok(!outbound.includes("[Browser Control: Ardia CLI]"));
      assert.match(outbound, /\[Browser: Use the "browse" MCP tools/);
    }
  });

  it("C3: an unavailable probe with ready CLI status, overlapping tabs, and no marker stays hidden and sends no Ardia prompt", async () => {
    const storageLocal = makeArdiaStorage();
    const probeState = {};
    const inside = await detectInsideArdiaForPage({
      fetchJson: async () => ({ ok: false, error: "Not found", httpStatus: 404 }),
      storageLocal,
      bridgeUrl: "http://127.0.0.1:4773",
      state: probeState,
      cryptoImpl: { getRandomValues: (bytes) => bytes.fill(2) },
      sleepImpl: async () => {},
    });
    assert.equal(inside, false);
    assert.equal(ARDIA_BROWSER_CONFIRMED_KEY in storageLocal.data, false);

    const state = makeSidebarState({
      provider: "ardia",
      insideArdia: inside,
      ardiaStatus: {
        status: "ready",
        installed: true,
        tabs: [
          { id: "tab-1", url: "https://docs.example.test/a", title: "Docs", active: true },
          { id: "tab-2", url: "https://news.example.test/b", title: "Docs 2", active: false },
        ],
      },
      attachTab: true,
      activeTab: { url: "https://docs.example.test/a", title: "Docs", tabId: 1 },
    });
    const outbound = await buildOutboundPrompt(state)("Summarize this page", "opencode", {
      attachTab: true,
      includeProfile: false,
      skipPageSnapshot: true,
    });
    assert.ok(!outbound.includes(ARDIA_PROMPT_INSTRUCTION));
    assert.ok(!outbound.includes("[Browser Control: Ardia CLI]"));
    assert.match(outbound, /\[Browser: Use the "browse" MCP tools/);
  });

  it("C9: direct-API/Ollama/llama.cpp agents never receive the Ardia CLI instruction under effective Ardia", async () => {
    const cases = [
      ["openai-api", { id: "openai-api", name: "OpenAI API", directApi: true, browseSupport: "extension", browseConfigured: true }],
      ["ollama", { id: "ollama", name: "Ollama", directApi: false, browseSupport: "extension", browseConfigured: true }],
      ["llamacpp", { id: "llamacpp", name: "llama.cpp", directApi: false, browseSupport: "extension", browseConfigured: true }],
    ];
    for (const [agentId, agent] of cases) {
      for (const provider of ["auto", "ardia"]) {
        const state = makeSidebarState({
          provider,
          insideArdia: true,
          ardiaStatus: { status: "ready" },
          attachTab: true,
          activeTab: { url: "https://docs.example.test/a", title: "Docs", tabId: 1 },
        });
        const outbound = await buildOutboundPrompt(state, { agents: [agent] })("Summarize this page", agentId, {
          attachTab: true,
          includeProfile: false,
          skipPageSnapshot: true,
        });
        assert.ok(!outbound.includes(ARDIA_PROMPT_INSTRUCTION), `${agentId}/${provider}: no Ardia CLI instruction`);
        assert.ok(!outbound.includes("[Browser Control: Ardia CLI]"), `${agentId}/${provider}: no Ardia block`);
        assert.ok(
          outbound.startsWith('[Active Tab: "Docs" (https://docs.example.test/a)]\n'),
          `${agentId}/${provider}: existing tag header unchanged`,
        );
        assert.ok(outbound.endsWith("Summarize this page"), `${agentId}/${provider}: prompt unchanged`);
      }
    }
  });

  it("C10: the Ardia instruction follows the leading [Active Tab] header for CLI agents", async () => {
    const header = '[Active Tab: "Docs" (https://docs.example.test/a)]\n';
    const state = makeSidebarState({
      insideArdia: true,
      provider: "auto",
      attachTab: true,
      activeTab: { url: "https://docs.example.test/a", title: "Docs", tabId: 1 },
    });
    const outbound = await buildOutboundPrompt(state)("Summarize this page", "opencode", {
      attachTab: true,
      includeProfile: false,
      skipPageSnapshot: true,
    });
    assert.ok(outbound.startsWith(header), "leading tag header must remain first");
    assert.ok(outbound.slice(header.length).startsWith(`${ARDIA_PROMPT_INSTRUCTION}\n`));
    assert.ok(outbound.indexOf(ARDIA_PROMPT_INSTRUCTION) >= header.length);
  });

  it("Q2: quick-nav keeps skipping page-snapshot extraction for MCP-configured agents when Ardia is effective", async () => {
    const activeTab = { url: "https://docs.example.test/a", title: "Docs", tabId: 1 };
    let sends = 0;
    const state = makeSidebarState({
      insideArdia: true,
      provider: "auto",
      attachTab: true,
      activeTab,
      includePageContext: true,
    });
    const sendMessage = async () => {
      sends += 1;
      return { ok: true, formatted: "PAGE" };
    };
    const quickOutbound = await buildOutboundPrompt(state, {
      isQuickNav: true,
      runtime: { sendMessage },
    })("go back", "opencode", { attachTab: true, includeProfile: false, skipPageSnapshot: false });
    assert.equal(sends, 0, "quick-nav must skip eager page snapshot extraction even under effective Ardia");
    assert.ok(quickOutbound.startsWith('[Active Tab: "Docs" (https://docs.example.test/a)]\n'));
    assert.ok(quickOutbound.includes(ARDIA_PROMPT_INSTRUCTION));

    sends = 0;
    const normalOutbound = await buildOutboundPrompt(state, {
      isQuickNav: false,
      runtime: { sendMessage },
    })("Summarize this page", "opencode", { attachTab: true, includeProfile: false, skipPageSnapshot: false });
    assert.equal(sends, 1, "non-quick prompts still extract opted-in page context");
    assert.ok(normalOutbound.includes("PAGE"));
  });
});

// ---------------------------------------------------------------------------
// Ardia UI visibility (outside vs inside Ardia) and Browse chip
// ---------------------------------------------------------------------------

function makeEl(overrides = {}) {
  const classes = new Set();
  const attrs = new Map();
  return {
    hidden: false,
    disabled: false,
    textContent: "",
    value: "",
    dataset: {},
    classList: {
      add: (...names) => names.forEach((name) => classes.add(name)),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      contains: (name) => classes.has(name),
      toggle: (name, force) => {
        if (force === undefined ? !classes.has(name) : force) classes.add(name);
        else classes.delete(name);
      },
    },
    setAttribute(name, value) {
      attrs.set(name, String(value));
    },
    getAttribute(name) {
      return attrs.has(name) ? attrs.get(name) : null;
    },
    removeAttribute(name) {
      attrs.delete(name);
    },
    ...overrides,
  };
}

function makeSidepanelUi() {
  return {
    browsePill: makeEl({ hidden: true }),
    ardiaPill: makeEl({ hidden: true }),
    ardiaPanel: makeEl({ hidden: true }),
    ardiaPanelStatus: makeEl(),
    ardiaEffectiveProvider: makeEl(),
    ardiaDetectedEnv: makeEl(),
    ardiaProviderSelect: makeEl({ value: "auto" }),
    ardiaProviderHint: makeEl(),
    ardiaRefreshBtn: makeEl(),
    ardiaFocusActiveBtn: makeEl(),
    ardiaOldBridge: makeEl({ hidden: true }),
    ardiaOldBridgeMessage: makeEl(),
    ardiaOldBridgeHint: makeEl(),
    ardiaSetup: makeEl({ hidden: true }),
    ardiaSetupMessage: makeEl(),
    ardiaTabsSection: makeEl({ hidden: true }),
    ardiaTabsList: makeEl(),
    ardiaCopySnippetBtn: makeEl(),
    ardiaCopyCommandsBtn: makeEl(),
    ardiaSnippetText: makeEl(),
    ardiaCommandsText: makeEl(),
    ardiaCopyFeedback: makeEl(),
  };
}

function makeArdiaStorage(initial = {}) {
  const data = { ...initial };
  const writes = [];
  const removes = [];
  return {
    data,
    writes,
    removes,
    async get(key) {
      if (key === null || key === undefined) return { ...data };
      if (Array.isArray(key)) {
        const out = {};
        for (const k of key) if (k in data) out[k] = data[k];
        return out;
      }
      if (typeof key === "string") return key in data ? { [key]: data[key] } : {};
      return {};
    },
    async set(patch) {
      writes.push(patch);
      Object.assign(data, patch);
    },
    async remove(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) {
        removes.push(k);
        delete data[k];
      }
    },
  };
}

describe("Ardia UI visibility outside vs inside Ardia", () => {
  const READY_STATUS = {
    status: "ready",
    installed: true,
    tabCount: 1,
    tabs: [{ id: "tab-1", url: "https://docs.example.test/a", title: "Docs", active: true }],
  };
  const CLI_OFF_STATUS = {
    status: "cli-control-off",
    installed: true,
    message: "Ardia CLI control is off.",
    nextStep: ARDIA_SETUP_GUIDANCE_LINE,
  };

  it("hides the Side Panel Ardia pill and panel outside Ardia and resets aria-expanded", () => {
    const ui = makeSidepanelUi();
    ui.ardiaPanel.hidden = false;
    ui.ardiaPill.setAttribute("aria-expanded", "true");
    const state = {
      insideArdia: false,
      ardiaStatus: READY_STATUS,
      ardiaBridgeStale: false,
      bridgeOnline: true,
      effectiveBrowserProvider: "opencode",
    };
    const { renderArdiaPill, renderArdiaPanel } = loadFunctions(
      SIDEPANEL,
      ["renderArdiaPill", "renderArdiaPanel"],
      {
        ui,
        state,
        getArdiaStatusView,
        shouldShowArdiaUi,
        getCurrentEffectiveBrowserProvider: () => "opencode",
        renderArdiaTabRows: () => {},
        getProviderAgentSnippet,
        getProviderSnippetButtonLabel,
        BROWSER_CONTROL_PROVIDER_LABELS,
        BROWSER_CONTROL_AUTO_DESCRIPTION,
        ARDIA_QUICK_COMMANDS_TEXT,
        formatDetectedEnvironment,
        getActiveArdiaTabId,
        normalizeBrowserControlProvider,
      },
    );
    renderArdiaPill();
    assert.equal(ui.ardiaPill.hidden, true);
    assert.equal(ui.ardiaPanel.hidden, true);
    assert.equal(ui.ardiaPill.getAttribute("aria-expanded"), "false");

    ui.ardiaPanel.hidden = false;
    ui.ardiaPill.setAttribute("aria-expanded", "true");
    renderArdiaPanel();
    assert.equal(ui.ardiaPanel.hidden, true);
    assert.equal(ui.ardiaPill.getAttribute("aria-expanded"), "false");
  });

  it("keeps the Side Panel Ardia pill visible inside Ardia across non-ready states", () => {
    const cases = [
      ["cli-control-off", { insideArdia: true, bridgeOnline: true, ardiaStatus: CLI_OFF_STATUS, ardiaBridgeStale: false }, /Ardia off/],
      ["offline", { insideArdia: true, bridgeOnline: false, ardiaStatus: null, ardiaBridgeStale: false }, /Ardia/],
      ["old bridge", { insideArdia: true, bridgeOnline: true, ardiaStatus: null, ardiaBridgeStale: true }, /old bridge/i],
      ["not checked", { insideArdia: true, bridgeOnline: true, ardiaStatus: { installed: true, status: "unreachable", message: "Checking" }, ardiaBridgeStale: false }, /Ardia/],
      ["not installed", { insideArdia: true, bridgeOnline: true, ardiaStatus: { installed: false, status: "not-installed" }, ardiaBridgeStale: false }, /Ardia/i],
      ["error", { insideArdia: true, bridgeOnline: true, ardiaStatus: { installed: true, status: "error", message: "boom" }, ardiaBridgeStale: false }, /Ardia/i],
      ["ready active", { insideArdia: true, bridgeOnline: true, ardiaStatus: READY_STATUS, ardiaBridgeStale: false }, /Ardia active/],
    ];
    for (const [label, statePatch, pattern] of cases) {
      const ui = makeSidepanelUi();
      const state = { effectiveBrowserProvider: "ardia", ...statePatch };
      const { renderArdiaPill } = loadFunctions(SIDEPANEL, ["renderArdiaPill"], {
        ui,
        state,
        getArdiaStatusView,
        shouldShowArdiaUi,
      });
      renderArdiaPill();
      assert.equal(ui.ardiaPill.hidden, false, `${label}: pill must stay visible inside Ardia`);
      assert.match(ui.ardiaPill.textContent, pattern, label);
    }
  });

  it("keeps setup guidance and copy controls available inside Ardia for every non-ready state", () => {
    const cases = [
      ["cli-control-off", { state: { insideArdia: true, bridgeOnline: true, ardiaBridgeStale: false, ardiaStatus: CLI_OFF_STATUS }, expectOldBridge: false }],
      ["old-bridge", { state: { insideArdia: true, bridgeOnline: true, ardiaBridgeStale: true, ardiaStatus: null }, expectOldBridge: true }],
      ["offline", { state: { insideArdia: true, bridgeOnline: false, ardiaBridgeStale: false, ardiaStatus: null }, expectOldBridge: false }],
      ["not-checked", { state: { insideArdia: true, bridgeOnline: true, ardiaBridgeStale: false, ardiaStatus: { installed: true, status: "unreachable", message: "Checking Ardia CLI…" } }, expectOldBridge: false }],
      ["not-installed", { state: { insideArdia: true, bridgeOnline: true, ardiaBridgeStale: false, ardiaStatus: { installed: false, status: "not-installed", message: "Ardia CLI not found." } }, expectOldBridge: false }],
      ["error", { state: { insideArdia: true, bridgeOnline: true, ardiaBridgeStale: false, ardiaStatus: { installed: true, status: "error", message: "boom" } }, expectOldBridge: false }],
    ];
    for (const [label, entry] of cases) {
      const ui = makeSidepanelUi();
      ui.ardiaPanel.hidden = false;
      const state = {
        effectiveBrowserProvider: "opencode",
        ardiaRefreshing: false,
        ardiaActivatingTabId: "",
        ardiaNotice: "",
        settings: { browserControlProvider: "auto" },
        ...entry.state,
      };
      const { renderArdiaPanel } = loadFunctions(SIDEPANEL, [
        "getCurrentEffectiveBrowserProvider",
        "renderArdiaPanel",
      ], {
        ui,
        state,
        resolveEffectiveBrowserControlProvider,
        shouldShowArdiaUi,
        getArdiaStatusView,
        getProviderAgentSnippet,
        getProviderSnippetButtonLabel,
        BROWSER_CONTROL_PROVIDER_LABELS,
        BROWSER_CONTROL_AUTO_DESCRIPTION,
        ARDIA_QUICK_COMMANDS_TEXT,
        ARDIA_OLD_BRIDGE_MESSAGE,
        ARDIA_OLD_BRIDGE_RESTART_HINT,
        formatDetectedEnvironment,
        getActiveArdiaTabId,
        normalizeBrowserControlProvider,
        renderArdiaTabRows: () => {},
      });
      renderArdiaPanel();
      assert.equal(ui.ardiaPanel.hidden, false, `${label}: panel stays open inside Ardia`);
      assert.equal(ui.ardiaSetup.hidden, false, `${label}: setup guidance must show`);
      assert.match(
        ui.ardiaSetupMessage.textContent,
        /Open Ardia|Bridge|Ardia CLI|ardia|boom|Refresh/i,
        `${label}: setup message must explain next step`,
      );
      assert.equal(ui.ardiaOldBridge.hidden, !entry.expectOldBridge, `${label}: old-bridge block only when stale`);
      assert.ok(ui.ardiaCommandsText.textContent.includes("ardia browse here"), `${label}: quick commands copy text present`);
      assert.ok(ui.ardiaSnippetText.textContent.length > 0, `${label}: provider snippet copy text present`);
      assert.equal(ui.ardiaRefreshBtn.hidden, false);
      assert.equal(ui.ardiaCopySnippetBtn.hidden, false);
      assert.equal(ui.ardiaCopyCommandsBtn.hidden, false);
      assert.equal(ui.ardiaTabsSection.hidden, false, `${label}: tabs controls stay visible inside Ardia`);
      assert.match(ui.ardiaTabsList.textContent, /Ardia tabs are available/i, `${label}: honest tabs hint when not ready`);
    }
  });

  it("hides the Browse chip when Ardia CLI is effective and shows it when OpenCode Browse is effective", () => {
    const activeTab = { url: "https://docs.example.test/a", title: "Docs", tabId: 1 };
    const cases = [
      ["ready Ardia auto inside", { insideArdia: true, provider: "auto", ardiaStatus: READY_STATUS, expectHidden: true }],
      ["explicit Ardia inside even off", { insideArdia: true, provider: "ardia", ardiaStatus: CLI_OFF_STATUS, expectHidden: true }],
      ["non-Ardia stored ardia", { insideArdia: false, provider: "ardia", ardiaStatus: READY_STATUS, expectHidden: false }],
      ["non-Ardia auto", { insideArdia: false, provider: "auto", ardiaStatus: READY_STATUS, expectHidden: false }],
      ["inside explicit OpenCode", { insideArdia: true, provider: "opencode", ardiaStatus: READY_STATUS, expectHidden: false }],
      ["inside auto CLI off", { insideArdia: true, provider: "auto", ardiaStatus: CLI_OFF_STATUS, expectHidden: false }],
    ];
    for (const [label, entry] of cases) {
      const ui = makeSidepanelUi();
      ui.browsePill.hidden = entry.expectHidden;
      const state = {
        settings: { browserControlProvider: entry.provider },
        insideArdia: entry.insideArdia,
        ardiaStatus: entry.ardiaStatus,
        bridgeOnline: true,
        activeTab,
        discoveredAgents: [{ id: "opencode", name: "OpenCode", browseSupport: "mcp", browseConfigured: true }],
        browseStatus: {
          installed: true,
          extensionConnected: true,
          tabs: [{ id: 1, url: activeTab.url, lent: true }],
        },
      };
      const { renderBrowsePill } = loadFunctions(SIDEPANEL, [
        "getCurrentEffectiveBrowserProvider",
        "renderBrowsePill",
      ], {
        ui,
        state,
        resolveEffectiveBrowserControlProvider,
        shouldShowBrowseChip,
        getEffectiveActiveAgentId: () => "opencode",
      });
      renderBrowsePill();
      assert.equal(ui.browsePill.hidden, entry.expectHidden, label);
      if (!entry.expectHidden) assert.equal(ui.browsePill.textContent, "Browse", label);
    }
  });

  function loadRefreshEnv({ storageLocal, fetchBridgeJson }) {
    const renderCalls = [];
    let tabsQueries = 0;
    const state = {
      settings: { browserControlProvider: "auto", bridgeUrl: DEFAULTS.bridgeUrl },
      insideArdia: false,
      ardiaProbeNonce: "",
      ardiaProbeWritten: false,
      ardiaProbeResolved: false,
      ardiaProbeCachedResult: null,
      ardiaProbeInFlight: null,
      ardiaDetectionSettled: false,
      ardiaDetectionInFlight: null,
      ardiaStatus: CLI_OFF_STATUS,
      ardiaBridgeStale: false,
      bridgeOnline: true,
      effectiveBrowserProvider: "opencode",
    };
    const scope = {
      ui: { openShortcuts: makeEl({ hidden: false }) },
      state,
      chrome: {
        tabs: {
          query: async () => {
            tabsQueries += 1;
            return [
              { url: "https://docs.example.test/a", title: "Docs", active: true },
              { url: "https://docs.example.test/b", title: "Docs 2", active: false },
            ];
          },
        },
        storage: { local: storageLocal },
      },
      DEFAULTS,
      fetchBridgeJson,
      detectInsideArdiaForPage,
      resolveEffectiveBrowserControlProvider,
      renderArdiaPill: () => renderCalls.push("pill"),
      renderArdiaPanel: () => renderCalls.push("panel"),
      renderBrowsePill: () => renderCalls.push("browse"),
    };
    const { refreshArdiaEnvironment } = loadFunctions(
      SIDEPANEL,
      ["getCurrentEffectiveBrowserProvider", "refreshArdiaEnvironment"],
      scope,
    );
    return {
      state,
      ui: scope.ui,
      refreshArdiaEnvironment,
      renderCalls,
      tabsQueries: () => tabsQueries,
    };
  }

  it("refreshArdiaEnvironment caches the probe, writes/clears the confirmation marker, and re-renders pill/panel/Browse chip", async () => {
    const storageLocal = makeArdiaStorage();
    const fetchCalls = [];
    let probeAnswer = { ok: true, insideArdia: true };
    const fetchBridgeJson = async (url, timeoutMs, options) => {
      fetchCalls.push({ url, timeoutMs, options });
      return probeAnswer;
    };
    const { state, ui, refreshArdiaEnvironment, renderCalls, tabsQueries } = loadRefreshEnv({
      storageLocal,
      fetchBridgeJson,
    });

    await refreshArdiaEnvironment();
    assert.equal(state.insideArdia, true, "bridge probe true detects Ardia even with CLI control off");
    assert.equal(ui.openShortcuts.hidden, true, "inside Ardia the side panel Keyboard shortcuts menu entry is hidden");
    assert.equal(state.effectiveBrowserProvider, "opencode", "auto falls back to OpenCode when CLI is off");
    assert.deepEqual(renderCalls, ["pill", "panel", "browse"]);
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, `${DEFAULTS.bridgeUrl.replace(/\/$/, "")}/api/ardia/browser-context`);
    assert.equal(fetchCalls[0].options.method, "POST");
    const probeKey = Object.keys(storageLocal.writes[0])[0];
    assert.match(probeKey, /^__bpaArdiaProbe_[A-Za-z0-9_-]{32,128}$/);
    assert.equal(state.ardiaProbeNonce, probeKey.slice("__bpaArdiaProbe_".length));
    assert.match(state.ardiaProbeNonce, /^[A-Za-z0-9_-]{32,128}$/);
    assert.equal(typeof storageLocal.data[ARDIA_BROWSER_CONFIRMED_KEY], "number");
    assert.equal(probeKey in storageLocal.data, false, "probe key is removed after resolution");
    assert.equal(tabsQueries(), 0, "production resolution must not query tabs or fall back to tab overlap");

    state.settings.browserControlProvider = "ardia";
    state.ardiaStatus = READY_STATUS;
    renderCalls.length = 0;
    await refreshArdiaEnvironment();
    assert.equal(state.insideArdia, true);
    assert.equal(state.effectiveBrowserProvider, "ardia", "explicit ardia inside Ardia stays effective");
    assert.deepEqual(renderCalls, ["pill", "panel", "browse"]);
    assert.equal(fetchCalls.length, 1, "cached page decision must not re-probe on refresh");
    assert.equal(
      storageLocal.writes.length,
      2,
      "first probe key + confirmation marker write; cached refresh adds no writes",
    );

    probeAnswer = { ok: true, insideArdia: false };
    state.settings.browserControlProvider = "ardia";
    state.ardiaStatus = READY_STATUS;
    renderCalls.length = 0;
    await refreshArdiaEnvironment({ force: true });
    assert.equal(state.insideArdia, false, "bridge insideArdia:false wins over overlapping CLI tabs");
    assert.equal(ui.openShortcuts.hidden, false, "leaving Ardia shows the side panel Keyboard shortcuts menu entry again");
    assert.equal(state.effectiveBrowserProvider, "opencode", "stored ardia is coerced outside Ardia");
    assert.deepEqual(renderCalls, ["pill", "panel", "browse"]);
    assert.equal(fetchCalls.length, 3, "explicit false is retried once before being trusted");
    assert.equal(
      ARDIA_BROWSER_CONFIRMED_KEY in storageLocal.data,
      false,
      "explicit false clears the persisted confirmation marker",
    );
    assert.equal(tabsQueries(), 0);
  });

  it("refreshArdiaEnvironment hides on an unavailable probe without a marker (even with ready CLI tabs) and stays visible with a marker", async () => {
    const overlapTabs = [
      { url: "https://docs.example.test/a", title: "Docs", active: true },
      { url: "https://news.example.test/b", title: "Docs 2", active: false },
    ];
    let tabsQueries = 0;
    const fetchCalls = [];
    const fetchBridgeJson = async (url) => {
      fetchCalls.push(url);
      return { ok: false, error: "Not found", httpStatus: 404 };
    };
    const storageLocal = makeArdiaStorage();
    const state = {
      settings: { browserControlProvider: "ardia", bridgeUrl: DEFAULTS.bridgeUrl },
      insideArdia: false,
      ardiaProbeNonce: "",
      ardiaProbeWritten: false,
      ardiaProbeResolved: false,
      ardiaProbeCachedResult: null,
      ardiaProbeInFlight: null,
      ardiaDetectionSettled: false,
      ardiaDetectionInFlight: null,
      ardiaStatus: READY_STATUS,
      ardiaBridgeStale: false,
      bridgeOnline: true,
      effectiveBrowserProvider: "opencode",
    };
    const scope = {
      ui: { openShortcuts: makeEl({ hidden: false }) },
      state,
      chrome: {
        tabs: {
          query: async () => {
            tabsQueries += 1;
            return overlapTabs;
          },
        },
        storage: { local: storageLocal },
      },
      DEFAULTS,
      fetchBridgeJson,
      detectInsideArdiaForPage,
      resolveEffectiveBrowserControlProvider,
      renderArdiaPill: () => {},
      renderArdiaPanel: () => {},
      renderBrowsePill: () => {},
    };
    const { refreshArdiaEnvironment } = loadFunctions(
      SIDEPANEL,
      ["getCurrentEffectiveBrowserProvider", "refreshArdiaEnvironment"],
      scope,
    );

    // Old bridge / unavailable endpoint + no marker + ready CLI + overlapping tabs: hidden.
    await refreshArdiaEnvironment();
    assert.equal(state.insideArdia, false, "probe unavailable without a marker must stay hidden");
    assert.equal(scope.ui.openShortcuts.hidden, false, "outside Ardia the Keyboard shortcuts menu entry stays visible");
    assert.equal(state.effectiveBrowserProvider, "opencode");
    assert.equal(fetchCalls.length, 1);
    assert.equal(tabsQueries, 0, "ready CLI status and overlapping tabs must not be consulted");
    assert.equal(ARDIA_BROWSER_CONFIRMED_KEY in storageLocal.data, false);

    // Same unavailable probe + persisted marker: visible.
    const markerStorage = makeArdiaStorage({ [ARDIA_BROWSER_CONFIRMED_KEY]: 777 });
    const markerState = {
      ...state,
      settings: { ...state.settings },
      ardiaProbeNonce: "",
      ardiaProbeWritten: false,
      ardiaProbeResolved: false,
      ardiaProbeCachedResult: null,
      ardiaProbeInFlight: null,
      ardiaDetectionSettled: false,
      ardiaDetectionInFlight: null,
      ardiaStatus: null,
      ardiaBridgeStale: true,
      bridgeOnline: true,
      insideArdia: false,
      effectiveBrowserProvider: "opencode",
    };
    const markerScope = {
      ...scope,
      state: markerState,
      chrome: { tabs: { query: async () => overlapTabs }, storage: { local: markerStorage } },
    };
    const markerEnv = loadFunctions(
      SIDEPANEL,
      ["getCurrentEffectiveBrowserProvider", "refreshArdiaEnvironment"],
      markerScope,
    );
    await markerEnv.refreshArdiaEnvironment();
    assert.equal(markerState.insideArdia, true, "persisted marker keeps Ardia UI visible when bridge is old/offline");
    assert.equal(scope.ui.openShortcuts.hidden, true, "inside Ardia with an offline bridge the Keyboard shortcuts menu entry is hidden");
    assert.equal(
      markerStorage.data[ARDIA_BROWSER_CONFIRMED_KEY],
      777,
      "unavailable probe must not clear the confirmation marker",
    );
    assert.equal(
      markerStorage.removes.includes(getArdiaProbeStorageKey(markerState.ardiaProbeNonce)),
      true,
      "marker-resolved probe key is cleaned up",
    );
    assert.equal(tabsQueries, 0);
  });

  it("Options hides #ardia-provider outside Ardia and keeps it visible with setup inside Ardia using real probe outcomes", async () => {
    const makeOptionsUi = () => ({
      ardiaProvider: makeEl({ hidden: true }),
      shortcutsSection: makeEl({ hidden: false }),
      browserControlProvider: makeEl({ value: "auto" }),
      browserControlProviderDetail: makeEl(),
      ardiaSnippetText: makeEl(),
      copyArdiaSnippetBtn: makeEl(),
      ardiaCopySnippetInline: makeEl(),
      chkArdiaCliBadge: makeEl(),
      chkArdiaCliDetail: makeEl(),
      chkArdiaCtlBadge: makeEl(),
      chkArdiaCtlDetail: makeEl(),
      focusArdiaTabBtn: makeEl(),
      ardiaGuide: makeEl({ open: false }),
      ardiaSetupBox: makeEl({ hidden: true }),
      ardiaSetupLine: makeEl(),
      ardiaActionStatus: makeEl(),
    });

    const loadOptionsEnv = ({
      provider,
      status,
      storageInitial = {},
      fetchOutcome,
    }) => {
      const ui = makeOptionsUi();
      const storageLocal = makeArdiaStorage(storageInitial);
      const tabs = [
        { url: "https://docs.example.test/a", title: "Docs", active: true },
        { url: "https://news.example.test/b", title: "Docs 2", active: false },
      ];
      let tabsQueries = 0;
      const scope = {
        ui,
        settings: { browserControlProvider: provider },
        insideArdia: false,
        currentArdiaStatus: status,
        ardiaProbeState: {
          ardiaProbeNonce: "",
          ardiaProbeWritten: false,
          ardiaProbeResolved: false,
          ardiaProbeCachedResult: null,
          ardiaProbeInFlight: null,
          ardiaDetectionSettled: false,
          ardiaDetectionInFlight: null,
          insideArdia: false,
        },
        bridgeOnline: false,
        ardiaBridgeOld: false,
        chrome: {
          tabs: {
            query: async () => {
              tabsQueries += 1;
              return tabs;
            },
          },
          storage: { local: storageLocal },
        },
        DEFAULTS,
        normalizeBrowserControlProvider,
        getProviderAgentSnippet,
        getProviderSnippetButtonLabel,
        BROWSER_CONTROL_PROVIDER_LABELS,
        BROWSER_CONTROL_AUTO_DESCRIPTION,
        formatDetectedEnvironment,
        resolveEffectiveBrowserControlProvider,
        detectInsideArdiaForPage,
        shouldShowArdiaUi,
        getSavedBridgeBaseUrl: () => DEFAULTS.bridgeUrl.replace(/\/$/, ""),
        fetchBridgeJson: async () => {
          if (typeof fetchOutcome === "function") return fetchOutcome();
          return fetchOutcome;
        },
        setTile: (badge, detail, tone, text, hint) => {
          if (badge) badge.textContent = text;
          if (detail) detail.textContent = hint;
        },
        setStatus: (el, message) => {
          if (el) el.textContent = message;
        },
        getArdiaStatusView,
        getActiveArdiaTabId,
        ARDIA_OLD_BRIDGE_MESSAGE,
        ARDIA_OLD_BRIDGE_RESTART_HINT,
        ARDIA_SETUP_GUIDANCE_LINE,
      };
      const functions = loadFunctions(
        OPTIONS,
        [
          "getEffectiveProviderForUi",
          "renderProviderControls",
          "updateProviderEnvironment",
          "renderArdiaHealth",
        ],
        scope,
      );
      return {
        ui,
        storageLocal,
        ...functions,
        tabsQueries: () => tabsQueries,
      };
    };

    // C3: real old-bridge outcome (404 -> probe null), no marker, ready CLI status,
    // overlapping tabs, stored ardia preference -> hidden, effective OpenCode.
    const outsideReady = loadOptionsEnv({
      provider: "ardia",
      status: READY_STATUS,
      fetchOutcome: { ok: false, error: "Not found", httpStatus: 404 },
    });
    await outsideReady.updateProviderEnvironment();
    assert.equal(outsideReady.ui.ardiaProvider.hidden, true, "outside Ardia the provider block is hidden");
    assert.equal(outsideReady.ui.shortcutsSection.hidden, false, "outside Ardia the shortcuts section is shown");
    assert.match(outsideReady.ui.browserControlProviderDetail.textContent, /Effective provider: OpenCode Browse/);
    assert.equal(outsideReady.ui.ardiaSnippetText.textContent, OPENCODE_BROWSE_AGENT_SNIPPET);
    assert.equal(outsideReady.tabsQueries(), 0, "ready CLI status and overlapping tabs must not be used");
    assert.equal(
      ARDIA_BROWSER_CONFIRMED_KEY in outsideReady.storageLocal.data,
      false,
      "unavailable probe must not create a marker",
    );

    // Probe true writes the marker and keeps setup/copy controls visible with CLI control off.
    const insideCliOff = loadOptionsEnv({
      provider: "ardia",
      status: CLI_OFF_STATUS,
      fetchOutcome: { ok: true, insideArdia: true },
    });
    await insideCliOff.updateProviderEnvironment();
    assert.equal(insideCliOff.ui.ardiaProvider.hidden, false, "inside Ardia the provider block stays visible");
    assert.equal(insideCliOff.ui.shortcutsSection.hidden, true, "inside Ardia the shortcuts section is hidden");
    assert.match(insideCliOff.ui.browserControlProviderDetail.textContent, /Inside Ardia browser/);
    assert.match(insideCliOff.ui.browserControlProviderDetail.textContent, /Effective provider: Ardia CLI/);
    assert.equal(insideCliOff.ui.ardiaSnippetText.textContent, ARDIA_AGENT_SNIPPET);
    assert.equal(typeof insideCliOff.storageLocal.data[ARDIA_BROWSER_CONFIRMED_KEY], "number");
    insideCliOff.renderArdiaHealth(CLI_OFF_STATUS, true, { oldBridge: false });
    assert.equal(insideCliOff.ui.ardiaProvider.hidden, false);
    assert.equal(insideCliOff.ui.ardiaSetupBox.hidden, false, "setup guidance shows with CLI control off");
    assert.match(insideCliOff.ui.ardiaSetupLine.textContent, /Ardia CLI control is off/);
    assert.match(insideCliOff.ui.ardiaSetupLine.textContent, /Open Ardia → Settings/);
    assert.equal(insideCliOff.ui.focusArdiaTabBtn.disabled, true, "focus disabled until ready");

    // C3: real old-bridge result with marker -> visible, setup guidance visible.
    const oldBridgeInside = loadOptionsEnv({
      provider: "auto",
      status: null,
      storageInitial: { [ARDIA_BROWSER_CONFIRMED_KEY]: 777 },
      fetchOutcome: { ok: false, error: "Not found", httpStatus: 404 },
    });
    await oldBridgeInside.updateProviderEnvironment();
    oldBridgeInside.renderArdiaHealth(null, true, { oldBridge: true });
    assert.equal(oldBridgeInside.ui.ardiaProvider.hidden, false, "old bridge stays visible inside confirmed Ardia");
    assert.equal(oldBridgeInside.ui.ardiaSetupBox.hidden, false);
    assert.equal(oldBridgeInside.storageLocal.data[ARDIA_BROWSER_CONFIRMED_KEY], 777);

    // C3: real offline result (rejected fetch -> probe null) with marker -> visible.
    const offlineInside = loadOptionsEnv({
      provider: "auto",
      status: null,
      storageInitial: { [ARDIA_BROWSER_CONFIRMED_KEY]: 777 },
      fetchOutcome: async () => {
        throw new Error("network down");
      },
    });
    await offlineInside.updateProviderEnvironment();
    offlineInside.renderArdiaHealth(null, false);
    assert.equal(offlineInside.ui.ardiaProvider.hidden, false, "offline bridge stays visible inside confirmed Ardia");
    assert.equal(offlineInside.ui.ardiaSetupBox.hidden, false);

    // Old bridge + no marker -> hidden even with ready CLI status/tabs.
    const oldBridgeOutside = loadOptionsEnv({
      provider: "auto",
      status: READY_STATUS,
      fetchOutcome: { ok: false, error: "Not found", httpStatus: 404 },
    });
    await oldBridgeOutside.updateProviderEnvironment();
    oldBridgeOutside.renderArdiaHealth(null, true, { oldBridge: true });
    assert.equal(oldBridgeOutside.ui.ardiaProvider.hidden, true, "old bridge without marker stays hidden");

    // Explicit false clears a persisted marker and hides.
    const explicitFalse = loadOptionsEnv({
      provider: "ardia",
      status: READY_STATUS,
      storageInitial: { [ARDIA_BROWSER_CONFIRMED_KEY]: 777 },
      fetchOutcome: { ok: true, insideArdia: false },
    });
    explicitFalse.ui.shortcutsSection.hidden = true; // start hidden as it is inside Ardia
    await explicitFalse.updateProviderEnvironment({ force: true });
    assert.equal(explicitFalse.ui.ardiaProvider.hidden, true, "explicit false hides/clears a marker");
    assert.equal(explicitFalse.ui.shortcutsSection.hidden, false, "leaving Ardia shows the shortcuts section again");
    assert.equal(
      ARDIA_BROWSER_CONFIRMED_KEY in explicitFalse.storageLocal.data,
      false,
      "explicit false clears the persisted marker",
    );
  });
});
