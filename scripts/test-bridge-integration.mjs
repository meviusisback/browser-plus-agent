/**
 * Bridge integration tests (zero dependencies, built-in node:test).
 *
 * Spawns the real `bridge/server.mjs` against a throwaway HOME and a stub `claude`
 * binary, so the new warm transports are exercised end to end over real HTTP/SSE:
 *
 * - `/api/browse/status` polls must never spawn `browse status --json` (fast path),
 *   while `/api/discover` still runs it once.
 * - a chat turn streams `start` -> `delta` -> `done` from a persistent warm worker.
 * - a worker that dies before emitting text falls back to the one-shot CLI without
 *   a second `start` event and without losing the answer.
 * - bearer auth, Origin pinning and Content-Type enforcement are unchanged.
 *
 * Usage: node --test scripts/test-bridge-integration.mjs
 */

import { describe, it, after, before } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "bpa-bridge-integration-"));
const homeDir = path.join(tmpRoot, "home");
// HOME/.local/bin is the bridge's *first* extra bin dir, so stubs here shadow any
// real `claude`/`browse` further down the inherited PATH and keep the test hermetic.
const binDir = path.join(homeDir, ".local", "bin");
const EXTENSION_ID = "a".repeat(32);
const OTHER_EXTENSION_ID = "b".repeat(32);

const BROWSER_MARKER = path.join(tmpRoot, "browse-cli-spawned.marker");

/**
 * Stub `claude`:
 * - worker mode (`--input-format stream-json`): answer the first prompted turn,
 *   unless the prompt contains CRASH, in which case exit(1) with no output;
 * - one-shot mode: print stream-json NDJSON for the piped prompt and exit 0.
 */
const FAKE_CLAUDE = `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";

const args = process.argv.slice(2);
const isWorker = args.includes("--input-format");
const out = (payload) => process.stdout.write(JSON.stringify(payload) + "\\n");
const logEnv = () =>
  fs.appendFileSync(
    ${JSON.stringify(path.join(binDir, "claude-env.log"))},
    JSON.stringify({
      PI_OFFLINE: process.env.PI_OFFLINE || "",
      PYTHONUNBUFFERED: process.env.PYTHONUNBUFFERED || "",
      NO_COLOR: process.env.NO_COLOR || "",
      hasToken: Boolean(process.env.BPA_BRIDGE_TOKEN),
    }) + "\\n",
  );
logEnv();

const sessionId = "sess-" + process.pid;

const emitAnswer = () => {
  out({ type: "system", subtype: "init", session_id: sessionId });
  out({
    type: "stream_event",
    session_id: sessionId,
    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } },
  });
  out({
    type: "stream_event",
    session_id: sessionId,
    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } },
  });
  out({ type: "result", session_id: sessionId, subtype: "success", is_error: false, result: "Hello" });
};

if (!isWorker) {
  const chunks = [];
  process.stdin.on("data", (chunk) => chunks.push(chunk));
  process.stdin.on("end", () => {
    if (!chunks.length) process.stderr.write("warning: empty prompt on stdin\\n");
    emitAnswer();
    process.exit(0);
  });
} else {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    let ev;
    try { ev = JSON.parse(line); } catch { return; }
    if (ev.type !== "user") return;
    const text = String((ev.message && ev.message.content) || "");
    if (text.includes("CRASH")) {
      process.stderr.write("boom: worker crashed before first token\\n");
      process.exit(1);
    }
    if (text.includes("HANG")) return;
    emitAnswer();
  });
  rl.on("close", () => process.exit(0));
}
`;

/** Stub `browse`: records that it was spawned, then answers with empty status JSON. */
const FAKE_BROWSE = `#!/usr/bin/env node
import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(BROWSER_MARKER)}, "spawned\\n");
for (const arg of process.argv.slice(2)) {
  if (arg === "install") process.stdout.write("{}\\n");
}
process.stdout.write(JSON.stringify({ setup: { installed: true, version: "1.2.3", executable: process.argv[1] } }) + "\\n");
`;

