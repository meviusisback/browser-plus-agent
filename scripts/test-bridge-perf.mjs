/**
 * Performance-oriented bridge tests (zero dependencies, built-in node:test).
 *
 * Covers the CLI stream parsers, the stale-while-revalidate discovery cache and
 * the fast `/api/browse/status` discoverer (which must never spawn
 * `browse status --json` on a poll).
 *
 * Usage: node --test scripts/test-bridge-perf.mjs
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { CLI_STREAM_MODES, createCliStreamParser } from "../bridge/stream-parsers.mjs";
import {
  DEFAULT_RELAY_URL,
  createFastBrowseDiscoverer,
  createStaleWhileRevalidateCache,
} from "../bridge/discovery-helpers.mjs";

const tick = () => new Promise((resolve) => setImmediate(resolve));

/** Collects every callback invocation from a parser. */
function makeParser(mode) {
  const deltas = [];
  const statuses = [];
  const sessions = [];
  const errors = [];
  const parser = createCliStreamParser(mode, {
    onDelta: (text) => deltas.push(text),
    onStatus: (text) => statuses.push(text),
    onSessionId: (id) => sessions.push(id),
    onErrorText: (text) => errors.push(text),
  });
  const push = (event) => parser.pushLine(JSON.stringify(event));
  return { parser, deltas, statuses, sessions, errors, push };
}

/** A manually advanced clock for TTL behaviour. */
function makeClock(start = 1_000) {
  let value = start;
  return {
    now: () => value,
    advance(ms) {
      value += ms;
      return value;
    },
  };
}

// ---------------------------------------------------------------------------
// Stream parsers
// ---------------------------------------------------------------------------

