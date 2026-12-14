/**
 * SSE token-by-token streaming tests for the Direct LLM providers
 * (zero dependencies, built-in node:test, fetch fully mocked).
 *
 * Usage: node --test scripts/test-direct-llm-stream.mjs
 */

import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";

import { runDirectChat } from "../lib/direct-llm.js";

const REAL_FETCH = globalThis.fetch;
const REAL_CHROME = globalThis.chrome;

let calls = [];

function jsonResponse(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => data,
    text: async () => JSON.stringify(data),
    body: null,
  };
}

function emptyResponse(status = 204) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => ({}),
    text: async () => "",
    body: null,
  };
}

/** Build a fake SSE response whose body is delivered as the given chunks. */
function sseResponse(chunks, status = 200) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ "content-type": "text/event-stream; charset=utf-8" }),
    body: stream,
    json: async () => {
      throw new Error("SSE response has no JSON body");
    },
    text: async () => "",
  };
}

function sseFrames(...payloads) {
  return payloads.map((payload) => `data: ${JSON.stringify(payload)}\n\n`);
}

/** Install a fetch mock that records every call. */
function installFetch(handler) {
  globalThis.fetch = async (url, options = {}) => {
    const call = { url: String(url), options };
    calls.push(call);
    return handler(call, calls.length - 1);
  };
}

function stubChrome() {
  globalThis.chrome = {
    runtime: {
      id: "test-extension",
      sendMessage: async (message) => ({ ok: true, tabId: 42, tool: message.tool }),
    },
  };
}

function callsTo(urlPart) {
  return calls.filter((call) => call.url.includes(urlPart));
}

function bodyOf(call) {
  return JSON.parse(call.options.body || "{}");
}

beforeEach(() => {
  calls = [];
});

afterEach(() => {
  globalThis.fetch = REAL_FETCH;
  if (REAL_CHROME === undefined) delete globalThis.chrome;
  else globalThis.chrome = REAL_CHROME;
});

// ---------------------------------------------------------------------------
// OpenAI / OpenAI-compatible / llama.cpp
// ---------------------------------------------------------------------------

describe("OpenAI-compatible SSE streaming", () => {
  it("emits text deltas token-by-token and never re-emits the final message", async () => {
    installFetch(() =>
      sseResponse([
        'data: {"choices":[{"delta":{"reasoning_content":"thinking"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n',
        // Frame deliberately split across two network chunks.
        'data: {"choices":[{"delta":{"co',
        'ntent":"lo"}}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
        "data: [DONE]\n\n",
      ]),
    );

    const deltas = [];
    const statuses = [];
    const result = await runDirectChat({
      providerId: "openai-api",
      apiKey: "test-key",
      model: "gpt-4.1-mini",
      history: [],
      finalPrompt: "hi",
      onDelta: (text) => deltas.push(text),
      onStatus: (text) => statuses.push(text),
    });

    assert.deepEqual(deltas, ["Hel", "lo"], "text must stream incrementally and exactly once");
    assert.deepEqual(statuses, ["Thinking…"], "reasoning_content must surface one status");
    assert.deepEqual(result, {});
    assert.equal(calls.length, 1);
    assert.equal(bodyOf(calls[0]).stream, true, "stream:true must be requested");
  });

  it("accumulates streamed tool_calls by index and runs the browser tool", async () => {
    stubChrome();
    let round = 0;
    installFetch(() => {
      round += 1;
      if (round === 1) {
        return sseResponse([
          ...sseFrames({ choices: [{ delta: { content: "Checking" } }] }),
          ...sseFrames({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_abc",
                      type: "function",
                      function: { name: "get_active_page", arguments: "" },
                    },
                  ],
                },
              },
            ],
          }),
          ...sseFrames({
            choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"foo":' } }] } }],
          }),
          ...sseFrames({
            choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "1}" } }] } }],
          }),
          "data: [DONE]\n\n",
        ]);
      }
      return jsonResponse({ choices: [{ message: { role: "assistant", content: "All set." } }] });
    });

    const deltas = [];
    await runDirectChat({
      providerId: "openai-api",
      apiKey: "test-key",
      model: "gpt-4.1-mini",
      history: [],
      finalPrompt: "what page is open?",
      pageContextAllowed: true,
      onDelta: (text) => deltas.push(text),
      onStatus: () => {},
    });

    assert.equal(calls.length, 2, "one tool round then a final answer round");
    const second = bodyOf(calls[1]);
    const assistantMsg = second.messages.find((m) => m.role === "assistant");
    assert.ok(assistantMsg, "assistant tool-call message must be replayed");
    assert.equal(assistantMsg.content, "Checking");
    assert.equal(assistantMsg.tool_calls.length, 1);
    assert.equal(assistantMsg.tool_calls[0].id, "call_abc");
    assert.equal(assistantMsg.tool_calls[0].type, "function");
    assert.equal(assistantMsg.tool_calls[0].function.name, "get_active_page");
    assert.equal(assistantMsg.tool_calls[0].function.arguments, '{"foo":1}');
    const toolMsg = second.messages.find((m) => m.role === "tool");
    assert.ok(toolMsg);
    assert.equal(toolMsg.tool_call_id, "call_abc");

    assert.deepEqual(
      deltas,
      ["Checking", "\n\n", "All set."],
      "separator goes after streamed pre-tool text only, and final text emits once",
    );
  });

  it("falls back to JSON when the server ignores stream:true", async () => {
    installFetch(() =>
      jsonResponse({ choices: [{ message: { role: "assistant", content: "Plain answer" } }] }),
    );

    const deltas = [];
    await runDirectChat({
      providerId: "openai-api",
      apiKey: "test-key",
      model: "gpt-4.1-mini",
      history: [],
      finalPrompt: "hi",
      onDelta: (text) => deltas.push(text),
      onStatus: () => {},
    });

    assert.deepEqual(deltas, ["Plain answer"]);
    assert.equal(bodyOf(calls[0]).stream, true);
  });
});

