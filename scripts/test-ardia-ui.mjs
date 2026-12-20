/**
 * Native Ardia provider shared-helper and extension-control tests.
 *
 * Pure helpers + static extension HTML/JS assertions only: no live Ardia,
 * no DOM runtime, no host state.
 *
 * Usage: node --test scripts/test-ardia-ui.mjs
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { DEFAULTS } from "../lib/config.js";
import {
  ARDIA_AGENT_SNIPPET,
  ARDIA_BROWSER_CONFIRMED_KEY,
  ARDIA_BROWSER_CONTEXT_PATH,
  ARDIA_CLI_CONTROL_TOGGLE,
  ARDIA_ENV_NOT_READY,
  ARDIA_OLD_BRIDGE_MESSAGE,
  ARDIA_OLD_BRIDGE_RESTART_HINT,
  ARDIA_PROBE_FALSE_RETRY_MS,
  ARDIA_PROBE_KEY_PREFIX,
  ARDIA_PROMPT_INSTRUCTION,
  ARDIA_QUICK_COMMANDS,
  ARDIA_QUICK_COMMANDS_TEXT,
  ARDIA_TAB_ID_CLIENT_RE,
  BROWSER_CONTROL_AUTO_DESCRIPTION,
  BROWSER_CONTROL_PROVIDER_LABELS,
  OPENCODE_BROWSE_AGENT_SNIPPET,
  agentSupportsArdiaCliPrompt,
  applyProviderPromptInstruction,
  buildPromptWithProviderInstruction,
  classifyArdiaStatusResponse,
  cleanupArdiaProbeStorageKeys,
  clearArdiaBrowserConfirmation,
  copyTextWithFallback,
  detectInsideArdia,
  detectInsideArdiaForPage,
  formatDetectedEnvironment,
  generateArdiaProbeNonce,
  getActiveArdiaTab,
  getActiveArdiaTabId,
  getArdiaProbeStorageKey,
  getArdiaStatusView,
  getProviderAgentSnippet,
  getProviderPromptInstruction,
  getProviderSnippetButtonLabel,
  getProviderSnippetName,
  isValidArdiaProbeNonce,
  matchActiveArdiaTab,
  normalizeBrowserControlProvider,
  probeInsideArdiaViaBridge,
  readArdiaBrowserConfirmation,
  resolveEffectiveBrowserControlProvider,
  resolveInsideArdiaDetection,
  shouldIncludeOpenCodeMcpHint,
  shouldShowArdiaUi,
  shouldShowBrowseChip,
  writeArdiaBrowserConfirmation,
} from "../lib/ardia.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readRepo = (relative) => readFileSync(path.join(REPO_ROOT, relative), "utf8");

const READY_STATUS = {
  status: "ready",
  installed: true,
  tabCount: 2,
  tabs: [
    { id: "tab-1", url: "https://docs.example.test/a", title: "Alpha", active: true },
    { id: "tab-2", url: "https://news.example.test/b", title: "Beta", active: false },
  ],
};

describe("browser control provider preference", () => {
  it("defaults to auto in shared config", () => {
    assert.equal(DEFAULTS.browserControlProvider, "auto");
  });

  it("normalizes unknown/missing values to auto", () => {
    assert.equal(normalizeBrowserControlProvider("auto"), "auto");
    assert.equal(normalizeBrowserControlProvider("ardia"), "ardia");
    assert.equal(normalizeBrowserControlProvider("opencode"), "opencode");
    assert.equal(normalizeBrowserControlProvider(" ARDIA "), "ardia");
    assert.equal(normalizeBrowserControlProvider("mcp"), "auto");
    assert.equal(normalizeBrowserControlProvider(""), "auto");
    assert.equal(normalizeBrowserControlProvider(undefined), "auto");
    assert.equal(normalizeBrowserControlProvider(null), "auto");
  });
});

describe("effective browser control provider", () => {
  const ready = { status: "ready" };
  const notReady = { status: "cli-control-off" };

  it("auto chooses Ardia only inside Ardia and when ready, otherwise OpenCode Browse", () => {
    assert.equal(
      resolveEffectiveBrowserControlProvider({ preference: "auto", insideArdia: true, ardiaStatus: ready }),
      "ardia",
    );
    assert.equal(
      resolveEffectiveBrowserControlProvider({ preference: "auto", insideArdia: false, ardiaStatus: ready }),
      "opencode",
    );
    assert.equal(
      resolveEffectiveBrowserControlProvider({ preference: "auto", insideArdia: true, ardiaStatus: notReady }),
      "opencode",
    );
    assert.equal(
      resolveEffectiveBrowserControlProvider({ preference: "auto", insideArdia: true, ardiaStatus: null }),
      "opencode",
    );
    assert.equal(
      resolveEffectiveBrowserControlProvider({ preference: "unknown", insideArdia: true, ardiaStatus: ready }),
      "ardia",
    );
  });

  it("honours explicit Ardia inside Ardia even when not ready, coerces stored Ardia outside Ardia, and keeps explicit OpenCode", () => {
    assert.equal(
      resolveEffectiveBrowserControlProvider({ preference: "ardia", insideArdia: true, ardiaStatus: notReady }),
      "ardia",
    );
    assert.equal(
      resolveEffectiveBrowserControlProvider({ preference: "ardia", insideArdia: true, ardiaStatus: null }),
      "ardia",
    );
    assert.equal(
      resolveEffectiveBrowserControlProvider({ preference: "ardia", insideArdia: false, ardiaStatus: notReady }),
      "opencode",
    );
    assert.equal(
      resolveEffectiveBrowserControlProvider({ preference: "ardia", insideArdia: false, ardiaStatus: ready }),
      "opencode",
      "a stored ardia preference must never be effective outside Ardia",
    );
    assert.equal(
      resolveEffectiveBrowserControlProvider({ preference: "ardia", ardiaStatus: ready }),
      "opencode",
      "insideArdia defaults to false at the helper boundary",
    );
    assert.equal(
      resolveEffectiveBrowserControlProvider({ preference: "opencode", insideArdia: true, ardiaStatus: ready }),
      "opencode",
    );
  });

  it("exposes pure UI predicates for Ardia visibility and the Browse chip", () => {
    assert.equal(shouldShowArdiaUi(true), true);
    assert.equal(shouldShowArdiaUi(false), false);
    assert.equal(shouldShowArdiaUi(null), false);
    assert.equal(shouldShowArdiaUi("true"), false);
    assert.equal(shouldShowBrowseChip("ardia"), false);
    assert.equal(shouldShowBrowseChip("opencode"), true);
    assert.equal(shouldShowBrowseChip(""), true);
  });
});

describe("Ardia browser probe helpers", () => {
  function makeStorageLocal(initial = {}) {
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

  it("generates a 48-char hex probe nonce and validates the probe pattern", () => {
    const nonce = generateArdiaProbeNonce({
      cryptoImpl: {
        getRandomValues(bytes) {
          for (let i = 0; i < bytes.length; i += 1) bytes[i] = i;
        },
      },
    });
    assert.equal(nonce.length, 48);
    assert.equal(nonce, "000102030405060708090a0b0c0d0e0f1011121314151617");
    assert.equal(isValidArdiaProbeNonce(nonce), true);
    assert.equal(isValidArdiaProbeNonce("_".repeat(32)), true);
    assert.equal(isValidArdiaProbeNonce("-".repeat(128)), true);
    assert.equal(isValidArdiaProbeNonce("short"), false);
    assert.equal(isValidArdiaProbeNonce("a".repeat(31)), false);
    assert.equal(isValidArdiaProbeNonce("a".repeat(129)), false);
    assert.equal(isValidArdiaProbeNonce("not valid!".padEnd(48, "a")), false);
    assert.equal(isValidArdiaProbeNonce(null), false);
    assert.equal(isValidArdiaProbeNonce(42), false);
    assert.equal(getArdiaProbeStorageKey(nonce), `${ARDIA_PROBE_KEY_PREFIX}${nonce}`);
    assert.equal(ARDIA_PROBE_KEY_PREFIX, "__bpaArdiaProbe_");
    assert.equal(ARDIA_BROWSER_CONFIRMED_KEY, "__bpaArdiaBrowserConfirmed");
  });

  it("writes the nonce key once, removes it after resolution, and caches the page answer", async () => {
    const state = {};
    const storageLocal = makeStorageLocal();
    const calls = [];
    const fetchJson = async (url, timeoutMs, options) => {
      calls.push({ url, timeoutMs, options });
      return { ok: true, insideArdia: true };
    };
    const fixedCrypto = {
      getRandomValues(bytes) {
        bytes.fill(7);
      },
    };
    assert.equal(
      await probeInsideArdiaViaBridge({
        fetchJson,
        storageLocal,
        bridgeUrl: "http://127.0.0.1:4773/",
        state,
        cryptoImpl: fixedCrypto,
      }),
      true,
    );
    const nonce = state.ardiaProbeNonce;
    const probeKey = getArdiaProbeStorageKey(nonce);
    assert.equal(isValidArdiaProbeNonce(nonce), true);
    assert.equal(nonce, "07".repeat(24));
    assert.equal(storageLocal.writes.length, 1);
    assert.deepEqual(Object.keys(storageLocal.writes[0]), [probeKey]);
    assert.equal(typeof storageLocal.writes[0][probeKey], "number");
    assert.deepEqual(storageLocal.removes, [probeKey]);
    assert.equal(probeKey in storageLocal.data, false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, `http://127.0.0.1:4773${ARDIA_BROWSER_CONTEXT_PATH}`);
    assert.equal(calls[0].options.method, "POST");
    assert.deepEqual(calls[0].options.headers, { "Content-Type": "application/json" });
    assert.deepEqual(JSON.parse(calls[0].options.body), { nonce });
    assert.equal(state.ardiaProbeResolved, true);
    assert.equal(state.ardiaProbeCachedResult, true);

    assert.equal(
      await probeInsideArdiaViaBridge({
        fetchJson,
        storageLocal,
        bridgeUrl: "http://127.0.0.1:4773",
        state,
        cryptoImpl: fixedCrypto,
      }),
      true,
    );
    assert.equal(calls.length, 1, "cached page result must not re-probe");
    assert.equal(storageLocal.writes.length, 1, "cached page result must not re-write the probe key");
    assert.equal(state.ardiaProbeNonce, nonce, "same page load must keep one nonce");

    await probeInsideArdiaViaBridge({
      fetchJson,
      storageLocal,
      bridgeUrl: "http://127.0.0.1:4773",
      state,
      cryptoImpl: fixedCrypto,
      force: true,
    });
    assert.equal(calls.length, 2, "force re-probes");
    assert.equal(JSON.parse(calls[1].options.body).nonce, nonce, "force keeps the same page nonce");
  });

  it("writes the nonce key only once while the probe stays unavailable", async () => {
    const state = {};
    const storageLocal = makeStorageLocal();
    const calls = [];
    const fetchJson = async () => {
      calls.push(1);
      return null;
    };
    const fixedCrypto = { getRandomValues: (bytes) => bytes.fill(3) };
    const probe = () =>
      probeInsideArdiaViaBridge({
        fetchJson,
        storageLocal,
        bridgeUrl: "http://127.0.0.1:4773",
        state,
        cryptoImpl: fixedCrypto,
      });
    assert.equal(await probe(), null);
    assert.equal(await probe(), null);
    assert.equal(calls.length, 2, "unavailable probe retries on later refreshes");
    assert.equal(storageLocal.writes.length, 1, "the page nonce key is written once, not per poll");
    assert.equal(storageLocal.removes.length, 0, "unresolved probe key stays for the next attempt");
    assert.equal(state.ardiaProbeWritten, true);
    assert.equal(state.ardiaProbeResolved, false);
  });

  it("retries an explicit false once after a short delay before trusting it", async () => {
    const fixedCrypto = { getRandomValues: (bytes) => bytes.fill(4) };
    const run = async (responses) => {
      const state = {};
      const storageLocal = makeStorageLocal();
      const sleeps = [];
      let index = 0;
      const fetchJson = async () => {
        const res = responses[Math.min(index, responses.length - 1)];
        index += 1;
        return res;
      };
      const result = await probeInsideArdiaViaBridge({
        fetchJson,
        storageLocal,
        bridgeUrl: "http://127.0.0.1:4773",
        state,
        cryptoImpl: fixedCrypto,
        sleepImpl: async (ms) => sleeps.push(ms),
      });
      return { result, sleeps, calls: index, state, storageLocal };
    };

    const falseFalse = await run([
      { ok: true, insideArdia: false },
      { ok: true, insideArdia: false },
    ]);
    assert.equal(falseFalse.result, false);
    assert.equal(falseFalse.calls, 2);
    assert.deepEqual(falseFalse.sleeps, [ARDIA_PROBE_FALSE_RETRY_MS]);
    assert.equal(falseFalse.state.ardiaProbeResolved, true);
    assert.equal(falseFalse.storageLocal.removes.length, 1);

    const falseTrue = await run([
      { ok: true, insideArdia: false },
      { ok: true, insideArdia: true },
    ]);
    assert.equal(falseTrue.result, true, "storage flush timing retry can still prove Ardia");
    assert.equal(falseTrue.calls, 2);
    assert.equal(falseTrue.storageLocal.removes.length, 1);

    const falseUnavailable = await run([
      { ok: true, insideArdia: false },
      null,
    ]);
    assert.equal(
      falseUnavailable.result,
      null,
      "an unavailable retry must not let the first false be trusted",
    );
    assert.equal(falseUnavailable.calls, 2);
    assert.equal(falseUnavailable.state.ardiaProbeResolved, false);
    assert.equal(falseUnavailable.storageLocal.removes.length, 0);
    assert.equal(falseUnavailable.storageLocal.writes.length, 1);

    const nullOnly = await run([null]);
    assert.equal(nullOnly.result, null);
    assert.equal(nullOnly.calls, 1, "unavailable responses are not retried as an explicit false");
  });

  it("rewrites the probe key before the explicit-false retry if it was removed mid-probe", async () => {
    const state = {};
    const storageLocal = makeStorageLocal();
    const fixedCrypto = { getRandomValues: (bytes) => bytes.fill(8) };
    let calls = 0;
    let keyPresentOnRetry = false;
    let probeKey = "";
    const fetchJson = async (_url, _timeout, options) => {
      calls += 1;
      const { nonce } = JSON.parse(options.body);
      probeKey = getArdiaProbeStorageKey(nonce);
      if (calls === 1) {
        assert.equal(probeKey in storageLocal.data, true);
        // Simulate another page's cleanup deleting this page's key between POSTs.
        delete storageLocal.data[probeKey];
        return { ok: true, insideArdia: false };
      }
      keyPresentOnRetry = probeKey in storageLocal.data;
      return { ok: true, insideArdia: true };
    };
    assert.equal(
      await probeInsideArdiaViaBridge({
        fetchJson,
        storageLocal,
        bridgeUrl: "http://127.0.0.1:4773",
        state,
        cryptoImpl: fixedCrypto,
        sleepImpl: async () => {},
      }),
      true,
    );
    assert.equal(calls, 2);
    assert.equal(keyPresentOnRetry, true, "retry must see a rewritten probe key");
    assert.equal(storageLocal.writes.length, 2, "missing key is rewritten before the retry POST");
    assert.equal(state.ardiaProbeResolved, true);
  });

  it("single-flights concurrent probes for the same page state", async () => {
    const state = {};
    const storageLocal = makeStorageLocal();
    let resolveFetch = null;
    let calls = 0;
    const fetchJson = () => {
      calls += 1;
      return new Promise((resolve) => {
        resolveFetch = resolve;
      });
    };
    const fixedCrypto = { getRandomValues: (bytes) => bytes.fill(5) };
    const first = probeInsideArdiaViaBridge({
      fetchJson,
      storageLocal,
      bridgeUrl: "http://127.0.0.1:4773",
      state,
      cryptoImpl: fixedCrypto,
    });
    const second = probeInsideArdiaViaBridge({
      fetchJson,
      storageLocal,
      bridgeUrl: "http://127.0.0.1:4773",
      state,
      cryptoImpl: fixedCrypto,
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 1);
    assert.equal(storageLocal.writes.length, 1);
    resolveFetch({ ok: true, insideArdia: true });
    assert.deepEqual(await Promise.all([first, second]), [true, true]);
  });

  it("force waits for an in-flight probe and then runs a fresh forced probe", async () => {
    const state = {};
    const storageLocal = makeStorageLocal();
    const fixedCrypto = { getRandomValues: (bytes) => bytes.fill(6) };
    const resolvers = [];
    let calls = 0;
    const fetchJson = () => {
      calls += 1;
      return new Promise((resolve) => {
        resolvers.push(resolve);
      });
    };
    const options = {
      fetchJson,
      storageLocal,
      bridgeUrl: "http://127.0.0.1:4773",
      state,
      cryptoImpl: fixedCrypto,
    };
    const first = probeInsideArdiaViaBridge(options);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 1);
    const forced = probeInsideArdiaViaBridge({ ...options, force: true });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 1, "forced probe must wait for the in-flight probe first");
    resolvers[0](null);
    assert.equal(await first, null);
    for (let i = 0; i < 5 && resolvers.length < 2; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(calls, 2, "forced probe starts a fresh fetch after the in-flight one");
    resolvers[1]({ ok: true, insideArdia: true });
    assert.equal(await forced, true);
  });

  it("returns null when the endpoint is unavailable or the nonce key cannot be written", async () => {
    const responses = [
      null,
      undefined,
      { ok: false, error: "Not found", httpStatus: 404 },
      { ok: false, unauthorized: true, httpStatus: 401 },
      { ok: false, forbidden: true, httpStatus: 403 },
      { ok: true },
      { ok: true, insideArdia: "true" },
      { insideArdia: true },
    ];
    const fixedCrypto = { getRandomValues: (bytes) => bytes.fill(3) };
    for (const response of responses) {
      const state = {};
      const storageLocal = makeStorageLocal();
      assert.equal(
        await probeInsideArdiaViaBridge({
          fetchJson: async () => response,
          storageLocal,
          bridgeUrl: "http://127.0.0.1:4773",
          state,
          cryptoImpl: fixedCrypto,
          sleepImpl: async () => {},
        }),
        null,
        JSON.stringify(response),
      );
      assert.equal(state.ardiaProbeResolved, false);
    }
    assert.equal(
      await probeInsideArdiaViaBridge({
        fetchJson: async () => ({ ok: true, insideArdia: true }),
        storageLocal: {
          set: async () => {
            throw new Error("quota");
          },
        },
        bridgeUrl: "http://127.0.0.1:4773",
        state: {},
        cryptoImpl: fixedCrypto,
      }),
      null,
    );
    assert.equal(
      await probeInsideArdiaViaBridge({
        fetchJson: async () => {
          throw new Error("offline");
        },
        storageLocal: makeStorageLocal(),
        bridgeUrl: "http://127.0.0.1:4773",
        state: {},
        cryptoImpl: fixedCrypto,
      }),
      null,
    );
  });

  it("resolves only probe true/false or the persisted confirmation marker (no tab-overlap fallback)", () => {
    const overlapping = [{ url: "https://docs.example.test/a", title: "Alpha", active: true }];
    assert.equal(resolveInsideArdiaDetection({ probeResult: true }), true);
    assert.equal(resolveInsideArdiaDetection({ probeResult: true, confirmedProof: false }), true);
    assert.equal(resolveInsideArdiaDetection({ probeResult: false, confirmedProof: true }), false);
    assert.equal(resolveInsideArdiaDetection({ probeResult: true, confirmedProof: true }), true);
    assert.equal(resolveInsideArdiaDetection({ probeResult: null, confirmedProof: true }), true);
    assert.equal(resolveInsideArdiaDetection({ probeResult: null, confirmedProof: false }), false);
    assert.equal(resolveInsideArdiaDetection({ probeResult: null }), false);
    assert.equal(
      resolveInsideArdiaDetection({
        probeResult: null,
        confirmedProof: false,
        browserTabs: overlapping,
        ardiaStatus: READY_STATUS,
      }),
      false,
      "legacy tab overlap arguments must not enable insideArdia in production resolution",
    );
  });

  it("reads, writes, clears, and cleans probe storage keys safely", async () => {
    const now = 10_000_000;
    const oldKey = `${ARDIA_PROBE_KEY_PREFIX}${"o".repeat(48)}`;
    const otherPageKey = `${ARDIA_PROBE_KEY_PREFIX}${"r".repeat(48)}`;
    const keepKey = `${ARDIA_PROBE_KEY_PREFIX}${"k".repeat(48)}`;
    const malformedKey = `${ARDIA_PROBE_KEY_PREFIX}${"m".repeat(48)}`;
    const storageLocal = makeStorageLocal({
      [oldKey]: now - 3_600_001,
      [otherPageKey]: now - 1000,
      [keepKey]: 1,
      [malformedKey]: "not-a-timestamp",
      [ARDIA_BROWSER_CONFIRMED_KEY]: now - 1000,
      unrelated: "keep",
    });
    assert.equal(await readArdiaBrowserConfirmation({ storageLocal }), true);
    assert.equal(await writeArdiaBrowserConfirmation({ storageLocal, now: () => now }), true);
    assert.equal(storageLocal.data[ARDIA_BROWSER_CONFIRMED_KEY], now);
    assert.equal(await clearArdiaBrowserConfirmation({ storageLocal }), true);
    assert.equal(ARDIA_BROWSER_CONFIRMED_KEY in storageLocal.data, false);
    assert.equal(await readArdiaBrowserConfirmation({ storageLocal }), false);

    const removed = await cleanupArdiaProbeStorageKeys({ storageLocal, keepKey, now: () => now });
    assert.equal(removed, 2);
    assert.equal(oldKey in storageLocal.data, false);
    assert.equal(malformedKey in storageLocal.data, false);
    assert.equal(otherPageKey in storageLocal.data, true, "fresh other-page keys are preserved");
    assert.equal(keepKey in storageLocal.data, true);
    assert.equal("unrelated" in storageLocal.data, true);
  });

  it("page detection writes the marker on true, clears it on explicit false, and survives bridge outages only with the marker", async () => {
    const fixedCrypto = { getRandomValues: (bytes) => bytes.fill(9) };
    const probeUrl = `http://127.0.0.1:4773${ARDIA_BROWSER_CONTEXT_PATH}`;

    // Probe true -> marker written, probe key removed, decision cached.
    {
      const state = {};
      const storageLocal = makeStorageLocal();
      let calls = 0;
      const fetchJson = async () => {
        calls += 1;
        return { ok: true, insideArdia: true };
      };
      const inside = await detectInsideArdiaForPage({
        fetchJson,
        storageLocal,
        bridgeUrl: "http://127.0.0.1:4773",
        state,
        cryptoImpl: fixedCrypto,
        now: () => 12345,
        sleepImpl: async () => {},
      });
      assert.equal(inside, true);
      assert.equal(state.insideArdia, true);
      assert.equal(state.ardiaDetectionSettled, true);
      assert.equal(storageLocal.data[ARDIA_BROWSER_CONFIRMED_KEY], 12345);
      assert.equal(storageLocal.removes.includes(getArdiaProbeStorageKey(state.ardiaProbeNonce)), true);
      assert.equal(
        await detectInsideArdiaForPage({
          fetchJson,
          storageLocal,
          bridgeUrl: "http://127.0.0.1:4773",
          state,
          cryptoImpl: fixedCrypto,
          sleepImpl: async () => {},
        }),
        true,
      );
      assert.equal(calls, 1, "settled page must not keep probing");
    }

    // Explicit false (retried once) clears a previous marker and hides.
    {
      const state = {};
      const storageLocal = makeStorageLocal({ [ARDIA_BROWSER_CONFIRMED_KEY]: 777 });
      let calls = 0;
      const sleeps = [];
      const fetchJson = async () => {
        calls += 1;
        return { ok: true, insideArdia: false };
      };
      const inside = await detectInsideArdiaForPage({
        fetchJson,
        storageLocal,
        bridgeUrl: "http://127.0.0.1:4773",
        state,
        cryptoImpl: fixedCrypto,
        sleepImpl: async (ms) => sleeps.push(ms),
      });
      assert.equal(inside, false);
      assert.equal(calls, 2);
      assert.deepEqual(sleeps, [ARDIA_PROBE_FALSE_RETRY_MS]);
      assert.equal(storageLocal.data[ARDIA_BROWSER_CONFIRMED_KEY], undefined);
      assert.equal(state.insideArdia, false);
      assert.equal(state.ardiaDetectionSettled, true);
    }

    // Probe unavailable + marker true -> visible, probe key removed, cached.
    {
      const state = {};
      const storageLocal = makeStorageLocal({ [ARDIA_BROWSER_CONFIRMED_KEY]: 777 });
      let calls = 0;
      const fetchJson = async () => {
        calls += 1;
        throw new Error("offline");
      };
      assert.equal(
        await detectInsideArdiaForPage({
          fetchJson,
          storageLocal,
          bridgeUrl: "http://127.0.0.1:4773",
          state,
          cryptoImpl: fixedCrypto,
          sleepImpl: async () => {},
        }),
        true,
      );
      assert.equal(calls, 1);
      assert.equal(storageLocal.data[ARDIA_BROWSER_CONFIRMED_KEY], 777);
      assert.equal(storageLocal.removes.includes(getArdiaProbeStorageKey(state.ardiaProbeNonce)), true);
      assert.equal(state.insideArdia, true);
      assert.equal(state.ardiaDetectionSettled, true);
      assert.equal(
        await detectInsideArdiaForPage({
          fetchJson,
          storageLocal,
          bridgeUrl: "http://127.0.0.1:4773",
          state,
          cryptoImpl: fixedCrypto,
          sleepImpl: async () => {},
        }),
        true,
      );
      assert.equal(calls, 1, "marker-resolved page is cached");
    }

    // Probe unavailable + no marker -> hidden, unresolved, retries without rewriting.
    {
      const state = {};
      const storageLocal = makeStorageLocal();
      let calls = 0;
      const fetchJson = async () => {
        calls += 1;
        return null;
      };
      const options = {
        fetchJson,
        storageLocal,
        bridgeUrl: "http://127.0.0.1:4773",
        state,
        cryptoImpl: fixedCrypto,
        sleepImpl: async () => {},
      };
      assert.equal(await detectInsideArdiaForPage(options), false);
      assert.equal(state.insideArdia, false);
      assert.equal(state.ardiaDetectionSettled, false);
      assert.equal(storageLocal.writes.length, 1);
      assert.equal(ARDIA_BROWSER_CONFIRMED_KEY in storageLocal.data, false);
      assert.equal(await detectInsideArdiaForPage(options), false);
      assert.equal(calls, 2, "unresolved page retries on later refreshes");
      assert.equal(storageLocal.writes.length, 1, "retry must not rewrite the probe key");
    }

    // Explicit false then unavailable retry preserves the marker and resolves via marker.
    {
      const state = {};
      const storageLocal = makeStorageLocal({ [ARDIA_BROWSER_CONFIRMED_KEY]: 777 });
      let calls = 0;
      const fetchJson = async () => {
        calls += 1;
        return calls === 1 ? { ok: true, insideArdia: false } : null;
      };
      assert.equal(
        await detectInsideArdiaForPage({
          fetchJson,
          storageLocal,
          bridgeUrl: "http://127.0.0.1:4773",
          state,
          cryptoImpl: fixedCrypto,
          sleepImpl: async () => {},
        }),
        true,
        "unavailable retry must preserve the persisted marker",
      );
      assert.equal(calls, 2);
      assert.equal(storageLocal.data[ARDIA_BROWSER_CONFIRMED_KEY], 777);
      assert.equal(state.ardiaDetectionSettled, true);
    }

    // Forced page detection waits for the in-flight detection and starts fresh.
    {
      const state = {};
      const storageLocal = makeStorageLocal();
      const resolvers = [];
      let calls = 0;
      const fetchJson = () => {
        calls += 1;
        return new Promise((resolve) => {
          resolvers.push(resolve);
        });
      };
      const opts = {
        fetchJson,
        storageLocal,
        bridgeUrl: "http://127.0.0.1:4773",
        state,
        cryptoImpl: fixedCrypto,
        sleepImpl: async () => {},
      };
      const first = detectInsideArdiaForPage(opts);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(calls, 1);
      const forced = detectInsideArdiaForPage({ ...opts, force: true });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(calls, 1, "forced detection must wait for the in-flight detection first");
      resolvers[0](null);
      assert.equal(await first, false);
      for (let i = 0; i < 5 && resolvers.length < 2; i += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      assert.equal(calls, 2);
      resolvers[1]({ ok: true, insideArdia: true });
      assert.equal(await forced, true);
      assert.equal(storageLocal.data[ARDIA_BROWSER_CONFIRMED_KEY] > 0, true);
    }

    // Explicit false after marker true and force re-probe clears marker.
    {
      const state = {};
      const storageLocal = makeStorageLocal({ [ARDIA_BROWSER_CONFIRMED_KEY]: 777 });
      const fetchJson = async () => ({ ok: true, insideArdia: false });
      assert.equal(
        await detectInsideArdiaForPage({
          fetchJson,
          storageLocal,
          bridgeUrl: "http://127.0.0.1:4773",
          state,
          cryptoImpl: fixedCrypto,
          sleepImpl: async () => {},
        }),
        false,
      );
      assert.equal(ARDIA_BROWSER_CONFIRMED_KEY in storageLocal.data, false);
      assert.equal(
        await detectInsideArdiaForPage({
          fetchJson,
          storageLocal,
          bridgeUrl: "http://127.0.0.1:4773",
          state,
          cryptoImpl: fixedCrypto,
          sleepImpl: async () => {},
          force: true,
        }),
        false,
      );
    }
    assert.match(probeUrl, /browser-context$/);
  });
});

describe("detectInsideArdia", () => {
  it("detects an active browser tab whose URL and title match an Ardia tab", () => {
    assert.equal(
      detectInsideArdia({
        browserTabs: [{ url: "https://docs.example.test/a", title: "Alpha", active: true }],
        ardiaStatus: READY_STATUS,
      }),
      true,
    );
  });

  it("detects at least two distinct overlapping non-internal URLs even if titles differ", () => {
    assert.equal(
      detectInsideArdia({
        browserTabs: [
          { url: "https://docs.example.test/a", title: "Different title", active: false },
          { url: "https://news.example.test/b", title: "Other title", active: false },
        ],
        ardiaStatus: READY_STATUS,
      }),
      true,
    );
  });

  it("does not detect on a single overlapping URL without an active URL+title match", () => {
    assert.equal(
      detectInsideArdia({
        browserTabs: [{ url: "https://docs.example.test/a", title: "Different title", active: true }],
        ardiaStatus: READY_STATUS,
      }),
      false,
    );
  });

  it("returns false with no overlap and ignores internal or empty URLs", () => {
    assert.equal(
      detectInsideArdia({
        browserTabs: [{ url: "https://other.example.test/", title: "Other", active: true }],
        ardiaStatus: READY_STATUS,
      }),
      false,
    );
    const withInternal = {
      ...READY_STATUS,
      tabs: [
        { id: "tab-1", url: "about:blank", title: "New tab", active: true },
        { id: "tab-2", url: "chrome://settings", title: "Settings", active: false },
        { id: "tab-3", url: "chrome-extension://abc/options.html", title: "Extension", active: false },
        { id: "tab-4", url: "edge://flags", title: "Flags", active: false },
        { id: "tab-5", url: "data:text/html,hi", title: "Data", active: false },
        { id: "tab-6", url: "", title: "Empty", active: false },
        { id: "tab-8", url: "file:///tmp/page.html", title: "Local File", active: true },
        { id: "tab-9", url: "view-source:https://example.test/", title: "View Source", active: false },
        { id: "tab-10", url: "blob:https://example.test/123", title: "Blob", active: false },
        { id: "tab-11", url: "devtools://devtools/bundled/inspector.html", title: "DevTools", active: false },
        { id: "tab-12", url: "javascript:alert(1)", title: "Script", active: false },
        { id: "tab-13", url: "brave://settings", title: "Brave Settings", active: false },
        { id: "tab-7", url: "https://real.example.test/page", title: "Real", active: false },
      ],
    };
    assert.equal(
      detectInsideArdia({
        browserTabs: [
          { url: "about:blank", title: "New tab", active: false },
          { url: "chrome://settings", title: "Settings", active: false },
          { url: "chrome-extension://abc/options.html", title: "Extension", active: false },
          { url: "edge://flags", title: "Flags", active: false },
          { url: "data:text/html,hi", title: "Data", active: false },
          { url: "file:///tmp/page.html", title: "Local File", active: true },
          { url: "view-source:https://example.test/", title: "View Source", active: false },
          { url: "blob:https://example.test/123", title: "Blob", active: false },
          { url: "devtools://devtools/bundled/inspector.html", title: "DevTools", active: false },
          { url: "javascript:alert(1)", title: "Script", active: false },
          { url: "brave://settings", title: "Brave Settings", active: false },
        ],
        ardiaStatus: withInternal,
      }),
      false,
      "non-http(s) candidates must be ignored even when present in both tab lists",
    );
  });

  it("returns false when Ardia status is missing or not ready", () => {
    assert.equal(
      detectInsideArdia({
        browserTabs: [{ url: "https://docs.example.test/a", title: "Alpha", active: true }],
        ardiaStatus: null,
      }),
      false,
    );
    assert.equal(
      detectInsideArdia({
        browserTabs: [{ url: "https://docs.example.test/a", title: "Alpha", active: true }],
        ardiaStatus: { ...READY_STATUS, status: "cli-control-off" },
      }),
      false,
    );
  });
});

describe("Ardia status view states", () => {
  it("reports ready with active provider naming", () => {
    const active = getArdiaStatusView({ ardia: READY_STATUS, effectiveProvider: "ardia" });
    assert.equal(active.state, "ready");
    assert.equal(active.ready, true);
    assert.equal(active.pillText, "Ardia active");
    assert.match(active.message, /active browser-control provider/i);
    assert.equal(active.showSetup, false);

    const inactive = getArdiaStatusView({ ardia: READY_STATUS, effectiveProvider: "opencode" });
    assert.equal(inactive.state, "ready");
    assert.equal(inactive.pillText, "Ardia");
    assert.match(inactive.message, /OpenCode Browse is the effective provider/i);
  });

  it("surfaces distinct old-bridge, offline, CLI-off, not-installed, not-checked, and error states", () => {
    const oldBridge = getArdiaStatusView({ ardia: null, oldBridge: true });
    assert.equal(oldBridge.state, "old-bridge");
    assert.match(oldBridge.message, /Bridge is running an old build/);
    assert.match(oldBridge.nextStep, /restart the bridge service/i);

    const offline = getArdiaStatusView({ ardia: null, bridgeOnline: false });
    assert.equal(offline.state, "offline");

    const cliOff = getArdiaStatusView({
      ardia: {
        installed: true,
        status: "cli-control-off",
        message: `Ardia CLI control is off. ${ARDIA_CLI_CONTROL_TOGGLE}`,
        nextStep: "Open Ardia → Settings",
      },
    });
    assert.equal(cliOff.state, "cli-control-off");
    assert.match(cliOff.message, new RegExp(ARDIA_CLI_CONTROL_TOGGLE));
    assert.equal(cliOff.showSetup, true);

    const notInstalled = getArdiaStatusView({
      ardia: { installed: false, status: "not-installed", message: "Ardia CLI not found." },
    });
    assert.equal(notInstalled.state, "not-installed");

    const notChecked = getArdiaStatusView({
      ardia: { installed: true, status: "unreachable", message: "Checking Ardia CLI…" },
    });
    assert.equal(notChecked.state, "not-checked");

    const error = getArdiaStatusView({
      ardia: { installed: true, status: "error", message: "ardia tabs failed (exit 1): boom" },
    });
    assert.equal(error.state, "error");
    assert.match(error.message, /boom/);
  });
});

describe("Ardia snippet and quick commands", () => {
  it("exposes fixed shared strings for the copy buttons", () => {
    assert.equal(typeof ARDIA_AGENT_SNIPPET, "string");
    assert.match(ARDIA_AGENT_SNIPPET, /ardia browse here/);
    assert.match(ARDIA_AGENT_SNIPPET, /ardia browse read <url>/);
    assert.match(ARDIA_AGENT_SNIPPET, /ardia tabs --flat --json/);
    assert.match(ARDIA_AGENT_SNIPPET, /ardia skills install/);
    assert.match(ARDIA_AGENT_SNIPPET, new RegExp(ARDIA_CLI_CONTROL_TOGGLE));
    assert.match(OPENCODE_BROWSE_AGENT_SNIPPET, /opencode-browse/);
    assert.match(OPENCODE_BROWSE_AGENT_SNIPPET, /Active Tab/);
    assert.equal(getProviderAgentSnippet("ardia"), ARDIA_AGENT_SNIPPET);
    assert.equal(getProviderAgentSnippet("opencode"), OPENCODE_BROWSE_AGENT_SNIPPET);
    assert.equal(getProviderSnippetButtonLabel("ardia"), "Copy Ardia snippet");
    assert.equal(getProviderSnippetButtonLabel("opencode"), "Copy OpenCode snippet");
    assert.equal(getProviderSnippetName("ardia"), "Ardia agent snippet");
    assert.equal(getProviderSnippetName("opencode"), "OpenCode Browse agent snippet");
    assert.deepEqual(ARDIA_QUICK_COMMANDS, [
      "ardia skills install",
      "ardia browse here",
      "ardia tabs --flat --json",
    ]);
    assert.equal(ARDIA_QUICK_COMMANDS_TEXT, ARDIA_QUICK_COMMANDS.join("\n"));
  });

  it("wires the effective provider into the outbound prompt instruction for CLI agents only (C1/C9/C10)", () => {
    assert.match(ARDIA_PROMPT_INSTRUCTION, /^\[Browser Control: Ardia CLI\]/);
    assert.match(ARDIA_PROMPT_INSTRUCTION, /ardia browse here/);
    assert.match(ARDIA_PROMPT_INSTRUCTION, /ardia browse read <url>/);
    assert.match(ARDIA_PROMPT_INSTRUCTION, /ardia browse snapshot/);
    assert.match(ARDIA_PROMPT_INSTRUCTION, /ardia tabs --flat --json/);
    assert.match(ARDIA_PROMPT_INSTRUCTION, /ardia tabs activate --json <tab-id>/);
    assert.match(ARDIA_PROMPT_INSTRUCTION, new RegExp(ARDIA_CLI_CONTROL_TOGGLE));

    assert.equal(getProviderPromptInstruction("ardia"), "", "insideArdia defaults to false");
    assert.equal(
      getProviderPromptInstruction("ardia", { insideArdia: false }),
      "",
      "non-Ardia callers must never receive the Ardia CLI instruction",
    );
    assert.equal(getProviderPromptInstruction("ardia", { insideArdia: true }), ARDIA_PROMPT_INSTRUCTION);
    assert.equal(getProviderPromptInstruction("opencode", { insideArdia: true }), "");
    assert.equal(shouldIncludeOpenCodeMcpHint("ardia"), false);
    assert.equal(shouldIncludeOpenCodeMcpHint("opencode"), true);

    assert.equal(agentSupportsArdiaCliPrompt("opencode", { browseSupport: "mcp" }), true);
    assert.equal(agentSupportsArdiaCliPrompt("openai-api", { directApi: true }), false);
    assert.equal(agentSupportsArdiaCliPrompt("ollama", { directApi: false }), false);
    assert.equal(agentSupportsArdiaCliPrompt("llamacpp", {}), false);
    assert.equal(agentSupportsArdiaCliPrompt("some-api", { browseSupport: "extension" }), false);
    assert.equal(
      getProviderPromptInstruction("ardia", {
        insideArdia: true,
        agentId: "openai-api",
        agent: { directApi: true },
      }),
      "",
    );
    assert.equal(getProviderPromptInstruction("ardia", { insideArdia: true, agentId: "ollama" }), "");
    assert.equal(getProviderPromptInstruction("ardia", { insideArdia: true, agentId: "llamacpp" }), "");
    assert.equal(
      getProviderPromptInstruction("ardia", {
        insideArdia: true,
        agentId: "opencode",
        agent: { browseSupport: "mcp" },
      }),
      ARDIA_PROMPT_INSTRUCTION,
    );

    const base = '[Active Tab: "Docs" (https://example.test/docs)]\nSummarize this page';
    const ardiaPrompt = applyProviderPromptInstruction(base, "ardia", { insideArdia: true });
    assert.ok(ardiaPrompt.startsWith(`${ARDIA_PROMPT_INSTRUCTION}\n`));
    assert.ok(ardiaPrompt.endsWith(base));
    assert.doesNotMatch(ardiaPrompt, /Use the "browse" MCP tools/i);

    assert.equal(
      applyProviderPromptInstruction(base, "ardia"),
      base,
      "outside Ardia, effectiveProvider ardia must not inject the instruction",
    );
    assert.equal(
      applyProviderPromptInstruction(base, "ardia", { insideArdia: false }),
      base,
    );

    const opencodePrompt = applyProviderPromptInstruction(base, "opencode", { insideArdia: true });
    assert.equal(opencodePrompt, base, "OpenCode Browse/tag prompt behaviour must stay unchanged");
    assert.ok(!opencodePrompt.includes("[Browser Control: Ardia CLI]"));

    // C10: keep the documented leading [Active Tab] header first.
    const header = '[Active Tab: "Docs" (https://example.test/docs)]\n';
    const composed = buildPromptWithProviderInstruction({
      header,
      body: "Summarize this page",
      effectiveProvider: "ardia",
      agentId: "opencode",
      agent: { browseSupport: "mcp" },
      insideArdia: true,
    });
    assert.ok(composed.startsWith(header));
    assert.ok(composed.slice(header.length).startsWith(`${ARDIA_PROMPT_INSTRUCTION}\n`));
    assert.ok(composed.endsWith("Summarize this page"));
    assert.equal(
      buildPromptWithProviderInstruction({
        header,
        body: "Summarize this page",
        effectiveProvider: "ardia",
        agentId: "opencode",
        agent: { browseSupport: "mcp" },
      }),
      `${header}Summarize this page`,
      "buildPromptWithProviderInstruction defaults to non-Ardia and injects nothing",
    );

    for (const [agentId, agent] of [
      ["openai-api", { directApi: true }],
      ["ollama", { directApi: false }],
      ["llamacpp", { directApi: false }],
    ]) {
      assert.equal(
        buildPromptWithProviderInstruction({
          header,
          body: "Summarize this page",
          effectiveProvider: "ardia",
          agentId,
          agent,
          insideArdia: true,
        }),
        `${header}Summarize this page`,
        `${agentId} must keep its own browser-tools prompt without the Ardia CLI instruction`,
      );
    }
  });

  it("validates client tab ids without duplicating the server pattern", () => {
    assert.equal(ARDIA_TAB_ID_CLIENT_RE.test("tab-abc-1"), true);
    assert.equal(ARDIA_TAB_ID_CLIENT_RE.test("tab-bad id"), false);
    assert.equal(getActiveArdiaTabId(READY_STATUS), "tab-1");
    assert.equal(
      getActiveArdiaTabId({ ...READY_STATUS, activeTabId: "../x", tabs: [] }),
      "",
    );
  });

  it("resolves the active Ardia tab and maps it onto a Chromium tab", () => {
    const active = getActiveArdiaTab(READY_STATUS);
    assert.deepEqual(active, {
      id: "tab-1",
      url: "https://docs.example.test/a",
      title: "Alpha",
    });
    assert.equal(getActiveArdiaTab({ ...READY_STATUS, status: "cli-control-off" }), null);
    assert.equal(getActiveArdiaTab({ ...READY_STATUS, tabs: [] }), null);

    const browserTabs = [
      { id: 10, url: "https://news.example.test/b", title: "Beta" },
      { id: 11, url: "https://docs.example.test/a", title: "Alpha" },
    ];
    assert.equal(matchActiveArdiaTab(active, browserTabs)?.id, 11);
    assert.equal(
      matchActiveArdiaTab(active, [
        { id: 20, url: "https://docs.example.test/a", title: "Other" },
        { id: 21, url: "https://docs.example.test/a", title: "Alpha" },
      ])?.id,
      21,
    );
    assert.equal(matchActiveArdiaTab(active, [{ id: 30, url: "https://other.test/" }]), null);
    assert.equal(matchActiveArdiaTab(null, browserTabs), null);
  });

  it("classifies refresh responses so 2xx ok with no ardia reports old-bridge/not-checked (C4)", () => {
    assert.equal(classifyArdiaStatusResponse({ ok: true, ardia: READY_STATUS }).kind, "status");
    assert.equal(classifyArdiaStatusResponse({ ok: true }).kind, "old-bridge");
    assert.equal(classifyArdiaStatusResponse({ ok: true, ardia: null }).kind, "old-bridge");
    assert.equal(classifyArdiaStatusResponse({ ok: false, httpStatus: 404, error: "Not found" }).kind, "old-bridge");
    assert.equal(classifyArdiaStatusResponse({ ok: false, unauthorized: true }).kind, "unauthorized");
    assert.equal(classifyArdiaStatusResponse({ ok: false, forbidden: true }).kind, "forbidden");
    assert.equal(classifyArdiaStatusResponse({ ok: false, error: "boom" }).kind, "error");
    assert.equal(classifyArdiaStatusResponse(null).kind, "offline");
  });

  it("copies with navigator.clipboard and falls back to execCommand (Q1)", async () => {
    let copied = "";
    assert.equal(
      await copyTextWithFallback("hello", {
        navigatorImpl: { clipboard: { writeText: async (text) => { copied = text; } } },
      }),
      true,
    );
    assert.equal(copied, "hello");

    const area = {
      value: "",
      style: {},
      setAttribute() {},
      select() { this.selectedValue = this.value; },
      remove() { this.removed = true; },
    };
    let appended = null;
    let command = "";
    const ok = await copyTextWithFallback("fallback text", {
      navigatorImpl: { clipboard: { writeText: async () => { throw new Error("denied"); } } },
      documentImpl: {
        createElement(tag) {
          assert.equal(tag, "textarea");
          return area;
        },
        body: { appendChild(el) { appended = el; } },
        execCommand(cmd) {
          command = cmd;
          return true;
        },
      },
    });
    assert.equal(ok, true);
    assert.equal(appended, area);
    assert.equal(area.value, "fallback text");
    assert.equal(area.selectedValue, "fallback text");
    assert.equal(command, "copy");
  });

  it("reports readiness honestly in the detected-environment label (C3)", () => {
    assert.equal(formatDetectedEnvironment(true, { ardiaReady: true }), "Inside Ardia browser");
    assert.equal(formatDetectedEnvironment(false, { ardiaReady: true }), "Ardia browser not detected");
    assert.equal(formatDetectedEnvironment(false, { ardiaReady: false }), ARDIA_ENV_NOT_READY);
    assert.equal(ARDIA_ENV_NOT_READY, "Ardia browser not detected (needs Ardia CLI ready)");
  });

  it("keeps docs wording aligned with the shared snippet commands", () => {
    const readme = readRepo("README.md");
    const skill = readRepo("opencode/SKILL.md");
    const snippet = readRepo("opencode/AGENTS.snippet.md");
    const docs = `${readme}\n${skill}\n${snippet}`;
    for (const command of ARDIA_QUICK_COMMANDS) {
      assert.ok(docs.includes(command), `docs should mention ${command}`);
    }
    assert.match(readme, /Auto/);
    assert.match(skill, /Auto/);
    assert.match(snippet, /Auto/);
    assert.match(readme, /no MCP client/i);
    assert.match(readme, /outbound prompts for CLI agents include a static Ardia CLI/i);
    assert.match(skill, /outbound prompts for CLI agents/i);
    assert.match(snippet, /outbound agent prompts for CLI agents/i);
    for (const doc of [readme, skill, snippet]) {
      assert.match(doc, /Direct API/);
      assert.match(doc, /Ollama\/llama\.cpp/);
      assert.match(doc, /no Ardia CLI instruction/i);
      assert.match(doc, /inside the Ardia browser|inside Ardia/i);
      assert.match(doc, /hidden/i);
      assert.match(doc, /coerced to OpenCode Browse/i);
      assert.match(doc, /nonce/i);
      assert.match(doc, /\/api\/ardia\/browser-context/);
      assert.match(doc, /CLI control is off|CLI control off|cannot detect Ardia with CLI control off/i);
      assert.match(doc, /Browse/i);
      assert.match(doc, /no tab-overlap fallback/i);
      assert.match(doc, /__bpaArdiaBrowserConfirmed|confirmation marker/i);
      assert.match(doc, /offline|old bridge/i);
      assert.match(doc, /copy controls stay\s+usable/i);
      assert.match(doc, /tabs section stays visible/i);
    }
    assert.match(readme, /Browse\*\* chip is hidden|Browse\*\* chip hidden|Browse\*\* chip is visible/i);
    assert.match(skill, /Browse\*\* chip is hidden/i);
    assert.match(snippet, /Browse\*\* chip is hidden/i);
    assert.doesNotMatch(skill, /Copy agent snippet\*\* \/ \*\*Copy quick commands\*\* buttons/);
  });
});

describe("extension controls and rendering safety", () => {
  const sidepanelHtml = readRepo("sidepanel.html");
  const sidepanelJs = readRepo("sidepanel.js");
  const sidepanelCss = readRepo("sidepanel.css");
  const optionsHtml = readRepo("options.html");
  const optionsJs = readRepo("options.js");
  const optionsCss = readRepo("options.css");
  const serverJs = readRepo("bridge/server.mjs");

  it("ships the required Side Panel Ardia panel controls and IDs", () => {
    const ids = [
      "ardiaPill",
      "ardiaPanel",
      "ardiaPanelClose",
      "ardiaPanelStatus",
      "ardiaEffectiveProvider",
      "ardiaDetectedEnv",
      "ardiaProviderSelect",
      "ardiaProviderHint",
      "ardiaRefreshBtn",
      "ardiaFocusActiveBtn",
      "ardiaOpenGuideBtn",
      "ardiaOldBridge",
      "ardiaOldBridgeMessage",
      "ardiaOldBridgeHint",
      "ardiaSetup",
      "ardiaSetupMessage",
      "ardiaSetupSteps",
      "ardiaTabsSection",
      "ardiaTabsList",
      "ardiaCopySnippetBtn",
      "ardiaSnippetText",
      "ardiaCopyCommandsBtn",
      "ardiaCommandsText",
      "ardiaCopyFeedback",
    ];
    for (const id of ids) {
      assert.ok(sidepanelHtml.includes(`id="${id}"`), `sidepanel.html missing id=${id}`);
      assert.ok(sidepanelJs.includes(`getElementById("${id}")`), `sidepanel.js missing ref to ${id}`);
    }
    assert.ok(sidepanelHtml.includes('value="auto"'));
    assert.ok(sidepanelHtml.includes(BROWSER_CONTROL_AUTO_DESCRIPTION));
    assert.match(sidepanelHtml, /Refresh status/);
    assert.match(sidepanelHtml, /Focus active Ardia tab/);
    assert.match(sidepanelHtml, /Copy agent snippet/);
    assert.match(sidepanelHtml, /Copy quick commands/);
    assert.match(sidepanelHtml, /Bridge is running an old build/);
    assert.match(sidepanelHtml, new RegExp(ARDIA_CLI_CONTROL_TOGGLE));
    // Ardia UI starts hidden and all Ardia-only content/copy controls live inside #ardiaPanel.
    assert.match(sidepanelHtml, /<button[^>]*id="ardiaPill"[^>]*\bhidden\b/);
    assert.match(sidepanelHtml, /<div[^>]*id="ardiaPanel"[^>]*\bhidden\b/);
    const panelStart = sidepanelHtml.indexOf('id="ardiaPanel"');
    const panelEnd = sidepanelHtml.indexOf('<form class="composer-box"', panelStart);
    assert.ok(panelStart > 0 && panelEnd > panelStart, "ardiaPanel block not found");
    const panelHtml = sidepanelHtml.slice(panelStart, panelEnd);
    for (const id of [
      "ardiaPanelStatus",
      "ardiaCopySnippetBtn",
      "ardiaCopyCommandsBtn",
      "ardiaSnippetText",
      "ardiaCommandsText",
      "ardiaSetup",
      "ardiaRefreshBtn",
    ]) {
      assert.ok(panelHtml.includes(`id="${id}"`), `Ardia control ${id} must be inside #ardiaPanel`);
    }
    for (const text of ["Ardia browser control", "Copy agent snippet", "Copy quick commands", ARDIA_CLI_CONTROL_TOGGLE]) {
      assert.ok(panelHtml.includes(text), `Ardia copy/guidance "${text}" must be inside #ardiaPanel`);
    }
    const composerStart = sidepanelHtml.indexOf('<div class="composer-top-pills">');
    const composerEnd = sidepanelHtml.indexOf("</div>", composerStart);
    const pillsHtml = sidepanelHtml.slice(composerStart, composerEnd);
    assert.ok(pillsHtml.includes('id="browsePill"'));
    assert.ok(pillsHtml.includes('id="ardiaPill"'));
    const outsidePanel = sidepanelHtml.slice(0, panelStart) + sidepanelHtml.slice(panelEnd);
    assert.doesNotMatch(outsidePanel, /Copy agent snippet|Copy quick commands|Ardia browser control/);
    assert.match(sidepanelCss, /#browsePill\[hidden\][\s\S]*?#ardiaPill\[hidden\][\s\S]*?#ardiaPanel\[hidden\][^{]*\{[^}]*display:\s*none\s*!important/);
    assert.match(sidepanelCss, /#ardiaPill\[hidden\][\s\S]*?\{[^}]*display:\s*none\s*!important/);
    assert.match(sidepanelJs, /options\.html#ardia-provider/);
    assert.match(sidepanelJs, /\/api\/ardia\/status\?refresh=1/);
    assert.match(sidepanelJs, /\/api\/ardia\/tabs\/activate/);
    assert.match(sidepanelJs, /buildPromptWithProviderInstruction\(/);
    assert.match(sidepanelJs, /insideArdia:\s*state\.insideArdia === true/);
    assert.doesNotMatch(sidepanelJs, /applyProviderPromptInstruction\(/);
    assert.match(sidepanelJs, /shouldIncludeOpenCodeMcpHint\(/);
    assert.match(sidepanelJs, /detectInsideArdiaForPage\(/);
    assert.match(sidepanelJs, /cleanupArdiaProbeStorageKeys\(/);
    assert.doesNotMatch(sidepanelJs, /detectInsideArdia\(/, "production side panel must not use tab-overlap detection");
    assert.match(sidepanelJs, /shouldShowArdiaUi\(state\.insideArdia\)/);
    assert.match(sidepanelJs, /shouldShowBrowseChip\(/);
    assert.match(sidepanelJs, /function renderBrowsePill\(\)[\s\S]*?ui\.browsePill\.hidden = true[\s\S]*?ui\.browsePill\.hidden = false/);
    assert.match(sidepanelJs, /async function refreshArdiaEnvironment\(\{ force = false \} = \{\}\)[\s\S]*?detectInsideArdiaForPage\([\s\S]*?renderArdiaPill\(\)[\s\S]*?renderArdiaPanel\(\)[\s\S]*?renderBrowsePill\(\)/);
    assert.match(sidepanelJs, /ui\.ardiaPill\.setAttribute\("aria-expanded", "false"\)/);
    assert.match(sidepanelJs, /quickNav && browseMcpConfigured/);
    assert.doesNotMatch(sidepanelJs, /quickNav && usesBrowseMcp/);
    assert.match(sidepanelJs, /getProviderAgentSnippet\(/);
    assert.match(sidepanelJs, /copyCurrentProviderSnippet\(/);
    assert.doesNotMatch(sidepanelJs, /copyArdiaText\(ARDIA_AGENT_SNIPPET/);
    assert.match(sidepanelJs, /classifyArdiaStatusResponse\(/);
    assert.match(sidepanelJs, /return \{ \.\.\.body, ok: false, httpStatus: res\.status \}/);

    // C11: quick-action prompts must be provider-neutral, not commanding "Use browse".
    const actionsStart = sidepanelJs.indexOf("const BROWSE_ACTIONS = [");
    const actionsEnd = sidepanelJs.indexOf("const ui = {", actionsStart);
    assert.ok(actionsStart > 0 && actionsEnd > actionsStart, "BROWSE_ACTIONS block not found");
    const actionsSource = sidepanelJs.slice(actionsStart, actionsEnd);
    assert.doesNotMatch(actionsSource, /Use browse/i);
    assert.match(actionsSource, /Inspect the form on the active page/);
    assert.match(actionsSource, /On the active page, do this:/);
  });

  it("resolves the active tab through Ardia status and polls while the side panel is open", () => {
    const backgroundJs = readRepo("background.js");
    const sidepanelJs = readRepo("sidepanel.js");
    assert.match(backgroundJs, /async function resolveArdiaActiveTab\(\)[\s\S]*?\/api\/ardia\/status\?refresh=1[\s\S]*?matchActiveArdiaTab\(/);
    assert.match(backgroundJs, /async function resolveActiveTab\(\)[\s\S]*?resolveArdiaActiveTab\(\)[\s\S]*?lastFocusedWindow: true/);
    assert.match(backgroundJs, /if \(message\?\.type === "GET_ACTIVE_TAB"\) \{\s*resolveActiveTab\(\)/);
    assert.match(backgroundJs, /port\.name === "side-panel"[\s\S]*?startActiveTabPolling\(\)/);
    assert.match(sidepanelJs, /chrome\.runtime\.connect\(\{ name: "side-panel" \}\)/);
    assert.match(sidepanelJs, /connectPanelPort\(\)/);
  });

  it("ships the required Options Ardia/provider controls, anchor, and IDs", () => {
    const ids = [
      "browserControlProvider",
      "browserControlProviderDetail",
      "browserControlProviderStatus",
      "chkArdiaCliBadge",
      "chkArdiaCliDetail",
      "chkArdiaCtlBadge",
      "chkArdiaCtlDetail",
      "refreshArdiaBtn",
      "focusArdiaTabBtn",
      "copyArdiaSnippetBtn",
      "copyArdiaCommandsBtn",
      "copyArdiaSetupBtn",
      "ardiaActionStatus",
      "ardiaSetupBox",
      "ardiaSetupLine",
      "ardiaGuide",
      "ardiaSnippetText",
      "ardiaCommandsText",
      "ardiaCopySnippetInline",
      "ardiaCopyCommandsInline",
    ];
    for (const id of ids) {
      assert.ok(optionsHtml.includes(`id="${id}"`), `options.html missing id=${id}`);
      assert.ok(optionsJs.includes(`getElementById("${id}")`), `options.js missing ref to ${id}`);
    }
    assert.match(optionsHtml, /<div class="ardia-provider-block" id="ardia-provider" hidden>/);
    assert.ok(optionsHtml.includes('id="ardia-provider"'));
    assert.ok(optionsHtml.includes('value="auto"'));
    assert.ok(optionsHtml.includes(BROWSER_CONTROL_AUTO_DESCRIPTION));
    assert.match(optionsHtml, /Refresh Ardia status/);
    assert.match(optionsHtml, /Focus active Ardia tab/);
    assert.match(optionsHtml, /Copy agent snippet/);
    assert.match(optionsHtml, /Copy quick commands/);
    assert.match(optionsHtml, /Copy setup steps/);
    // The whole Ardia block starts hidden and contains every Ardia-only control.
    const providerStart = optionsHtml.indexOf('<div class="ardia-provider-block"');
    assert.ok(providerStart > 0, "ardia-provider block not found");
    const providerEnd = optionsHtml.indexOf('<!-- ==================== DIRECT API BACKENDS', providerStart);
    assert.ok(providerEnd > providerStart, "ardia-provider block end not found");
    const providerHtml = optionsHtml.slice(providerStart, providerEnd);
    for (const id of [
      "browserControlProvider",
      "ardiaGrid",
      "refreshArdiaBtn",
      "focusArdiaTabBtn",
      "copyArdiaSnippetBtn",
      "copyArdiaCommandsBtn",
      "copyArdiaSetupBtn",
      "ardiaActionStatus",
      "ardiaSetupBox",
      "ardiaGuide",
      "ardiaSnippetText",
      "ardiaCommandsText",
      "ardiaCopySnippetInline",
      "ardiaCopyCommandsInline",
    ]) {
      assert.ok(providerHtml.includes(`id="${id}"`), `options control ${id} must be inside #ardia-provider`);
    }
    for (const text of ["Ardia Provider", "Copy agent snippet", "Copy quick commands", "Copy setup steps", ARDIA_CLI_CONTROL_TOGGLE]) {
      assert.ok(providerHtml.includes(text), `options Ardia text "${text}" must be inside #ardia-provider`);
    }
    const outsideProvider = optionsHtml.slice(0, providerStart) + optionsHtml.slice(providerEnd);
    assert.doesNotMatch(outsideProvider, /Ardia/i, "no Ardia-only text/controls may live outside #ardia-provider");
    assert.match(optionsCss, /\.ardia-provider-block\[hidden\]\s*\{[^}]*display:\s*none\s*!important/);
    assert.match(optionsJs, /ardiaProvider:\s*document\.getElementById\("ardia-provider"\)/);
    assert.match(optionsJs, /ui\.ardiaProvider\.hidden = !shouldShowArdiaUi\(insideArdia\)/);
    assert.match(optionsJs, /detectInsideArdiaForPage\(/);
    assert.match(optionsJs, /cleanupArdiaProbeStorageKeys\(/);
    assert.doesNotMatch(optionsJs, /detectInsideArdia\(/, "production options page must not use tab-overlap detection");
    assert.match(optionsJs, /\/api\/ardia\/status\?refresh=1/);
    assert.match(optionsJs, /\/api\/ardia\/tabs\/activate/);
    assert.match(optionsJs, /BROWSER_CONTROL_PROVIDER_LABELS/);
    assert.match(optionsJs, /fetchBridgeJson\(url, timeoutMs = 2000, options = \{\}\)/);
    assert.match(optionsJs, /method: options\.method \|\| "GET"/);
    assert.match(optionsJs, /headers: bridgeHeaders\(url, options\.headers \|\| \{\}\)/);
    assert.match(optionsJs, /body: options\.body/);
    assert.match(optionsJs, /return \{ \.\.\.body, ok: false, httpStatus: res\.status \}/);
    assert.match(optionsJs, /getSavedBridgeBaseUrl\(\)/);
    assert.doesNotMatch(optionsJs, /Browser control provider updated from the Side Panel/);
    assert.match(optionsJs, /Browser control provider updated\./);
    assert.match(optionsJs, /getProviderAgentSnippet\(/);
    assert.match(optionsJs, /getProviderSnippetButtonLabel\(/);
    assert.match(optionsJs, /classifyArdiaStatusResponse\(/);
  });

  it("renders CLI/tab/status payloads without innerHTML in the new Ardia UI code", () => {
    const sideStart = sidepanelJs.indexOf("function renderArdiaPill");
    const sideEnd = sidepanelJs.indexOf("function buildThinkingHtml");
    assert.ok(sideStart > 0 && sideEnd > sideStart, "renderArdiaPill region not found");
    assert.doesNotMatch(sidepanelJs.slice(sideStart, sideEnd), /innerHTML/);

    const optionsStart = optionsJs.indexOf("function getSavedBridgeBaseUrl");
    const optionsEnd = optionsJs.indexOf("async function onConfigureBrowse");
    assert.ok(optionsStart > 0 && optionsEnd > optionsStart, "renderArdiaHealth region not found");
    assert.doesNotMatch(optionsJs.slice(optionsStart, optionsEnd), /innerHTML/);
  });

  it("does not bypass the Ardia force window from bridge routes", () => {
    assert.doesNotMatch(serverJs, /ardiaDiscoverer\.invalidate\(\)/);
    assert.match(serverJs, /createArdiaDiscoverer\(/);
  });

  it("keeps shared provider labels and detection text clear", () => {
    assert.equal(BROWSER_CONTROL_PROVIDER_LABELS.auto, "Auto");
    assert.equal(BROWSER_CONTROL_PROVIDER_LABELS.ardia, "Ardia CLI");
    assert.equal(BROWSER_CONTROL_PROVIDER_LABELS.opencode, "OpenCode Browse");
    assert.equal(formatDetectedEnvironment(true), "Inside Ardia browser");
    assert.equal(formatDetectedEnvironment(false), "Ardia browser not detected");
    assert.ok(ARDIA_OLD_BRIDGE_MESSAGE.includes("old build"));
    assert.match(ARDIA_OLD_BRIDGE_RESTART_HINT, /restart the bridge service/i);
  });
});
