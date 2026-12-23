/**
 * Regression tests for the Ardia provider fixes:
 *  - prompts/snippets must tell agents to bind the active tab with
 *    `ardia browse here` instead of opening a new background tab;
 *  - the fast `/api/browse/status` poll must not wipe the last known Ardia
 *    status on the bridge's transient `ardia: null` tick (which caused the
 *    Ardia pill to alternate green/yellow every cache TTL).
 *
 * Usage: node --test scripts/test-ardia-fixes.mjs
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ARDIA_AGENT_SNIPPET, ARDIA_PROMPT_INSTRUCTION } from "../lib/ardia.js";
import { DEFAULTS } from "../lib/config.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readSource = (relativePath) => readFileSync(path.join(REPO_ROOT, relativePath), "utf8");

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

function extractAsyncFunction(source, name) {
  const declaration = `async function ${name}(`;
  const start = source.indexOf(declaration);
  assert.ok(start >= 0, `expected to find ${name}`);
  const signatureEnd = source.indexOf(") {", start);
  assert.ok(signatureEnd >= 0, `expected body for ${name}`);
  return source.slice(start, matchBlock(source, source.indexOf("{", signatureEnd)) + 1);
}

describe("Ardia active-tab guidance avoids opening a new tab", () => {
  for (const [label, text] of [
    ["prompt instruction", ARDIA_PROMPT_INSTRUCTION],
    ["agent snippet", ARDIA_AGENT_SNIPPET],
  ]) {
    it(`${label} binds the active tab first and warns against tab-opening commands`, () => {
      assert.match(text, /ardia browse here/);
      assert.match(text, /attachActiveTab\(\)/);
      assert.match(text, /Never use .*ardia browse open/);
      assert.match(text, /openTab\(\)/);
      assert.match(text, /withTab\(url\)/);
      assert.match(text, /ardia browse read <url>/);
      assert.match(text, /new (?:background )?tab/i);
    });
  }
});

describe("Ardia status poll does not flash yellow on transient null", () => {
  const SIDEPANEL = readSource("sidepanel.js");
  const functionSource = extractAsyncFunction(SIDEPANEL, "refreshBrowseStatus");

  function load() {
    const state = {
      bridgeOnline: true,
      settings: { mode: "native", bridgeUrl: DEFAULTS.bridgeUrl },
      browseStatus: null,
      ardiaStatus: { status: "ready", installed: true, tabCount: 2 },
      ardiaBridgeStale: false,
    };
    let nextResponse = null;
    const calls = { renderBrowsePill: 0, refreshArdiaEnvironment: 0, maybeFocus: 0 };
    const factory = new Function(
      "state",
      "DEFAULTS",
      "fetchBridgeJson",
      "renderBrowsePill",
      "refreshArdiaEnvironment",
      "maybeFocusNewRelayTab",
      `return ${functionSource};`,
    );
    const refreshBrowseStatus = factory(
      state,
      DEFAULTS,
      async () => nextResponse,
      () => {
        calls.renderBrowsePill += 1;
      },
      async () => {
        calls.refreshArdiaEnvironment += 1;
      },
      () => {
        calls.maybeFocus += 1;
      },
    );
    return {
      state,
      calls,
      refreshBrowseStatus,
      setResponse(response) {
        nextResponse = response;
      },
    };
  }

  it("keeps the last ready status when the bridge returns a transient null snapshot", async () => {
    const harness = load();
    const ready = harness.state.ardiaStatus;
    harness.setResponse({ ok: true, browse: { installed: true }, ardia: null });

    await harness.refreshBrowseStatus();

    assert.equal(harness.state.ardiaStatus, ready, "transient null must not wipe the ready status");
    assert.equal(harness.state.ardiaBridgeStale, false);
    assert.equal(harness.calls.renderBrowsePill, 1);
    assert.equal(harness.calls.refreshArdiaEnvironment, 1);
  });

  it("still applies real status objects (failure/ready) and old-bridge detection", async () => {
    const harness = load();
    const failure = { status: "cli-control-off", installed: true, message: "off" };
    harness.setResponse({ ok: true, browse: { installed: true }, ardia: failure });
    await harness.refreshBrowseStatus();
    assert.equal(harness.state.ardiaStatus, failure);

    harness.setResponse({ ok: true, browse: { installed: true } });
    await harness.refreshBrowseStatus();
    assert.equal(harness.state.ardiaBridgeStale, true);
    assert.equal(harness.state.ardiaStatus, failure, "old-bridge response keeps previous status object");
  });

  it("initializes to null only when no previous status exists", async () => {
    const harness = load();
    harness.state.ardiaStatus = null;
    harness.setResponse({ ok: true, browse: { installed: true }, ardia: null });
    await harness.refreshBrowseStatus();
    assert.equal(harness.state.ardiaStatus, null);
  });
});