// ---------------------------------------------------------------------------
// Anthropic Messages API
// ---------------------------------------------------------------------------

describe("Anthropic Messages SSE streaming", () => {
  it("streams text_delta once (no double emission) and requests stream:true", async () => {
    installFetch(() =>
      sseResponse([
        "event: message_start\n",
        'data: {"type":"message_start","message":{"id":"msg_1"}}\n\n',
        "event: content_block_start\n",
        'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi "}}\n\n',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"there"}}\n\n',
        'data: {"type":"content_block_stop","index":0}\n\n',
        'data: {"type":"message_stop"}\n\n',
      ]),
    );

    const deltas = [];
    const result = await runDirectChat({
      providerId: "anthropic-api",
      apiKey: "test-key",
      model: "claude-sonnet-4-5",
      history: [],
      finalPrompt: "hi",
      onDelta: (text) => deltas.push(text),
      onStatus: () => {},
    });

    assert.deepEqual(deltas, ["Hi ", "there"], "text must not be emitted a second time");
    assert.deepEqual(result, {});
    const body = bodyOf(calls[0]);
    assert.equal(body.stream, true);
    assert.equal(body.model, "claude-sonnet-4-5");
  });

  it("accumulates tool_use input_json_delta into parsed input before running the tool", async () => {
    stubChrome();
    let round = 0;
    installFetch(() => {
      round += 1;
      if (round === 1) {
        return sseResponse([
          'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
          'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Let me look."}}\n\n',
          'data: {"type":"content_block_stop","index":0}\n\n',
          'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"get_active_page","input":{}}}\n\n',
          'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"index\\""}}\n\n',
          'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":":3}"}}\n\n',
          'data: {"type":"content_block_stop","index":1}\n\n',
          'data: {"type":"message_stop"}\n\n',
        ]);
      }
      return sseResponse([
        'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Do"}}\n\n',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ne."}}\n\n',
        'data: {"type":"content_block_stop","index":0}\n\n',
        'data: {"type":"message_stop"}\n\n',
      ]);
    });

    const deltas = [];
    await runDirectChat({
      providerId: "anthropic-api",
      apiKey: "test-key",
      model: "claude-sonnet-4-5",
      history: [],
      finalPrompt: "click it",
      pageContextAllowed: true,
      onDelta: (text) => deltas.push(text),
      onStatus: () => {},
    });

    assert.equal(calls.length, 2);
    const replay = bodyOf(calls[1]).messages;
    const assistant = replay.find((m) => m.role === "assistant");
    assert.ok(assistant);
    const toolUse = assistant.content.find((block) => block.type === "tool_use");
    assert.deepEqual(toolUse, {
      type: "tool_use",
      id: "toolu_1",
      name: "get_active_page",
      input: { index: 3 },
    });
    assert.equal("_rawJson" in toolUse, false, "internal accumulation field must be removed");
    const userToolResult = replay[replay.length - 1];
    assert.equal(userToolResult.role, "user");
    assert.equal(userToolResult.content[0].type, "tool_result");
    assert.equal(userToolResult.content[0].tool_use_id, "toolu_1");

    assert.deepEqual(deltas, ["Let me look.", "\n\n", "Do", "ne."]);
  });

  it("falls back to JSON content blocks when the response is not an event stream", async () => {
    installFetch(() =>
      jsonResponse({
        content: [
          { type: "text", text: "JSON " },
          { type: "text", text: "reply" },
        ],
      }),
    );

    const deltas = [];
    await runDirectChat({
      providerId: "anthropic-api",
      apiKey: "test-key",
      model: "claude-sonnet-4-5",
      history: [],
      finalPrompt: "hi",
      onDelta: (text) => deltas.push(text),
      onStatus: () => {},
    });

    assert.deepEqual(deltas, ["JSON reply"]);
  });
});

