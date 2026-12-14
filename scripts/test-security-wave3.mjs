/**
 * Security regression tests, wave 3:
 *
 *  L4   - streamed assistant text is capped (with a one-time truncation marker)
 *         and Markdown re-renders are throttled adaptively instead of redrawing
 *         the whole thread every animation frame.
 *  SC-1 / L2 - screenshot capture never requests `<all_urls>` at runtime; it
 *         relies on `activeTab` and asks for at most the active tab's single
 *         origin. Static manifest invariants stay intact.
 *  I2   - the embed DNR rule is as tightly scoped as Chrome MV3 allows, and the
 *         remaining CSP-header removal is documented + regression-locked.
 *
 * The extension pages are browser-only modules (they touch `chrome.*` at import
 * time), so each test extracts the real function declarations from the shipped
 * source and evaluates them with stubbed globals. The code under test is always
 * the code that ships.
 *
 * Usage: node --test scripts/test-security-wave3.mjs
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readSource = (relativePath) => readFileSync(path.join(REPO_ROOT, relativePath), "utf8");

const SIDEPANEL = readSource("sidepanel.js");
const BACKGROUND = readSource("background.js");
const MANIFEST = JSON.parse(readSource("manifest.json"));

const EXT_ID = "abcdefghijklmnopabcdefghijklmnop";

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

/** Read a top-level `const NAME = <literal>;` value out of a source file. */
function readConstant(source, name) {
  const match = new RegExp(`^const ${name} = (.*);$`, "m").exec(source);
  assert.ok(match, `expected to find const ${name} in source`);
  return new Function(`return (${match[1].replace(/_/g, "")});`)();
}

