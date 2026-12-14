/**
 * Unit tests for bridge/opencode-client.mjs (zero dependencies, node:test).
 *
 * Usage: node --test scripts/test-opencode-client.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import {
  buildOpenCodeAuthHeaders,
  createOpenCodeManager,
  parseOpenCodeModel,
  streamOpenCodeServerChat,
} from "../bridge/opencode-client.mjs";

// ---------------------------------------------------------------------------
// Mock server helpers
// ---------------------------------------------------------------------------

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

function openSse(res) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  if (typeof res.flushHeaders === "function") res.flushHeaders();
  return {
    send(event, { wrapped = false } = {}) {
      if (res.writableEnded || res.destroyed) return;
      const payload = wrapped ? { directory: "/home/user/project", payload: event } : event;
      try {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      } catch {
        /* client went away */
      }
    },
    end() {
      if (res.writableEnded || res.destroyed) return;
      try {
        res.end();
      } catch {
        /* ignore */
      }
    },
  };
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await delay(10);
  }
  return predicate();
}

// ---------------------------------------------------------------------------
// buildOpenCodeAuthHeaders
// ---------------------------------------------------------------------------

test("buildOpenCodeAuthHeaders adds validated Basic auth only when a password is set", () => {
  assert.deepEqual(buildOpenCodeAuthHeaders(""), {});
  assert.deepEqual(buildOpenCodeAuthHeaders("", { Accept: "application/json" }), {
    Accept: "application/json",
  });

  const headers = buildOpenCodeAuthHeaders("s3cret", { Accept: "text/event-stream" });
  assert.equal(headers.Accept, "text/event-stream");
  assert.equal(
    headers.Authorization,
    `Basic ${Buffer.from("opencode:s3cret", "utf8").toString("base64")}`,
  );

  const injected = buildOpenCodeAuthHeaders("abc\r\nX-Evil: 1");
  assert.equal(injected.Authorization.includes("\n"), false);
  assert.equal(injected.Authorization.includes("\r"), false);
  assert.equal("X-Evil" in injected, false);
});

// ---------------------------------------------------------------------------
// parseOpenCodeModel
// ---------------------------------------------------------------------------

test("parseOpenCodeModel splits provider/model#variant and skips local reasoning variants", () => {
  assert.deepEqual(parseOpenCodeModel("openai/gpt-5.1-codex", "high"), {
    providerID: "openai",
    modelID: "gpt-5.1-codex",
    variant: "high",
  });
  assert.deepEqual(parseOpenCodeModel("google/gemini-3-pro#low", "max"), {
    providerID: "google",
    modelID: "gemini-3-pro",
    variant: "low",
  });
  assert.deepEqual(parseOpenCodeModel("anthropic/claude-sonnet-4.5", ""), {
    providerID: "anthropic",
    modelID: "claude-sonnet-4.5",
    variant: "",
  });
  assert.deepEqual(parseOpenCodeModel("anthropic/claude-sonnet-4.5", "off"), {
    providerID: "anthropic",
    modelID: "claude-sonnet-4.5",
    variant: "",
  });
  for (const provider of ["ollama", "llamacpp", "llama-cpp", "lmstudio"]) {
    assert.deepEqual(parseOpenCodeModel(`${provider}/qwen3:8b`, "high"), {
      providerID: provider,
      modelID: "qwen3:8b",
      variant: "",
    });
  }
  assert.deepEqual(parseOpenCodeModel("", "high"), { providerID: "", modelID: "", variant: "" });
  assert.deepEqual(parseOpenCodeModel("provider/", "high"), { providerID: "", modelID: "", variant: "" });
});

// ---------------------------------------------------------------------------
// Streaming
// ---------------------------------------------------------------------------