// ---------------------------------------------------------------------------
// Google Gemini
// ---------------------------------------------------------------------------

describe("Gemini streamGenerateContent SSE streaming", () => {
  it("streams visible text, hides thought parts, and uses the ?alt=sse endpoint", async () => {
    installFetch(() =>
      sseResponse([
        ...sseFrames({ candidates: [{ content: { parts: [{ thought: true, text: "planning..." }] } }] }),
        ...sseFrames({ candidates: [{ content: { parts: [{ text: "The " }] } }] }),
        ...sseFrames({
          candidates: [{ content: { parts: [{ text: "title", thoughtSignature: "sig-abc" }] } }],
        }),
      ]),
    );

    const deltas = [];
    const statuses = [];
    const result = await runDirectChat({
      providerId: "gemini-api",
      apiKey: "test-key",
      model: "gemini-2.5-flash",
      history: [],
      finalPrompt: "hi",
      onDelta: (text) => deltas.push(text),
      onStatus: (text) => statuses.push(text),
    });

    assert.match(
      calls[0].url,
      /:streamGenerateContent\?alt=sse$/,
      "Gemini must use the SSE streaming endpoint",
    );
    assert.deepEqual(deltas, ["The ", "title"], "thought text must never be emitted");
    assert.deepEqual(statuses, ["Thinking…"]);
    assert.deepEqual(result, {});
  });

  it("collects functionCall parts, replays them intact, and does not re-emit streamed text", async () => {
    stubChrome();
    let round = 0;
    installFetch(() => {
      round += 1;
      if (round === 1) {
        return sseResponse([
          ...sseFrames({ candidates: [{ content: { parts: [{ text: "Looking" }] } }] }),
          ...sseFrames({
            candidates: [
              {
                content: {
                  parts: [{ functionCall: { name: "get_active_page", args: {} }, thoughtSignature: "sig" }],
                },
              },
            ],
          }),
        ]);
      }
      return sseResponse([...sseFrames({ candidates: [{ content: { parts: [{ text: "Done." }] } }] })]);
    });

    const deltas = [];
    await runDirectChat({
      providerId: "gemini-api",
      apiKey: "test-key",
      model: "gemini-2.5-flash",
      history: [],
      finalPrompt: "what page?",
      pageContextAllowed: true,
      onDelta: (text) => deltas.push(text),
      onStatus: () => {},
    });

    assert.equal(calls.length, 2);
    const contents = bodyOf(calls[1]).contents;
    const modelTurn = contents.find((entry) => entry.role === "model");
    assert.ok(modelTurn);
    assert.equal(modelTurn.parts.length, 2);
    assert.deepEqual(modelTurn.parts[0], { text: "Looking" });
    assert.deepEqual(modelTurn.parts[1], {
      functionCall: { name: "get_active_page", args: {} },
      thoughtSignature: "sig",
    });
    const responseTurn = contents[contents.length - 1];
    assert.equal(responseTurn.parts[0].functionResponse.name, "get_active_page");

    assert.deepEqual(deltas, ["Looking", "\n\n", "Done."]);
  });
});

// ---------------------------------------------------------------------------
// OpenCode Serve
// ---------------------------------------------------------------------------

const OPENCODE_ROOT = "http://127.0.0.1:4096";

