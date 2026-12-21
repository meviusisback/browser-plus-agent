/**
 * Persistent warm CLI worker tests (zero dependencies, built-in node:test).
 *
 * Every "CLI" here is a tiny inline Node script written to a temp dir and made
 * executable, so the pool exercises real child-process stdio IPC (spawn, stdin
 * writes, NDJSON framing, process-tree kill) without needing network or API keys.
 *
 * Usage: node --test scripts/test-persistent-workers.mjs
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";

import {
  DEFAULT_MAX_CONFIG_VARIANTS,
  DEFAULT_WORKER_IDLE_TTL_MS,
  MAX_LINE_BUFFER_CHARS,
  PERSISTENT_WORKER_AGENTS,
  createPersistentWorkerPool,
  isPersistentWorkerAgent,
  makeWorkerConfigKey,
} from "../bridge/persistent-workers.mjs";

// ---------------------------------------------------------------------------
// Harness helpers
// ---------------------------------------------------------------------------

const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "bpa-persistent-workers-"));
const homeDir = path.join(tmpRoot, "home");
mkdirSync(homeDir, { recursive: true });

/** @type {Array<ReturnType<typeof createPersistentWorkerPool>>} */
const pools = [];

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, { timeoutMs = 4000, stepMs = 20 } = {}) {
  const started = Date.now();
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() - started > timeoutMs) return false;
    await delay(stepMs);
  }
}

function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

let dirSeq = 0;

/** Write fake CLI scripts into their own directory and return it. */
function makeBinDir(scripts) {
  dirSeq += 1;
  const dir = path.join(tmpRoot, `bin-${dirSeq}`);
  mkdirSync(dir, { recursive: true });
  for (const [name, source] of Object.entries(scripts)) {
    const file = path.join(dir, `${name}.mjs`);
    writeFileSync(file, source, { mode: 0o755 });
    chmodSync(file, 0o755);
  }
  return dir;
}

function findBinaryIn(dir) {
  return (names) => {
    for (const name of names) {
      const candidate = path.join(dir, `${name}.mjs`);
      if (existsSync(candidate)) return candidate;
    }
    return null;
  };
}

function makePool({ binDir, idleTtlMs = 10 * 60 * 1000, screenshotTmpDir = "", maxConfigVariants } = {}) {
  const pool = createPersistentWorkerPool({
    findBinary: findBinaryIn(binDir),
    buildChildEnv: () => ({ ...process.env, PATH: process.env.PATH || "" }),
    homeDir,
    screenshotTmpDir,
    idleTtlMs,
    ...(maxConfigVariants !== undefined ? { maxConfigVariants } : {}),
  });
  pools.push(pool);
  return pool;
}

function readLogLines(dir, file) {
  const target = path.join(dir, file);
  if (!existsSync(target)) return [];
  return readFileSync(target, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return line;
      }
    });
}

/**
 * Fake CLIs log their argv/env from inside the child, which starts a tick after spawn,
 * so warmup resolving only guarantees "process spawned", not "child ran a line yet".
 */
async function waitForLog(dir, file, min = 1) {
  const ready = await waitFor(() => readLogLines(dir, file).length >= min);
  assert.equal(ready, true, `expected ${file} in ${dir} to have ${min} line(s)`);
  return readLogLines(dir, file);
}

// ---------------------------------------------------------------------------
// Fake CLI scripts
// ---------------------------------------------------------------------------

const FAKE_CLAUDE = `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";

fs.appendFileSync(new URL("./claude-argv.log", import.meta.url), JSON.stringify(process.argv.slice(2)) + "\\n");
const out = (payload) => process.stdout.write(JSON.stringify(payload) + "\\n");
const sessionId = "claude-sess-" + process.pid;

out({ type: "system", subtype: "init", session_id: sessionId });

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let ev;
  try { ev = JSON.parse(line); } catch { return; }
  if (ev.type !== "user") return;
  const text = String((ev.message && ev.message.content) || "");
  fs.appendFileSync(new URL("./claude-prompt.log", import.meta.url), JSON.stringify(text) + "\\n");
  if (text.includes("HANG")) return;
  out({ type: "stream_event", session_id: sessionId, event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "Read" } } });
  out({ type: "stream_event", session_id: sessionId, event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Hel" } } });
  out({ type: "stream_event", session_id: sessionId, event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "lo" } } });
  out({ type: "assistant", session_id: sessionId, message: { role: "assistant", content: [ { type: "text", text: "Hello" }, { type: "tool_use", id: "toolu_1", name: "Read" } ] } });
  out({ type: "result", session_id: sessionId, subtype: "success", is_error: false, result: "Hello" });
});
rl.on("close", () => process.exit(0));
`;