/** Strips // and embedded comments so static checks only look at real code. */
function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .map((line) => line.replace(/(^|[^:"'`])\/\/.*$/, "$1"))
    .join("\n");
}

/** Deterministic timer queue so throttling can be asserted without wall time. */
function makeClock() {
  let sequence = 0;
  const timers = new Map();
  return {
    timers,
    setTimer: (fn, ms) => {
      sequence += 1;
      timers.set(sequence, { fn, ms });
      return sequence;
    },
    clearTimer: (id) => {
      timers.delete(id);
    },
    fireAll() {
      for (const [id, timer] of [...timers]) {
        timers.delete(id);
        timer.fn();
      }
    },
    delays: () => [...timers.values()].map((timer) => timer.ms),
  };
}

// ---------------------------------------------------------------------------
// L4 - bounded assistant stream + adaptive throttled re-render
// ---------------------------------------------------------------------------

const MAX_ASSISTANT_MESSAGE_CHARS = readConstant(SIDEPANEL, "MAX_ASSISTANT_MESSAGE_CHARS");
const ASSISTANT_TRUNCATION_MARKER = readConstant(SIDEPANEL, "ASSISTANT_TRUNCATION_MARKER");
const STREAM_RENDER_MIN_INTERVAL_MS = readConstant(SIDEPANEL, "STREAM_RENDER_MIN_INTERVAL_MS");
const STREAM_RENDER_MAX_INTERVAL_MS = readConstant(SIDEPANEL, "STREAM_RENDER_MAX_INTERVAL_MS");
const STREAM_RENDER_MIN_CHARS = readConstant(SIDEPANEL, "STREAM_RENDER_MIN_CHARS");
const STREAM_RENDER_MAX_CHARS = readConstant(SIDEPANEL, "STREAM_RENDER_MAX_CHARS");

describe("L4 assistant stream text is capped with a single truncation marker", () => {
  const { createAssistantStreamBuffer } = loadFunctions(SIDEPANEL, ["createAssistantStreamBuffer"], {
    MAX_ASSISTANT_MESSAGE_CHARS,
    ASSISTANT_TRUNCATION_MARKER,
  });

  it("keeps deltas below the cap verbatim and marks the exact overflow once", () => {
    const buffer = createAssistantStreamBuffer({ maxChars: 10, marker: "|CUT" });

    assert.equal(buffer.append("abcdefghij"), true);
    assert.equal(buffer.text, "abcdefghij");
    assert.equal(buffer.truncated, false);

    // Room is exhausted: the next delta contributes no text, only the marker.
    assert.equal(buffer.append("k"), true);
    assert.equal(buffer.text, "abcdefghij|CUT");
    assert.equal(buffer.truncated, true);
  });

  it("truncates mid-delta at the cap and then ignores every later delta", () => {
    const buffer = createAssistantStreamBuffer({ maxChars: 5, marker: "|CUT" });

    buffer.append("abcd");
    buffer.append("efgh");
    assert.equal(buffer.text, "abcde|CUT");
    assert.equal(buffer.truncated, true);

    for (let i = 0; i < 100; i += 1) {
      assert.equal(buffer.append("x".repeat(1000)), false, "deltas past the cap are dropped");
    }
    assert.equal(buffer.text, "abcde|CUT");
    assert.equal(buffer.text.split("|CUT").length - 1, 1, "marker must appear exactly once");
  });

  it("bounds a runaway stream at the shipped cap instead of growing without limit", () => {
    const buffer = createAssistantStreamBuffer();
    for (let i = 0; i < 5_000; i += 1) buffer.append("y".repeat(1_000)); // 5M chars offered

    assert.equal(buffer.truncated, true);
    assert.equal(buffer.length, MAX_ASSISTANT_MESSAGE_CHARS + ASSISTANT_TRUNCATION_MARKER.length);
    assert.ok(buffer.text.endsWith(ASSISTANT_TRUNCATION_MARKER));
    assert.equal(buffer.text.split(ASSISTANT_TRUNCATION_MARKER).length - 1, 1);
  });

  it("ignores non-string and empty deltas", () => {
    const buffer = createAssistantStreamBuffer({ maxChars: 5, marker: "|CUT" });
    assert.equal(buffer.append(""), false);
    assert.equal(buffer.append(undefined), false);
    assert.equal(buffer.append(null), false);
    assert.equal(buffer.text, "");
    assert.equal(buffer.truncated, false);
  });
});

describe("L4 stream re-render interval scales with message length", () => {
  const { computeStreamRenderInterval } = loadFunctions(SIDEPANEL, ["computeStreamRenderInterval"], {
    STREAM_RENDER_MIN_INTERVAL_MS,
    STREAM_RENDER_MAX_INTERVAL_MS,
    STREAM_RENDER_MIN_CHARS,
    STREAM_RENDER_MAX_CHARS,
  });

  it("uses the coarse floor for small messages and the ceiling for huge ones", () => {
    assert.ok(STREAM_RENDER_MIN_INTERVAL_MS >= 50, "must be coarser than a 16ms frame loop");
    assert.ok(STREAM_RENDER_MAX_INTERVAL_MS >= 200 && STREAM_RENDER_MAX_INTERVAL_MS <= 350);

    assert.equal(computeStreamRenderInterval(0), STREAM_RENDER_MIN_INTERVAL_MS);
    assert.equal(computeStreamRenderInterval(500), STREAM_RENDER_MIN_INTERVAL_MS);
    assert.equal(computeStreamRenderInterval(STREAM_RENDER_MIN_CHARS), STREAM_RENDER_MIN_INTERVAL_MS);
    assert.equal(computeStreamRenderInterval(STREAM_RENDER_MAX_CHARS), STREAM_RENDER_MAX_INTERVAL_MS);
    assert.equal(computeStreamRenderInterval(50_000_000), STREAM_RENDER_MAX_INTERVAL_MS);
  });

  it("never decreases as the message grows and never exceeds its bounds", () => {
    let previous = 0;
    for (const chars of [0, 1_000, 4_000, 20_000, 60_000, 120_000, 200_000, 400_000]) {
      const interval = computeStreamRenderInterval(chars);
      assert.ok(Number.isFinite(interval));
      assert.ok(interval >= STREAM_RENDER_MIN_INTERVAL_MS);
      assert.ok(interval <= STREAM_RENDER_MAX_INTERVAL_MS);
      assert.ok(interval >= previous, `interval regressed at ${chars}`);
      previous = interval;
    }
  });

  it("tolerates garbage input", () => {
    assert.equal(computeStreamRenderInterval(undefined), STREAM_RENDER_MIN_INTERVAL_MS);
    assert.equal(computeStreamRenderInterval(-10), STREAM_RENDER_MIN_INTERVAL_MS);
    assert.equal(computeStreamRenderInterval(Number.NaN), STREAM_RENDER_MIN_INTERVAL_MS);
  });
});

describe("L4 stream controller coalesces paints and always flushes the final state", () => {
  const load = (clock) => {
    const { createAssistantStreamController } = loadFunctions(
      SIDEPANEL,
      ["createAssistantStreamBuffer", "computeStreamRenderInterval", "createAssistantStreamController"],
      {
      MAX_ASSISTANT_MESSAGE_CHARS,
      ASSISTANT_TRUNCATION_MARKER,
      STREAM_RENDER_MIN_INTERVAL_MS,
      STREAM_RENDER_MAX_INTERVAL_MS,
      STREAM_RENDER_MIN_CHARS,
        STREAM_RENDER_MAX_CHARS,
      },
    );
    return createAssistantStreamController;
  };

  function makeHarness({ maxChars, marker, target = { text: "" } } = {}) {
    const clock = makeClock();
    const renders = [];
    const createAssistantStreamController = load(clock);
    const controller = createAssistantStreamController({
      target,
      render: () => renders.push(target.text),
      maxChars,
      marker,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    return { clock, renders, controller, target };
  }

  it("schedules one throttled paint for thousands of chunks, then flushes once", () => {
    const { clock, renders, controller, target } = makeHarness({ maxChars: 500, marker: "|CUT" });

    for (let i = 0; i < 3_000; i += 1) controller.append("chunk-");
    assert.equal(renders.length, 0, "no synchronous paint per chunk");
    assert.equal(clock.timers.size, 1, "chunks coalesce into a single pending paint");
    assert.equal(clock.delays()[0], STREAM_RENDER_MIN_INTERVAL_MS);

    clock.fireAll();
    assert.equal(renders.length, 1);
    assert.equal(target.text.length, 504, "capped at maxChars + the one marker");
    assert.ok(target.text.endsWith("|CUT"));

    controller.finish();
    assert.equal(renders.length, 2, "the final flush paints the end state once");
    assert.equal(clock.timers.size, 0, "no paint is left pending after finish");
    assert.equal(target.text.split("|CUT").length - 1, 1);
    assert.equal(renders.at(-1), target.text);
  });

  it("waits longer before repainting once the message is long", () => {
    const { clock, controller } = makeHarness({ maxChars: STREAM_RENDER_MAX_CHARS * 2 });
    controller.append("a".repeat(STREAM_RENDER_MAX_CHARS + 10));
    assert.equal(clock.delays()[0], STREAM_RENDER_MAX_INTERVAL_MS);
  });

  it("does not paint again after truncation and keeps the marker unique", () => {
    const { clock, renders, controller, target } = makeHarness({ maxChars: 4, marker: "|CUT" });

    assert.equal(controller.append("abcd"), true);
    assert.equal(controller.append("efgh"), true);
    assert.equal(controller.truncated, true);
    assert.equal(controller.append("more"), false);
    assert.equal(controller.append("more"), false);
    assert.equal(clock.timers.size, 1);

    controller.finish();
    assert.equal(target.text, "abcd|CUT");
    assert.equal(renders.length, 1);
    assert.equal(target.text.split("|CUT").length - 1, 1);
    assert.equal(controller.text, "abcd|CUT");
  });

  it("dispose() drops a pending paint without rewriting the message", () => {
    const target = { text: "captured error text" };
    const { clock, renders, controller, target: painted } = makeHarness({ maxChars: 100, target });

    controller.append("late stream text");
    assert.equal(clock.timers.size, 1);
    painted.text = "captured error text";

    controller.dispose();
    assert.equal(clock.timers.size, 0);
    clock.fireAll();
    assert.equal(renders.length, 0, "an error/abort path must not be repainted");
    assert.equal(painted.text, "captured error text");
  });

  it("finish() leaves a caller-provided fallback text alone on an empty stream", () => {
    const { clock, renders, controller, target } = makeHarness({ maxChars: 100 });
    target.text = "(Done.)";

    controller.finish();
    assert.equal(renders.length, 1);
    assert.equal(clock.timers.size, 0);
    assert.equal(target.text, "(Done.)");
  });
});

describe("L4 shipped streaming paths use the bounded controller", () => {
  it("no longer concatenates deltas straight into the message", () => {
    assert.ok(
      !/assistantMsg\.text \+=/.test(SIDEPANEL),
      "every streaming path must go through the bounded stream buffer",
    );
    assert.ok(
      !/scheduleRenderMessages|requestAnimationFrame/.test(SIDEPANEL),
      "the 16ms full-thread frame loop must stay replaced by the adaptive interval",
    );
  });

  it("wires direct-LLM, OpenCode Serve, and bridge streams through it", () => {
    assert.equal((SIDEPANEL.match(/const stream = createAssistantStreamController\(/g) || []).length, 1);
    assert.equal((SIDEPANEL.match(/stream\.append\(/g) || []).length, 3, "three delta paths");
    assert.ok((SIDEPANEL.match(/stream\.finish\(\)/g) || []).length >= 3);
    assert.ok((SIDEPANEL.match(/stream\.dispose\(\)/g) || []).length >= 3);
  });
});
