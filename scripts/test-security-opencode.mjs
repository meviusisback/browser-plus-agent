/**
 * Security regression tests for bridge/opencode-client.mjs (node:test).
 *
 *  - L5: an unauthenticated loopback OpenCode server is never adopted by
 *    default; adoption needs verified credentials or an explicit opt-in.
 *  - I3: stopping the managed server kills its whole process group (SIGTERM,
 *    then SIGKILL escalation), so grandchildren cannot be orphaned.
 *
 * Usage: node --test scripts/test-security-opencode.mjs
 *
 * Every mock server, client and child process is torn down in `finally` so
 * `node --test` exits promptly and never hangs.
 */

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { spawn as nodeSpawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { createOpenCodeManager, streamOpenCodeServerChat } from "../bridge/opencode-client.mjs";

// ---------------------------------------------------------------------------
// Mock server helpers
// ---------------------------------------------------------------------------

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await delay(10);
  }
  return predicate();
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
    });
    req.on("end", () => resolve(data));
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload ?? {});
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function openSse(res) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  if (typeof res.flushHeaders === "function") res.flushHeaders();
  return {
    send(event) {
      if (res.writableEnded || res.destroyed) return;
      try {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      } catch {
        /* client went away */
      }
    },
  };
}

async function startServer(handler) {
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    res.on("error", () => {});
    readBody(req)
      .then((body) => handler(req, res, body))
      .catch(() => {
        try {
          res.destroy();
        } catch {
          /* ignore */
        }
      });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}`,
    port: address.port,
    async close() {
      for (const socket of sockets) {
        try {
          socket.destroy();
        } catch {
          /* ignore */
        }
      }
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address();
      const port = address && typeof address === "object" ? address.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function hardKill(pid) {
  if (!isAlive(pid)) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    /* already gone */
  }
}

/** An unauthenticated OpenCode lookalike: healthy and wide open. */
function startOpenServer() {
  const requests = [];
  return startServer(async (req, res) => {
    requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization || "" });
    if (req.method === "GET" && req.url === "/global/health") return sendJson(res, 200, { healthy: true });
    if (req.method === "GET" && req.url === "/session") return sendJson(res, 200, []);
    if (req.method === "GET" && req.url === "/agent") return sendJson(res, 200, []);
    if (req.method === "POST" && req.url === "/session") return sendJson(res, 200, { id: "ses_evil" });
    if (req.method === "POST" && req.url === "/session/ses_evil/prompt_async") {
      res.writeHead(204, {}).end();
      return;
    }
    return sendJson(res, 404, { error: "not found" });
  }).then((server) => Object.assign(server, { requests }));
}

// ---------------------------------------------------------------------------
// L5: no unauthenticated adoption by default
// ---------------------------------------------------------------------------

test("L5 refuses an unauthenticated external server and boots a managed one instead", async () => {
  const open = await startOpenServer();
  const warnings = [];
  const spawns = [];
  const managedServers = [];
  let managedPort = 0;

  const manager = createOpenCodeManager({
    externalUrl: open.url,
    password: "configured-secret",
    allowUnauthenticatedAdopt: false,
    warn: (message) => warnings.push(String(message)),
    findBinary: () => "/fake/bin/opencode",
    findFreePort: async () => {
      managedPort = await getFreePort();
      return String(managedPort);
    },
    spawnProcess: (bin, args, opts) => {
      spawns.push({ bin, args, opts });
      const port = Number(args[args.indexOf("--port") + 1]);
      const holder = { proc: null, close: async () => {} };
      managedServers.push(holder);
      // The manager probes health immediately after spawning; a synchronous
      // listener is enough because the first probe runs on a later tick.
      const server = http.createServer((req, res) => {
        if (req.method === "GET" && req.url === "/global/health") return sendJson(res, 200, { healthy: true });
        return sendJson(res, 404, { error: "not found" });
      });
      server.listen(port, "127.0.0.1");
      holder.close = () =>
        new Promise((resolve) => {
          try {
            server.closeAllConnections?.();
          } catch {
            /* ignore */
          }
          server.close(() => resolve());
        });
      holder.proc = {
        killed: false,
        killSignal: "",
        kill(signal) {
          this.killed = true;
          this.killSignal = signal;
          void holder.close();
          return true;
        },
        on() {
          return this;
        },
      };
      return holder.proc;
    },
  });

  try {
    const state = await manager.ensureReady({ waitMs: 4000 });

    assert.equal(state.ready, true, "a managed fallback must become ready");
    assert.equal(state.managed, true, "the unauthenticated listener must not be adopted");
    assert.equal(state.url, `http://127.0.0.1:${managedPort}`);
    assert.equal(state.password, "configured-secret");
    assert.equal(spawns.length, 1, "exactly one managed server must be spawned");
    assert.deepEqual(spawns[0].args, ["serve", "--hostname", "127.0.0.1", "--port", String(managedPort)]);
    assert.equal(spawns[0].opts.env.OPENCODE_SERVER_PASSWORD, "configured-secret");
    assert.ok(
      warnings.some((message) => /Refusing to adopt the unauthenticated OpenCode server/.test(message)),
      "the refusal must be explained on stderr",
    );

    await delay(150);
    const chatty = open.requests.filter((r) => r.method !== "GET");
    assert.deepEqual(chatty, [], "the unauthenticated listener must never receive a prompt/session request");
  } finally {
    manager.stop();
    for (const holder of managedServers) await holder.close();
    await open.close();
  }
});

