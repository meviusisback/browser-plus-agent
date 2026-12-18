/**
 * Bridge security regression tests (zero dependencies, built-in node:test).
 *
 * Spawns the real `bridge/server.mjs` against a throwaway HOME and stub CLIs so the
 * hardening findings from SECURITY-FINDINGS can be asserted end to end over HTTP:
 *
 *  - TA-1: the request body cap counts UTF-8 *bytes*, not UTF-16 characters.
 *  - L1:   prompts travel over stdin for CLIs that document a stdin prompt channel,
 *          so page text / profile PII never appears in `/proc/<pid>/cmdline`.
 *  - AC-2: the bridge only accepts a pinned extension origin by default.
 *  - I1:   the token file is opened with O_NOFOLLOW and symlinks are rejected.
 *
 * Usage: node --test scripts/test-security-bridge.mjs
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync as spawnSyncBridge } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "bpa-security-bridge-"));
const homeDir = path.join(tmpRoot, "home");
const binDir = path.join(homeDir, ".local", "bin");
const CLI_LOG = path.join(tmpRoot, "cli-invocations.jsonl");
const BROWSE_MARKER = path.join(tmpRoot, "browse-spawned.marker");

/** 32 chars in Chrome's extension-id alphabet (a-p). */
const EXTENSION_ID = "abcdefghijklmnopabcdefghijklmnop";
const OTHER_EXTENSION_ID = "ponmlkjihgfedcbaponmlkjihgfedcba";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, { timeoutMs = 20000, stepMs = 50 } = {}) {
  const started = Date.now();
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() - started > timeoutMs) return false;
    await delay(stepMs);
  }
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

/**
 * Stub CLI: records every invocation (argv + stdin) then behaves differently for
 * warm-worker/protocol modes (exit 1, so the bridge falls back to the one-shot CLI)
 * and for one-shot modes (read stdin to EOF, exit 0).
 */
function stubCliSource(name) {
  return `#!/usr/bin/env node
import fs from "node:fs";

const args = process.argv.slice(2);
const record = (mode, stdin) =>
  fs.appendFileSync(
    ${JSON.stringify(CLI_LOG)},
    JSON.stringify({ bin: ${JSON.stringify(name)}, mode, argv: args, stdin }) + "\\n",
  );

const isProtocolMode =
  args.includes("rpc") ||
  args.includes("--input-format") ||
  args.includes("app-server") ||
  args.includes("serve");

if (isProtocolMode) {
  record("worker", "");
  process.exit(1);
}

const chunks = [];
process.stdin.on("data", (chunk) => chunks.push(chunk));
process.stdin.on("end", () => {
  record("one-shot", Buffer.concat(chunks).toString("utf8"));
  process.exit(0);
});
`;
}

/** Stub `ardia`: answers tabs JSON so discovery stays hermetic and never needs Ardia. */
const FAKE_ARDIA = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "tabs" && args.includes("--flat")) {
  process.stdout.write("[]\\n");
  process.exit(0);
}
if (args[0] === "tabs" && args[1] === "activate") {
  process.stdout.write(JSON.stringify({ ok: true, applied: 1 }));
  process.exit(0);
}
process.exit(0);
`;

/** Stub `browse`: answers with empty status JSON so discovery never shells out. */
const FAKE_BROWSE = `#!/usr/bin/env node
import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(BROWSE_MARKER)}, "spawned\\n");
process.stdout.write(JSON.stringify({ setup: { installed: true, version: "1.2.3", executable: process.argv[1] } }) + "\\n");
`;

function writeBin(name, source) {
  const file = path.join(binDir, name);
  writeFileSync(file, source, { mode: 0o755 });
  return file;
}

const CLIS = ["opencode", "pi", "omp", "agy", "gemini", "claude", "codex", "hermes"];

function childPath() {
  return [binDir, path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter);
}

function readCliInvocations() {
  if (!existsSync(CLI_LOG)) return [];
  return readFileSync(CLI_LOG, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function resetCliLog() {
  rmSync(CLI_LOG, { force: true });
}

const authHeaders = (token, origin) => ({
  authorization: `Bearer ${token}`,
  ...(origin ? { origin } : {}),
});

/** Spawn a bridge instance and wait until it answers `/api/health`. */
async function startBridge({ env = {}, tokenFile } = {}) {
  const port = await freePort();
  // When a caller supplies a token file, its on-disk token is the bearer token.
  const token = tokenFile ? readFileSync(tokenFile, "utf8").trim() : "s".repeat(64);
  const file = tokenFile || path.join(tmpRoot, `bridge-${port}.token`);
  if (!tokenFile) writeFileSync(file, `${token}\n`, { mode: 0o600 });

  // Never inherit BPA_* settings from the developer's shell: every policy under test
  // must come from this test, not from the ambient environment.
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("BPA_")),
  );

  const child = spawn(process.execPath, [path.join(REPO_ROOT, "bridge", "server.mjs")], {
    cwd: REPO_ROOT,
    env: {
      ...inherited,
      HOME: homeDir,
      PORT: String(port),
      PATH: childPath(),
      BPA_BRIDGE_TOKEN_FILE: file,
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let log = "";
  child.stdout.on("data", (chunk) => {
    log += chunk;
  });
  child.stderr.on("data", (chunk) => {
    log += chunk;
  });

  const stop = async () => {
    if (child.exitCode !== null) return;
    child.kill("SIGTERM");
    const gone = await waitFor(() => child.exitCode !== null, { timeoutMs: 5000 }).catch(() => false);
    if (!gone && child.exitCode === null) child.kill("SIGKILL");
  };

  const up = await waitFor(async () => {
    try {
      // No Origin header on purpose: readiness must not depend on AC-2 policy.
      const res = await fetch(`http://127.0.0.1:${port}/api/health`, { headers: authHeaders(token) });
      return res.ok;
    } catch {
      return false;
    }
  });

  return { port, token, child, stop, log: () => log, up };
}