test("streams deltas without duplicating snapshots, ignores user echo, reports tools, finishes on idle", async () => {
  const seen = {
    paths: [],
    auth: null,
    sseOpen: false,
    promptAfterSse: false,
    promptBody: null,
  };
  let sse = null;
  let releasePrompt;
  const promptSeen = new Promise((resolve) => {
    releasePrompt = resolve;
  });

  const mock = await startServer(async (req, res, body) => {
    seen.paths.push(`${req.method} ${req.url}`);
    if (req.headers.authorization) seen.auth = req.headers.authorization;

    if (req.method === "POST" && req.url === "/session") {
      return sendJson(res, 200, { id: "ses_one" });
    }
    if (req.method === "GET" && req.url === "/event") {
      seen.sseOpen = true;
      sse = openSse(res);
      return;
    }
    if (req.method === "POST" && req.url === "/session/ses_one/prompt_async") {
      seen.promptAfterSse = seen.sseOpen;
      seen.promptBody = JSON.parse(body || "{}");
      res.writeHead(204, {}).end();
      releasePrompt();
      return;
    }
    return sendJson(res, 404, { error: "not found" });
  });

  const deltas = [];
  const statuses = [];
  const sessionIds = [];

  const runPromise = streamOpenCodeServerChat({
    baseUrl: mock.url,
    password: "route-password",
    message: "hello",
    model: "openai/gpt-5.1-codex",
    reasoning: "high",
    profile: "build",
    imageFiles: [{ dataUrl: "data:image/png;base64,AAAA", mimeType: "image/png", ext: "png" }],
    onSessionId: (id) => sessionIds.push(id),
    onDelta: (delta) => deltas.push(delta),
    onStatus: (status) => statuses.push(status),
  });

  await promptSeen;
  assert.ok(sse, "SSE stream must be open before the prompt is sent");

  sse.send({ type: "message.updated", properties: { info: { id: "msg_user", sessionID: "ses_one", role: "user" } } });
  sse.send({
    type: "message.part.updated",
    properties: {
      part: { id: "prt_user", messageID: "msg_user", sessionID: "ses_one", type: "text", text: "hello" },
    },
  });
  sse.send({
    type: "message.part.delta",
    properties: { sessionID: "ses_one", messageID: "msg_user", partID: "prt_user", field: "text", delta: "!" },
  });
  sse.send({ type: "message.updated", properties: { info: { id: "msg_asst", sessionID: "ses_one", role: "assistant" } } });
  sse.send(
    {
      type: "message.part.delta",
      properties: { sessionID: "ses_one", messageID: "msg_asst", partID: "prt_text", field: "text", delta: "Hello" },
    },
    { wrapped: true },
  );
  sse.send({
    type: "message.part.delta",
    properties: { sessionID: "ses_one", messageID: "msg_asst", partID: "prt_text", field: "text", delta: " world" },
  });
  sse.send({
    type: "message.part.updated",
    properties: {
      part: { id: "prt_text", messageID: "msg_asst", sessionID: "ses_one", type: "text", text: "Hello world" },
    },
  });
  sse.send({
    type: "message.part.updated",
    properties: {
      part: {
        id: "prt_tool",
        messageID: "msg_asst",
        sessionID: "ses_one",
        type: "tool",
        tool: "bash",
        callID: "call_1",
        state: { status: "running" },
      },
    },
  });
  sse.send({
    type: "message.part.updated",
    properties: {
      part: {
        id: "prt_tool",
        messageID: "msg_asst",
        sessionID: "ses_one",
        type: "tool",
        tool: "bash",
        callID: "call_1",
        state: { status: "completed" },
      },
    },
  });
  sse.send({
    type: "message.part.delta",
    properties: { sessionID: "ses_other", messageID: "msg_other", partID: "prt_other", field: "text", delta: "LEAK" },
  });
  sse.send({ type: "session.idle", properties: { sessionID: "ses_one" } });

  const result = await runPromise;

  assert.deepEqual(result, { sessionId: "ses_one", emittedText: true });
  assert.equal(deltas.join(""), "Hello world", "text must never be duplicated or leak across sessions");
  assert.deepEqual(statuses, ["Using tool: bash"]);
  assert.deepEqual(sessionIds, ["ses_one"]);
  assert.equal(seen.promptAfterSse, true);
  assert.equal(
    seen.auth,
    `Basic ${Buffer.from("opencode:route-password", "utf8").toString("base64")}`,
  );

  const body = seen.promptBody;
  assert.equal(body.agent, "build");
  assert.deepEqual(body.model, { providerID: "openai", modelID: "gpt-5.1-codex" });
  assert.equal(body.variant, "high");
  assert.deepEqual(body.parts[0], {
    type: "file",
    mime: "image/png",
    filename: "screenshot-1.png",
    url: "data:image/png;base64,AAAA",
  });
  assert.deepEqual(body.parts[1], { type: "text", text: "hello" });
  assert.equal(body.parts.length, 2);

  await mock.close();
});