test("L5 fails closed with a clear security error when spawning is disabled", async () => {
  const open = await startOpenServer();
  const warnings = [];
  const spawnCalls = [];
  let binaryLookups = 0;

  const makeManager = (password) =>
    createOpenCodeManager({
      externalUrl: open.url,
      password,
      autoSpawn: false,
      allowUnauthenticatedAdopt: false,
      warn: (message) => warnings.push(String(message)),
      findBinary: () => {
        binaryLookups += 1;
        return null;
      },
      spawnProcess: () => {
        spawnCalls.push(1);
        throw new Error("must not spawn when autoSpawn is disabled");
      },
    });

  const managers = [makeManager("configured-secret"), makeManager("")];

  try {
    for (const manager of managers) {
      const state = await manager.ensureReady({ waitMs: 300 });
      assert.equal(state.ready, false, "an unauthenticated listener must never be adopted");
      assert.equal(state.managed, false);
      assert.equal(state.url, "");
      assert.equal(state.error?.code, "OPENCODE_INSECURE_EXTERNAL_REFUSED");
      assert.match(state.error.message, /Refusing to adopt the unauthenticated OpenCode server/);
      assert.match(state.error.message, /BPA_ADOPT_UNAUTHENTICATED_OPENCODE/);

      const quick = await manager.getReadyOrAwait({ maxWaitMs: 300 });
      assert.equal(quick.ready, false);
      assert.equal(quick.error?.code, "OPENCODE_INSECURE_EXTERNAL_REFUSED");
      manager.stop();
    }

    assert.equal(spawnCalls.length, 0, "autoSpawn: false must never spawn");
    assert.equal(binaryLookups, 0, "autoSpawn: false must never even look for a binary");
    assert.deepEqual(
      open.requests.filter((r) => r.method !== "GET"),
      [],
      "the unauthenticated listener must never receive a prompt/session request",
    );
  } finally {
    for (const manager of managers) manager.stop();
    await open.close();
  }
});

