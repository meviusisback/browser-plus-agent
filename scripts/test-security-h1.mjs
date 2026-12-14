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