/** POST /api/chat and return the parsed SSE events plus the raw body. */
async function chat(bridge, body, origin = `chrome-extension://${EXTENSION_ID}`) {
  const res = await fetch(`http://127.0.0.1:${bridge.port}/api/chat`, {
    method: "POST",
    headers: { ...authHeaders(bridge.token, origin), "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, text };
}

before(() => {
  mkdirSync(binDir, { recursive: true });
  writeBin("browse", FAKE_BROWSE);
  writeBin("ardia", FAKE_ARDIA);
  for (const name of CLIS) writeBin(name, stubCliSource(name));
});

after(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// TA-1: request body cap must count UTF-8 bytes, not UTF-16 code units
// ---------------------------------------------------------------------------

describe("TA-1 request body cap counts UTF-8 bytes", () => {
  // `readJsonBody` defaults to a 2 MiB cap; only /api/chat raises it (12 MiB).
  const CAP_BYTES = 2 * 1024 * 1024;
  const EMOJI = "\u{1F600}"; // 4 UTF-8 bytes, 2 UTF-16 code units
  let bridge;

  before(async () => {
    bridge = await startBridge();
    assert.ok(bridge.up, `bridge did not start:\n${bridge.log()}`);
  });

  after(async () => {
    await bridge.stop();
  });

  const postAbort = (jsonBody) =>
    fetch(`http://127.0.0.1:${bridge.port}/api/chat/abort`, {
      method: "POST",
      headers: { ...authHeaders(bridge.token), "content-type": "application/json" },
      body: jsonBody,
    });

  it("rejects a multi-byte payload whose UTF-16 length is under the cap but whose UTF-8 size is over it", async () => {
    const count = Math.floor(CAP_BYTES / 4) + 64;
    const payload = JSON.stringify({ requestId: "ta1-over", padding: EMOJI.repeat(count) });

    // The old implementation compared `raw.length` (UTF-16 code units) with the cap.
    assert.ok(payload.length < CAP_BYTES, "payload must look small when measured in characters");
    assert.ok(
      Buffer.byteLength(payload, "utf8") > CAP_BYTES,
      "payload must exceed the cap when measured in bytes",
    );

    const res = await postAbort(payload);
    assert.equal(res.status, 413);
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.match(String(body.error), /too large/i);
  });

  it("accepts a multi-byte payload that stays under the cap in UTF-8 bytes", async () => {
    const count = Math.floor(CAP_BYTES / 4) - 128;
    const payload = JSON.stringify({ requestId: "ta1-under", padding: EMOJI.repeat(count) });
    assert.ok(Buffer.byteLength(payload, "utf8") < CAP_BYTES);

    const res = await postAbort(payload);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.aborted, false, "an unknown requestId must simply not abort anything");
  });

  it("still rejects a plain ASCII body over the cap", async () => {
    const payload = JSON.stringify({ requestId: "ta1-ascii", padding: "a".repeat(CAP_BYTES + 1024) });
    const res = await postAbort(payload);
    assert.equal(res.status, 413);
  });

  it("accepts a body exactly at the byte cap", async () => {
    const prefix = JSON.stringify({ requestId: "ta1-exact", padding: "" });
    // Rebuild the body with a padding run whose byte length lands exactly on the cap.
    const paddingLength = CAP_BYTES - Buffer.byteLength(prefix, "utf8");
    const payload = `${prefix.slice(0, -2)}${"b".repeat(paddingLength)}"}`;
    assert.equal(Buffer.byteLength(payload, "utf8"), CAP_BYTES);

    const res = await postAbort(payload);
    assert.equal(res.status, 200);
  });
});

// ---------------------------------------------------------------------------
// L1: prompts must not be readable from /proc/<pid>/cmdline
// ---------------------------------------------------------------------------

describe("L1 prompts are delivered over stdin, not argv", () => {
  const PROMPT_MARKER = "SECRET-PAGE-TEXT-9f3c1d";
  let bridge;

  before(async () => {
    bridge = await startBridge({ env: { BPA_ALLOWED_EXTENSION_ID: EXTENSION_ID } });
    assert.ok(bridge.up, `bridge did not start:\n${bridge.log()}`);
    // Let the startup background discovery (which probes `opencode models` etc.)
    // finish before tests reset the invocation log.
    const discovered = await fetch(`http://127.0.0.1:${bridge.port}/api/discover`, {
      headers: authHeaders(bridge.token),
    });
    assert.equal(discovered.status, 200);
  });

  after(async () => {
    await bridge.stop();
  });

  /** Run one chat turn for `agentId` and return the stub's one-shot invocation. */
  async function recordOneShot(agentId, extra = {}) {
    resetCliLog();
    const res = await chat(bridge, {
      agentId,
      message: `${PROMPT_MARKER} summarize this page`,
      requestId: `l1-${agentId}-${Math.random().toString(36).slice(2)}`,
      ...extra,
    });
    assert.equal(res.status, 200, res.text);

    const sawOneShot = await waitFor(
      () => readCliInvocations().some((entry) => entry.bin === agentId && entry.mode === "one-shot"),
      { timeoutMs: 30000 },
    );
    assert.ok(
      sawOneShot,
      `stub ${agentId} never ran in one-shot mode\ninvocations: ${JSON.stringify(readCliInvocations())}\nbridge: ${bridge.log()}`,
    );
    return readCliInvocations().find((entry) => entry.bin === agentId && entry.mode === "one-shot");
  }

  for (const agentId of ["opencode", "pi", "omp", "gemini"]) {
    it(`${agentId}: passes the prompt on stdin and keeps it out of argv`, async () => {
      const invocation = await recordOneShot(agentId);

      assert.ok(
        !invocation.argv.some((arg) => String(arg).includes(PROMPT_MARKER)),
        `${agentId} argv leaked the prompt: ${JSON.stringify(invocation.argv)}`,
      );
      assert.ok(
        invocation.stdin.includes(PROMPT_MARKER),
        `${agentId} stdin did not carry the prompt: ${JSON.stringify(invocation.stdin)}`,
      );
    });
  }

  it("gemini: keeps headless mode (`-p`) with an empty argv prompt and carries the prompt on stdin", async () => {
    const invocation = await recordOneShot("gemini");
    const pIdx = invocation.argv.indexOf("-p");
    assert.notEqual(pIdx, -1, `gemini requires -p for headless mode: ${JSON.stringify(invocation.argv)}`);
    assert.equal(invocation.argv[pIdx + 1], "");
  });

  it("pi/omp: `--` terminator is preserved so @file attachments stay positional", async () => {
    for (const agentId of ["pi", "omp"]) {
      const invocation = await recordOneShot(agentId);
      assert.equal(
        invocation.argv.at(-1),
        "--",
        `${agentId} must keep the -- terminator: ${JSON.stringify(invocation.argv)}`,
      );
    }
  });

  it("agy: keeps the prompt in argv (documented exception — no usable stdin prompt channel)", async () => {
    const invocation = await recordOneShot("agy");
    assert.ok(
      invocation.argv.some((arg) => String(arg).includes(PROMPT_MARKER)),
      `agy is expected to still receive the prompt through -p: ${JSON.stringify(invocation.argv)}`,
    );
  });
});

// ---------------------------------------------------------------------------
// AC-2: extension origins are denied unless an extension ID is pinned
// ---------------------------------------------------------------------------

describe("AC-2 extension origin pinning is the default", () => {
  /** Call /api/discover with (or without) an Origin header. */
  const discover = (bridge, origin) =>
    fetch(`http://127.0.0.1:${bridge.port}/api/discover`, {
      headers: authHeaders(bridge.token, origin),
    });

  describe("with no env vars set (default)", () => {
    let bridge;

    before(async () => {
      bridge = await startBridge({
        env: {
          BPA_ALLOWED_EXTENSION_ID: "",
          BPA_ALLOW_ANY_EXTENSION_ORIGIN: "",
          BPA_REQUIRE_EXTENSION_ID: "",
        },
      });
      assert.ok(bridge.up, `bridge did not start:\n${bridge.log()}`);
    });

    after(async () => {
      await bridge.stop();
    });

    it("rejects any chrome-extension:// origin with 403", async () => {
      for (const id of [EXTENSION_ID, OTHER_EXTENSION_ID]) {
        const res = await discover(bridge, `chrome-extension://${id}`);
        assert.equal(res.status, 403, `origin chrome-extension://${id} must be rejected by default`);
        const body = await res.json();
        assert.equal(body.ok, false);
        assert.match(String(body.error), /forbidden origin/i);
      }
    });

    it("still rejects non-extension origins", async () => {
      const res = await discover(bridge, "https://evil.example");
      assert.equal(res.status, 403);
    });

    it("keeps token-authenticated non-browser clients (no Origin header) working", async () => {
      const res = await discover(bridge, undefined);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.ok, true);
    });

    it("logs that origins are rejected until an extension ID is pinned", async () => {
      const said = await waitFor(() => /BPA_ALLOWED_EXTENSION_ID is not set/i.test(bridge.log()), {
        timeoutMs: 5000,
      });
      assert.ok(said, `startup warning missing:\n${bridge.log()}`);
      assert.match(bridge.log(), /rejected/i);
    });
  });

  describe("with a pinned extension ID", () => {
    let bridge;

    before(async () => {
      bridge = await startBridge({ env: { BPA_ALLOWED_EXTENSION_ID: EXTENSION_ID } });
      assert.ok(bridge.up, `bridge did not start:\n${bridge.log()}`);
    });

    after(async () => {
      await bridge.stop();
    });

    it("accepts exactly the pinned extension origin", async () => {
      const res = await discover(bridge, `chrome-extension://${EXTENSION_ID}`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.ok, true);
    });

    it("rejects any other extension origin", async () => {
      const res = await discover(bridge, `chrome-extension://${OTHER_EXTENSION_ID}`);
      assert.equal(res.status, 403);
    });

    it("advertises the pinned origin in the startup log", async () => {
      const said = await waitFor(() => bridge.log().includes(`chrome-extension://${EXTENSION_ID}`), {
        timeoutMs: 5000,
      });
      assert.ok(said, `startup log does not mention the pinned origin:\n${bridge.log()}`);
    });
  });

  for (const [label, optOutEnv, warning] of [
    ["BPA_REQUIRE_EXTENSION_ID=0", { BPA_REQUIRE_EXTENSION_ID: "0" }, /pinning is disabled/i],
    ["BPA_ALLOW_ANY_EXTENSION_ORIGIN=1", { BPA_ALLOW_ANY_EXTENSION_ORIGIN: "1" }, /pinning is disabled/i],
  ]) {
    describe(`with the documented opt-out ${label}`, () => {
      let bridge;

      before(async () => {
        bridge = await startBridge({
          env: { BPA_ALLOWED_EXTENSION_ID: "", BPA_ALLOW_ANY_EXTENSION_ORIGIN: "", ...optOutEnv },
        });
        assert.ok(bridge.up, `bridge did not start:\n${bridge.log()}`);
      });

      after(async () => {
        await bridge.stop();
      });

      it("accepts any well-formed extension origin", async () => {
        for (const id of [EXTENSION_ID, OTHER_EXTENSION_ID]) {
          const res = await discover(bridge, `chrome-extension://${id}`);
          assert.equal(res.status, 200, `origin chrome-extension://${id} should be accepted when opted out`);
        }
      });

      it("still rejects web origins and malformed extension origins", async () => {
        for (const origin of ["https://evil.example", "chrome-extension://short", "chrome-extension://zzzz"]) {
          const res = await discover(bridge, origin);
          assert.equal(res.status, 403, `${origin} must stay rejected`);
        }
      });

      it("warns at startup that any local extension origin is accepted", async () => {
        const said = await waitFor(() => warning.test(bridge.log()), { timeoutMs: 5000 });
        assert.ok(said, `startup warning missing:\n${bridge.log()}`);
      });
    });
  }
});

// ---------------------------------------------------------------------------
// I1: token file / config dir are validated with lstat and opened with O_NOFOLLOW
// ---------------------------------------------------------------------------

describe("I1 token file and config dir symlink hardening", () => {
  const runBridgeSync = (extraEnv) => {
    const port = 1 + Math.floor(Math.random() * 1000) + 40000;
    return spawnSyncBridge(process.execPath, [path.join(REPO_ROOT, "bridge", "server.mjs")], {
      encoding: "utf8",
      timeout: 10000,
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("BPA_"))),
        HOME: homeDir,
        PORT: String(port),
        PATH: childPath(),
        ...extraEnv,
      },
    });
  };

  it("refuses to start when the token file is a symlink", () => {
    const dir = mkdtempSync(path.join(tmpRoot, "i1-symlink-file-"));
    const realToken = path.join(dir, "real.token");
    writeFileSync(realToken, `${"r".repeat(64)}\n`, { mode: 0o600 });
    const linkPath = path.join(dir, "bridge.token");
    symlinkSync(realToken, linkPath);

    const res = runBridgeSync({ BPA_BRIDGE_TOKEN_FILE: linkPath });
    assert.notEqual(res.status, 0, "bridge must refuse a symlinked token file");
    assert.match(String(res.stderr), /symbolic link/i, `stderr: ${res.stderr}`);
    assert.match(String(res.stderr), /refusing to start/i);
  });

  it("refuses to start when the config directory is a symlink", () => {
    const realDir = mkdtempSync(path.join(tmpRoot, "i1-real-dir-"));
    const linkDir = path.join(tmpRoot, `i1-link-dir-${Date.now()}`);
    symlinkSync(realDir, linkDir);

    const res = runBridgeSync({ BPA_BRIDGE_TOKEN_FILE: path.join(linkDir, "bridge.token") });
    assert.notEqual(res.status, 0, "bridge must refuse a symlinked config directory");
    assert.match(String(res.stderr), /symbolic link/i, `stderr: ${res.stderr}`);
  });

  it("refuses to start when the token file is not a regular file", () => {
    const dir = mkdtempSync(path.join(tmpRoot, "i1-fifo-"));
    const dirAsToken = path.join(dir, "bridge.token");
    mkdirSync(dirAsToken);

    const res = runBridgeSync({ BPA_BRIDGE_TOKEN_FILE: dirAsToken });
    assert.notEqual(res.status, 0, "bridge must refuse a non-regular token file");
    assert.match(String(res.stderr), /regular file/i, `stderr: ${res.stderr}`);
  });

  it("tightens an existing over-permissive token file to 0600 and reuses its token", async () => {
    const dir = mkdtempSync(path.join(tmpRoot, "i1-perms-"));
    const tokenFile = path.join(dir, "bridge.token");
    writeFileSync(tokenFile, `${"p".repeat(64)}\n`, { mode: 0o600 });
    chmodSync(tokenFile, 0o644);

    const bridge = await startBridge({ tokenFile });
    try {
      assert.ok(bridge.up, `bridge did not start with a 0644 token file:\n${bridge.log()}`);
      assert.equal(statSync(tokenFile).mode & 0o777, 0o600, "token file must be narrowed to 0600");
      // The bridge reused the on-disk token, so our bearer header must still work.
      const res = await fetch(`http://127.0.0.1:${bridge.port}/api/health`, {
        headers: authHeaders(bridge.token),
      });
      assert.equal(res.status, 200);
    } finally {
      await bridge.stop();
    }
  });

  it("reloads the token over SIGHUP only from a regular, non-symlinked file", async () => {
    const dir = mkdtempSync(path.join(tmpRoot, "i1-sighup-"));
    const tokenFile = path.join(dir, "bridge.token");
    writeFileSync(tokenFile, `${"h".repeat(64)}\n`, { mode: 0o600 });

    const bridge = await startBridge({ tokenFile });
    try {
      assert.ok(bridge.up, `bridge did not start:\n${bridge.log()}`);

      // Replace the token file with a symlink: a reload must be refused, not followed.
      const otherFile = path.join(dir, "other.token");
      writeFileSync(otherFile, `${"z".repeat(64)}\n`, { mode: 0o600 });
      rmSync(tokenFile, { force: true });
      symlinkSync(otherFile, tokenFile);

      bridge.child.kill("SIGHUP");
      const warned = await waitFor(() => /SIGHUP failed to reload token file/i.test(bridge.log()), {
        timeoutMs: 5000,
      });
      assert.ok(warned, `symlinked reload must be refused:\n${bridge.log()}`);
      assert.match(bridge.log(), /symbolic link/i);

      // The old token still authenticates; the symlink target's token never took effect.
      const res = await fetch(`http://127.0.0.1:${bridge.port}/api/health`, {
        headers: authHeaders(bridge.token),
      });
      assert.equal(res.status, 200);
    } finally {
      await bridge.stop();
    }
  });
});
