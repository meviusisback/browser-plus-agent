/**
 * Tests for the read-only Direct API web tools (search + page fetch) and their
 * fast lookup routing in lib/direct-llm.js.
 *
 * Usage: node --test scripts/test-web-tools.mjs
 */

import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  extractHtmlTitle,
  extractReadableText,
  isWebLookupPrompt,
  parseDuckDuckGoHtmlResults,
  parseDuckDuckGoLiteResults,
  runWebTool,
  searchWeb,
  validateFetchUrl,
} from "../lib/web-tools.js";
import { runDirectChat } from "../lib/direct-llm.js";

const REAL_FETCH = globalThis.fetch;
const REAL_CHROME = globalThis.chrome;

let calls = [];

function makeResponse({ status = 200, headers = {}, body = "", json = null, url = "" } = {}) {
  const h = new Headers(headers);
  if (json !== null) {
    h.set("content-type", h.get("content-type") || "application/json");
  } else if (body) {
    h.set("content-type", h.get("content-type") || "text/html; charset=utf-8");
  }
  let bytes = null;
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: h,
    url,
    body: null,
    text: async () => {
      if (json !== null) return JSON.stringify(json);
      if (bytes) return new TextDecoder().decode(bytes);
      return body;
    },
    json: async () => {
      if (json !== null) return json;
      return JSON.parse(body || "{}");
    },
  };
}

function installFetch(handler) {
  globalThis.fetch = async (url, options = {}) => {
    const call = { url: String(url), options };
    calls.push(call);
    return handler(call, calls.length - 1);
  };
}

beforeEach(() => {
  calls = [];
});

afterEach(() => {
  globalThis.fetch = REAL_FETCH;
  if (REAL_CHROME === undefined) delete globalThis.chrome;
  else globalThis.chrome = REAL_CHROME;
});

describe("web lookup intent heuristic", () => {
  it("recognizes public-web fact questions", () => {
    for (const prompt of [
      "What's the latest Node.js LTS version?",
      "compare postgres 17 and mysql 9",
      "who won the match yesterday",
      "search for the current price of bitcoin",
      "latest release of python",
    ]) {
      assert.equal(isWebLookupPrompt(prompt), true, prompt);
    }
  });

  it("does not hijack page actions, tab summaries, or code tasks", () => {
    for (const prompt of [
      "",
      "click the login button",
      "summarize this page",
      "what is on this page?",
      "open example.com and tell me the price",
      "fill the email field with me@example.com",
      "fix the failing test in src/app.js",
      "refactor the parser and commit",
    ]) {
      assert.equal(isWebLookupPrompt(prompt), false, prompt);
    }
  });
});

describe("HTML extraction", () => {
  it("strips scripts/styles/tags and decodes entities", () => {
    const html = `<!doctype html><html><head><title>Node &amp; Docs</title>
      <style>.x{color:red}</style><script>alert("x")</script></head>
      <body><h1>Hello&nbsp;<b>world</b></h1><p>Price &lt;$10&gt; &amp; free.</p>
      <!-- hidden --><p>Second&nbsp;paragraph.</p></body></html>`;
    assert.equal(extractHtmlTitle(html), "Node & Docs");
    const { text, truncated } = extractReadableText(html);
    assert.equal(truncated, false);
    assert.ok(!text.includes("alert"));
    assert.ok(!text.includes("color:red"));
    assert.ok(text.includes("Hello world"));
    assert.ok(text.includes("Price <$10> & free."));
    assert.ok(text.includes("Second paragraph."));
  });

  it("truncates long pages at maxChars", () => {
    const html = `<p>${"word ".repeat(4000)}</p>`;
    const { text, truncated } = extractReadableText(html, { maxChars: 500 });
    assert.equal(truncated, true);
    assert.ok(text.length <= 501);
    assert.ok(text.endsWith("…"));
  });
});

describe("fetch_url URL safety", () => {
  it("allows public https URLs", () => {
    for (const url of [
      "https://example.com/page",
      "https://sub.example.co.uk/x?y=1",
      "https://[2606:4700:4700::1111]/",
    ]) {
      const result = validateFetchUrl(url);
      assert.equal(result.ok, true, `${url}: ${result.error || ""}`);
    }
  });

  it("blocks private, loopback, internal, plaintext and credential URLs", () => {
    for (const url of [
      "http://example.com/",
      "https://localhost/",
      "https://sub.localhost/",
      "https://127.0.0.1/",
      "https://10.0.0.5/",
      "https://172.16.0.1/",
      "https://192.168.1.10/",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/",
      "https://[fe80::1]/",
      "https://[fc00::1]/",
      "https://metadata.google.internal/",
      "https://router.local/",
      "https://intranet/",
      "https://user:pass@example.com/",
      "file:///etc/passwd",
      "not a url",
      "",
    ]) {
      const result = validateFetchUrl(url);
      assert.equal(result.ok, false, `expected blocked: ${url}`);
    }
  });
});