describe("OpenCode Serve SSE streaming", () => {
  it("streams part deltas and deduplicates message.part.updated snapshots", async () => {
    let eventRound = 0;
    installFetch((call) => {
      if (call.url === `${OPENCODE_ROOT}/session` && call.options.method === "POST") {
        return jsonResponse({ id: "ses_new" });
      }
      if (call.url === `${OPENCODE_ROOT}/event`) {
        eventRound += 1;
        assert.equal(eventRound, 1, "a single /event subscription is expected");
        return sseResponse([
          ...sseFrames({
            type: "message.part.delta",
            properties: { sessionID: "ses_new", partID: "prt_1", field: "text", delta: "Hel" },
          }),
          ...sseFrames({
            type: "message.part.updated",
            properties: { sessionID: "ses_new", part: { id: "prt_1", type: "text", text: "Hel" } },
          }),
          ...sseFrames({
            type: "message.part.delta",
            properties: { sessionID: "ses_new", partID: "prt_1", field: "text", delta: "lo" },
          }),
          ...sseFrames({
            type: "message.part.updated",
            properties: { sessionID: "ses_new", part: { id: "prt_1", type: "text", text: "Hello" } },
          }),
          ...sseFrames({
            type: "message.part.updated",
            properties: {
              sessionID: "ses_new",
              part: { id: "prt_2", type: "tool", tool: "get_active_page" },
            },
          }),
          ...sseFrames({ type: "session.idle", properties: { sessionID: "ses_new" } }),
        ]);
      }
      if (call.url === `${OPENCODE_ROOT}/session/ses_new/prompt_async`) {
        return emptyResponse(200);
      }
      throw new Error(`unexpected fetch: ${call.options.method || "GET"} ${call.url}`);
    });

    const deltas = [];
    const statuses = [];
    const result = await runDirectChat({
      providerId: "opencode-serve",
      baseUrl: OPENCODE_ROOT,
      model: "anthropic/claude-sonnet-4-5",
      profile: "build",
      finalPrompt: "hello",
      onDelta: (text) => deltas.push(text),
      onStatus: (text) => statuses.push(text),
    });

    assert.deepEqual(deltas, ["Hel", "lo"], "updated snapshots must not duplicate streamed text");
    assert.deepEqual(statuses, ["Using tool: get_active_page"]);
    assert.deepEqual(result, { sessionId: "ses_new" });

    const eventCall = calls.find((call) => call.url === `${OPENCODE_ROOT}/event`);
    assert.equal(eventCall.options.headers.Accept, "text/event-stream");

    const promptCall = calls.find((call) => call.url.endsWith("/prompt_async"));
    assert.ok(promptCall, "prompt_async must drive the turn");
    const promptBody = bodyOf(promptCall);
    assert.deepEqual(promptBody.parts, [{ type: "text", text: "hello" }]);
    assert.equal(promptBody.agent, "build");
    assert.deepEqual(promptBody.model, {
      providerID: "anthropic",
      modelID: "claude-sonnet-4-5",
    });
    assert.equal(callsTo("/message").length, 0, "no blocking /message call when streaming works");
  });

  it("reuses a provided sessionId instead of creating a new session", async () => {
    installFetch((call) => {
      if (call.url === `${OPENCODE_ROOT}/event`) {
        return sseResponse([
          ...sseFrames({
            type: "message.part.delta",
            properties: { sessionID: "ses_existing", partID: "prt_1", field: "text", delta: "Hi" },
          }),
          ...sseFrames({
            type: "session.status",
            properties: { sessionID: "ses_existing", status: { type: "idle" } },
          }),
        ]);
      }
      if (call.url === `${OPENCODE_ROOT}/session/ses_existing/prompt_async`) {
        return emptyResponse(200);
      }
      throw new Error(`unexpected fetch: ${call.url}`);
    });

    const deltas = [];
    const result = await runDirectChat({
      providerId: "opencode-serve",
      baseUrl: OPENCODE_ROOT,
      finalPrompt: "again",
      sessionId: "ses_existing",
      onDelta: (text) => deltas.push(text),
      onStatus: () => {},
    });

    assert.deepEqual(deltas, ["Hi"]);
    assert.deepEqual(result, { sessionId: "ses_existing" });
    assert.equal(
      calls.filter((call) => call.url === `${OPENCODE_ROOT}/session`).length,
      0,
      "no POST /session when a sessionId is provided",
    );
  });

  it("recreates a stale session and falls back to the blocking /message endpoint", async () => {
    let eventRound = 0;
    installFetch((call) => {
      if (call.url === `${OPENCODE_ROOT}/session` && call.options.method === "POST") {
        return jsonResponse({ id: "ses_fresh" });
      }
      if (call.url === `${OPENCODE_ROOT}/event`) {
        eventRound += 1;
        // First attempt: the event bus exists, but prompt_async 404s on the stale session.
        // Second attempt: the server has no event bus at all -> plain /message fallback.
        if (eventRound === 1) return sseResponse([]);
        return jsonResponse({ error: "no event bus" }, 405);
      }
      if (call.url.endsWith("/prompt_async")) {
        return jsonResponse({ error: "session not found" }, 404);
      }
      if (call.url === `${OPENCODE_ROOT}/session/ses_fresh/message`) {
        return jsonResponse({
          parts: [
            { type: "text", text: "Fallback " },
            { type: "tool", tool: "get_active_page" },
            { type: "text", text: "reply" },
          ],
        });
      }
      throw new Error(`unexpected fetch: ${call.options.method || "GET"} ${call.url}`);
    });

    const deltas = [];
    const result = await runDirectChat({
      providerId: "opencode-serve",
      baseUrl: OPENCODE_ROOT,
      finalPrompt: "hello",
      sessionId: "ses_old",
      onDelta: (text) => deltas.push(text),
      onStatus: () => {},
    });

    const created = calls.filter(
      (call) => call.url === `${OPENCODE_ROOT}/session` && call.options.method === "POST",
    );
    assert.equal(created.length, 1, "a fresh session replaces the stale one");
    assert.deepEqual(deltas, ["Fallback reply"]);
    assert.deepEqual(result, { sessionId: "ses_fresh" });
  });
});
