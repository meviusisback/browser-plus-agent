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
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "bpa-bridge-integration-"));
const homeDir = path.join(tmpRoot, "home");
// HOME/.local/bin is the bridge's *first* extra bin dir, so stubs here shadow any
// real `claude`/`browse` further down the inherited PATH and keep the test hermetic.
const binDir = path.join(homeDir, ".local", "bin");
const EXTENSION_ID = "a".repeat(32);
const OTHER_EXTENSION_ID = "b".repeat(32);

const BROWSER_MARKER = path.join(tmpRoot, "browse-cli-spawned.marker");
const ARDIA_PROFILE_ROOT = path.join(homeDir, ".local", "share", "ardia-gpui", "Chromium");
const ARDIA_DEFAULT_STORAGE = path.join(
  ARDIA_PROFILE_ROOT,
  "Default",
  "Local Extension Settings",
  EXTENSION_ID,
);
const ARDIA_PROFILE1_STORAGE = path.join(
  ARDIA_PROFILE_ROOT,
  "Profile 1",
  "Local Extension Settings",
  EXTENSION_ID,
);
const ARDIA_OTHER_EXT_STORAGE = path.join(
  ARDIA_PROFILE_ROOT,
  "Default",
  "Local Extension Settings",
  OTHER_EXTENSION_ID,
);
const newProbeNonce = () => randomBytes(24).toString("hex");
const ARDIA_LOG = path.join(tmpRoot, "ardia-invocations.jsonl");
const ARDIA_EXIT2_FLAG = path.join(tmpRoot, "ardia-exit2.flag");
const ARDIA_MALFORMED_FLAG = path.join(tmpRoot, "ardia-malformed.flag");
const ARDIA_EMPTY_FLAG = path.join(tmpRoot, "ardia-empty.flag");
const ARDIA_TRAP_FLAG = path.join(tmpRoot, "ardia-trap.flag");
const ARDIA_TRAP_PID = path.join(tmpRoot, "ardia-trap.pid");

const ARDIA_TABS_FIXTURE = [
  {
    type: "tab",
    id: "tab-it-1",
    url: "https://example.test/one",
    title: "One",
    customTitle: null,
    pinned: false,
    active: false,
    muted: false,
    asleep: false,
    index: 0,
    window: "w-it-1",
    profile: "default",
    section: "Tabs",
  },
  {
    type: "tab",
    id: "tab-it-2",
    url: "https://example.test/two",
    title: "Two original",
    customTitle: "Two custom",
    pinned: true,
    active: true,
    muted: false,
    asleep: false,
    index: 1,
    window: "w-it-1",
    profile: "default",
    section: "Top Apps",
  },
];
const ARDIA_TABS_JSON = JSON.stringify(ARDIA_TABS_FIXTURE);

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

/** Stub `ardia`: records argv, serves tabs JSON, activates tabs, exits 2, or traps SIGTERM. */
const FAKE_ARDIA = `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(ARDIA_LOG)}, JSON.stringify(args) + "\\n");
if (fs.existsSync(${JSON.stringify(ARDIA_TRAP_FLAG)})) {
  process.on("SIGTERM", () => {});
  fs.writeFileSync(${JSON.stringify(ARDIA_TRAP_PID)}, String(process.pid));
  setInterval(() => {}, 1000);
} else {
  if (fs.existsSync(${JSON.stringify(ARDIA_EXIT2_FLAG)})) {
    process.stderr.write("Ardia unreachable or disconnected\\n");
    process.exit(2);
  }
  if (args[0] === "tabs" && args.includes("--flat")) {
    if (fs.existsSync(${JSON.stringify(ARDIA_MALFORMED_FLAG)})) {
      process.stdout.write("not json");
      process.exit(0);
    }
    if (fs.existsSync(${JSON.stringify(ARDIA_EMPTY_FLAG)})) process.exit(0);
    process.stdout.write(${JSON.stringify(ARDIA_TABS_JSON)});
    process.exit(0);
  }
  if (args[0] === "tabs" && args[1] === "activate") {
    process.stdout.write(JSON.stringify({ ok: true, applied: 1 }));
    process.exit(0);
  }
  process.exit(1);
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

/**
 * Stub `agy`: slower than the old 2.5s/3.5s discovery timeouts, with ANSI + `\r`
 * progress output so filtering and timeout handling are exercised end to end.
 */
const FAKE_AGY = `#!/usr/bin/env node
const mode = process.argv[2];
if (mode === "models") {
  setTimeout(() => {
    process.stdout.write(
      "\\x1b[2KFetching...\\rFetching models...\\nNAME CREDITS\\n----\\nFetching-models 10\\nmodel-alpha 100\\n",
    );
    process.exit(0);
  }, 2600);
} else if (mode === "agent") {
  setTimeout(() => {
    process.stdout.write(
      "\\x1b[2KFetching...\\rFetching agents...\\nNAME DESCRIPTION\\n----\\nagent-alpha Helper agent\\n",
    );
    process.exit(0);
  }, 3600);
} else {
  process.exit(1);
}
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