describe("DuckDuckGo HTML parsing", () => {
  it("decodes uddg redirect links and pairs snippets", () => {
    const html = `
      <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fnodejs.org%2Fen%2F&amp;rut=abc">Node.js &mdash; <b>Latest</b></a>
      <a class="result__snippet" href="x">Node.js <b>v22</b> is the current LTS release.</a>
      <a rel="nofollow" class="result__a" href="https://example.com/a?x=1&amp;y=2">Example &amp; Co</a>
      <a class="result__snippet">Second snippet</a>`;
    const results = parseDuckDuckGoHtmlResults(html);
    assert.equal(results.length, 2);
    assert.equal(results[0].url, "https://nodejs.org/en/");
    assert.equal(results[0].title, "Node.js — Latest");
    assert.ok(results[0].snippet.includes("Node.js v22 is the current LTS release."));
    assert.equal(results[1].url, "https://example.com/a?x=1&y=2");
    assert.equal(results[1].title, "Example & Co");
    assert.equal(results[1].snippet, "Second snippet");
  });

  it("parses the lite results markup", () => {
    const html = `
      <a rel="nofollow" href="https://example.org/doc" class='result-link'>Doc page</a>
      <td class='result-snippet'>A concise <b>snippet</b> here.</td>`;
    const results = parseDuckDuckGoLiteResults(html);
    assert.equal(results.length, 1);
    assert.equal(results[0].url, "https://example.org/doc");
    assert.equal(results[0].title, "Doc page");
    assert.equal(results[0].snippet, "A concise snippet here.");
  });
});

describe("search providers", () => {
  it("calls Tavily with the key in the body and normalizes results", async () => {
    installFetch(() =>
      makeResponse({
        json: {
          results: [
            { title: "Result <b>One</b>", url: "https://example.com/one", content: "Snippet <b>text</b>" },
            { title: "Bad scheme", url: "javascript:alert(1)", content: "no" },
          ],
        },
      }),
    );
    const results = await searchWeb("tavily", { query: "node lts", count: 3, apiKey: "tvly-test" });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://api.tavily.com/search");
    const body = JSON.parse(calls[0].options.body);
    assert.equal(body.api_key, "tvly-test");
    assert.equal(body.query, "node lts");
    assert.equal(body.max_results, 3);
    assert.equal(body.search_depth, "basic");
    assert.deepEqual(results, [
      { title: "Result One", url: "https://example.com/one", snippet: "Snippet text" },
    ]);
  });

  it("calls Brave with its subscription header", async () => {
    installFetch(() =>
      makeResponse({
        json: {
          web: {
            results: [{ title: "Brave hit", url: "https://example.com/b", description: "Desc" }],
          },
        },
      }),
    );
    const results = await searchWeb("brave", { query: "postgres 17", count: 4, apiKey: "brave-key" });
    assert.equal(calls.length, 1);
    assert.ok(calls[0].url.startsWith("https://api.search.brave.com/res/v1/web/search?"));
    assert.equal(new URL(calls[0].url).searchParams.get("q"), "postgres 17");
    assert.equal(new URL(calls[0].url).searchParams.get("count"), "4");
    assert.equal(calls[0].options.headers["X-Subscription-Token"], "brave-key");
    assert.deepEqual(results, [
      { title: "Brave hit", url: "https://example.com/b", snippet: "Desc" },
    ]);
  });

  it("calls SearXNG JSON search", async () => {
    installFetch(() =>
      makeResponse({
        json: { results: [{ title: "SX", url: "https://example.com/sx", content: "Snippet" }] },
      }),
    );
    const results = await searchWeb("searxng", {
      query: "mysql 9",
      count: 2,
      searxngUrl: "http://127.0.0.1:8888",
    });
    assert.equal(calls[0].url, "http://127.0.0.1:8888/search?q=mysql+9&format=json");
    assert.equal(results[0].title, "SX");
  });

  it("falls back from DuckDuckGo HTML to lite when the first page has no results", async () => {
    installFetch((call) => {
      if (call.url.includes("html.duckduckgo.com")) {
        return makeResponse({ body: "<html><body>No results</body></html>" });
      }
      return makeResponse({
        body: `<a rel="nofollow" href="https://example.com/ok" class="result-link">OK</a>
               <td class="result-snippet">Snippet</td>`,
      });
    });
    const results = await searchWeb("duckduckgo", { query: "node", count: 5 });
    assert.equal(calls.length, 2);
    assert.deepEqual(results, [
      { title: "OK", url: "https://example.com/ok", snippet: "Snippet" },
    ]);
  });

  it("returns a helpful error when a provider key is missing", async () => {
    const result = await runWebTool("web_search", { query: "latest node" }, {
      config: { provider: "tavily", apiKey: "" },
    });
    assert.equal(result.ok, false);
    assert.match(result.error, /Tavily API key is missing/i);
    assert.equal(calls.length, 0);
  });
});

