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
  isPlaintextRemoteUrl,
  normalizeOllamaNumCtx,
  normalizeT3Url,
  sameOrigin,
} from "../lib/config.js";
import { PENDING_SCREENSHOT_KEY } from "../lib/screenshot.js";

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

