/**
 * Security regression tests for H1 (confirmation dialog not bound to the action
 * that executes) and the confirmation-gate part of I4.
 *
 * H1 acceptance criteria:
 *  - a tab switch between request and approval never executes on the new tab
 *  - a closed/never-bound tab is refused instead of falling back to the active tab
 *  - an element that changed between describe and execute aborts the action
 *  - the confirmation gate still blocks unapproved actions
 *  - the confirmation path never reads `state.activeTab`
 *
 * Usage: node --test scripts/test-security-h1.mjs
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  APPROVED_FINGERPRINT_REQUIRED_ERROR,
  UNVERIFIED_TARGET_DETAIL,
  buildElementFingerprint,
  buildToolConfirmationView,
  fingerprintKey,
  normalizeActionConfirmation,
  normalizeConfirmTabId,
  resolveConfirmedTab,
  runBrowserTool,
  verifyElementFingerprint,
} from "../lib/direct-llm.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readSource = (relativePath) => readFileSync(path.join(REPO_ROOT, relativePath), "utf8");

/** Extract a whole function declaration (signature + body) by name. */
function extractFunction(source, name) {
  const declaration = `function ${name}(`;
  const start = source.indexOf(declaration);
  assert.ok(start >= 0, `expected to find function ${name} in source`);
  const signatureEnd = source.indexOf(") {", start);
  assert.ok(signatureEnd >= 0, `expected to find the body of ${name}`);
  return source.slice(start, matchBlock(source, source.indexOf("{", signatureEnd)) + 1);
}