test("reuses an existing session id and only creates sessions when needed", async () => {
  let sessionCreates = 0;
  let promptPath = "";
  let sse = null;
  let releasePrompt;
  const promptSeen = new Promise((resolve) => {
    releasePrompt = resolve;
  });

  const mock = await startServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/session") {
      sessionCreates += 1;
      return sendJson(res, 200, { id: "ses_brand_new" });
    }
    if (req.method === "GET" && req.url === "/event") {
      sse = openSse(res);
      return;
    }
    if (req.method === "POST" && req.url.endsWith("/prompt_async")) {
      promptPath = req.url;
      res.writeHead(204, {}).end();
      releasePrompt();
      return;
    }
    return sendJson(res, 404, {});
  });

  const sessionIds = [];
  const deltas = [];
  const runPromise = streamOpenCodeServerChat({
    baseUrl: mock.url,
    sessionId: "ses_keep_me",
    message: "again",
    onSessionId: (id) => sessionIds.push(id),
    onDelta: (delta) => deltas.push(delta),
  });

  await promptSeen;
  sse.send({ type: "message.updated", properties: { info: { id: "msg_a", sessionID: "ses_keep_me", role: "assistant" } } });
  sse.send({
    type: "message.part.updated",
    properties: {
      part: { id: "prt_a", messageID: "msg_a", sessionID: "ses_keep_me", type: "text", text: "second turn" },
    },
  });
  sse.send({ type: "session.idle", properties: { sessionID: "ses_keep_me" } });

  const result = await runPromise;
  assert.equal(sessionCreates, 0);
  assert.deepEqual(sessionIds, []);
  assert.equal(promptPath, "/session/ses_keep_me/prompt_async");
  assert.equal(result.sessionId, "ses_keep_me");
  assert.equal(deltas.join(""), "second turn");

  await mock.close();
});

test("recovers a stale remembered session (404) by creating a fresh one", async () => {
  const created = [];
  const prompted = [];
  let sse = null;
  let releasePrompt;
  const promptSeen = new Promise((resolve) => {
    releasePrompt = resolve;
  });

  const mock = await startServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/session") {
      const id = `ses_fresh_${created.length + 1}`;
      created.push(id);
      return sendJson(res, 200, { id });
    }
    if (req.method === "GET" && req.url === "/event") {
      sse = openSse(res);
      return;
    }
    if (req.method === "POST" && req.url === "/session/ses_stale/prompt_async") {
      prompted.push("ses_stale");
      return sendJson(res, 404, { error: "session not found" });
    }
    if (req.method === "POST" && req.url.startsWith("/session/ses_fresh_")) {
      prompted.push(req.url.split("/")[2]);
      res.writeHead(204, {}).end();
      releasePrompt();
      return;
    }
    return sendJson(res, 404, {});
  });

  const sessionIds = [];
  const deltas = [];
  const runPromise = streamOpenCodeServerChat({
    baseUrl: mock.url,
    sessionId: "ses_stale",
    message: "resume please",
    onSessionId: (id) => sessionIds.push(id),
    onDelta: (delta) => deltas.push(delta),
  });

  await promptSeen;
  const freshSid = created[0];
  assert.ok(freshSid, "a replacement session must be created");
  sse.send({ type: "message.updated", properties: { info: { id: "msg_b", sessionID: freshSid, role: "assistant" } } });
  sse.send({
    type: "message.part.delta",
    properties: { sessionID: freshSid, messageID: "msg_b", partID: "prt_b", field: "text", delta: "recovered" },
  });
  sse.send({ type: "session.idle", properties: { sessionID: freshSid } });

  const result = await runPromise;
  assert.deepEqual(prompted, ["ses_stale", freshSid]);
  assert.deepEqual(sessionIds, [freshSid]);
  assert.equal(result.sessionId, freshSid);
  assert.equal(deltas.join(""), "recovered");

  await mock.close();
});