function readArdiaLog() {
  if (!existsSync(ARDIA_LOG)) return [];
  return readFileSync(ARDIA_LOG, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

const waitArdiaForceWindow = () => delay(2100);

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
  mkdirSync(ARDIA_DEFAULT_STORAGE, { recursive: true });
  mkdirSync(ARDIA_PROFILE1_STORAGE, { recursive: true });
  mkdirSync(ARDIA_OTHER_EXT_STORAGE, { recursive: true });
  writeBin("claude", FAKE_CLAUDE);
  writeBin("browse", FAKE_BROWSE);
  writeBin("ardia", FAKE_ARDIA);
  writeBin("agy", FAKE_AGY);

  PORT = await freePort();
  TOKEN = "t".repeat(64);
  const tokenFile = path.join(tmpRoot, "bridge.token");
  writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });

  bridge = spawn(process.execPath, [path.join(REPO_ROOT, "bridge", "server.mjs")], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      HOME: homeDir,
      XDG_DATA_HOME: path.join(homeDir, ".local", "share"),
      ARDIA_DATA_DIR: "",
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

describe("agy discovery", () => {
  it("survives cold-start latency and strips fetching progress rows from models and profiles", async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/api/discover`, { headers: authHeaders() });
    assert.equal(res.status, 200);
    const body = await res.json();
    const agy = (body.agents || []).find((agent) => agent.id === "agy");
    assert.ok(agy, "agy agent should be discovered");
    assert.equal(agy.installed, true);
    assert.deepEqual(agy.models, ["Fetching-models", "model-alpha"]);
    assert.deepEqual(agy.profiles, [{ id: "agent-alpha", label: "agent-alpha" }]);
  });
});

describe("/api/browse/status fast path", () => {
  it("answers repeat polls without spawning `browse status --json`", async () => {
    // The CLI setup metadata is fetched once when the relay cannot be read; after
    // that a 1-4s poll must be served entirely from cache + an HTTP relay probe.
    const warm = await fetch(`http://127.0.0.1:${PORT}/api/browse/status`, { headers: authHeaders() });
    assert.equal(warm.status, 200);
    // Let the bridge's startup background discovery finish its one setup spawn
    // before clearing the marker, so this test only measures poll behaviour.
    const discovered = await fetch(`http://127.0.0.1:${PORT}/api/discover`, { headers: authHeaders() });
    assert.equal(discovered.status, 200);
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

describe("native Ardia CLI provider", () => {
  const ardiaStatus = (query = "") =>
    fetch(`http://127.0.0.1:${PORT}/api/ardia/status${query}`, { headers: authHeaders() });
  const activate = (body) =>
    fetch(`http://127.0.0.1:${PORT}/api/ardia/tabs/activate`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify(body),
    });

  it("discovers ardia, maps tabs JSON, and reports provider status in /api/discover", async () => {
    const statusRes = await ardiaStatus("?refresh=1");
    assert.equal(statusRes.status, 200);
    const statusBody = await statusRes.json();
    assert.equal(statusBody.ok, true);
    assert.equal(statusBody.ardia.installed, true);
    assert.equal(statusBody.ardia.connected, true);
    assert.equal(statusBody.ardia.cliControl, true);
    assert.equal(statusBody.ardia.status, "ready");
    assert.equal(statusBody.ardia.tabCount, 2);
    assert.equal(statusBody.ardia.activeTabId, "tab-it-2");
    assert.equal(statusBody.ardia.tabs[1].title, "Two custom");
    assert.equal(statusBody.ardia.tabs[1].pinned, true);
    assert.equal(statusBody.ardia.tabs[1].owner, "ardia");

    const res = await fetch(`http://127.0.0.1:${PORT}/api/discover`, { headers: authHeaders() });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.ardia.provider, "ardia");
    assert.equal(body.ardia.status, "ready");
    assert.equal(body.ardia.tabCount, 2);
  });

  it("serves repeat /api/ardia/status and /api/browse/status polls without spawning ardia", async () => {
    const warm = await ardiaStatus("?refresh=1");
    assert.equal((await warm.json()).ardia.status, "ready");
    rmSync(ARDIA_LOG, { force: true });

    for (let i = 0; i < 4; i += 1) {
      const res = await ardiaStatus();
      const body = await res.json();
      assert.equal(res.status, 200);
      assert.equal(body.ardia.status, "ready");
    }
    for (let i = 0; i < 3; i += 1) {
      const res = await fetch(`http://127.0.0.1:${PORT}/api/browse/status`, { headers: authHeaders() });
      const body = await res.json();
      assert.equal(res.status, 200);
      assert.equal(body.ardia.status, "ready");
    }
    assert.equal(existsSync(ARDIA_LOG), false, "status polls must not spawn ardia");
  });

  it("S1: refresh=1 honours the Ardia force window and /api/discover?refresh=1 does not bypass it", async () => {
    await waitArdiaForceWindow();
    rmSync(ARDIA_LOG, { force: true });
    const first = await ardiaStatus("?refresh=1");
    assert.equal(first.status, 200);
    assert.equal((await first.json()).ardia.status, "ready");
    assert.equal(readArdiaLog().length, 1, "first refresh after the window spawns once");

    for (let i = 0; i < 3; i += 1) {
      const res = await ardiaStatus("?refresh=1");
      assert.equal(res.status, 200);
    }
    const disc = await fetch(`http://127.0.0.1:${PORT}/api/discover?refresh=1`, { headers: authHeaders() });
    assert.equal(disc.status, 200);
    const discBody = await disc.json();
    assert.equal(discBody.ardia.status, "ready");
    assert.equal(
      readArdiaLog().length,
      1,
      "repeated status refresh and discover refresh inside the force window stay bounded",
    );
  });

  it("C1: a SIGTERM-trapping ardia child is force-killed and the status request settles as timed out", async () => {
    writeFileSync(ARDIA_TRAP_FLAG, "1");
    try {
      await waitArdiaForceWindow();
      const started = Date.now();
      const res = await ardiaStatus("?refresh=1");
      const elapsed = Date.now() - started;
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.ardia.status, "unreachable");
      assert.match(body.ardia.message, /timed out after 2000ms/i);
      assert.ok(elapsed < 8000, `bridge status should settle after timeout+grace; took ${elapsed}ms`);
      const pid = Number(readFileSync(ARDIA_TRAP_PID, "utf8").trim());
      assert.ok(pid > 0);
      const alive = () => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      assert.equal(
        await waitFor(() => !alive(), { timeoutMs: 2000 }),
        true,
        "trapping ardia child must not linger after the bridge timeout",
      );
    } finally {
      rmSync(ARDIA_TRAP_FLAG, { force: true });
      rmSync(ARDIA_TRAP_PID, { force: true });
    }
    await waitArdiaForceWindow();
    const restored = await ardiaStatus("?refresh=1");
    assert.equal((await restored.json()).ardia.status, "ready");
  });

  it("focuses a tab through POST /api/ardia/tabs/activate with an argv array", async () => {
    rmSync(ARDIA_LOG, { force: true });
    const res = await activate({ tabId: "tab-it-2" });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.tabId, "tab-it-2");
    assert.equal(body.applied, 1);
    assert.deepEqual(readArdiaLog(), [["tabs", "activate", "--json", "tab-it-2"]]);

    const before = readArdiaLog().length;
    const bad = await activate({ tabId: "--help" });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).ok, false);
    assert.equal(readArdiaLog().length, before, "invalid tab ids must not spawn ardia");
  });

  it("surfaces exit status 2 (CLI control off) with the Settings toggle guidance", async () => {
    writeFileSync(ARDIA_EXIT2_FLAG, "1");
    try {
      await waitArdiaForceWindow();
      const res = await ardiaStatus("?refresh=1");
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.ardia.status, "cli-control-off");
      assert.equal(body.ardia.cliControl, false);
      assert.equal(body.ardia.connected, false);
      assert.match(body.ardia.message, /Let the ardia command control Ardia/);
      assert.match(body.ardia.nextStep, /Let the ardia command control Ardia/);

      const act = await activate({ tabId: "tab-it-2" });
      assert.equal(act.status, 503);
      const actBody = await act.json();
      assert.equal(actBody.ok, false);
      assert.equal(actBody.status, "cli-control-off");
      assert.equal(actBody.code, 2);
      assert.match(actBody.error, /Let the ardia command control Ardia/);
    } finally {
      rmSync(ARDIA_EXIT2_FLAG, { force: true });
    }
    await waitArdiaForceWindow();
    const restored = await ardiaStatus("?refresh=1");
    assert.equal((await restored.json()).ardia.status, "ready");
  });

  it("handles malformed JSON and empty output from ardia gracefully", async () => {
    writeFileSync(ARDIA_MALFORMED_FLAG, "1");
    try {
      await waitArdiaForceWindow();
      const res = await ardiaStatus("?refresh=1");
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.ardia.status, "error");
      assert.match(body.ardia.message, /malformed JSON/i);
      assert.deepEqual(body.ardia.tabs, []);
    } finally {
      rmSync(ARDIA_MALFORMED_FLAG, { force: true });
    }

    writeFileSync(ARDIA_EMPTY_FLAG, "1");
    try {
      await waitArdiaForceWindow();
      const res = await ardiaStatus("?refresh=1");
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.ardia.status, "error");
      assert.match(body.ardia.message, /empty output/i);
    } finally {
      rmSync(ARDIA_EMPTY_FLAG, { force: true });
    }
    await waitArdiaForceWindow();
    const restored = await ardiaStatus("?refresh=1");
    assert.equal((await restored.json()).ardia.status, "ready");
  });

  it("keeps bearer-token and Origin checks on the new Ardia endpoints", async () => {
    const noToken = await fetch(`http://127.0.0.1:${PORT}/api/ardia/status`);
    assert.equal(noToken.status, 401);

    const foreignOrigin = await fetch(`http://127.0.0.1:${PORT}/api/ardia/status`, {
      headers: { ...authHeaders(), origin: "https://evil.example" },
    });
    assert.equal(foreignOrigin.status, 403);

    const otherExtension = await fetch(`http://127.0.0.1:${PORT}/api/ardia/status`, {
      headers: { ...authHeaders(), origin: `chrome-extension://${OTHER_EXTENSION_ID}` },
    });
    assert.equal(otherExtension.status, 403);

    const postNoToken = await fetch(`http://127.0.0.1:${PORT}/api/ardia/tabs/activate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tabId: "tab-it-2" }),
    });
    assert.equal(postNoToken.status, 401);

    const postForeign = await fetch(`http://127.0.0.1:${PORT}/api/ardia/tabs/activate`, {
      method: "POST",
      headers: { ...authHeaders(), origin: "https://evil.example" },
      body: JSON.stringify({ tabId: "tab-it-2" }),
    });
    assert.equal(postForeign.status, 403);
  });
});