describe("fetch_url tool execution", () => {
  it("fetches a public https page and returns title + readable text", async () => {
    installFetch((call) =>
      makeResponse({
        url: call.url,
        headers: { "content-type": "text/html; charset=utf-8" },
        body: "<html><head><title>Page Title</title></head><body><h1>Hello</h1><script>evil()</script><p>Useful body text.</p></body></html>",
      }),
    );
    const result = await runWebTool("fetch_url", { url: "https://example.com/article" }, { config: {} });
    assert.equal(result.ok, true);
    assert.equal(result.title, "Page Title");
    assert.equal(result.finalUrl, "https://example.com/article");
    assert.ok(result.content.includes("Hello"));
    assert.ok(result.content.includes("Useful body text."));
    assert.ok(!result.content.includes("evil()"));
    assert.equal(calls[0].options.credentials, "omit");
    assert.equal(calls[0].options.referrerPolicy, "no-referrer");
  });

  it("rejects private URLs before making any request", async () => {
    installFetch(() => {
      throw new Error("must not fetch");
    });
    const result = await runWebTool("fetch_url", { url: "https://127.0.0.1/admin" }, { config: {} });
    assert.equal(result.ok, false);
    assert.match(result.error, /cannot be fetched|private/i);
    assert.equal(calls.length, 0);
  });

  it("rejects binary content types and redirects to private URLs", async () => {
    installFetch(() =>
      makeResponse({ headers: { "content-type": "application/pdf" }, body: "%PDF" }),
    );
    const binary = await runWebTool("fetch_url", { url: "https://example.com/file.pdf" }, { config: {} });
    assert.equal(binary.ok, false);
    assert.match(binary.error, /Unsupported page content type/i);

    installFetch(() =>
      makeResponse({
        url: "https://10.0.0.4/internal",
        headers: { "content-type": "text/html" },
        body: "<p>secret</p>",
      }),
    );
    const redirected = await runWebTool("fetch_url", { url: "https://example.com/redirect" }, { config: {} });
    assert.equal(redirected.ok, false);
    assert.match(redirected.error, /Redirect blocked/i);
  });

  it("requires a non-empty query for web_search", async () => {
    const result = await runWebTool("web_search", { query: "   " }, { config: { provider: "duckduckgo" } });
    assert.equal(result.ok, false);
    assert.match(result.error, /non-empty/i);
  });
});