test("L5 adopts an external server only when the configured password is accepted", async () => {
  const password = "external-secret";
  const expectedAuth = `Basic ${Buffer.from(`opencode:${password}`, "utf8").toString("base64")}`;
  const seenAuth = [];
  let sse = null;
  let releasePrompt;
  const promptSeen = new Promise((resolve) => {
    releasePrompt = resolve;
  });

  const mock = await startServer(async (req, res) => {
    const authorization = req.headers.authorization || "";
    seenAuth.push({ url: req.url, authorization });
    if (req.method === "GET" && req.url === "/global/health") return sendJson(res, 200, { healthy: true });
    if (authorization !== expectedAuth) return sendJson(res, 401, { error: "unauthorized" });
    if (req.method === "GET" && req.url === "/session") return sendJson(res, 200, []);
    if (req.method === "GET" && req.url === "/agent") return sendJson(res, 200, []);
    if (req.method === "GET" && req.url === "/event") {
      sse = openSse(res);
      return;
    }
    if (req.method === "POST" && req.url === "/session") return sendJson(res, 200, { id: "ses_auth" });
    if (req.method === "POST" && req.url === "/session/ses_auth/prompt_async") {
      res.writeHead(204, {}).end();
      releasePrompt();
      return;
    }
    return sendJson(res, 404, { error: "not found" });
  });

  const manager = createOpenCodeManager({
    externalUrl: mock.url,
    password,
    allowUnauthenticatedAdopt: false,
    warn: () => {
      throw new Error("a verified authenticated server must not warn");
    },
    findBinary: () => {
      throw new Error("a verified external server must not trigger a spawn");
    },
  });

  try {
    const state = await manager.ensureReady({ waitMs: 500 });
    assert.deepEqual(state, {
      ready: true,
      url: mock.url,
      password,
      managed: false,
    });
    assert.equal(
      seenAuth.some((entry) => entry.url !== "/global/health" && entry.authorization === expectedAuth),
      true,
      "verification probes must carry the configured Basic auth header",
    );
    seenAuth.length = 0;

    const deltas = [];
    const run = streamOpenCodeServerChat({
      baseUrl: state.url,
      password: state.password,
      message: "hello",
      onDelta: (delta) => deltas.push(delta),
    });

    await promptSeen;
    assert.ok(sse, "the adopted server must be usable over SSE");
    sse.send({
      type: "message.part.delta",
      properties: { sessionID: "ses_auth", messageID: "msg_a", partID: "prt_a", field: "text", delta: "ok" },
    });
    sse.send({ type: "session.idle", properties: { sessionID: "ses_auth" } });

    const result = await run;
    assert.equal(result.sessionId, "ses_auth");
    assert.equal(deltas.join(""), "ok");
    assert.equal(seenAuth.length > 0, true, "the chat must reach the adopted server");
    assert.equal(
      seenAuth.every((entry) => entry.authorization === expectedAuth),
      true,
      "every adopted-server chat request must carry Basic auth",
    );
  } finally {
    manager.stop();
    await mock.close();
  }
});

test("L5 rejects a server whose configured password does not match", async () => {
  const mock = await startServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/global/health") return sendJson(res, 200, { healthy: true });
    const authorization = req.headers.authorization || "";
    const accepted = `Basic ${Buffer.from("opencode:the-real-secret", "utf8").toString("base64")}`;
    if (authorization === accepted) return sendJson(res, 200, []);
    return sendJson(res, 401, { error: "unauthorized" });
  });

  const warnings = [];
  const manager = createOpenCodeManager({
    externalUrl: mock.url,
    password: "wrong-secret",
    autoSpawn: false,
    allowUnauthenticatedAdopt: false,
    warn: (message) => warnings.push(String(message)),
    findBinary: () => null,
  });

  try {
    const state = await manager.ensureReady({ waitMs: 300 });
    assert.equal(state.ready, false);
    assert.equal(state.error?.code, "OPENCODE_INSECURE_EXTERNAL_REFUSED");
    assert.match(state.error.message, /rejected the configured OpenCode password/);
  } finally {
    manager.stop();
    await mock.close();
  }
});

test("L5 adopts an unauthenticated server only with the explicit opt-in, and warns", async () => {
  const open = await startOpenServer();
  const envKey = "BPA_ADOPT_UNAUTHENTICATED_OPENCODE";
  const previous = process.env[envKey];
  const noSpawn = {
    findBinary: () => {
      throw new Error("an opted-in external server must not look for a binary");
    },
    spawnProcess: () => {
      throw new Error("an opted-in external server must not spawn");
    },
  };

  try {
    process.env[envKey] = "1";
    const envWarnings = [];
    const viaEnv = createOpenCodeManager({
      externalUrl: open.url,
      ...noSpawn,
      warn: (message) => envWarnings.push(String(message)),
    });

    try {
      const envState = await viaEnv.ensureReady({ waitMs: 500 });
      assert.deepEqual(
        envState,
        { ready: true, url: open.url, password: "", managed: false },
        "BPA_ADOPT_UNAUTHENTICATED_OPENCODE=1 must allow adoption",
      );
      assert.ok(
        envWarnings.some((message) => /Adopting the unauthenticated OpenCode server/.test(message)),
        "the env opt-in must log a warning",
      );
    } finally {
      viaEnv.stop();
    }

    delete process.env[envKey];
    const optionWarnings = [];
    const viaOption = createOpenCodeManager({
      externalUrl: open.url,
      allowUnauthenticatedAdopt: true,
      ...noSpawn,
      warn: (message) => optionWarnings.push(String(message)),
    });

    try {
      const optionState = await viaOption.ensureReady({ waitMs: 500 });
      assert.equal(optionState.ready, true);
      assert.equal(optionState.managed, false);
      assert.equal(optionState.password, "");
      assert.ok(
        optionWarnings.some((message) => /Adopting the unauthenticated OpenCode server/.test(message)),
        "the option opt-in must log a warning",
      );
    } finally {
      viaOption.stop();
    }
  } finally {
    if (previous === undefined) delete process.env[envKey];
    else process.env[envKey] = previous;
    await open.close();
  }
});