test("falls back to POST /session/:id/message when prompt_async is unsupported", async () => {
  let promptAsyncCalls = 0;
  let messageCalls = 0;
  const mock = await startServer(async (req, res, body) => {
    if (req.method === "POST" && req.url === "/session") {
      return sendJson(res, 200, { id: "ses_fallback" });
    }
    if (req.method === "GET" && req.url === "/event") {
      return openSse(res);
    }
    if (req.method === "POST" && req.url === "/session/ses_fallback/prompt_async") {
      promptAsyncCalls += 1;
      return sendJson(res, 404, { error: "unknown endpoint" });
    }
    if (req.method === "POST" && req.url === "/session/ses_fallback/message") {
      messageCalls += 1;
      assert.ok(body.includes("\"parts\""));
      return sendJson(res, 200, {
        info: { id: "msg_fallback", role: "assistant", sessionID: "ses_fallback" },
        parts: [
          { id: "prt_f1", type: "text", text: "fallback " },
          { id: "prt_f2", type: "text", text: "answer" },
          { id: "prt_f3", type: "tool", tool: "bash" },
        ],
      });
    }
    return sendJson(res, 404, {});
  });

  const deltas = [];
  const result = await streamOpenCodeServerChat({
    baseUrl: mock.url,
    message: "hi",
    onDelta: (delta) => deltas.push(delta),
  });

  assert.equal(promptAsyncCalls, 1);
  assert.equal(messageCalls, 1);
  assert.equal(result.sessionId, "ses_fallback");
  assert.equal(result.emittedText, true);
  assert.equal(deltas.join(""), "fallback answer");

  await mock.close();
});

test("falls back to /message when /event is not an SSE stream", async () => {
  let promptAsyncCalls = 0;
  const mock = await startServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/event") {
      return sendJson(res, 404, { error: "no event stream" });
    }
    if (req.method === "POST" && req.url === "/session/ses_eventless/prompt_async") {
      promptAsyncCalls += 1;
      return sendJson(res, 204, {});
    }
    if (req.method === "POST" && req.url === "/session/ses_eventless/message") {
      return sendJson(res, 200, {
        info: { id: "msg_e", role: "assistant", sessionID: "ses_eventless" },
        parts: [{ id: "prt_e", type: "text", text: "sync only" }],
      });
    }
    return sendJson(res, 404, {});
  });

  const deltas = [];
  const result = await streamOpenCodeServerChat({
    baseUrl: mock.url,
    sessionId: "ses_eventless",
    message: "hi",
    onDelta: (delta) => deltas.push(delta),
  });

  assert.equal(promptAsyncCalls, 0, "no prompt_async without a live event stream");
  assert.equal(result.sessionId, "ses_eventless");
  assert.equal(deltas.join(""), "sync only");

  await mock.close();
});