/** Extract a block starting at the `{` at/after `from`, by brace matching. */
function matchBlock(source, from) {
  let depth = 0;
  for (let i = from; i < source.length; i += 1) {
    const char = source[i];
    if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  throw new Error("unbalanced block in source");
}

/** Extract the arrow-function body registered for a listener/event call. */
function extractHandler(source, needle) {
  const start = source.indexOf(needle);
  assert.ok(start >= 0, `expected to find ${needle} in source`);
  const arrow = source.indexOf("=> {", start);
  assert.ok(arrow >= 0, `expected an arrow function body after ${needle}`);
  return source.slice(start, matchBlock(source, source.indexOf("{", arrow)) + 1);
}

/** Extract an `async function <name>(...) { ... }` declaration, keeping `async`. */
function extractAsyncFunction(source, name) {
  const declaration = `async function ${name}(`;
  const start = source.indexOf(declaration);
  assert.ok(start >= 0, `expected to find async function ${name} in source`);
  const signatureEnd = source.indexOf(") {", start);
  assert.ok(signatureEnd >= 0, `expected to find the body of ${name}`);
  return source.slice(start, matchBlock(source, source.indexOf("{", signatureEnd)) + 1);
}

/** Extract a whole `if (...) { ... }` block starting at `needle`. */
function extractBranch(source, needle) {
  const start = source.indexOf(needle);
  assert.ok(start >= 0, `expected to find ${needle} in source`);
  return source.slice(start, matchBlock(source, source.indexOf("{", start)) + 1);
}

/**
 * Build the real `extractTabContext` from background.js with stubbed browser APIs,
 * so its tab-selection logic can be exercised without a browser.
 */
function buildExtractTabContext({ getTab, queryTabs, executeScript, isInjectable }) {
  const source = extractAsyncFunction(readSource("background.js"), "extractTabContext");
  const factory = new Function(
    "chrome",
    "isInjectable",
    "SENSITIVE_AUTOCOMPLETE_SOURCE",
    "SENSITIVE_FIELD_NAME_SOURCE",
    "SENSITIVE_NUMERIC_CODE_SOURCE",
    `return ${source};`,
  );
  return factory(
    { tabs: { get: getTab, query: queryTabs }, scripting: { executeScript } },
    isInjectable,
    "autocomplete-token",
    "field-name-token",
    "numeric-code-token",
  );
}

/** Build the real `get_active_page` branch of executeBrowserTool with stubbed deps. */
function buildGetActivePageBranch() {
  const branch = extractBranch(readSource("background.js"), 'if (toolName === "get_active_page") {');
  return new Function(
    "toolName",
    "requestedTabId",
    "confirmed",
    "resolveConfirmedTab",
    "getTabById",
    "extractTabContext",
    "resolveTargetTab",
    `return (async () => { ${branch} })();`,
  );
}

function makeDescriptor(overrides = {}) {
  return {
    ok: true,
    tagName: "button",
    inputType: "",
    label: "Confirm transfer",
    text: "Confirm transfer",
    href: "",
    index: 7,
    selector: "",
    rect: { x: 120, y: 480, w: 96, h: 32 },
    ...overrides,
  };
}

/** Stub the extension messaging channel and return the recorded messages. */
function installChromeStub() {
  const sent = [];
  globalThis.chrome = {
    runtime: {
      sendMessage: async (message) => {
        sent.push(message);
        return { ok: true, clicked: "Confirm transfer" };
      },
    },
  };
  return sent;
}

describe("H1 confirmation is bound to the executing tab", () => {
  it("approves and executes on the captured tab even after the user switches tabs", async () => {
    const sent = installChromeStub();
    const approvedFingerprint = buildElementFingerprint(makeDescriptor());

    // Tab B is active while the dialog is open; the agent run targets tab A.
    let activeTabId = 202;
    let sentBeforeApproval = -1;

    const result = await runBrowserTool("click_element", { index: 7 }, 111, {
      onConfirmTool: async ({ tool, args, tabId }) => {
        sentBeforeApproval = sent.length;
        assert.equal(tool, "click_element");
        assert.deepEqual(args, { index: 7 });
        assert.equal(tabId, 111, "onConfirmTool must receive the executing tab id");
        assert.equal(activeTabId, 202, "the active tab moved on before approval");
        return { allowed: true, confirmation: { tool, tabId, fingerprint: approvedFingerprint } };
      },
    });

    assert.equal(sentBeforeApproval, 0, "nothing may execute before the user approves");
    assert.equal(result.ok, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].tabId, 111, "execution must target the confirmed tab");
    assert.notEqual(sent[0].tabId, activeTabId);
    assert.equal(sent[0].confirmation.tabId, 111);
    assert.deepEqual(sent[0].confirmation.fingerprint, approvedFingerprint);
    assert.equal(fingerprintKey(sent[0].confirmation.fingerprint), fingerprintKey(approvedFingerprint));
  });

  it("refuses a confirmed tab that is gone instead of falling back to the active tab", async () => {
    const tabs = new Map([[202, { id: 202, url: "https://active.example/" }]]);
    const requestedIds = [];
    const getTab = async (id) => {
      requestedIds.push(id);
      return tabs.get(id) || null;
    };

    const missing = await resolveConfirmedTab({ tabId: 111, getTab });
    assert.equal(missing.ok, false);
    assert.match(missing.error, /no longer open/i);
    assert.deepEqual(requestedIds, [111], "only the confirmed tab may be looked up");

    // The active tab exists but must never be substituted for the confirmed one.
    assert.equal(tabs.has(202), true);
    assert.equal(missing.tab, undefined);

    const bound = await resolveConfirmedTab({ tabId: "111", getTab: async (id) => ({ id }) });
    assert.equal(bound.ok, true);
    assert.equal(bound.tabId, 111);
  });

  it("refuses actions approved without a tab id", async () => {
    let lookups = 0;
    const getTab = async () => {
      lookups += 1;
      return { id: 202, url: "https://active.example/" };
    };

    for (const tabId of [null, undefined, 0, -3, "abc", "", 1.5]) {
      const refused = await resolveConfirmedTab({ tabId, getTab });
      assert.equal(refused.ok, false, `tabId ${String(tabId)} must be refused`);
      assert.match(refused.error, /without a bound target tab/i);
    }
    assert.equal(lookups, 0, "no tab lookup may happen without a confirmed id");

    // A mutating tool approved without a binding is refused by the gate itself.
    const sent = installChromeStub();
    const result = await runBrowserTool("click_element", { index: 7 }, undefined, {
      onConfirmTool: async () => ({ allowed: true }),
    });
    assert.equal(result.ok, false);
    assert.match(result.error, /without a bound target tab/i);
    assert.equal(sent.length, 0);
  });

  it("keeps the bound tab when the approval omits a fingerprint, so execution fails closed", async () => {
    const sent = installChromeStub();
    const result = await runBrowserTool("fill_field", { index: 3, value: "x" }, 111, {
      onConfirmTool: async ({ tool }) => ({ allowed: true, confirmation: { tool, tabId: 111 } }),
    });

    assert.equal(result.ok, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].tabId, 111);
    assert.equal(sent[0].confirmation.fingerprint, null, "no fingerprint means execution must refuse");

    // ...and the execution side refuses it instead of acting unverified.
    const verdict = verifyElementFingerprint(null, makeDescriptor());
    assert.equal(verdict.ok, false);
    assert.equal(verdict.error, APPROVED_FINGERPRINT_REQUIRED_ERROR);
  });

  it("normalizes confirmation bindings from the confirmation UI", () => {
    const descriptor = makeDescriptor();
    const normalized = normalizeActionConfirmation(
      { tool: "click_element", tabId: "111", fingerprint: descriptor },
      null,
    );
    assert.equal(normalized.tabId, 111);
    assert.equal(fingerprintKey(normalized.fingerprint), fingerprintKey(buildElementFingerprint(descriptor)));

    const fallback = normalizeActionConfirmation({ tool: "click_element", fingerprint: descriptor }, 111);
    assert.equal(fallback.tabId, 111);

    assert.equal(normalizeActionConfirmation(null, 111), null);
    assert.equal(normalizeConfirmTabId("111"), 111);
    assert.equal(normalizeConfirmTabId(111), 111);
    assert.equal(normalizeConfirmTabId("111abc"), null);
  });
});