describe("createCliStreamParser", () => {
  it("exports every supported mode", () => {
    assert.deepEqual(
      [...CLI_STREAM_MODES],
      [
        "claude-stream-json",
        "opencode-json",
        "hermes-stream-json",
        "codex-jsonl",
        "pi-json",
        "agy-stream-json",
      ],
    );
  });

  it("rejects unknown modes", () => {
    assert.throws(() => createCliStreamParser("not-a-mode"), /Unknown CLI stream parser mode/);
  });

  it("claude: streams partial deltas and never duplicates the assistant echo", () => {
    const { parser, deltas, statuses, sessions, push } = makeParser("claude-stream-json");

    push({ type: "system", subtype: "init", session_id: "sess_1" });
    push({ type: "stream_event", event: { type: "message_start", message: { id: "msg_1" } } });
    push({
      type: "stream_event",
      event: {
        type: "content_block_start",
        index: 1,
        content_block: { type: "tool_use", id: "toolu_1", name: "read" },
      },
    });
    push({
      type: "stream_event",
      event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello " } },
    });
    push({
      type: "stream_event",
      event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "world" } },
    });
    push({
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "Hello world" },
          { type: "tool_use", id: "toolu_1", name: "read" },
        ],
      },
    });
    push({ type: "result", is_error: false, result: "Hello world" });

    assert.deepEqual(deltas, ["Hello ", "world"]);
    assert.deepEqual(statuses, ["Using tool: read"]);
    assert.deepEqual(sessions, ["sess_1"]);
    assert.equal(parser.getState().sessionId, "sess_1");
    assert.equal(parser.getState().deltas, 2);
    assert.equal(parser.getState().statuses, 1);
  });

  it("claude: multi-step tool turns stream every message's text", () => {
    const { deltas, statuses, push } = makeParser("claude-stream-json");

    push({ type: "stream_event", event: { type: "message_start" } });
    push({
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "text_delta", text: "First" } },
    });
    push({
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "First" },
          { type: "tool_use", id: "toolu_1", name: "read" },
        ],
      },
    });

    // Second step of the same turn: a fresh message_start must re-enable deltas.
    push({ type: "stream_event", event: { type: "message_start" } });
    push({
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "text_delta", text: "Second" } },
    });
    push({
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "Second" },
          { type: "tool_use", id: "toolu_2", name: "bash" },
        ],
      },
    });

    assert.deepEqual(deltas, ["First", "Second"]);
    assert.deepEqual(statuses, ["Using tool: read", "Using tool: bash"]);
  });

  it("claude: falls back to result text only when nothing was streamed", () => {
    const plain = makeParser("claude-stream-json");
    plain.push({ type: "result", is_error: false, result: "Final answer" });
    assert.deepEqual(plain.deltas, ["Final answer"]);

    const failing = makeParser("claude-stream-json");
    failing.push({ type: "result", is_error: true, result: "rate limited" });
    assert.deepEqual(failing.deltas, []);
    assert.deepEqual(failing.errors, ["rate limited"]);
  });

  it("opencode: adds a paragraph break between adjacent text chunks", () => {
    const { deltas, statuses, sessions, errors, push } = makeParser("opencode-json");

    push({ type: "text", sessionID: "ses_abc", part: { text: "Hi" } });
    push({ type: "text", part: { text: "there" } });
    push({ type: "text", part: { text: " friend" } });
    push({ type: "tool_use", part: { tool: "grep" } });
    push({ type: "error", error: { data: { message: "boom" } } });

    assert.deepEqual(deltas, ["Hi", "\n\nthere", " friend"]);
    assert.deepEqual(statuses, ["Using tool: grep"]);
    assert.deepEqual(sessions, ["ses_abc"]);
    assert.deepEqual(errors, ["boom"]);
  });

  it("hermes: tolerates Bitwarden noise and incremental event variants", () => {
    const { parser, deltas, statuses, sessions, errors, push } = makeParser("hermes-stream-json");

    parser.pushLine("Bitwarden Secrets Manager: unlocked");
    parser.pushLine("");
    push({ type: "init", session_id: "hs_1" });
    push({ type: "delta", delta: { text: "Hel" } });
    push({ type: "text_delta", text: "lo" });
    push({ type: "content_delta", content: " there" });
    push({ type: "token", token: "!" });
    push({ type: "thinking", text: "hmm" });
    push({ type: "tool_call", name: "browse_navigate" });
    // Final results must not duplicate streamed text.
    push({ type: "result", result: "Hello there!" });
    push({ type: "error", error: { message: "bad key" } });

    assert.deepEqual(deltas, ["Hel", "lo", " there", "!"]);
    assert.deepEqual(statuses, ["Using tool: browse_navigate"]);
    assert.deepEqual(sessions, ["hs_1"]);
    assert.deepEqual(errors, ["bad key"]);
    assert.equal(parser.getState().ignoredLines, 1);
    assert.equal(parser.getState().sawThinking, true);
  });

  it("hermes: reports thinking only before any text and falls back to the final result", () => {
    const thinking = makeParser("hermes-stream-json");
    thinking.push({ type: "reasoning", text: "..." });
    assert.deepEqual(thinking.statuses, ["Thinking…"]);

    const fallback = makeParser("hermes-stream-json");
    fallback.push({ type: "final", content: "All done" });
    assert.deepEqual(fallback.deltas, ["All done"]);
  });

  it("hermes: passes plain (non-JSON) output through and still ignores noise", () => {
    const plain = makeParser("hermes-stream-json");
    plain.parser.pushLine("plain text answer");
    assert.deepEqual(plain.deltas, ["plain text answer"]);

    const noisy = makeParser("hermes-stream-json");
    noisy.parser.pushLine("Bitwarden Secrets Manager: unlocked");
    assert.deepEqual(noisy.deltas, []);
    assert.equal(noisy.parser.getState().ignoredLines, 1);
  });

  it("codex: tracks thread ids and emits only incremental agent_message suffixes", () => {
    const { deltas, statuses, sessions, errors, push } = makeParser("codex-jsonl");

    push({ type: "thread.started", thread_id: "th_1" });
    push({ type: "item.started", item: { id: "i1", type: "command_execution", command: "ls -la" } });
    push({ type: "item.completed", item: { id: "i1", type: "command_execution", command: "ls -la" } });
    push({ type: "item.updated", item: { id: "m1", type: "agent_message", text: "Hel" } });
    push({ type: "item.updated", item: { id: "m1", type: "agent_message", text: "Hello" } });
    push({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "Hello world" } });
    push({ type: "item.completed", item: { id: "w1", type: "web_search", query: "node" } });
    push({ type: "turn.failed", error: { message: "nope" } });

    assert.deepEqual(deltas, ["Hel", "lo", " world"]);
    assert.deepEqual(statuses, ["Using tool: ls -la", "Using tool: web_search (node)"]);
    assert.deepEqual(sessions, ["th_1"]);
    assert.deepEqual(errors, ["nope"]);
  });

  it("pi: handles text/thinking deltas, tool starts and the message_end fallback", () => {
    const { parser, deltas, statuses, sessions, push } = makeParser("pi-json");

    push({ type: "session", id: "pi_sess" });
    push({ type: "message_start" });
    push({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "An" } });
    push({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "hmm" } });
    push({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "swer" } });
    push({ type: "tool_execution_start", toolName: "bash" });
    // Already streamed: the finished message must not be emitted again.
    push({ type: "message_end", message: { content: [{ type: "text", text: "Answer" }] } });

    // Next turn is not streamed: message_end is the only source of text.
    push({ type: "message_start" });
    push({ type: "message_end", message: { content: [{ type: "text", text: "Second turn" }] } });

    assert.deepEqual(deltas, ["An", "swer", "Second turn"]);
    assert.deepEqual(statuses, ["Using tool: bash"]);
    assert.deepEqual(sessions, ["pi_sess"]);
    assert.equal(parser.getState().sawThinking, true);
  });

  it("agy: streams deltas, suppresses the duplicate result and reports errors", () => {
    const streamed = makeParser("agy-stream-json");
    streamed.push({ type: "init", session_id: "agy_1" });
    streamed.push({ type: "delta", text: "Hi " });
    streamed.push({ type: "delta", text: "there" });
    streamed.push({ type: "tool_call", name: "screenshot" });
    streamed.push({ type: "result", result: "Hi there" });

    assert.deepEqual(streamed.deltas, ["Hi ", "there"]);
    assert.deepEqual(streamed.statuses, ["Using tool: screenshot"]);
    assert.deepEqual(streamed.sessions, ["agy_1"]);

    const fallback = makeParser("agy-stream-json");
    fallback.push({ type: "result", result: "Hi there" });
    assert.deepEqual(fallback.deltas, ["Hi there"]);

    const failing = makeParser("agy-stream-json");
    failing.push({ type: "result", is_error: true, result: "denied" });
    assert.deepEqual(failing.errors, ["denied"]);
  });

  it("agy 1.6: parses the event/step_update envelope, session id and terminal status", () => {
    const streamed = makeParser("agy-stream-json");
    streamed.push({
      event: "init",
      conversation_id: "conv-1",
      init: { cwd: "/tmp", tools: ["read_file"] },
    });
    streamed.push({
      event: "step_update",
      step_update: { conversation_id: "conv-1", step_index: 0, state: "DONE", step_type: "user_input" },
    });
    streamed.push({
      event: "step_update",
      step_update: {
        conversation_id: "conv-1",
        step_index: 1,
        state: "ACTIVE",
        step_type: "tool",
        tool_name: "read_file",
        tool_info: { name: "read_file", parameters: { Path: "/tmp/shot.png" } },
      },
    });
    streamed.push({
      event: "step_update",
      step_update: {
        conversation_id: "conv-1",
        step_index: 2,
        state: "ACTIVE",
        step_type: "agent_response",
        text_delta: "The car is ",
      },
    });
    streamed.push({
      event: "step_update",
      step_update: {
        conversation_id: "conv-1",
        step_index: 2,
        state: "DONE",
        step_type: "agent_response",
        text_delta: "an EVO.",
      },
    });
    streamed.push({
      event: "result",
      result: { conversation_id: "conv-1", status: "SUCCESS", response: "The car is an EVO." },
    });

    assert.deepEqual(streamed.deltas, ["The car is ", "an EVO."]);
    assert.deepEqual(streamed.statuses, ["Using tool: read_file"]);
    assert.deepEqual(streamed.sessions, ["conv-1"]);
    assert.equal(streamed.parser.getState().sessionId, "conv-1");

    const fallback = makeParser("agy-stream-json");
    fallback.push({ event: "result", result: { conversation_id: "conv-2", status: "SUCCESS", response: "Hi there" } });
    assert.deepEqual(fallback.deltas, ["Hi there"]);
    assert.deepEqual(fallback.sessions, ["conv-2"]);

    const failing = makeParser("agy-stream-json");
    failing.push({ event: "result", result: { conversation_id: "conv-3", status: "ERROR", response: "", error: "denied" } });
    assert.deepEqual(failing.errors, ["denied"]);
    assert.deepEqual(failing.sessions, ["conv-3"]);
  });

  it("never throws on malformed or unexpected lines, in any mode", () => {
    for (const mode of CLI_STREAM_MODES) {
      const parser = createCliStreamParser(mode);
      for (const line of ["", "   ", "{not json", "null", "42", "[]", '{"type":"who-knows"}']) {
        assert.doesNotThrow(() => parser.pushLine(line), `${mode} should tolerate ${line!== "" ? line : "<empty>"}`);
      }
      assert.doesNotThrow(() => parser.pushLine(undefined));
      assert.doesNotThrow(() => parser.pushLine("{\"type\":\"delta\",\"delta\":{}}"));
    }
  });
});