function writeBin(name, source) {
  const file = path.join(binDir, name);
  writeFileSync(file, source, { mode: 0o755 });
  return file;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, { timeoutMs = 15000, stepMs = 50 } = {}) {
  const started = Date.now();
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() - started > timeoutMs) return false;
    await delay(stepMs);
  }
}

/** Split an SSE body into `{ event, data }` records. */
function parseSse(text) {
  const events = [];
  for (const block of text.split("\n\n")) {
    const lines = block.split("\n").filter(Boolean);
    let event = "";
    const data = [];
    for (const line of lines) {
      if (line.startsWith("event: ")) event = line.slice(7).trim();
      else if (line.startsWith("data: ")) data.push(line.slice(6));
    }
    if (!event) continue;
    let parsed = null;
    try {
      parsed = JSON.parse(data.join("\n"));
    } catch {
      parsed = data.join("\n");
    }
    events.push({ event, data: parsed });
  }
  return events;
}

let bridge = null;
let bridgeLog = "";
let PORT = 0;
let TOKEN = "";

const authHeaders = () => ({
  authorization: `Bearer ${TOKEN}`,
  "content-type": "application/json",
  origin: `chrome-extension://${EXTENSION_ID}`,
});

async function chat(agentId, message, requestId) {
  const res = await fetch(`http://127.0.0.1:${PORT}/api/chat`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ agentId, message, requestId }),
  });
  const text = await res.text();
  return { status: res.status, events: parseSse(text), text };
}

before(async () => {
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeBin("claude", FAKE_CLAUDE);
  writeBin("browse", FAKE_BROWSE);

  PORT = await freePort();
  TOKEN = "t".repeat(64);
  const tokenFile = path.join(tmpRoot, "bridge.token");
  writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });

  bridge = spawn(process.execPath, [path.join(REPO_ROOT, "bridge", "server.mjs")], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      HOME: homeDir,
      PORT: String(PORT),
      PATH: `${binDir}${path.delimiter}/usr/bin${path.delimiter}/bin`,
      BPA_BRIDGE_TOKEN_FILE: tokenFile,
      BPA_ALLOWED_EXTENSION_ID: EXTENSION_ID,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  bridge.stdout.on("data", (chunk) => {
    bridgeLog += chunk;
  });
  bridge.stderr.on("data", (chunk) => {
    bridgeLog += chunk;
  });

  const up = await waitFor(async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/api/health`, { headers: authHeaders() });
      return res.ok;
    } catch {
      return false;
    }
  });
  assert.ok(up, `bridge did not start:\n${bridgeLog}`);
});

after(async () => {
  if (bridge && bridge.exitCode === null) {
    bridge.kill("SIGTERM");
    await waitFor(() => bridge.exitCode !== null, { timeoutMs: 5000 }).catch(() => {});
    if (bridge.exitCode === null) bridge.kill("SIGKILL");
  }
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe("bridge runtime env", () => {
  it("exports PI_OFFLINE / PYTHONUNBUFFERED to child CLIs and never leaks the bridge token", async () => {
    const warmed = await (
      await fetch(`http://127.0.0.1:${PORT}/api/warmup`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ agentId: "claude", model: "sonnet", reasoning: "high" }),
      })
    ).json();
    assert.equal(warmed.ok, true);
    assert.equal(warmed.warm, true, JSON.stringify(warmed));
    assert.equal(warmed.mode, "claude-stream-json");

    const envLog = path.join(binDir, "claude-env.log");
    assert.ok(await waitFor(() => existsSync(envLog)), "stub claude never ran");

    const last = JSON.parse(readFileSync(envLog, "utf8").trim().split("\n").at(-1));
    assert.equal(last.PI_OFFLINE, "1");
    assert.equal(last.PYTHONUNBUFFERED, "1");
    assert.equal(last.NO_COLOR, "1");
    assert.equal(last.hasToken, false, "bridge bearer token must never reach a child process");
  });
});