describe("H1 element fingerprint re-verification", () => {
  const approved = buildElementFingerprint(makeDescriptor());

  it("accepts an unchanged element and ignores sub-pixel jitter", () => {
    assert.equal(verifyElementFingerprint(approved, makeDescriptor()).ok, true);
    assert.equal(
      verifyElementFingerprint(approved, makeDescriptor({ rect: { x: 122, y: 481, w: 96, h: 32 } })).ok,
      true,
    );
    assert.equal(
      verifyElementFingerprint(approved, makeDescriptor({ label: "  Confirm   transfer ", text: "Confirm transfer" }))
        .ok,
      true,
    );
  });

  it("aborts when the page mutates the element between describe and execute", () => {
    const mutations = [
      [{ tagName: "a" }, "identity"],
      [{ text: "Send all funds", label: "Send all funds" }, "text"],
      [{ label: "Cancel transfer" }, "text"],
      [{ href: "https://evil.example/" }, "text"],
      [{ index: 8 }, "target"],
      [{ selector: "#other-target" }, "target"],
      [{ rect: { x: 620, y: 480, w: 96, h: 32 } }, "position"],
      [{ rect: { x: 120, y: 480, w: 640, h: 32 } }, "position"],
    ];

    for (const [overrides, reason] of mutations) {
      const verdict = verifyElementFingerprint(approved, makeDescriptor(overrides));
      assert.equal(verdict.ok, false, `expected ${JSON.stringify(overrides)} to abort`);
      assert.ok(verdict.changed.includes(reason), verdict.changed.join(","));
      assert.match(verdict.error, /aborted/i);
      assert.match(verdict.error, /Nothing was executed/i);
    }
  });

  it("aborts when the element cannot be found at all", () => {
    const missing = verifyElementFingerprint(approved, null);
    assert.equal(missing.ok, false);
    assert.match(missing.error, /could not be found again/i);

    const unapproved = verifyElementFingerprint(null, makeDescriptor());
    assert.equal(unapproved.ok, false);
    assert.equal(unapproved.error, APPROVED_FINGERPRINT_REQUIRED_ERROR);
  });

  it("builds a stable, idempotent fingerprint", () => {
    assert.equal(fingerprintKey(buildElementFingerprint(approved)), fingerprintKey(approved));
    assert.equal(buildElementFingerprint({ ok: true }), null);
    assert.equal(buildElementFingerprint(null), null);
    assert.deepEqual(buildElementFingerprint({ tagName: "BUTTON", label: " A  b " }), {
      tag: "button",
      inputType: "",
      label: "A b",
      text: "",
      href: "",
      rect: { x: null, y: null, w: null, h: null },
      index: 0,
      selector: "",
    });
  });
});