// ---------------------------------------------------------------------------
// Stale-while-revalidate cache
// ---------------------------------------------------------------------------

describe("createStaleWhileRevalidateCache", () => {
  it("awaits the fetcher on a cold start", async () => {
    const clock = makeClock();
    let calls = 0;
    const cache = createStaleWhileRevalidateCache({
      ttlMs: 1_000,
      fetcher: async () => {
        calls += 1;
        return { value: calls };
      },
      now: clock.now,
    });

    assert.equal(cache.peek(), null);
    assert.deepEqual(await cache.get(), { value: 1 });
    assert.equal(calls, 1);
    assert.deepEqual(cache.peek(), { value: 1 });
  });

  it("returns fresh data without calling the fetcher again", async () => {
    const clock = makeClock();
    let calls = 0;
    const cache = createStaleWhileRevalidateCache({
      ttlMs: 1_000,
      fetcher: async () => {
        calls += 1;
        return { value: calls };
      },
      now: clock.now,
    });

    await cache.get();
    clock.advance(500);
    assert.deepEqual(await cache.get(), { value: 1 });
    assert.equal(calls, 1);
  });

  it("serves stale data immediately and refreshes once in the background", async () => {
    const clock = makeClock();
    const pending = [];
    let calls = 0;
    const fetcher = () => {
      calls += 1;
      return new Promise((resolve) => pending.push(resolve));
    };
    const cache = createStaleWhileRevalidateCache({ ttlMs: 1_000, fetcher, now: clock.now });

    const first = cache.get();
    await tick();
    pending.shift()({ value: 1 });
    assert.deepEqual(await first, { value: 1 });
    assert.equal(calls, 1);

    clock.advance(5_000);

    // Stale: answered from cache, no waiting for the fetch.
    const stale = await cache.get();
    assert.deepEqual(stale, { value: 1 });
    await tick();
    assert.equal(calls, 2, "background refresh must start");

    // Concurrent stale reads join the single in-flight refresh.
    await cache.get();
    await cache.get();
    await tick();
    assert.equal(calls, 2, "refresh is deduplicated");

    pending.shift()({ value: 2 });
    await tick();
    await tick();
    assert.deepEqual(cache.peek(), { value: 2 });
    assert.deepEqual(await cache.get(), { value: 2 });
    assert.equal(calls, 2);
  });

  it("throttles forced refreshes to minForceIntervalMs", async () => {
    const clock = makeClock();
    let calls = 0;
    const cache = createStaleWhileRevalidateCache({
      ttlMs: 10_000,
      minForceIntervalMs: 2_000,
      fetcher: async () => {
        calls += 1;
        return { value: calls };
      },
      now: clock.now,
    });

    await cache.get();
    clock.advance(1_500);
    assert.deepEqual(await cache.get({ force: true }), { value: 1 });
    assert.equal(calls, 1, "force is throttled inside the window");

    clock.advance(1_000); // age 2_500ms > 2_000ms
    assert.deepEqual(await cache.get({ force: true }), { value: 2 });
    assert.equal(calls, 2);
  });

  it("swallows background refresh failures", async () => {
    const clock = makeClock();
    let calls = 0;
    const cache = createStaleWhileRevalidateCache({
      ttlMs: 1_000,
      fetcher: async () => {
        calls += 1;
        if (calls > 1) throw new Error("refresh blew up");
        return { value: 1 };
      },
      now: clock.now,
    });

    const rejections = [];
    const onUnhandled = (err) => rejections.push(err);
    process.on("unhandledRejection", onUnhandled);
    try {
      await cache.get();
      clock.advance(5_000);
      assert.deepEqual(await cache.get(), { value: 1 });
      await tick();
      await tick();
      await tick();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }

    assert.equal(calls, 2);
    assert.equal(rejections.length, 0);
    // A failed background refresh keeps stale data for SWR get(), but peek() is TTL-aware.
    assert.equal(cache.peek(), null, "expired cache must not be reported as fresh");
  });

  it("peek() returns fresh data and null once the TTL has elapsed", async () => {
    const clock = makeClock();
    let calls = 0;
    const cache = createStaleWhileRevalidateCache({
      ttlMs: 1_000,
      fetcher: async () => {
        calls += 1;
        return { value: calls };
      },
      now: clock.now,
    });

    assert.equal(cache.peek(), null);
    await cache.get();
    assert.deepEqual(cache.peek(), { value: 1 });
    clock.advance(999);
    assert.deepEqual(cache.peek(), { value: 1 });
    clock.advance(1);
    assert.equal(cache.peek(), null, "stale data must fall back to get()");
    assert.deepEqual(await cache.get(), { value: 1 }, "SWR path can still serve stale immediately");
  });

  it("invalidate() drops the cache and forces a new fetch", async () => {
    const clock = makeClock();
    let calls = 0;
    const cache = createStaleWhileRevalidateCache({
      ttlMs: 60_000,
      fetcher: async () => {
        calls += 1;
        return { value: calls };
      },
      now: clock.now,
    });

    await cache.get();
    cache.invalidate();
    assert.equal(cache.peek(), null);

    assert.deepEqual(await cache.get(), { value: 2 });
    assert.equal(calls, 2);
  });

  it("requires a fetcher", () => {
    assert.throws(() => createStaleWhileRevalidateCache({}), /requires a fetcher/);
  });
});