test("abort signal POSTs /abort and rejects with AbortError", async () => {
  const abortCalls = [];
  let sse = null;
  let releasePrompt;
  const promptSeen = new Promise((resolve) => {
    releasePrompt = resolve;
  });

  const mock = await startServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/event") {
      sse = openSse(res);
      return;
    }
    if (req.method === "POST" && req.url === "/session/ses_abort/prompt_async") {
      res.writeHead(204, {}).end();
      releasePrompt();
      return;
    }
    if (req.method === "POST" && req.url === "/session/ses_abort/abort") {
      abortCalls.push(req.url);
      res.writeHead(200, { "Content-Type": "application/json" }).end("{}");
      return;
    }
    return sendJson(res, 404, {});
  });

  const controller = new AbortController();
  const runPromise = streamOpenCodeServerChat({
    baseUrl: mock.url,
    sessionId: "ses_abort",
    message: "long task",
    signal: controller.signal,
    onDelta: () => {},
  });

  await promptSeen;
  sse.send({ type: "message.updated", properties: { info: { id: "msg_z", sessionID: "ses_abort", role: "assistant" } } });
  sse.send({
    type: "message.part.delta",
    properties: { sessionID: "ses_abort", messageID: "msg_z", partID: "prt_z", field: "text", delta: "partial" },
  });

  await delay(30);
  controller.abort();

  await assert.rejects(runPromise, (err) => err && err.name === "AbortError");
  assert.equal(await waitFor(() => abortCalls.length > 0), true, "POST /abort must be attempted");

  await mock.close();
});

test("rejects with a readable error when the session reports one", async () => {
  let sse = null;
  let releasePrompt;
  const promptSeen = new Promise((resolve) => {
    releasePrompt = resolve;
  });

  const mock = await startServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/event") {
      sse = openSse(res);
      return;
    }
    if (req.method === "POST" && req.url === "/session/ses_err/prompt_async") {
      res.writeHead(204, {}).end();
      releasePrompt();
      return;
    }
    return sendJson(res, 404, {});
  });

  const runPromise = streamOpenCodeServerChat({
    baseUrl: mock.url,
    sessionId: "ses_err",
    message: "boom",
  });

  await promptSeen;
  sse.send({
    type: "session.error",
    properties: { sessionID: "ses_err", error: { name: "ProviderAuthError", data: { message: "invalid api key" } } },
  });

  await assert.rejects(runPromise, /invalid api key/);
  await mock.close();
});

// ---------------------------------------------------------------------------
// Manager
// ---------------------------------------------------------------------------

function fakeProc() {
  const listeners = new Map();
  return {
    killed: false,
    killSignal: "",
    kill(signal) {
      this.killed = true;
      this.killSignal = signal;
      return true;
    },
    on(event, cb) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(cb);
      return this;
    },
    emit(event) {
      for (const cb of listeners.get(event) || []) cb();
    },
  };
}

test("manager reuses a healthy authenticated external OpenCode server without spawning", async () => {
  const expectedAuth = `Basic ${Buffer.from("opencode:external-secret", "utf8").toString("base64")}`;
  const seenAuth = [];
  const mock = await startServer(async (req, res) => {
    const authorization = req.headers.authorization || "";
    seenAuth.push(authorization);
    if (req.method === "GET" && req.url === "/global/health") return sendJson(res, 200, { healthy: true });
    if (authorization !== expectedAuth) return sendJson(res, 401, { error: "unauthorized" });
    if (req.method === "GET" && req.url === "/session") return sendJson(res, 200, []);
    return sendJson(res, 404, {});
  });

  let spawnCalls = 0;
  const manager = createOpenCodeManager({
    externalUrl: mock.url,
    password: "external-secret",
    allowUnauthenticatedAdopt: false,
    findBinary: () => {
      throw new Error("must not look for a binary when an external server is healthy");
    },
    spawnProcess: () => {
      spawnCalls += 1;
      return fakeProc();
    },
  });

  const state = await manager.ensureReady({ waitMs: 200 });
  assert.deepEqual(state, { ready: true, url: mock.url, password: "external-secret", managed: false });
  assert.deepEqual(manager.getState(), { ready: true, url: mock.url, managed: false, booting: false });
  assert.equal(spawnCalls, 0);
  assert.equal(
    seenAuth.includes(expectedAuth),
    true,
    "adoption must be verified with the configured Basic auth header",
  );

  const quick = await manager.getReadyOrAwait({ maxWaitMs: 200 });
  assert.deepEqual(quick, { ready: true, url: mock.url, password: "external-secret", managed: false });

  manager.stop();
  assert.deepEqual(manager.getState(), { ready: false, url: "", managed: false, booting: false });
  assert.equal(spawnCalls, 0);

  await mock.close();
});