describe("/api/browse/status fast path", () => {
  it("answers repeat polls without spawning `browse status --json`", async () => {
    // The CLI setup metadata is fetched once when the relay cannot be read; after
    // that a 1-4s poll must be served entirely from cache + an HTTP relay probe.
    const warm = await fetch(`http://127.0.0.1:${PORT}/api/browse/status`, { headers: authHeaders() });
    assert.equal(warm.status, 200);
    rmSync(BROWSER_MARKER, { force: true });

    for (let i = 0; i < 3; i += 1) {
      const started = Date.now();
      const res = await fetch(`http://127.0.0.1:${PORT}/api/browse/status`, { headers: authHeaders() });
      const body = await res.json();
      assert.equal(res.status, 200);
      assert.equal(body.ok, true);
      assert.equal(typeof body.browse.installed, "boolean");
      assert.ok(Date.now() - started < 3000, "relay poll should answer from HTTP only");
    }

    assert.equal(existsSync(BROWSER_MARKER), false, "poll must not spawn the browse CLI");
  });
});

describe("POST /api/chat via persistent warm worker", () => {
  it("streams start -> delta -> done once and reports the discovered session", async () => {
    const { status, events } = await chat("claude", "hello there", "it-worker-1");
    assert.equal(status, 200);

    const starts = events.filter((e) => e.event === "start");
    assert.equal(starts.length, 1, "exactly one start event");
    assert.equal(starts[0].data.agentId, "claude");
    assert.equal(starts[0].data.requestId, "it-worker-1");

    const deltas = events.filter((e) => e.event === "delta").map((e) => e.data.text);
    assert.equal(deltas.join(""), "Hello");

    const done = events.filter((e) => e.event === "done");
    assert.equal(done.length, 1);
    assert.equal(done[0].data.exitCode, 0);
    assert.match(String(done[0].data.sessionId), /^sess-\d+$/);
    assert.equal(events.filter((e) => e.event === "error").length, 0);
  });
});

describe("POST /api/chat worker fallback", () => {
  it("falls back to the one-shot CLI after a pre-text worker crash, without a second start", async () => {
    const { status, events } = await chat("claude", "CRASH please", "it-worker-2");
    assert.equal(status, 200);

    assert.equal(events.filter((e) => e.event === "start").length, 1, "start must be sent once");
    const deltas = events.filter((e) => e.event === "delta").map((e) => e.data.text);
    // One-shot mode answers "Hello" after the worker died without emitting text.
    assert.equal(deltas.join(""), "Hello");
    assert.equal(events.filter((e) => e.event === "done").length, 1);
    assert.equal(events.filter((e) => e.event === "error").length, 0);
  });
});

describe("bridge security is unchanged", () => {
  it("rejects a missing bearer token", async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/api/discover`);
    assert.equal(res.status, 401);
  });

  it("rejects a foreign Origin", async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/api/discover`, {
      headers: { ...authHeaders(), origin: "https://evil.example" },
    });
    assert.equal(res.status, 403);
  });

  it("rejects a different extension origin when an extension ID is pinned", async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/api/discover`, {
      headers: { ...authHeaders(), origin: `chrome-extension://${OTHER_EXTENSION_ID}` },
    });
    assert.equal(res.status, 403);
  });

  it("rejects a non-JSON Content-Type on POST", async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/api/warmup`, {
      method: "POST",
      headers: { ...authHeaders(), "content-type": "text/plain" },
      body: "{}",
    });
    assert.equal(res.status, 415);
  });

  it("rejects duplicate concurrent requestIds", async () => {
    const first = chat("claude", "HANG on this one", "it-dup");
    await delay(400);
    const second = await fetch(`http://127.0.0.1:${PORT}/api/chat`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ agentId: "claude", message: "second", requestId: "it-dup" }),
    });
    assert.equal(second.status, 409);
    await fetch(`http://127.0.0.1:${PORT}/api/chat/abort`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ requestId: "it-dup" }),
    });
    await first.catch(() => {});
  });
});