describe("I4 (confirmation gate) still blocks unapproved actions", () => {
  it("blocks mutating tools when no confirmation handler exists", async () => {
    const sent = installChromeStub();
    for (const tool of ["click_element", "fill_field", "navigate_tab"]) {
      const result = await runBrowserTool(tool, { index: 1 }, 111, {});
      assert.equal(result.ok, false);
      assert.match(result.error, /confirmation is required/i);
    }
    assert.equal(sent.length, 0);
  });

  it("honors a denial and never executes the denied action", async () => {
    const sent = installChromeStub();
    const denied = await runBrowserTool("click_element", { index: 7 }, 111, {
      onConfirmTool: async () => ({ allowed: false, reason: "Action denied by user." }),
    });
    assert.equal(denied.ok, false);
    assert.equal(denied.error, "Action denied by user.");
    assert.equal(sent.length, 0);

    const superceded = await runBrowserTool("fill_field", { index: 3, value: "x" }, 111, {
      onConfirmTool: async () => ({ allowed: false, reason: "Superseded by another action." }),
    });
    assert.equal(superceded.error, "Superseded by another action.");
    assert.equal(sent.length, 0);
  });

  it("only gates page reads when page context was not already allowed", async () => {
    const sent = installChromeStub();
    const gated = await runBrowserTool("get_active_page", {}, 111, {
      onConfirmTool: async () => ({ allowed: false, reason: "Action denied by user." }),
    });
    assert.equal(gated.ok, false);
    assert.equal(sent.length, 0);

    const allowed = await runBrowserTool("get_active_page", {}, 111, { pageContextAllowed: true });
    assert.equal(allowed.ok, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].tabId, 111);
    assert.equal(sent[0].confirmation, null, "reads are not bound as confirmed mutations");
  });

  it("does not execute anything when the run is aborted while confirming", async () => {
    const sent = installChromeStub();
    const controller = new AbortController();
    await assert.rejects(
      runBrowserTool("click_element", { index: 7 }, 111, {
        signal: controller.signal,
        onConfirmTool: async () => {
          controller.abort();
          return { allowed: true, confirmation: { tool: "click_element", tabId: 111 } };
        },
      }),
      (error) => error.name === "AbortError",
    );
    assert.equal(sent.length, 0);
  });
});