test("manager refuses an external server that requires auth", async () => {
  const mock = await startServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/global/health") return sendJson(res, 200, { healthy: true });
    if (req.method === "GET" && req.url === "/session") return sendJson(res, 401, { error: "unauthorized" });
    if (req.method === "GET" && req.url === "/agent") return sendJson(res, 401, { error: "unauthorized" });
    return sendJson(res, 404, {});
  });

  const manager = createOpenCodeManager({
    externalUrl: mock.url,
    findBinary: () => null,
  });

  const state = await manager.ensureReady({ waitMs: 100 });
  assert.deepEqual(state, { ready: false, url: "", password: "", managed: false });
  manager.stop();
  await mock.close();
});

test("manager awaits an in-flight boot instead of spawning again or failing", async () => {
  const spawns = [];
  let healthCalls = 0;
  const proc = fakeProc();

  const manager = createOpenCodeManager({
    externalUrl: "http://127.0.0.1:9999",
    password: "boot-secret",
    homeDir: "/tmp",
    findBinary: () => "/fake/bin/opencode",
    findFreePort: async () => "4100",
    buildServerEnv: ({ password }) => ({
      PATH: "/usr/bin",
      OPENCODE_SERVER_PASSWORD: password,
      OPENCODE_PASSWORD: password,
    }),
    spawnProcess: (bin, args, opts) => {
      spawns.push({ bin, args, opts });
      return proc;
    },
    probeHttp: async (url) => {
      if (url.startsWith("http://127.0.0.1:4100/global/health")) {
        healthCalls += 1;
        await delay(20);
        return healthCalls >= 3 ? { reachable: true, status: 200 } : { reachable: false, status: 0 };
      }
      await delay(20);
      return { reachable: false, status: 0 };
    },
  });

  const first = manager.ensureReady({ waitMs: 2000 });
  const second = manager.getReadyOrAwait({ maxWaitMs: 2000 });

  await delay(60);
  assert.equal(manager.getState().booting, true, "boot must be observable while in flight");

  const [a, b] = await Promise.all([first, second]);

  const expectedUrl = "http://127.0.0.1:4100";
  assert.deepEqual(a, { ready: true, url: expectedUrl, password: "boot-secret", managed: true });
  assert.deepEqual(b, { ready: true, url: expectedUrl, password: "boot-secret", managed: true });
  assert.equal(spawns.length, 1, "a single boot must serve both callers");
  assert.deepEqual(spawns[0].args, ["serve", "--hostname", "127.0.0.1", "--port", "4100"]);
  assert.equal(spawns[0].opts.cwd, "/tmp");
  assert.equal(spawns[0].opts.env.OPENCODE_SERVER_PASSWORD, "boot-secret");
  assert.equal(spawns[0].opts.env.OPENCODE_PASSWORD, "boot-secret");

  assert.deepEqual(manager.getState(), {
    ready: true,
    url: expectedUrl,
    managed: true,
    booting: false,
  });

  manager.stop();
  assert.equal(proc.killed, true, "stop() must terminate the managed subprocess");
  assert.equal(proc.killSignal, "SIGTERM");
  assert.deepEqual(manager.getState(), { ready: false, url: "", managed: false, booting: false });
});

test("manager returns not-ready when no binary and no external server exist", async () => {
  const manager = createOpenCodeManager({
    externalUrl: "http://127.0.0.1:9999",
    findBinary: () => null,
    probeHttp: async () => ({ reachable: false, status: 0 }),
  });

  assert.deepEqual(await manager.ensureReady({ waitMs: 100 }), {
    ready: false,
    url: "",
    password: "",
    managed: false,
  });
  assert.deepEqual(await manager.getReadyOrAwait({ maxWaitMs: 100 }), {
    ready: false,
    url: "",
    password: "",
    managed: false,
  });
  manager.stop();
});