describe("Ardia browser-context probe", () => {
  const browserContext = (body, headers = authHeaders()) =>
    fetch(`http://127.0.0.1:${PORT}/api/ardia/browser-context`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });

  function rawHttpRequest({ port = PORT, path: reqPath, method = "POST", headers = {}, body = "" }) {
    return new Promise((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port, path: reqPath, method, headers },
        (res) => {
          let data = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            data += chunk;
          });
          res.on("end", () => resolve({ status: res.statusCode, body: data }));
        },
      );
      req.on("error", reject);
      if (body) req.write(body);
      req.end();
    });
  }

  it("proves inside Ardia from Default and Profile 1 storage, never another extension or absent nonce", async () => {
    const defaultNonce = newProbeNonce();
    const profileOneNonce = newProbeNonce();
    const otherExtensionNonce = newProbeNonce();
    const absentNonce = newProbeNonce();
    writeFileSync(
      path.join(ARDIA_DEFAULT_STORAGE, "000003.log"),
      `{"__bpaArdiaProbe_${defaultNonce}":${Date.now()}}\n`,
    );
    writeFileSync(
      path.join(ARDIA_PROFILE1_STORAGE, "000005.ldb"),
      `binary-ish ${profileOneNonce} tail`,
    );
    writeFileSync(
      path.join(ARDIA_OTHER_EXT_STORAGE, "000003.log"),
      `other extension ${otherExtensionNonce}`,
    );

    for (const [label, nonce] of [
      ["Default", defaultNonce],
      ["Profile 1", profileOneNonce],
    ]) {
      const res = await browserContext({ nonce });
      assert.equal(res.status, 200, label);
      const body = await res.json();
      assert.deepEqual(body, { ok: true, insideArdia: true }, label);
    }

    const absent = await browserContext({ nonce: absentNonce });
    assert.equal(absent.status, 200);
    assert.deepEqual(await absent.json(), { ok: true, insideArdia: false });

    const otherExtension = await browserContext({
      nonce: otherExtensionNonce,
      extensionId: OTHER_EXTENSION_ID,
    });
    assert.equal(otherExtension.status, 200);
    assert.deepEqual(
      await otherExtension.json(),
      { ok: true, insideArdia: false },
      "a nonce stored under another extension id must not match, even if the body claims that id",
    );
  });

  it("validates nonce format and requires the bearer token plus an allowed Origin header", async () => {
    for (const body of [{}, { nonce: "short" }, { nonce: "x".repeat(129) }, { nonce: "a".repeat(47) + "!" }, { nonce: 42 }]) {
      const res = await browserContext(body);
      assert.equal(res.status, 400, JSON.stringify(body));
      const parsed = await res.json();
      assert.equal(parsed.ok, false);
      assert.match(parsed.error, /nonce/i);
    }

    const validNonce = newProbeNonce();
    const noToken = await fetch(`http://127.0.0.1:${PORT}/api/ardia/browser-context`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: `chrome-extension://${EXTENSION_ID}`,
      },
      body: JSON.stringify({ nonce: validNonce }),
    });
    assert.equal(noToken.status, 401);

    const wrongOrigin = await browserContext(
      { nonce: validNonce },
      { ...authHeaders(), origin: "https://evil.example" },
    );
    assert.equal(wrongOrigin.status, 403);

    const otherExtensionOrigin = await browserContext(
      { nonce: validNonce },
      { ...authHeaders(), origin: `chrome-extension://${OTHER_EXTENSION_ID}` },
    );
    assert.equal(otherExtensionOrigin.status, 403);

    const missingOriginHeaders = {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
    };
    const missingOrigin = await browserContext({ nonce: validNonce }, missingOriginHeaders);
    assert.equal(missingOrigin.status, 403);
  });

  it("enforces Host, Sec-Fetch-Site, Content-Type, body cap, and JSON body shape on the endpoint", async () => {
    const validNonce = newProbeNonce();

    const badHost = await rawHttpRequest({
      path: "/api/ardia/browser-context",
      headers: {
        Host: "evil.example",
        ...authHeaders(),
      },
      body: JSON.stringify({ nonce: validNonce }),
    });
    assert.equal(badHost.status, 403);
    assert.match(badHost.body, /Forbidden host/i);

    const crossSite = await fetch(`http://127.0.0.1:${PORT}/api/ardia/browser-context`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
        "sec-fetch-site": "cross-site",
      },
      body: JSON.stringify({ nonce: validNonce }),
    });
    assert.equal(crossSite.status, 403);
    assert.equal((await crossSite.json()).error, "Forbidden cross-site request.");

    const wrongContentType = await fetch(`http://127.0.0.1:${PORT}/api/ardia/browser-context`, {
      method: "POST",
      headers: { ...authHeaders(), "content-type": "text/plain" },
      body: JSON.stringify({ nonce: validNonce }),
    });
    assert.equal(wrongContentType.status, 415);

    const tooLarge = await fetch(`http://127.0.0.1:${PORT}/api/ardia/browser-context`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ nonce: validNonce, padding: "x".repeat(2000) }),
    });
    assert.equal(tooLarge.status, 413);

    for (const body of ["", "null", "[]"]) {
      const res = await fetch(`http://127.0.0.1:${PORT}/api/ardia/browser-context`, {
        method: "POST",
        headers: authHeaders(),
        body,
      });
      assert.equal(res.status, 400, `body ${JSON.stringify(body)}`);
      const parsed = await res.json();
      assert.equal(parsed.ok, false);
    }
  });

  it("BPA_ALLOW_ANY_EXTENSION_ORIGIN accepts any valid extension origin and derives its id from Origin", async () => {
    const nonce = newProbeNonce();
    mkdirSync(ARDIA_OTHER_EXT_STORAGE, { recursive: true });
    writeFileSync(path.join(ARDIA_OTHER_EXT_STORAGE, "000009.log"), `other ext ${nonce}`);
    const port = await freePort();
    let log = "";
    const child = spawn(process.execPath, [path.join(REPO_ROOT, "bridge", "server.mjs")], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        HOME: homeDir,
        XDG_DATA_HOME: path.join(homeDir, ".local", "share"),
        ARDIA_DATA_DIR: "",
        PORT: String(port),
        PATH: `${binDir}${path.delimiter}/usr/bin${path.delimiter}/bin`,
        BPA_BRIDGE_TOKEN: TOKEN,
        BPA_ALLOWED_EXTENSION_ID: "",
        BPA_ALLOW_ANY_EXTENSION_ORIGIN: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", (chunk) => {
      log += chunk;
    });
    child.stderr.on("data", (chunk) => {
      log += chunk;
    });
    try {
      const headers = {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
        origin: `chrome-extension://${OTHER_EXTENSION_ID}`,
      };
      const up = await waitFor(async () => {
        try {
          const res = await fetch(`http://127.0.0.1:${port}/api/health`, { headers });
          return res.ok;
        } catch {
          return false;
        }
      }, { timeoutMs: 10000 });
      assert.ok(up, `allow-any bridge did not start:\n${log}`);

      const res = await fetch(`http://127.0.0.1:${port}/api/ardia/browser-context`, {
        method: "POST",
        headers,
        body: JSON.stringify({ nonce }),
      });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { ok: true, insideArdia: true });
    } finally {
      if (child.exitCode === null) {
        child.kill("SIGTERM");
        await waitFor(() => child.exitCode !== null, { timeoutMs: 5000 }).catch(() => {});
        if (child.exitCode === null) child.kill("SIGKILL");
      }
      rmSync(path.join(ARDIA_OTHER_EXT_STORAGE, "000009.log"), { force: true });
    }
  });

  it("works while Ardia CLI status is off and when the ardia binary is missing", async () => {
    const nonce = newProbeNonce();
    writeFileSync(path.join(ARDIA_DEFAULT_STORAGE, "000004.log"), `probe ${nonce}`);

    writeFileSync(ARDIA_EXIT2_FLAG, "1");
    try {
      await waitArdiaForceWindow();
      const statusRes = await fetch(`http://127.0.0.1:${PORT}/api/ardia/status?refresh=1`, {
        headers: authHeaders(),
      });
      assert.equal(statusRes.status, 200);
      const statusBody = await statusRes.json();
      assert.equal(statusBody.ardia.status, "cli-control-off");

      const offRes = await browserContext({ nonce });
      assert.equal(offRes.status, 200);
      assert.deepEqual(await offRes.json(), { ok: true, insideArdia: true });
    } finally {
      rmSync(ARDIA_EXIT2_FLAG, { force: true });
    }
    await waitArdiaForceWindow();

    const ardiaPath = path.join(binDir, "ardia");
    const parkedPath = path.join(binDir, "ardia.off");
    renameSync(ardiaPath, parkedPath);
    try {
      assert.equal(existsSync(ardiaPath), false);
      const res = await browserContext({ nonce });
      assert.equal(res.status, 200);
      assert.deepEqual(
        await res.json(),
        { ok: true, insideArdia: true },
        "the browser-context probe must not depend on the ardia CLI binary",
      );
    } finally {
      renameSync(parkedPath, ardiaPath);
    }
    const restored = await fetch(`http://127.0.0.1:${PORT}/api/ardia/status?refresh=1`, {
      headers: authHeaders(),
    });
    assert.equal((await restored.json()).ardia.status, "ready");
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