// ---------------------------------------------------------------------------
// Fast browse discoverer
// ---------------------------------------------------------------------------

const NESTED_RELAY_TEXT = JSON.stringify({
  relay: { endpoint: "http://127.0.0.1:19988", version: "1.2.3" },
  extension: {
    connected: true,
    browsers: [{ id: "chrome", name: "Chrome", connected: true, tabs: 2 }],
  },
  tabs: [{ tab: 7, url: "https://example.test", title: "Example", lent: true, owner: "codex" }],
});

const CLI_STATUS_STDOUT = JSON.stringify({
  setup: { installed: true, version: "9.9.9", executable: "/opt/browse", agents: ["claude", "codex"] },
  relay: { endpoint: "http://127.0.0.1:19988", version: "9.9.0" },
  extension: { connected: true, browsers: [{ id: "chrome", name: "Chrome", connected: true, tabs: 1 }] },
  tabs: [{ tab: 3, url: "https://cli.test", title: "From CLI" }],
});

function makeProbe({ text = NESTED_RELAY_TEXT, reachable = true } = {}) {
  const calls = [];
  const probeHttp = async (url, timeoutMs, headers) => {
    calls.push({ url, timeoutMs, headers });
    return { reachable, status: reachable ? 200 : 0, text: reachable ? text : "" };
  };
  return { probeHttp, calls };
}