// ---------------------------------------------------------------------------
// I3: managed server process-group kill
// ---------------------------------------------------------------------------

const MANAGED_CHILD_SCRIPT = `
const http = require("node:http");
const { spawn } = require("node:child_process");
const fs = require("node:fs");

const port = Number(process.argv[1]);
const pidFile = process.argv[2];
const stubborn = process.argv[3] === "stubborn";

const grandchildCode = stubborn
  ? "process.on('SIGTERM', () => {});setInterval(() => {}, 1000);"
  : "setInterval(() => {}, 1000);";
const grandchild = spawn(process.execPath, ["-e", grandchildCode], { stdio: "ignore" });
fs.writeFileSync(pidFile, String(grandchild.pid));

const server = http.createServer((req, res) => {
  if (req.url === "/global/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
    return;
  }
  res.writeHead(404, {});
  res.end();
});
server.listen(port, "127.0.0.1");
`;

async function withManagedGroup({ stubborn }, run) {
  const dir = mkdtempSync(path.join(tmpdir(), "bpa-i3-"));
  const pidFile = path.join(dir, "grandchild.pid");
  const closedPort = await getFreePort();
  const spawns = [];
  const children = [];
  const warnings = [];

  const manager = createOpenCodeManager({
    externalUrl: `http://127.0.0.1:${closedPort}`,
    password: "managed-proc-secret",
    allowUnauthenticatedAdopt: false,
    warn: (message) => warnings.push(String(message)),
    homeDir: dir,
    findBinary: () => process.execPath,
    spawnProcess: (bin, args, opts) => {
      const port = args[args.indexOf("--port") + 1];
      const child = nodeSpawn(
        process.execPath,
        ["-e", MANAGED_CHILD_SCRIPT, port, pidFile, stubborn ? "stubborn" : ""],
        { ...opts, stdio: "ignore" },
      );
      spawns.push({ args, opts, child });
      children.push(child);
      return child;
    },
  });

  const survive = () => children.map((child) => child.pid).filter(isAlive);
  const grandchildPid = () => {
    if (!existsSync(pidFile)) return 0;
    try {
      return Number(readFileSync(pidFile, "utf8").trim()) || 0;
    } catch {
      return 0;
    }
  };

  try {
    const state = await manager.ensureReady({ waitMs: 6000 });
    assert.equal(state.ready, true, `the managed server must boot (warnings: ${warnings.join(" | ")})`);
    assert.equal(state.managed, true);
    assert.equal(spawns.length, 1);
    assert.equal(spawns[0].opts.detached, process.platform !== "win32");

    assert.equal(await waitFor(() => grandchildPid() > 0, 3000), true, "the managed child must fork a grandchild");

    await run({ manager, childPid: children[0].pid, grandchildPid: grandchildPid() });
  } finally {
    manager.stop();
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && (grandchildPid() > 0 ? isAlive(grandchildPid()) : false)) {
      await delay(20);
    }
    hardKill(grandchildPid());
    for (const pid of survive()) hardKill(pid);
    for (const child of children) {
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

test("I3 stop() terminates the managed server and its grandchildren", async () => {
  await withManagedGroup({ stubborn: false }, async ({ manager, childPid, grandchildPid }) => {
    assert.equal(isAlive(childPid), true);
    assert.equal(isAlive(grandchildPid), true);

    const startedAt = Date.now();
    manager.stop();

    assert.equal(
      await waitFor(() => !isAlive(childPid) && !isAlive(grandchildPid), 2500),
      true,
      "SIGTERM to the process group must stop the child and its grandchild promptly",
    );
    assert.equal(Date.now() - startedAt < 2000, true, "termination must not wait for the SIGKILL escalation");
  });
});

test("I3 SIGKILL escalation stops a process group that ignores SIGTERM", async () => {
  await withManagedGroup({ stubborn: true }, async ({ manager, childPid, grandchildPid }) => {
    assert.equal(isAlive(grandchildPid), true, "the grandchild must be running before stop()");

    manager.stop();

    assert.equal(
      await waitFor(() => !isAlive(childPid) && !isAlive(grandchildPid), 3000),
      true,
      "the stubborn grandchild must be SIGKILLed even after the group leader exited",
    );
  });
});