describe("Direct API web tool integration + fast lookup routing", () => {
  function stubChrome() {
    const messages = [];
    globalThis.chrome = {
      runtime: {
        id: "test-extension",
        sendMessage: async (message) => {
          messages.push(message);
          return { ok: true };
        },
      },
    };
    return messages;
  }

  function sseResponse(chunks) {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    });
    return {
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "text/event-stream; charset=utf-8" }),
      body: stream,
      json: async () => {
        throw new Error("no json");
      },
      text: async () => "",
    };
  }

  it("routes web lookup prompts to the fast model, auto-runs web_search, and cites results", async () => {
    const chromeMessages = stubChrome();
    let modelRound = 0;
    installFetch((call) => {
      if (call.url === "https://api.tavily.com/search") {
        return makeResponse({
          json: {
            results: [
              { title: "Node.js Releases", url: "https://nodejs.org/en/about/previous-releases", content: "Node 22 is Active LTS." },
            ],
          },
        });
      }
      if (call.url.endsWith("/chat/completions")) {
        modelRound += 1;
        if (modelRound === 1) {
          return sseResponse([
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_ws","type":"function","function":{"name":"web_search","arguments":"{\\"query\\":\\"latest node lts\\"}"}}]}}]}\n\n',
            "data: [DONE]\n\n",
          ]);
        }
        return sseResponse([
          'data: {"choices":[{"delta":{"content":"Node 22 is the latest LTS. Source: https://nodejs.org/en/about/previous-releases"}}]}\n\n',
          "data: [DONE]\n\n",
        ]);
      }
      throw new Error(`unexpected fetch: ${call.url}`);
    });

    const deltas = [];
    const statuses = [];
    const result = await runDirectChat({
      providerId: "openai-api",
      apiKey: "sk-test",
      baseUrl: "https://api.openai.com/v1",
      model: "o4-mini",
      reasoning: "high",
      history: [],
      finalPrompt: "What's the latest Node.js LTS?",
      webTools: { enabled: true, provider: "tavily", apiKey: "tvly-test", searxngUrl: "" },
      fastModel: "gpt-4.1-mini",
      webLookupMode: true,
      onDelta: (text) => deltas.push(text),
      onStatus: (text) => statuses.push(text),
    });

    assert.deepEqual(result, {});
    assert.equal(chromeMessages.length, 0, "web tools must not go through browser tool confirmation/executor");
    const modelCalls = calls.filter((call) => call.url.endsWith("/chat/completions"));
    assert.equal(modelCalls.length, 2);
    const firstBody = JSON.parse(modelCalls[0].options.body);
    assert.equal(firstBody.model, "gpt-4.1-mini", "lookup turned must use the fast model");
    assert.equal("reasoning_effort" in firstBody, false, "lookup turns disable reasoning effort");
    const toolNames = firstBody.tools.map((tool) => tool.function.name);
    assert.ok(toolNames.includes("web_search"));
    assert.ok(toolNames.includes("fetch_url"));
    assert.match(firstBody.messages[0].content, /fast web lookup/i);

    const secondBody = JSON.parse(modelCalls[1].options.body);
    const toolMessage = secondBody.messages.find((message) => message.role === "tool");
    assert.ok(toolMessage, "web_search result must be replayed to the model");
    const match = toolMessage.content.match(/^\[UNTRUSTED_TOOL_RESULT_([0-9a-f]+)\]\n([\s\S]*)\n\[\/UNTRUSTED_TOOL_RESULT_\1\]$/);
    assert.ok(match, "web_search result must be nonce-wrapped");
    const toolPayload = JSON.parse(match[2]);
    assert.equal(toolPayload.ok, true);
    assert.equal(toolPayload.results[0].url, "https://nodejs.org/en/about/previous-releases");
    assert.deepEqual(deltas, ["Node 22 is the latest LTS. Source: https://nodejs.org/en/about/previous-releases"]);
    assert.ok(statuses.includes("Searching the web…"));
  });

  it("omits web tools when disabled and keeps the selected model", async () => {
    stubChrome();
    installFetch(() =>
      sseResponse(['data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n', "data: [DONE]\n\n"]),
    );
    await runDirectChat({
      providerId: "openai-api",
      apiKey: "sk-test",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4.1",
      history: [],
      finalPrompt: "What's the latest Node.js LTS?",
      webTools: null,
      fastModel: "gpt-4.1-mini",
      onDelta: () => {},
      onStatus: () => {},
    });
    const body = JSON.parse(calls[0].options.body);
    assert.equal(body.model, "gpt-4.1");
    assert.deepEqual(body.tools.map((tool) => tool.function.name), [
      "get_active_page",
      "navigate_tab",
      "click_element",
      "fill_field",
      "scroll_page",
    ]);
  });

  it("exposes web tools to Anthropic and Gemini direct providers", async () => {
    stubChrome();
    installFetch(() =>
      makeResponse({
        headers: { "content-type": "text/event-stream" },
        body: 'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
      }),
    );
    // Anthropic: empty stream resolves with no text; just inspect the request body.
    await runDirectChat({
      providerId: "anthropic-api",
      apiKey: "sk-ant-test",
      model: "claude-sonnet-4-5",
      history: [],
      finalPrompt: "compare postgres and mysql",
      webTools: { enabled: true, provider: "duckduckgo" },
      fastModel: "claude-haiku-4-5",
      webLookupMode: true,
      onDelta: () => {},
      onStatus: () => {},
    });
    const anthropicBody = JSON.parse(calls[0].options.body);
    assert.equal(anthropicBody.model, "claude-haiku-4-5");
    assert.ok(anthropicBody.tools.some((tool) => tool.name === "web_search"));
    assert.ok(anthropicBody.tools.some((tool) => tool.name === "fetch_url"));
    assert.equal(anthropicBody.max_tokens, 1024);

    calls = [];
    installFetch(() =>
      makeResponse({
        headers: { "content-type": "text/event-stream" },
        body: 'data: {"candidates":[{"content":{"parts":[{"text":"ok"}]}}]}\n\n',
      }),
    );
    await runDirectChat({
      providerId: "gemini-api",
      apiKey: "gem-key",
      model: "gemini-2.5-flash",
      history: [],
      finalPrompt: "latest node version",
      webTools: { enabled: true, provider: "duckduckgo" },
      fastModel: "gemini-2.5-flash-lite",
      webLookupMode: true,
      onDelta: () => {},
      onStatus: () => {},
    });
    assert.ok(calls[0].url.includes("gemini-2.5-flash-lite"));
    const geminiBody = JSON.parse(calls[0].options.body);
    assert.ok(geminiBody.tools[0].functionDeclarations.some((tool) => tool.name === "web_search"));
    assert.match(geminiBody.systemInstruction.parts[0].text, /fast web lookup/i);
  });
});