function makeExec({ stdout = CLI_STATUS_STDOUT, ok = true } = {}) {
  const calls = [];
  const execAsync = async (bin, args, options) => {
    calls.push({ bin, args, options });
    return { ok, code: ok ? 0 : 1, stdout, stderr: "" };
  };
  return { execAsync, calls };
}

describe("createFastBrowseDiscoverer", () => {
  it("answers polls from the HTTP relay and never spawns the CLI", async () => {
    const probe = makeProbe();
    const exec = makeExec();
    const discoverer = createFastBrowseDiscoverer({
      probeHttp: probe.probeHttp,
      findBinary: () => "/usr/local/bin/browse",
      execAsync: exec.execAsync,
    });

    const first = await discoverer.discover();
    for (let i = 0; i < 4; i += 1) await discoverer.discover();

    assert.equal(exec.calls.length, 0, "polling must not spawn `browse status --json`");
    assert.equal(probe.calls[0].url, DEFAULT_RELAY_URL);
    assert.equal(probe.calls[0].timeoutMs, 800);

    assert.equal(first.installed, true);
    assert.equal(first.executable, "/usr/local/bin/browse");
    assert.equal(first.relayRunning, true);
    assert.equal(first.relayEndpoint, "http://127.0.0.1:19988");
    assert.equal(first.extensionConnected, true);
    assert.deepEqual(first.browsers, [{ id: "chrome", name: "Chrome", connected: true, tabs: 2 }]);
    assert.deepEqual(first.tabs, [
      {
        id: 7,
        url: "https://example.test",
        title: "Example",
        lent: true,
        owner: "codex",
        lastUsed: "",
        busy: false,
      },
    ]);
    assert.deepEqual(first.configuredAgents, []);
    assert.equal(first.nextStep, null);
  });

  it("merges cached CLI setup metadata into later fast polls", async () => {
    const probe = makeProbe();
    const exec = makeExec();
    const discoverer = createFastBrowseDiscoverer({
      probeHttp: probe.probeHttp,
      findBinary: () => "/opt/browse",
      execAsync: exec.execAsync,
    });

    const full = await discoverer.discover({ includeCliSetup: true });
    assert.equal(exec.calls.length, 1);
    assert.equal(exec.calls[0].args.join(" "), "status --json");
    assert.equal(full.installed, true);
    assert.equal(full.version, "9.9.9");
    assert.equal(full.executable, "/opt/browse");
    assert.deepEqual(full.configuredAgents, ["claude", "codex"]);

    const fast = await discoverer.discover();
    assert.equal(exec.calls.length, 1, "fast poll reuses cached setup metadata");
    assert.equal(fast.version, "9.9.9");
    assert.deepEqual(fast.configuredAgents, ["claude", "codex"]);
    assert.equal(fast.installed, true);
    // Live relay data still wins for tabs/browsers.
    assert.equal(fast.tabs.length, 1);
    assert.equal(fast.tabs[0].id, 7);
  });

  it("falls back to the CLI only when the relay is unreachable", async () => {
    const probe = makeProbe({ reachable: false });
    const exec = makeExec();
    const discoverer = createFastBrowseDiscoverer({
      probeHttp: probe.probeHttp,
      findBinary: () => "/opt/browse",
      execAsync: exec.execAsync,
    });

    const payload = await discoverer.discover();
    assert.equal(exec.calls.length, 1);
    assert.equal(payload.installed, true);
    assert.equal(payload.executable, "/opt/browse");
    assert.equal(payload.extensionConnected, true);
    assert.equal(payload.tabs[0].title, "From CLI");
    assert.equal(payload.relayEndpoint, "http://127.0.0.1:19988");

    // Subsequent polls stay on the cached setup.
    await discoverer.discover();
    assert.equal(exec.calls.length, 1);
  });

  it("falls back to the CLI when the relay returns unusable JSON", async () => {
    const probe = makeProbe({ text: "<html>not json</html>" });
    const exec = makeExec();
    const discoverer = createFastBrowseDiscoverer({
      probeHttp: probe.probeHttp,
      findBinary: () => "/opt/browse",
      execAsync: exec.execAsync,
    });

    const payload = await discoverer.discover();
    assert.equal(exec.calls.length, 1);
    assert.equal(payload.installed, true);

    const shaped = makeProbe({ text: JSON.stringify({ ok: true }) });
    const exec2 = makeExec();
    const discoverer2 = createFastBrowseDiscoverer({
      probeHttp: shaped.probeHttp,
      findBinary: () => "/opt/browse",
      execAsync: exec2.execAsync,
    });
    const payload2 = await discoverer2.discover();
    assert.equal(exec2.calls.length, 1, "payload without tabs/browsers/extension needs the CLI");
    assert.equal(payload2.installed, true);
  });

  it("refreshes setup when forceCli is requested", async () => {
    const probe = makeProbe();
    const exec = makeExec();
    const discoverer = createFastBrowseDiscoverer({
      probeHttp: probe.probeHttp,
      findBinary: () => "/opt/browse",
      execAsync: exec.execAsync,
    });

    await discoverer.discover({ includeCliSetup: true });
    assert.equal(exec.calls.length, 1);
    await discoverer.discover({ includeCliSetup: true });
    assert.equal(exec.calls.length, 1, "setup TTL keeps the CLI cache warm");
    await discoverer.discover({ forceCli: true });
    assert.equal(exec.calls.length, 2, "forceCli bypasses the cache");
  });

  it("refreshes setup once setupTtlMs expires", async () => {
    const clock = makeClock();
    const probe = makeProbe();
    const exec = makeExec();
    const discoverer = createFastBrowseDiscoverer({
      probeHttp: probe.probeHttp,
      findBinary: () => "/opt/browse",
      execAsync: exec.execAsync,
      setupTtlMs: 60_000,
      now: clock.now,
    });

    await discoverer.discover({ includeCliSetup: true });
    clock.advance(30_000);
    await discoverer.discover({ includeCliSetup: true });
    assert.equal(exec.calls.length, 1);

    clock.advance(31_000);
    await discoverer.discover({ includeCliSetup: true });
    assert.equal(exec.calls.length, 2);
  });

  it("deduplicates concurrent setup refreshes", async () => {
    const probe = makeProbe();
    let calls = 0;
    const execAsync = async () => {
      calls += 1;
      await tick();
      return { ok: true, code: 0, stdout: CLI_STATUS_STDOUT, stderr: "" };
    };
    const discoverer = createFastBrowseDiscoverer({
      probeHttp: probe.probeHttp,
      findBinary: () => "/opt/browse",
      execAsync,
    });

    const results = await Promise.all([
      discoverer.discover({ includeCliSetup: true }),
      discoverer.discover({ includeCliSetup: true }),
      discoverer.discover({ forceCli: true }),
    ]);

    assert.equal(calls, 1);
    for (const payload of results) assert.equal(payload.installed, true);
  });

  it("authenticates live relay polls and maps targets without 5-minute tab caching", async () => {
    let lent = false;
    const calls = [];
    const probeHttp = async (url, timeoutMs, headers) => {
      calls.push({ url, timeoutMs, headers });
      return {
        reachable: true,
        status: 200,
        text: JSON.stringify({
          connected: true,
          browsers: [{ id: "chrome-omarchy", name: "Chrome", connected: true, tabs: 1 }],
          targets: [
            {
              tab: 42,
              url: "https://news.test/",
              title: "News",
              lent,
              owner: "user",
              lastUsed: "2026-12-18T11:49:10.219Z",
              busy: false,
            },
          ],
        }),
      };
    };
    const exec = makeExec();
    const discoverer = createFastBrowseDiscoverer({
      probeHttp,
      readRelayToken: () => "relay-secret",
      findBinary: () => "/opt/browse",
      execAsync: exec.execAsync,
    });

    const off = await discoverer.discover();
    assert.equal(exec.calls.length, 0, "live relay must bypass the CLI cache");
    assert.equal(calls[0].url, DEFAULT_RELAY_URL);
    assert.equal(calls[0].headers.Authorization, "Bearer relay-secret");
    assert.equal(off.tabs[0].id, 42);
    assert.equal(off.tabs[0].lent, false);

    lent = true;
    const on = await discoverer.discover();
    assert.equal(exec.calls.length, 0);
    assert.equal(on.tabs[0].lent, true, "toggling Browse ON must appear on the very next poll");
  });

  it("supports the flat relay payload shape", async () => {
    const probe = makeProbe({
      text: JSON.stringify({
        connected: true,
        browsers: [{ id: "brave", name: "Brave", connected: true, tabs: 4 }],
        tabs: [{ id: 11, url: "https://flat.test", title: "Flat" }],
      }),
    });
    const exec = makeExec();
    const discoverer = createFastBrowseDiscoverer({
      probeHttp: probe.probeHttp,
      findBinary: () => "/opt/browse",
      execAsync: exec.execAsync,
    });

    const payload = await discoverer.discover();
    assert.equal(exec.calls.length, 0);
    assert.equal(payload.extensionConnected, true);
    assert.equal(payload.browsers[0].name, "Brave");
    assert.equal(payload.tabs[0].id, 11);
  });

  it("reports a missing CLI without spawning anything", async () => {
    const probe = makeProbe({ reachable: false });
    const exec = makeExec();
    const discoverer = createFastBrowseDiscoverer({
      probeHttp: probe.probeHttp,
      findBinary: () => null,
      execAsync: exec.execAsync,
    });

    const payload = await discoverer.discover();
    assert.equal(exec.calls.length, 0);
    assert.equal(payload.installed, false);
    assert.equal(payload.executable, null);
    assert.equal(payload.version, null);
    assert.equal(payload.relayRunning, false);
    assert.equal(payload.relayEndpoint, "http://127.0.0.1:19988");
    assert.deepEqual(payload.browsers, []);
    assert.deepEqual(payload.tabs, []);
    assert.match(payload.nextStep, /Install browse CLI/);
  });

  it("invalidateSetup() forces the next discovery to re-run the CLI", async () => {
    const probe = makeProbe();
    const exec = makeExec();
    const discoverer = createFastBrowseDiscoverer({
      probeHttp: probe.probeHttp,
      findBinary: () => "/opt/browse",
      execAsync: exec.execAsync,
    });

    await discoverer.discover({ includeCliSetup: true });
    assert.equal(exec.calls.length, 1);
    discoverer.invalidateSetup();
    await discoverer.discover({ includeCliSetup: true });
    assert.equal(exec.calls.length, 2);
  });

  it("matches the /api/browse/status payload shape exactly", async () => {
    const discoverer = createFastBrowseDiscoverer({
      probeHttp: makeProbe().probeHttp,
      findBinary: () => "/opt/browse",
      execAsync: makeExec().execAsync,
    });

    const payload = await discoverer.discover();
    assert.deepEqual(Object.keys(payload).sort(), [
      "browsers",
      "configuredAgents",
      "executable",
      "extensionConnected",
      "installed",
      "nextStep",
      "relayEndpoint",
      "relayRunning",
      "tabs",
      "version",
    ]);
  });
});