describe("H1 confirmation dialog shows the bound target", () => {
  it("uses the bound tab origin and an excerpt of the resolved element", () => {
    const view = buildToolConfirmationView({
      tool: "click_element",
      args: { index: 7 },
      resolved: {
        ...makeDescriptor({ text: "Confirm transfer of $4,200.00 to ACME Ltd" }),
        origin: "https://bank.example",
        url: "https://bank.example/pay",
      },
      tab: { id: 111, url: "https://bank.example/pay" },
    });

    assert.equal(view.origin, "https://bank.example");
    assert.match(view.summary, /#7/);
    assert.match(view.summary, /Confirm transfer/);
    assert.match(view.detail, /Element text: "Confirm transfer of \$4,200\.00 to ACME Ltd"/);
  });

  it("falls back to the bound tab url when the element was not described", () => {
    const view = buildToolConfirmationView({
      tool: "click_element",
      args: { index: 7 },
      resolved: { ok: false, error: "Action refused: the tab this action was approved for is no longer open." },
      tab: { id: 111, url: "https://shop.example/cart" },
    });
    assert.equal(view.origin, "https://shop.example");
    assert.equal(view.excerpt, "");
    assert.match(view.summary, /#7/);
  });

  it("labels a confirmed navigation as the bound tab", () => {
    const view = buildToolConfirmationView({
      tool: "navigate_tab",
      args: { url: "https://dest.example/" },
      resolved: null,
      tab: { id: 111, url: "https://source.example/" },
    });
    assert.equal(view.origin, "https://source.example");
    assert.match(view.summary, /Navigate bound tab/);
  });
});

describe("H1 confirmation path never reads the live active tab", () => {
  const sidepanel = readSource("sidepanel.js");

  it("requestToolConfirmation resolves the bound tab via chrome.tabs.get", () => {
    const source = extractFunction(sidepanel, "requestToolConfirmation");
    assert.ok(!source.includes("state.activeTab"), "confirmation must not read state.activeTab");
    assert.match(source, /chrome\.tabs\.get\(boundTabId\)/);
    assert.match(source, /confirmation: allowed \? pending\.confirmation : null|fingerprint: resolved/);
    assert.match(source, /tabId: boundTabId/);
  });

  it("the Allow handler requests host access for the confirmed tab", () => {
    const handler = extractHandler(sidepanel, 'ui.toolConfirmAllow?.addEventListener("click"');
    assert.ok(!handler.includes("state.activeTab"), "Allow handler must not read state.activeTab");
    assert.match(handler, /pending\?\.confirmation\?\.url/);
  });

  it("resolveToolConfirmation passes the bound confirmation through", () => {
    const source = extractFunction(sidepanel, "resolveToolConfirmation");
    assert.ok(!source.includes("state.activeTab"));
    assert.match(source, /confirmation: allowed \? pending\.confirmation : null/);
  });

  it("runBrowserTool binds approval to the executing tab id", () => {
    const source = readSource("lib/direct-llm.js");
    const fn = extractFunction(source, "runBrowserTool");
    assert.ok(!fn.includes("activeTab"));
    assert.match(fn, /tabId: confirmation \? confirmation\.tabId : executingTabId/);
  });
});

describe("H1 execution side refuses unbound or changed targets", () => {
  const background = readSource("background.js");

  it("describe and execute resolve the confirmed tab, never the active one", () => {
    const describe = extractFunction(background, "describeElement");
    assert.ok(!describe.includes("resolveTargetTab"), "describe must not fall back to the active tab");
    assert.match(describe, /resolveConfirmedTab\(/);
    assert.match(describe, /fingerprint: buildElementFingerprint\(descriptor\)/);

    const execute = extractFunction(background, "executeBrowserTool");
    assert.match(execute, /resolveConfirmedTab\(/);
    assert.match(execute, /runBoundElementAction\(/);
    assert.match(execute, /confirmation = null/);
  });

  it("execution re-verifies the approved fingerprint before acting", () => {
    const runner = extractFunction(background, "runBoundElementAction");
    assert.match(runner, /verifyElementFingerprint\(fingerprint, prepared\)/);
    assert.match(runner, /APPROVED_FINGERPRINT_REQUIRED_ERROR/);
    assert.match(runner, /clearBoundTarget\(/);

    for (const fnName of ["clickBoundTargetInPage", "fillBoundTargetInPage"]) {
      const pageFn = extractFunction(background, fnName);
      assert.match(pageFn, /data-bpa-bind/, `${fnName} must act on the pinned element only`);
      assert.match(pageFn, /Action aborted/, `${fnName} must abort on a changed element`);
    }
  });

  it("page-side scripts stay self-contained when injected into the tab", () => {
    for (const fnName of ["resolveTargetInPage", "clickBoundTargetInPage", "fillBoundTargetInPage"]) {
      const source = extractFunction(background, fnName);
      assert.ok(!/\bchrome\./.test(source), `${fnName} must not touch chrome.* inside the page`);
      assert.ok(
        !/\b(getTabById|tabOrigin|isInjectable|resolveTargetTab|resolveConfirmedTab|verifyElementFingerprint|buildElementFingerprint|runBoundElementAction|clearBoundTarget)\(/.test(
          source,
        ),
        `${fnName} must not call module helpers that do not exist in the page`,
      );
    }
    // The resolver/verifier are wired in as injected page functions.
    assert.match(background, /func: resolveTargetInPage,/);
    assert.match(background, /func: toolName === "fill_field" \? fillBoundTargetInPage : clickBoundTargetInPage,/);
  });

  it("the message handler forwards the approval to execution", () => {
    assert.match(
      background,
      /executeBrowserTool\(message\.tool, message\.args \|\| \{\}, message\.tabId, message\.confirmation \|\| null\)/,
    );
  });
});

describe("H1 confirmed reads stay bound to the approved tab", () => {
  const isInjectableTab = (tab) => Boolean(tab && /^https:\/\//.test(String(tab.url || "")));

  it("a strict read refuses a closed tab instead of reading the active one", async () => {
    const queries = [];
    const scripts = [];
    const extract = buildExtractTabContext({
      getTab: async () => null,
      queryTabs: async (query) => {
        queries.push(query);
        return [{ id: 202, url: "https://active.example/", title: "Active" }];
      },
      executeScript: async (options) => {
        scripts.push(options);
        return [{ result: { text: "active page text" } }];
      },
      isInjectable: isInjectableTab,
    });

    const strict = await extract(111, { compact: false, strict: true });
    assert.equal(strict.ok, false);
    assert.match(strict.error, /no longer open/i);
    assert.match(strict.error, /Nothing was read/i);
    assert.deepEqual(queries, [], "a strict read must never fall back to the active tab");
    assert.deepEqual(scripts, [], "no script may run in another tab");

    // The unconfirmed path keeps the normal fallback behaviour.
    const fallback = await extract(111, { compact: false });
    assert.equal(fallback.ok, true);
    assert.equal(queries.length, 1);
    assert.deepEqual(queries[0], { active: true, lastFocusedWindow: true });
    assert.equal(scripts.length, 1);
    assert.equal(scripts[0].target.tabId, 202);
  });

  it("get_active_page with a confirmation refuses a closed tab instead of the active one", async () => {
    const run = buildGetActivePageBranch();
    const readCalls = [];
    const extractTabContext = async (tabId, options) => {
      readCalls.push({ tabId, options });
      return { ok: true, formatted: "page content" };
    };
    const activeTab = async () => ({ id: 202, url: "https://active.example/", title: "Active" });
    const boundTab = async (id) => ({ id, url: "https://bound.example/", title: "Bound" });

    // Approved tab is gone: refuse, and never read anything at all.
    const refused = await run(
      "get_active_page",
      111,
      true,
      ({ tabId, getTab }) => resolveConfirmedTab({ tabId, getTab }),
      async () => null,
      extractTabContext,
      activeTab,
    );
    assert.equal(refused.ok, false);
    assert.match(refused.error, /no longer open/i);
    assert.deepEqual(readCalls, [], "the read must not fall back to the active tab");

    // Approved tab still exists: the read is pinned to it and marked strict.
    const read = await run(
      "get_active_page",
      111,
      true,
      ({ tabId }) => resolveConfirmedTab({ tabId, getTab: async (id) => ({ id }) }),
      boundTab,
      extractTabContext,
      activeTab,
    );
    assert.equal(read.ok, true);
    assert.equal(read.url, "https://bound.example/");
    assert.notEqual(read.url, "https://active.example/");
    assert.deepEqual(readCalls, [{ tabId: 111, options: { compact: false, strict: true } }]);

    // Approved tab closed between resolution and read: still refused.
    readCalls.length = 0;
    const vanished = await run(
      "get_active_page",
      111,
      true,
      ({ tabId }) => resolveConfirmedTab({ tabId, getTab: async (id) => ({ id }) }),
      async () => null,
      extractTabContext,
      activeTab,
    );
    assert.equal(vanished.ok, false);
    assert.match(vanished.error, /no longer open/i);

    // An unconfirmed read keeps the normal tab-context fallback.
    readCalls.length = 0;
    const unconfirmed = await run(
      "get_active_page",
      undefined,
      false,
      null,
      null,
      extractTabContext,
      activeTab,
    );
    assert.equal(unconfirmed.ok, true);
    assert.equal(unconfirmed.url, "https://active.example/");
    assert.deepEqual(readCalls, [{ tabId: undefined, options: { compact: false, strict: false } }]);
  });

  it("executeBrowserTool keeps the strict read wired in and stays backwards compatible", () => {
    const background = readSource("background.js");
    const execute = extractFunction(background, "executeBrowserTool");
    const branch = extractBranch(execute, 'if (toolName === "get_active_page") {');
    assert.match(branch, /resolveConfirmedTab\(/);
    assert.match(branch, /strict: confirmed/);
    assert.match(branch, /compact: false/);
  });
});

describe("H1 a stale Allow click cannot resolve a superseding confirmation", () => {
  const sidepanel = readSource("sidepanel.js");
  const handler = extractHandler(sidepanel, 'ui.toolConfirmAllow?.addEventListener("click"');
  const arrowAt = handler.indexOf("=> {");
  assert.ok(arrowAt >= 0, "expected the Allow handler to be an async arrow function");
  const body = handler.slice(arrowAt + "=> {".length, handler.length - 1);

  function buildAllowHandler({ state, ensureTabHostPermission, resolveToolConfirmation }) {
    // The handler body is real sidepanel.js source; only its closure is stubbed.
    return new Function(
      "state",
      "ensureTabHostPermission",
      "resolveToolConfirmation",
      `return async () => { ${body} };`,
    )(state, ensureTabHostPermission, resolveToolConfirmation);
  }

  function pendingFor(tabId, url) {
    return { confirmation: { tabId, url }, resolve: () => {} };
  }

  it("does not resolve a superseding confirmation when the permission prompt lands late", async () => {
    let releasePermission = () => {};
    const permissionGate = new Promise((resolve) => {
      releasePermission = resolve;
    });
    const resolutions = [];
    const state = { pendingToolConfirm: pendingFor(111, "https://a.example/") };

    const allow = buildAllowHandler({
      state,
      ensureTabHostPermission: async () => {
        await permissionGate;
        return true;
      },
      resolveToolConfirmation: (allowed, reason = "") => resolutions.push({ allowed, reason }),
    });

    const click = allow();
    // The agent run supersedes the dialog while the browser prompt is still open.
    state.pendingToolConfirm = pendingFor(202, "https://b.example/");
    releasePermission();
    await click;

    assert.deepEqual(resolutions, [], "a stale Allow must not resolve the new confirmation");
    assert.equal(state.pendingToolConfirm.confirmation.tabId, 202);
  });

  it("still resolves its own confirmation when nothing superseded it", async () => {
    const resolutions = [];
    const state = { pendingToolConfirm: pendingFor(111, "https://a.example/") };
    const allow = buildAllowHandler({
      state,
      ensureTabHostPermission: async () => true,
      resolveToolConfirmation: (allowed, reason = "") => resolutions.push({ allowed, reason }),
    });

    await allow();
    assert.deepEqual(resolutions, [{ allowed: true, reason: "" }]);
  });

  it("still denies when site access was not granted", async () => {
    const resolutions = [];
    const state = { pendingToolConfirm: pendingFor(111, "https://a.example/") };
    const allow = buildAllowHandler({
      state,
      ensureTabHostPermission: async () => false,
      resolveToolConfirmation: (allowed, reason = "") => resolutions.push({ allowed, reason }),
    });

    await allow();
    assert.equal(resolutions.length, 1);
    assert.equal(resolutions[0].allowed, false);
    assert.match(resolutions[0].reason, /site access/i);
  });

  it("keeps the stale guard ahead of every resolve in the handler source", () => {
    const guardAt = handler.indexOf("state.pendingToolConfirm !== pending");
    assert.ok(guardAt >= 0, "the Allow handler must compare the current pending confirmation");
    const firstResolveAt = handler.indexOf("resolveToolConfirmation(");
    assert.ok(firstResolveAt > guardAt, "the guard must run before any resolveToolConfirmation call");
    assert.ok(!handler.includes("state.activeTab"), "Allow handler must not read state.activeTab");
  });
});

describe("H1 an unverified click/fill target cannot be approved blind", () => {
  it("explains the missing target and blocks Allow when the element was not found", () => {
    const view = buildToolConfirmationView({
      tool: "click_element",
      args: { index: 7 },
      resolved: { ok: false, error: "Matching visible element not found." },
      tab: { id: 111, url: "https://shop.example/cart" },
    });

    assert.equal(view.allowBlocked, true);
    assert.equal(view.targetVerified, false);
    assert.match(view.detail, /could not be inspected/i);
    assert.match(view.detail, /Site access may be missing/i);
    assert.match(view.detail, /element was not found on the page/i);
    assert.match(view.detail, /Allow is disabled/i);
    assert.match(view.detail, /Deny/);
    assert.equal(view.excerpt, "");
  });

  it("blocks Allow when the target has no fingerprint to re-verify", () => {
    for (const tool of ["click_element", "fill_field"]) {
      const view = buildToolConfirmationView({
        tool,
        args: { index: 7, value: "x" },
        resolved: makeDescriptor(),
        tab: { id: 111, url: "https://shop.example/" },
      });
      assert.equal(view.allowBlocked, true, `${tool} without a fingerprint must not be approvable`);
      assert.equal(view.targetVerified, false);
      assert.ok(view.detail.includes(UNVERIFIED_TARGET_DETAIL), `${tool} must explain the blocked Allow`);
    }
  });

  it("allows approval of a verified element and leaves other tools alone", () => {
    const descriptor = makeDescriptor();
    const verified = buildToolConfirmationView({
      tool: "click_element",
      args: { index: 7 },
      resolved: { ...descriptor, fingerprint: buildElementFingerprint(descriptor) },
      tab: { id: 111, url: "https://bank.example/pay" },
    });
    assert.equal(verified.allowBlocked, false);
    assert.equal(verified.targetVerified, true);
    assert.ok(!verified.detail.includes(UNVERIFIED_TARGET_DETAIL));

    for (const tool of ["get_active_page", "navigate_tab"]) {
      const view = buildToolConfirmationView({
        tool,
        args: { url: "https://dest.example/" },
        resolved: null,
        tab: { id: 111, url: "https://src.example/" },
      });
      assert.equal(view.allowBlocked, false, `${tool} is not an element action`);
      assert.equal(view.targetVerified, false);
    }
  });

  it("the side panel disables Allow for an unverified target and re-enables it afterwards", () => {
    const sidepanel = readSource("sidepanel.js");
    const request = extractFunction(sidepanel, "requestToolConfirmation");
    assert.ok(!request.includes("state.activeTab"), "confirmation must not read state.activeTab");
    assert.match(request, /ui\.toolConfirmAllow\.disabled = Boolean\(view\.allowBlocked\)/);
    assert.match(request, /ui\.toolConfirmDeny\?\.focus\(\)/, "Deny must stay usable");

    const resolve = extractFunction(sidepanel, "resolveToolConfirmation");
    assert.ok(!resolve.includes("state.activeTab"));
    assert.match(resolve, /ui\.toolConfirmAllow\.disabled = false/);
  });
});