const FAKE_PI = `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";

const name = "pi";
fs.appendFileSync(new URL("./" + name + "-argv.log", import.meta.url), JSON.stringify(process.argv.slice(2)) + "\\n");
fs.appendFileSync(new URL("./" + name + "-env.log", import.meta.url), JSON.stringify({ PI_OFFLINE: process.env.PI_OFFLINE || "" }) + "\\n");
const out = (payload) => process.stdout.write(JSON.stringify(payload) + "\\n");

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let ev;
  try { ev = JSON.parse(line); } catch { return; }
  if (ev.type === "abort") {
    // Log the abort, then stay alive so the pool's grace timer is what reaps us.
    fs.appendFileSync(new URL("./" + name + "-abort.log", import.meta.url), "abort\\n");
    return;
  }
  if (ev.type !== "prompt") return;
  fs.appendFileSync(new URL("./" + name + "-prompt.log", import.meta.url), JSON.stringify(ev) + "\\n");
  const text = String(ev.message || "");
  if (text.includes("HANG")) return;
  out({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "hmm" } });
  out({ type: "tool_execution_start", toolName: "browse_read" });
  out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Pi" } });
  out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "ng" } });
  out({ type: "message_end", message: { role: "assistant", content: [ { type: "text", text: "Ping" } ] } });
  out({ type: "agent_end" });
});
rl.on("close", () => process.exit(0));
`;

const FAKE_PI_SLOW = `#!/usr/bin/env node
import readline from "node:readline";
const out = (payload) => process.stdout.write(JSON.stringify(payload) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let ev;
  try { ev = JSON.parse(line); } catch { return; }
  if (ev.type !== "prompt") return;
  setTimeout(() => {
    out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "S" } });
    out({ type: "message_end", message: { role: "assistant", content: [ { type: "text", text: "S" } ] } });
    out({ type: "agent_end" });
  }, 180);
});
rl.on("close", () => process.exit(0));
`;

const FAKE_AGY = `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";

fs.appendFileSync(new URL("./agy-argv.log", import.meta.url), JSON.stringify(process.argv.slice(2)) + "\\n");
const out = (payload) => process.stdout.write(JSON.stringify(payload) + "\\n");
const sessionId = "agy-" + process.pid;
let step = 0;
out({ event: "init", conversation_id: sessionId, init: { cwd: "/tmp", tools: [] } });

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let ev;
  try { ev = JSON.parse(line); } catch { return; }
  if (ev.event !== "user" || ev.message?.role !== "user") return;
  const content = String(ev.message.content || "");
  if (content.includes("FAIL")) {
    out({ event: "result", result: { conversation_id: sessionId, status: "ERROR", response: "", error: "denied" } });
    return;
  }
  if (content.includes("TOOL")) {
    step += 1;
    out({ event: "step_update", step_update: { conversation_id: sessionId, step_index: step, state: "ACTIVE", step_type: "tool", tool_name: "read_file" } });
    out({ event: "step_update", step_update: { conversation_id: sessionId, step_index: step, state: "DONE", step_type: "tool", tool_name: "read_file" } });
  }
  step += 1;
  out({ event: "step_update", step_update: { conversation_id: sessionId, step_index: step, state: "ACTIVE", step_type: "agent_response", text_delta: "Al" } });
  out({ event: "step_update", step_update: { conversation_id: sessionId, step_index: step, state: "DONE", step_type: "agent_response", text_delta: "pha" } });
  out({ event: "result", result: { conversation_id: sessionId, status: "SUCCESS", response: "Alpha" } });
});
rl.on("close", () => process.exit(0));
`;

const FAKE_CODEX = `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";

const name = "codex";
fs.appendFileSync(new URL("./" + name + "-argv.log", import.meta.url), JSON.stringify(process.argv.slice(2)) + "\\n");
const out = (payload) => process.stdout.write(JSON.stringify(payload) + "\\n");
const threadId = "thr_" + process.pid;
let turns = 0;

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  fs.appendFileSync(new URL("./" + name + "-rpc.log", import.meta.url), JSON.stringify(msg) + "\\n");
  const method = msg.method;
  if (method === "initialize") {
    out({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, userAgent: "fake-codex" } });
    return;
  }
  if (method === "initialized") return;
  if (method === "thread/start" || method === "thread/resume") {
    out({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: threadId } } });
    return;
  }
  if (method === "turn/start") {
    turns += 1;
    out({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-" + turns } } });
    const first = String((msg.params && msg.params.input && msg.params.input[0] && msg.params.input[0].text) || "");
    if (first.includes("HANG")) return;
    out({ jsonrpc: "2.0", method: "item/started", params: { item: { type: "command_execution", command: "ls" } } });
    out({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { delta: "Co" } });
    out({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { delta: "dex" } });
    out({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: "turn-" + turns, status: "completed" } } });
    return;
  }
  if (method === "turn/interrupt") {
    fs.appendFileSync(new URL("./" + name + "-interrupt.log", import.meta.url), JSON.stringify(msg.params) + "\\n");
    out({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
rl.on("close", () => process.exit(0));
`;

const BROKEN_CODEX = `#!/usr/bin/env node
process.stderr.write("codex: app-server subcommand not supported in this build\\n");
process.exit(7);
`;

const CRASHING_CLAUDE = `#!/usr/bin/env node
import readline from "node:readline";

process.stderr.write("boom: runtime crashed before first token\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", () => process.exit(1));
rl.on("close", () => process.exit(1));
`;

after(async () => {
  for (const pool of pools) {
    await pool.shutdownAll().catch(() => {});
  }
  rmSync(tmpRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("persistent worker registry", () => {
  it("exposes exactly the persistent-capable agents", () => {
    assert.deepEqual([...PERSISTENT_WORKER_AGENTS].sort(), ["agy", "claude", "codex", "omp", "pi"]);
    assert.equal(isPersistentWorkerAgent("claude"), true);
    assert.equal(isPersistentWorkerAgent("codex"), true);
    assert.equal(isPersistentWorkerAgent("opencode"), false);
    assert.equal(isPersistentWorkerAgent(""), false);
    assert.equal(makeWorkerConfigKey("claude", "m", "p", "high"), "claude|m|p|high");
    assert.equal(makeWorkerConfigKey("pi"), "pi|||");
    assert.ok(MAX_LINE_BUFFER_CHARS >= 1024 * 1024);
  });

  it("requires a findBinary function", () => {
    assert.throws(() => createPersistentWorkerPool({}), /findBinary/);
  });
});

describe("claude-stream-json worker", () => {
  const binDir = makeBinDir({ claude: FAKE_CLAUDE });
  const shotsDir = path.join(tmpRoot, "shots");

  it("warms up, reuses the same PID, never duplicates partial text, and recycles on New chat", async () => {
    const pool = makePool({ binDir, screenshotTmpDir: shotsDir });

    const warm = await pool.warmup({ agentId: "claude", model: "sonnet", reasoning: "max" });
    assert.equal(warm.ok, true, warm.error);
    assert.equal(warm.warm, true);
    assert.equal(warm.mode, "claude-stream-json");
    assert.ok(warm.pid > 0);
    const pid1 = warm.pid;

    const argv = (await waitForLog(binDir, "claude-argv.log")).at(-1);
    assert.deepEqual(argv, [
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--include-partial-messages",
      "--verbose",
      "--model",
      "sonnet",
      "--effort",
      "high",
      "--add-dir",
      shotsDir,
    ]);

    // Warming the same config again must refresh, not respawn.
    const warmAgain = await pool.warmup({ agentId: "claude", model: "sonnet", reasoning: "max" });
    assert.equal(warmAgain.reused, true);
    assert.equal(warmAgain.pid, pid1);

    const deltas = [];
    const statuses = [];
    const sessions = [];
    const turn1 = await pool.runTurn({
      agentId: "claude",
      message: "hello",
      model: "sonnet",
      reasoning: "max",
      requestId: "req-1",
      onDelta: (text) => deltas.push(text),
      onStatus: (text) => statuses.push(text),
      onSessionId: (id) => sessions.push(id),
    });

    assert.equal(turn1.usedWarmWorker, true);
    assert.equal(turn1.emittedAnyText, true);
    assert.equal(deltas.join(""), "Hello", "assistant text must not duplicate streamed deltas");
    assert.equal(statuses.length, 1, "tool status must be deduplicated across stream_event + assistant");
    assert.match(statuses[0], /Using tool: Read/);
    assert.match(turn1.sessionId, /^claude-sess-\d+$/);
    assert.deepEqual(sessions.at(-1), turn1.sessionId);
    assert.equal(pool.getStats().workers[0].pid, pid1);

    // Turn 2 continues the same conversation on the same warm process.
    const turn2 = await pool.runTurn({
      agentId: "claude",
      message: "again",
      sessionId: turn1.sessionId,
      model: "sonnet",
      reasoning: "max",
      requestId: "req-2",
      onDelta: () => {},
    });
    assert.equal(turn2.usedWarmWorker, true);
    assert.equal(pool.getStats().workers[0].pid, pid1);
    assert.equal(pool.getStats().workers.length, 1);

    // "New chat" (sessionId "") must never bleed the old conversation into the new one.
    const turn3 = await pool.runTurn({
      agentId: "claude",
      message: "fresh",
      sessionId: "",
      model: "sonnet",
      reasoning: "max",
      requestId: "req-3",
      onDelta: () => {},
    });
    assert.equal(turn3.usedWarmWorker, false);
    assert.notEqual(turn3.sessionId, turn1.sessionId);
    const newPid = pool.getStats().workers[0].pid;
    assert.notEqual(newPid, pid1);
    assert.equal(await waitFor(() => !isAlive(pid1)), true, "previous conversation worker must be reaped");

    assert.equal(await pool.shutdownAll(), 1);
    assert.equal(pool.getStats().total, 0);
  });

  it("points a pre-warmed worker at materialised screenshot paths", async () => {
    const shotDir = makeBinDir({ claude: FAKE_CLAUDE });
    const shotsRoot = path.join(tmpRoot, "shots-for-prompt");
    const pool = makePool({ binDir: shotDir, screenshotTmpDir: shotsRoot });
    assert.equal((await pool.warmup({ agentId: "claude" })).ok, true);

    await pool.runTurn({
      agentId: "claude",
      message: "describe the screenshot",
      requestId: "req-shot",
      imageFiles: [{ path: "/tmp/bpa-shot-1.png", mimeType: "image/png", base64: "AAAA" }],
    });

    const prompt = (await waitForLog(shotDir, "claude-prompt.log")).at(-1);
    assert.match(prompt, /use the Read tool to inspect these local image files/i);
    assert.match(prompt, /\/tmp\/bpa-shot-1\.png/);
    assert.ok(prompt.endsWith("describe the screenshot"));
    await pool.shutdownAll();
  });

  it("supports add-dir only when a screenshot dir is configured", async () => {
    const bareDir = makeBinDir({ claude: FAKE_CLAUDE });
    const pool = makePool({ binDir: bareDir });
    const warm = await pool.warmup({ agentId: "claude" });
    assert.equal(warm.ok, true);
    const argv = (await waitForLog(bareDir, "claude-argv.log")).at(-1);
    assert.deepEqual(argv, [
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--include-partial-messages",
      "--verbose",
    ]);
    await pool.shutdownAll();
  });
});

describe("pi-rpc worker", () => {
  const binDir = makeBinDir({ pi: FAKE_PI });

  it("writes stream-json prompts, streams deltas and statuses, and aborts over stdin", async () => {
    const pool = makePool({ binDir });

    const warm = await pool.warmup({ agentId: "pi", model: "gpt-x", reasoning: "low" });
    assert.equal(warm.ok, true, warm.error);
    assert.equal(warm.mode, "pi-rpc");
    const pid = warm.pid;

    assert.deepEqual((await waitForLog(binDir, "pi-argv.log")).at(-1), [
      "--mode",
      "rpc",
      "--model",
      "gpt-x",
      "--thinking",
      "low",
    ]);
    assert.equal((await waitForLog(binDir, "pi-env.log")).at(-1).PI_OFFLINE, "1", "PI_OFFLINE must be set");

    const deltas = [];
    const statuses = [];
    const turn1 = await pool.runTurn({
      agentId: "pi",
      message: "hello",
      model: "gpt-x",
      reasoning: "low",
      requestId: "req-pi-1",
      onDelta: (text) => deltas.push(text),
      onStatus: (text) => statuses.push(text),
    });

    assert.equal(turn1.usedWarmWorker, true);
    assert.equal(turn1.emittedAnyText, true);
    assert.equal(deltas.join(""), "Ping", "message_end fallback must not duplicate delta text");
    assert.deepEqual(statuses, ["Thinking…", "Using tool: browse_read"]);

    const prompt = readLogLines(binDir, "pi-prompt.log").at(-1);
    assert.equal(prompt.type, "prompt");
    assert.equal(prompt.id, "req-pi-1");
    assert.equal(prompt.message, "hello");
    assert.equal("images" in prompt, false);

    // Boolean continuation (pi --continue semantics): same worker, same PID.
    const turn2 = await pool.runTurn({
      agentId: "pi",
      message: "again",
      sessionId: "conversation-1",
      model: "gpt-x",
      reasoning: "low",
      requestId: "req-pi-2",
    });
    assert.equal(turn2.usedWarmWorker, true);
    assert.equal(pool.getStats().workers[0].pid, pid);

    // Abort: the RPC worker gets `{type:"abort"}` on stdin and the turn rejects.
    const controller = new AbortController();
    const aborted = pool
      .runTurn({
        agentId: "pi",
        message: "HANG",
        sessionId: "conversation-1",
        model: "gpt-x",
        reasoning: "low",
        requestId: "req-pi-3",
        signal: controller.signal,
      })
      .then(
        () => null,
        (error) => error,
      );
    await delay(120);
    controller.abort();
    const abortError = await aborted;
    assert.ok(abortError, "aborted turn must reject");
    assert.equal(abortError.name, "AbortError");
    assert.equal(await waitFor(() => readLogLines(binDir, "pi-abort.log").length > 0), true);
    assert.deepEqual(readLogLines(binDir, "pi-abort.log"), ["abort"]);
    assert.equal(await waitFor(() => !isAlive(pid)), true);

    await pool.shutdownAll();
  });

  it("sends image payloads for rpc turns", async () => {
    const imageDir = makeBinDir({ pi: FAKE_PI });
    const pool = makePool({ binDir: imageDir });
    const warm = await pool.warmup({ agentId: "pi" });
    assert.equal(warm.ok, true);

    await pool.runTurn({
      agentId: "pi",
      message: "look at this",
      requestId: "req-img",
      imageFiles: [{ path: "/tmp/shot.png", mimeType: "image/png", base64: "AAAA" }],
    });

    const prompt = readLogLines(imageDir, "pi-prompt.log").at(-1);
    assert.deepEqual(prompt.images, [{ type: "image", data: "AAAA", mimeType: "image/png" }]);
    await pool.shutdownAll();
  });

  it("drives omp with --mode rpc: --profile=/--model=/--thinking= flags", async () => {
    const ompDir = makeBinDir({ omp: FAKE_PI.replace(/"pi"/g, '"omp"') });
    const pool = makePool({ binDir: ompDir });
    const warm = await pool.warmup({ agentId: "omp", model: "m1", profile: "sre", reasoning: "high" });
    assert.equal(warm.ok, true, warm.error);
    assert.deepEqual((await waitForLog(ompDir, "omp-argv.log")).at(-1), [
      "--mode",
      "rpc",
      "--profile=sre",
      "--model=m1",
      "--thinking=high",
    ]);
    await pool.shutdownAll();
  });
});

describe("agy-stream-json worker", () => {
  const binDir = makeBinDir({ agy: FAKE_AGY });

  it("streams deltas and stays warm across turns", async () => {
    const pool = makePool({ binDir });
    const warm = await pool.warmup({ agentId: "agy", model: "g-1", profile: "review", reasoning: "medium" });
    assert.equal(warm.ok, true, warm.error);
    assert.equal(warm.mode, "agy-stream-json");
    const pid = warm.pid;

    assert.deepEqual((await waitForLog(binDir, "agy-argv.log")).at(-1), [
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--agent",
      "review",
      "--model",
      "g-1",
      "--effort",
      "medium",
    ]);

    const deltas = [];
    const turn1 = await pool.runTurn({
      agentId: "agy",
      message: "one",
      model: "g-1",
      profile: "review",
      reasoning: "medium",
      requestId: "req-agy-1",
      onDelta: (text) => deltas.push(text),
    });
    assert.equal(turn1.usedWarmWorker, true);
    assert.equal(deltas.join(""), "Alpha");
    assert.match(turn1.sessionId, /^agy-\d+$/);

    const deltas2 = [];
    const turn2 = await pool.runTurn({
      agentId: "agy",
      message: "two",
      sessionId: turn1.sessionId,
      model: "g-1",
      profile: "review",
      reasoning: "medium",
      requestId: "req-agy-2",
      onDelta: (text) => deltas2.push(text),
    });
    assert.equal(turn2.usedWarmWorker, true);
    assert.equal(deltas2.join(""), "Alpha");
    assert.equal(pool.getStats().workers[0].pid, pid);
    assert.equal(pool.getStats().total, 1);

    await pool.shutdownAll();
  });

  it("reports tool status and a terminal ERROR result", async () => {
    const pool = makePool({ binDir });
    try {
      const statuses = [];
      const deltas = [];
      const ok = await pool.runTurn({
        agentId: "agy",
        message: "TOOL please",
        requestId: "req-agy-tool",
        onDelta: (text) => deltas.push(text),
        onStatus: (text) => statuses.push(text),
      });
      assert.equal(ok.emittedAnyText, true);
      assert.deepEqual(statuses, ["Using tool: read_file"]);
      assert.equal(deltas.join(""), "Alpha");

      await assert.rejects(
        () => pool.runTurn({ agentId: "agy", message: "FAIL please", requestId: "req-agy-fail" }),
        /denied/,
      );
    } finally {
      await pool.shutdownAll();
    }
  });
});

describe("codex-app-server worker", () => {
  const binDir = makeBinDir({ codex: FAKE_CODEX });

  it("completes the initialize handshake and reuses one thread across turns", async () => {
    const pool = makePool({ binDir });
    const warm = await pool.warmup({ agentId: "codex", reasoning: "max", profile: "fast" });
    assert.equal(warm.ok, true, warm.error);
    assert.equal(warm.mode, "codex-app-server");
    const pid = warm.pid;

    assert.deepEqual(readLogLines(binDir, "codex-argv.log").at(-1), [
      "-c",
      "profile=fast",
      "-c",
      "model_reasoning_effort=high",
      "app-server",
    ]);

    await waitFor(() => readLogLines(binDir, "codex-rpc.log").length >= 2);
    const rpcLog = readLogLines(binDir, "codex-rpc.log");
    assert.equal(rpcLog[0].method, "initialize");
    assert.equal(rpcLog[0].id, 1, "initialize must be JSON-RPC id 1");
    assert.deepEqual(rpcLog[0].params.clientInfo.name, "browse-plus-agent");
    assert.equal(rpcLog[1].method, "initialized");
    assert.equal(pool.getStats().workers[0].initialized, true);

    const deltas = [];
    const statuses = [];
    const turn1 = await pool.runTurn({
      agentId: "codex",
      message: "hi",
      reasoning: "max",
      profile: "fast",
      requestId: "req-codex-1",
      onDelta: (text) => deltas.push(text),
      onStatus: (text) => statuses.push(text),
    });

    assert.equal(turn1.usedWarmWorker, true);
    assert.equal(deltas.join(""), "Codex");
    assert.deepEqual(statuses, ["Using tool: ls"]);
    assert.match(turn1.sessionId, /^thr_\d+$/);

    const turnStart = readLogLines(binDir, "codex-rpc.log").filter((msg) => msg.method === "turn/start");
    assert.equal(turnStart.length, 1);
    assert.equal(turnStart[0].params.threadId, turn1.sessionId);
    assert.deepEqual(turnStart[0].params.input, [{ type: "text", text: "hi" }]);
    assert.equal(turnStart[0].params.effort, "high");

    const turn2 = await pool.runTurn({
      agentId: "codex",
      message: "again",
      sessionId: turn1.sessionId,
      reasoning: "max",
      profile: "fast",
      requestId: "req-codex-2",
    });
    assert.equal(turn2.usedWarmWorker, true);
    assert.equal(pool.getStats().workers[0].pid, pid);
    assert.equal(pool.getStats().workers[0].threadId, turn1.sessionId);

    const rpcLogAfter = readLogLines(binDir, "codex-rpc.log");
    assert.equal(
      rpcLogAfter.filter((msg) => msg.method === "thread/start").length,
      1,
      "second turn must reuse the existing thread",
    );
    assert.equal(rpcLogAfter.filter((msg) => msg.method === "turn/start").length, 2);

    await pool.shutdownAll();
  });

  it("falls back to one-shot when the app-server handshake fails", async () => {
    const brokenDir = makeBinDir({ codex: BROKEN_CODEX });
    const pool = makePool({ binDir: brokenDir });

    const warm = await pool.warmup({ agentId: "codex" });
    assert.equal(warm.ok, false);
    assert.equal(warm.fallbackToOneShot, true);
    assert.equal(pool.getStats().total, 0, "a failed handshake must not leave a worker in the pool");

    const error = await pool
      .runTurn({ agentId: "codex", message: "hi", requestId: "req-broken" })
      .then(
        () => null,
        (err) => err,
      );
    assert.ok(error, "broken codex must reject");
    assert.equal(error.fallbackToOneShot, true);

    await pool.shutdownAll();
  });
});

describe("pool lifecycle", () => {
  const binDir = makeBinDir({ claude: FAKE_CLAUDE, pi: FAKE_PI });

  it("tears down the previous idle worker when switching agents", async () => {
    const pool = makePool({ binDir });
    const claudeWarm = await pool.warmup({ agentId: "claude" });
    assert.equal(claudeWarm.ok, true);
    const claudePid = claudeWarm.pid;

    const piWarm = await pool.warmup({ agentId: "pi" });
    assert.equal(piWarm.ok, true, piWarm.error);
    const stats = pool.getStats();
    assert.equal(stats.total, 1);
    assert.equal(stats.workers[0].agentId, "pi");
    assert.equal(await waitFor(() => !isAlive(claudePid)), true, "claude worker must be reaped on agent switch");

    // cooldownExcept keeps the matching worker and reaps everything else.
    const piKey = makeWorkerConfigKey("pi");
    assert.equal(pool.cooldownExcept("pi", piKey), 0);
    assert.equal(pool.getStats().total, 1);
    assert.equal(pool.cooldownExcept("claude", ""), 1);
    assert.equal(await waitFor(() => !isAlive(piWarm.pid)), true);
    assert.equal(pool.getStats().total, 0);
  });

  it("cooldownExcept keeps a matching idle worker", async () => {
    const pool = makePool({ binDir });
    const warm = await pool.warmup({ agentId: "claude", model: "x" });
    assert.equal(warm.ok, true);
    assert.equal(pool.cooldownExcept("claude", makeWorkerConfigKey("claude", "x")), 0);
    assert.equal(pool.getStats().total, 1);
    await pool.shutdownAll();
  });

  it("keeps the long idle TTL and bounded config-variant defaults", () => {
    assert.equal(DEFAULT_WORKER_IDLE_TTL_MS, 30 * 60 * 1000);
    assert.equal(DEFAULT_MAX_CONFIG_VARIANTS, 2);
  });

  it("retains recent model/effort variants for reuse and caps the idle pool", async () => {
    const pool = makePool({ binDir });
    const warmA = await pool.warmup({ agentId: "claude", model: "m1", reasoning: "low" });
    assert.equal(warmA.ok, true, warmA.error);
    const pidA = warmA.pid;
    await pool.runTurn({
      agentId: "claude",
      message: "hello",
      model: "m1",
      reasoning: "low",
      requestId: "req-variant-a",
    });

    await delay(15);
    const warmB = await pool.warmup({ agentId: "claude", model: "m2", reasoning: "high" });
    assert.equal(warmB.ok, true, warmB.error);
    const pidB = warmB.pid;
    assert.notEqual(pidB, pidA, "a model/effort tweak starts its own worker");
    assert.equal(pool.getStats().total, 2, "switching model/effort keeps the previous variant briefly");
    assert.equal(isAlive(pidA), true, "previous config variant must stay warm");

    await delay(15);
    const warmAgainA = await pool.warmup({ agentId: "claude", model: "m1", reasoning: "low" });
    assert.equal(warmAgainA.reused, true, "switching back to a recent config must reuse its warm worker");
    assert.equal(warmAgainA.pid, pidA);

    await delay(15);
    const warmC = await pool.warmup({ agentId: "claude", model: "m3", reasoning: "low" });
    assert.equal(warmC.ok, true, warmC.error);
    assert.notEqual(warmC.pid, pidA);
    assert.notEqual(warmC.pid, pidB);
    assert.equal(pool.getStats().total, DEFAULT_MAX_CONFIG_VARIANTS);
    assert.equal(await waitFor(() => !isAlive(pidB)), true, "oldest unused variant is reaped at the cap");
    assert.equal(isAlive(pidA), true, "most recently used variant stays warm");
    await pool.shutdownAll();
  });

  it("rotates to a fresh warm worker on New chat (fresh warmup) without paying cold start", async () => {
    const pool = makePool({ binDir });
    const warm = await pool.warmup({ agentId: "claude", model: "m1", reasoning: "max" });
    assert.equal(warm.ok, true, warm.error);
    const pid1 = warm.pid;
    await pool.runTurn({
      agentId: "claude",
      message: "old conversation",
      model: "m1",
      reasoning: "max",
      requestId: "req-fresh-run1",
    });

    const fresh = await pool.warmup({
      agentId: "claude",
      model: "m1",
      reasoning: "max",
      fresh: true,
    });
    assert.equal(fresh.ok, true, fresh.error);
    assert.equal(fresh.reused, false, "fresh warmup must not reuse the old conversation worker");
    assert.notEqual(fresh.pid, pid1);
    assert.equal(await waitFor(() => !isAlive(pid1)), true, "old conversation worker is reaped");
    assert.equal(pool.getStats().total, 1);

    const next = await pool.runTurn({
      agentId: "claude",
      message: "new conversation",
      model: "m1",
      reasoning: "max",
      requestId: "req-fresh-run2",
    });
    assert.equal(next.usedWarmWorker, true, "first New-chat turn uses the pre-warmed fresh worker");
    assert.equal(pool.getStats().workers[0].pid, fresh.pid);
    await pool.shutdownAll();
  });

  it("fresh warmup retires same-agent conversation workers across config variants", async () => {
    const piDir = makeBinDir({ pi: FAKE_PI });
    const pool = makePool({ binDir: piDir });
    const warmA = await pool.warmup({ agentId: "pi", model: "m1" });
    assert.equal(warmA.ok, true, warmA.error);
    const pidA = warmA.pid;
    const first = await pool.runTurn({
      agentId: "pi",
      message: "old one",
      model: "m1",
      requestId: "req-fresh-variant-a",
    });
    assert.equal(first.usedWarmWorker, true);

    const warmB = await pool.warmup({ agentId: "pi", model: "m2" });
    assert.equal(warmB.ok, true, warmB.error);
    assert.equal(pool.getStats().total, 2, "variant B retained while A is idle");

    const fresh = await pool.warmup({ agentId: "pi", model: "m2", fresh: true });
    assert.equal(fresh.ok, true, fresh.error);
    assert.equal(fresh.reused, true, "current config has no conversation and stays warm");
    assert.equal(fresh.pid, warmB.pid);
    assert.equal(
      await waitFor(() => !isAlive(pidA)),
      true,
      "fresh must retire old conversation workers even in other config variants",
    );
    assert.equal(pool.getStats().total, 1);
    await pool.shutdownAll();
  });

  it("retires idle same-agent workers from a different profile", async () => {
    const piDir = makeBinDir({ pi: FAKE_PI });
    const pool = makePool({ binDir: piDir });
    const profileA = await pool.warmup({ agentId: "pi", model: "m1", profile: "profile-a" });
    assert.equal(profileA.ok, true, profileA.error);
    const pidA = profileA.pid;
    const profileB = await pool.warmup({ agentId: "pi", model: "m1", profile: "profile-b" });
    assert.equal(profileB.ok, true, profileB.error);
    assert.notEqual(profileB.pid, pidA);
    assert.equal(await waitFor(() => !isAlive(pidA)), true, "other-profile worker must not stay warm");
    assert.equal(pool.getStats().total, 1);
    assert.equal(pool.getStats().workers[0].profile, "profile-b");
    await pool.shutdownAll();
  });

  it("binds unknown-session workers to one requested session and gates later sessions", async () => {
    const piDir = makeBinDir({ pi: FAKE_PI });
    const pool = makePool({ binDir: piDir });
    const warm = await pool.warmup({ agentId: "pi" });
    assert.equal(warm.ok, true, warm.error);
    const pid = warm.pid;
    await pool.runTurn({ agentId: "pi", message: "first", requestId: "req-sess-1" });
    const same = await pool.runTurn({
      agentId: "pi",
      message: "same chat",
      sessionId: "chat-A",
      requestId: "req-sess-2",
    });
    assert.equal(same.usedWarmWorker, true, "first non-empty session binds the warmed worker");
    assert.equal(pool.getStats().workers[0].pid, pid);

    const other = await pool.runTurn({
      agentId: "pi",
      message: "different chat",
      sessionId: "chat-B",
      requestId: "req-sess-3",
    });
    assert.equal(other.usedWarmWorker, false, "a different session must not match the bound worker");
    assert.notEqual(pool.getStats().workers[0].pid, pid);
    assert.equal(await waitFor(() => !isAlive(pid)), true);
    await pool.shutdownAll();
  });

  it("spawn-time session gate rejects a worker spawned for a different session", async () => {
    const piDir = makeBinDir({ pi: FAKE_PI });
    const pool = makePool({ binDir: piDir });
    const warm = await pool.warmup({ agentId: "pi", model: "m", sessionId: "spawn-A" });
    assert.equal(warm.ok, true, warm.error);
    const pidA = warm.pid;
    const first = await pool.runTurn({
      agentId: "pi",
      message: "one",
      model: "m",
      sessionId: "spawn-A",
      requestId: "req-spawn-a",
    });
    assert.equal(first.usedWarmWorker, true);
    assert.equal(pool.getStats().workers[0].pid, pidA);

    const other = await pool.runTurn({
      agentId: "pi",
      message: "two",
      model: "m",
      sessionId: "spawn-B",
      requestId: "req-spawn-b",
    });
    assert.equal(other.usedWarmWorker, false, "different spawned session must not reuse the worker");
    assert.notEqual(pool.getStats().workers[0].pid, pidA);
    assert.equal(await waitFor(() => !isAlive(pidA)), true);
    await pool.shutdownAll();
  });

  it("prunes idle variants on completeTurn after concurrent busy turns fall under the cap", async () => {
    const slowDir = makeBinDir({ pi: FAKE_PI_SLOW });
    const pool = makePool({ binDir: slowDir, maxConfigVariants: 2 });
    const results = await Promise.all(
      ["m1", "m2", "m3"].map((model, index) =>
        pool.runTurn({
          agentId: "pi",
          message: "go",
          model,
          sessionId: `busy-${index}`,
          requestId: `req-busy-${index}`,
        }),
      ),
    );
    assert.equal(results.length, 3);
    assert.ok(
      pool.getStats().total <= DEFAULT_MAX_CONFIG_VARIANTS,
      `busy-to-idle completion must leave at most ${DEFAULT_MAX_CONFIG_VARIANTS} workers, got ${pool.getStats().total}`,
    );
    assert.ok(pool.getStats().total >= 1);
    await pool.shutdownAll();
  });

  it("returns fallbackToOneShot when a worker dies before producing text", async () => {
    const crashDir = makeBinDir({ claude: CRASHING_CLAUDE });
    const pool = makePool({ binDir: crashDir });

    const error = await pool
      .runTurn({ agentId: "claude", message: "hello", requestId: "req-crash" })
      .then(
        () => null,
        (err) => err,
      );
    assert.ok(error, "crashed worker must reject the turn");
    assert.equal(error.fallbackToOneShot, true);
    assert.match(error.message, /crashed|exited/i);
    assert.equal(await waitFor(() => pool.getStats().total === 0), true);

    await pool.shutdownAll();
  });

  it("kills idle workers once their idle TTL elapses", async () => {
    const pool = makePool({ binDir, idleTtlMs: 120 });
    const warm = await pool.warmup({ agentId: "claude" });
    assert.equal(warm.ok, true);
    assert.equal(pool.getStats().total, 1);
    assert.equal(await waitFor(() => pool.getStats().total === 0), true, "idle worker must expire");
    assert.equal(await waitFor(() => !isAlive(warm.pid)), true);
  });

  it("shutdownAll terminates every worker tree", async () => {
    const pool = makePool({ binDir });
    const claudeWarm = await pool.warmup({ agentId: "claude" });
    assert.equal(claudeWarm.ok, true);

    // A second worker for another agent (runTurn does not cooldown other agents).
    await pool.runTurn({ agentId: "pi", message: "one", requestId: "req-shutdown" });
    const stats = pool.getStats();
    assert.equal(stats.total, 2);
    const pids = stats.workers.map((worker) => worker.pid);

    assert.equal(await pool.shutdownAll(), 2);
    assert.equal(pool.getStats().total, 0);
    for (const pid of pids) {
      assert.equal(await waitFor(() => !isAlive(pid)), true, `worker ${pid} must be dead`);
    }
  });

  it("rejects turns for unsupported agents and missing binaries", async () => {
    const emptyDir = makeBinDir({});
    const pool = makePool({ binDir: emptyDir });
    assert.equal(pool.supports("opencode"), false);
    assert.equal(pool.supports("claude"), true);
    const unsupported = await pool.runTurn({ agentId: "opencode", message: "hi" }).then(
      () => null,
      (err) => err,
    );
    assert.ok(unsupported);
    assert.match(unsupported.message, /persistent worker protocol/);
    const missing = await pool.warmup({ agentId: "opencode" });
    assert.equal(missing.ok, false);
    assert.equal(missing.reason, "unsupported-agent");

    const error = await pool.runTurn({ agentId: "claude", message: "hi" }).then(
      () => null,
      (err) => err,
    );
    assert.ok(error);
    assert.equal(error.fallbackToOneShot, true, "missing binary must allow a one-shot retry");
    assert.match(error.message, /not found/i);
    await pool.shutdownAll();
  });
});
