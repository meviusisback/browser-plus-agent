/**
 * CLI stream parsers (zero dependencies).
 *
 * Every supported CLI emits newline-delimited JSON (NDJSON) on stdout, but each
 * one uses a different vocabulary. `createCliStreamParser()` hides that behind a
 * single line-oriented interface:
 *
 *   const parser = createCliStreamParser("claude-stream-json", { onDelta, onStatus, onSessionId, onErrorText });
 *   for (const line of stdout.split("\n")) parser.pushLine(line);
 *   parser.getState();
 *
 * The parsers are deliberately forgiving: malformed lines, unknown events and
 * startup noise never throw, they are counted and ignored.
 */

/** All modes understood by {@link createCliStreamParser}. */
export const CLI_STREAM_MODES = Object.freeze([
  "claude-stream-json",
  "opencode-json",
  "hermes-stream-json",
  "codex-jsonl",
  "pi-json",
  "agy-stream-json",
]);

/** Startup noise some CLIs print on stdout even in JSON modes. */
const NOISE_LINE_RE =
  /^(?:bitwarden secrets manager:|\s*bws:|\s*\[(?:info|warn|debug)\]|\s*warning:|\s*loading\b)/i;

const HERMES_DELTA_TYPES = new Set(["delta", "text_delta", "content_delta", "token", "text"]);
const HERMES_TOOL_TYPES = new Set(["tool_call", "tool_use", "tool_start"]);
const HERMES_THINKING_TYPES = new Set(["thinking", "reasoning"]);
const HERMES_FINAL_TYPES = new Set(["result", "final", "assistant", "message", "done"]);

const AGY_DELTA_TYPES = new Set(["delta", "text_delta", "content_delta", "token"]);

/**
 * Pull human-readable text out of the many shapes CLIs use for a chunk:
 * `"hi"`, `{ text: "hi" }`, `{ content: [{ type: "text", text: "hi" }] }`, ...
 *
 * @param {unknown} value
 * @returns {string}
 */
function extractText(value) {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map(extractText).join("");
  if (typeof value === "object") {
    for (const key of ["text", "content", "delta", "message", "value", "result", "response"]) {
      const candidate = value[key];
      if (typeof candidate === "string") return candidate;
    }
    if (Array.isArray(value.content)) return value.content.map(extractText).join("");
  }
  return "";
}

/**
 * @param {unknown} value
 * @param {string} [fallback]
 * @returns {string}
 */
function extractErrorText(value, fallback = "") {
  const text = extractText(value);
  return text || fallback;
}

/**
 * @param {unknown[]} content
 * @param {(block: any) => void} visit
 */
function forEachBlock(content, visit) {
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (block && typeof block === "object") visit(block);
  }
}

/**
 * Create a stateful, line-oriented parser for one CLI's stream format.
 *
 * @param {string} mode one of {@link CLI_STREAM_MODES}
 * @param {{
 *   onDelta?: (text: string) => void,
 *   onStatus?: (text: string) => void,
 *   onSessionId?: (sessionId: string) => void,
 *   onErrorText?: (text: string) => void,
 * }} [handlers]
 * @returns {{ pushLine: (line: string) => void, getState: () => Record<string, any> }}
 */
export function createCliStreamParser(mode, handlers = {}) {
  if (!CLI_STREAM_MODES.includes(mode)) {
    throw new Error(`Unknown CLI stream parser mode: ${mode}`);
  }

  const onDelta = typeof handlers.onDelta === "function" ? handlers.onDelta : () => {};
  const onStatus = typeof handlers.onStatus === "function" ? handlers.onStatus : () => {};
  const onSessionId = typeof handlers.onSessionId === "function" ? handlers.onSessionId : () => {};
  const onErrorText = typeof handlers.onErrorText === "function" ? handlers.onErrorText : () => {};

  const state = {
    mode,
    sessionId: "",
    lines: 0,
    events: 0,
    ignoredLines: 0,
    deltas: 0,
    statuses: 0,
    errors: 0,
    /** True once any assistant text has been handed to `onDelta`. */
    emittedAnyText: false,
    /** True when `--include-partial-messages` already streamed this turn's text. */
    emittedPartialForTurn: false,
    /** True when incremental chunks were seen (Hermes/Pi/Agy final-fallback guard). */
    emittedPartial: false,
    /** OpenCode: did the previous chunk end with whitespace? */
    lastEmittedEndedWithSpace: false,
    sawThinking: false,
    /** Tool ids (and names) already announced as a status line. */
    toolIds: new Set(),
    toolNames: new Set(),
    /** Codex: bytes of `agent_message` text already emitted, per item id. */
    itemTextLength: new Map(),
    /** Codex: tool items already announced as a status line. */
    itemStatusIds: new Set(),
  };

  // --- small emit helpers -------------------------------------------------

  /** @param {string} text */
  function delta(text) {
    if (typeof text !== "string" || !text) return;
    state.emittedAnyText = true;
    state.deltas += 1;
    onDelta(text);
  }

  /** @param {string} text */
  function status(text) {
    if (typeof text !== "string" || !text) return;
    state.statuses += 1;
    onStatus(text);
  }

  /** @param {string} text */
  function errorText(text) {
    if (typeof text !== "string" || !text) return;
    state.errors += 1;
    onErrorText(text);
  }

  /** @param {string} sessionId */
  function session(sessionId) {
    if (typeof sessionId !== "string" || !sessionId) return;
    state.sessionId = sessionId;
    onSessionId(sessionId);
  }

  /**
   * Announce a tool once per id (and once per name), so an incremental
   * `content_block_start` event and the later `assistant` echo of the same call
   * only produce a single status line.
   *
   * @param {string} name
   * @param {string} [id]
   */
  function toolStatus(name, id) {
    const toolName = String(name || "").trim();
    if (!toolName) return;
    const ids = [id, toolName ? `name:${toolName}` : ""].filter(Boolean);
    if (ids.some((key) => state.toolIds.has(key))) return;
    for (const key of ids) state.toolIds.add(key);
    state.toolNames.add(toolName);
    status(`Using tool: ${toolName}`);
  }

  // --- claude -------------------------------------------------------------

  /** @param {any} ev */
  function handleClaude(ev) {
    if (ev.session_id) session(ev.session_id);

    if (ev.type === "stream_event" && ev.event && typeof ev.event === "object") {
      const inner = ev.event;
      if (inner.type === "message_start") {
        // Multi-step tool turns start a new message: allow its text to stream.
        state.emittedPartialForTurn = false;
      } else if (inner.type === "content_block_start") {
        const block = inner.content_block;
        if (block?.type === "tool_use" && block.name) {
          toolStatus(block.name, block.id);
        }
      } else if (inner.type === "content_block_delta") {
        const d = inner.delta;
        if (d?.type === "text_delta" && typeof d.text === "string" && d.text) {
          state.emittedPartialForTurn = true;
          delta(d.text);
        }
      }
      return;
    }

    if (ev.type === "assistant") {
      forEachBlock(ev.message?.content, (block) => {
        if (block.type === "text" && typeof block.text === "string" && block.text) {
          // While `--include-partial-messages` is on, the same text already
          // arrived as `content_block_delta` chunks: never duplicate it.
          if (!state.emittedPartialForTurn) delta(block.text);
          else state.emittedAnyText = true;
        } else if (block.type === "tool_use" && block.name) {
          toolStatus(block.name, block.id);
        }
      });
      return;
    }

    if (ev.type === "result") {
      if (ev.is_error) {
        if (ev.result) errorText(String(ev.result));
      } else if (ev.result && !state.emittedAnyText) {
        delta(String(ev.result));
      }
    }
  }

  // --- opencode -----------------------------------------------------------

  /** @param {any} ev */
  function handleOpencode(ev) {
    const sid = ev.sessionID || ev.part?.sessionID;
    if (typeof sid === "string" && sid.startsWith("ses")) session(sid);

    if (ev.type === "text" && ev.part?.text) {
      const chunkText = String(ev.part.text);
      const needsBreak =
        state.emittedAnyText && !state.lastEmittedEndedWithSpace && !/^\s/.test(chunkText);
      state.lastEmittedEndedWithSpace = /\s$/.test(chunkText);
      delta(needsBreak ? `\n\n${chunkText}` : chunkText);
      return;
    }

    if (ev.type === "tool_use") {
      const toolName = ev.part?.tool || ev.part?.state?.title || ev.part?.name;
      if (toolName) toolStatus(String(toolName), ev.part?.id || ev.part?.callID);
      return;
    }

    if (ev.type === "error") {
      const msg = ev.error?.data?.message || ev.error?.message || ev.message;
      if (msg) errorText(String(msg));
    }
  }

  // --- hermes -------------------------------------------------------------

  /** @param {any} ev */
  function handleHermes(ev) {
    const sid = ev.session_id || ev.sessionId;
    if (typeof sid === "string" && sid) session(sid);

    const type = typeof ev.type === "string" ? ev.type : "";

    if (HERMES_DELTA_TYPES.has(type)) {
      const text = extractText(ev.delta ?? ev.text ?? ev.content ?? ev.token);
      if (text) {
        state.emittedPartial = true;
        delta(text);
      }
      return;
    }

    if (HERMES_TOOL_TYPES.has(type)) {
      const name = ev.name || ev.tool || ev.tool_name || ev.tool?.name;
      if (name) toolStatus(String(name), ev.id || ev.tool_id || ev.call_id);
      else if (ev.tool?.name) toolStatus(String(ev.tool.name), ev.id);
      return;
    }

    if (HERMES_THINKING_TYPES.has(type)) {
      state.sawThinking = true;
      if (!state.emittedAnyText) status("Thinking…");
      return;
    }

    if (type === "error") {
      errorText(extractErrorText(ev.message ?? ev.error, "Hermes error"));
      return;
    }

    if (HERMES_FINAL_TYPES.has(type)) {
      if (!state.emittedPartial) {
        const text = extractText(ev.text ?? ev.content ?? ev.result ?? ev.response);
        if (text) delta(text);
      }
      return;
    }

    // Unknown but syntactically valid event: nothing to do.
  }

  // --- codex --------------------------------------------------------------

  /** @param {any} item */
  function codexItemLabel(item) {
    switch (item?.type) {
      case "command_execution":
        return item.command || item.name || item.type;
      case "mcp_tool_call":
        return item.tool || item.tool_name || item.name || item.server || item.type;
      case "web_search":
        return item.query ? `web_search (${item.query})` : "web_search";
      default:
        return item?.name || item?.tool || item?.type || "";
    }
  }

  /** @param {any} item */
  function codexItemStatus(item) {
    const label = codexItemLabel(item);
    if (!label) return;
    const key = item?.id || `label:${label}`;
    if (state.itemStatusIds.has(key)) return;
    state.itemStatusIds.add(key);
    status(`Using tool: ${label}`);
  }

  const CODEX_TOOL_TYPES = new Set(["command_execution", "mcp_tool_call", "web_search"]);

  /** @param {any} ev */
  function handleCodex(ev) {
    if (ev.type === "thread.started") {
      if (ev.thread_id) session(String(ev.thread_id));
      return;
    }

    if (ev.type === "item.started") {
      if (CODEX_TOOL_TYPES.has(ev.item?.type)) codexItemStatus(ev.item);
      return;
    }

    if (ev.type === "item.updated" || ev.type === "item.completed") {
      const item = ev.item;
      if (!item || typeof item !== "object") return;

      if (item.type === "agent_message" && typeof item.text === "string") {
        const key = item.id || "__agent_message__";
        const previous = state.itemTextLength.get(key) ?? 0;
        if (item.text.length > previous) {
          const suffix = item.text.slice(previous);
          state.itemTextLength.set(key, item.text.length);
          delta(suffix);
        } else if (item.text.length < previous) {
          // The item was rewritten shorter: resync so future updates still work.
          state.itemTextLength.set(key, item.text.length);
        }
        return;
      }

      if (CODEX_TOOL_TYPES.has(item.type)) codexItemStatus(item);
      return;
    }

    if (ev.type === "error" || ev.type === "turn.failed") {
      errorText(extractErrorText(ev.message ?? ev.error, "Codex error"));
    }
  }

  // --- pi / omp -----------------------------------------------------------

  /** @param {any} ev */
  function handlePi(ev) {
    const sid = ev.session_id || ev.sessionId || (ev.type === "session" ? ev.id : "");
    if (typeof sid === "string" && sid) session(sid);

    if (ev.type === "message_start" || ev.type === "turn_start" || ev.type === "agent_start") {
      state.emittedPartialForTurn = false;
      return;
    }

    if (ev.type === "message_update") {
      const ame = ev.assistantMessageEvent || ev.event || {};
      const kind = typeof ame.type === "string" ? ame.type : "";
      const text = extractText(ame.delta ?? ame.text ?? ev.delta ?? ev.text);

      if (kind === "text_delta") {
        if (text) {
          state.emittedPartialForTurn = true;
          state.emittedPartial = true;
          delta(text);
        }
        return;
      }
      if (kind === "thinking_delta" || kind === "reasoning_delta") {
        state.sawThinking = true;
        return;
      }
      if (kind === "toolcall_delta" || kind === "tool_call_delta") {
        return; // the tool's identity arrives with `tool_execution_start`
      }
      // Any other update carrying plain text still counts as a partial.
      if (text) {
        state.emittedPartialForTurn = true;
        state.emittedPartial = true;
        delta(text);
      }
      return;
    }

    if (ev.type === "tool_execution_start" || ev.type === "tool_start") {
      const name = ev.toolName || ev.tool || ev.name;
      if (name) toolStatus(String(name), ev.toolCallId || ev.id);
      return;
    }

    if (ev.type === "message_end") {
      // Fallback: no incremental deltas arrived, use the finished message text.
      if (state.emittedPartialForTurn) return;
      const text =
        extractText(ev.message?.text) || extractText(ev.message?.content) || extractText(ev.text);
      if (text) {
        state.emittedPartialForTurn = true;
        delta(text);
      }
      return;
    }

    if (ev.type === "error") {
      errorText(extractErrorText(ev.message ?? ev.error, "Pi error"));
    }
  }

  // --- agy ----------------------------------------------------------------

  /** @param {any} ev */
  function handleAgy(ev) {
    const envelope = typeof ev.event === "string" ? ev.event : "";
    const sid =
      ev.session_id ||
      ev.sessionId ||
      ev.conversation_id ||
      (ev.step_update && ev.step_update.conversation_id) ||
      (ev.result && ev.result.conversation_id);
    if (typeof sid === "string" && sid && sid !== state.sessionId) session(sid);

    // agy >= 1.6 stream-json: { event: "init" | "step_update" | "result", ... }
    if (envelope) {
      if (envelope === "init") return;

      if (envelope === "step_update") {
        const update = ev.step_update && typeof ev.step_update === "object" ? ev.step_update : {};
        const stepType = typeof update.step_type === "string" ? update.step_type : "";
        if (stepType === "tool" && update.state === "ACTIVE" && update.tool_name) {
          toolStatus(String(update.tool_name), `agy-step:${update.step_index}`);
        }
        // Stream assistant text only; thinking and tool payloads stay internal.
        if (!stepType || stepType === "agent_response") {
          const text = update.text_delta;
          if (typeof text === "string" && text) {
            state.emittedPartialForTurn = true;
            state.emittedPartial = true;
            delta(text);
          }
        }
        return;
      }

      if (envelope === "result") {
        const result = ev.result && typeof ev.result === "object" ? ev.result : {};
        const status = typeof result.status === "string" ? result.status.toUpperCase() : "";
        if (
          result.is_error ||
          status === "ERROR" ||
          status === "FAILED" ||
          status === "CANCELLED" ||
          status === "CANCELED"
        ) {
          errorText(extractErrorText(result.error ?? result.response ?? ev.error, "Agy error"));
        } else if (!state.emittedAnyText) {
          const text = extractText(result.response ?? result.result ?? result.text ?? result.content);
          if (text) delta(text);
        }
        return;
      }

      return;
    }

    const type = typeof ev.type === "string" ? ev.type : "";

    if (type === "stream_event" && ev.event && typeof ev.event === "object") {
      handleAgy(ev.event);
      return;
    }

    if (type === "message_start") {
      state.emittedPartialForTurn = false;
      return;
    }

    if (type === "content_block_start") {
      const block = ev.content_block;
      if (block?.type === "tool_use" && block.name) toolStatus(block.name, block.id);
      return;
    }

    if (AGY_DELTA_TYPES.has(type) || type === "content_block_delta") {
      if (type === "content_block_delta" && ev.delta?.type && ev.delta.type !== "text_delta") {
        return;
      }
      const text = extractText(ev.delta ?? ev.text ?? ev.content ?? ev.token);
      if (text) {
        state.emittedPartialForTurn = true;
        state.emittedPartial = true;
        delta(text);
      }
      return;
    }

    if (type === "tool_call" || type === "tool_use" || type === "tool_start") {
      const name = ev.name || ev.tool || ev.tool_name;
      if (name) toolStatus(String(name), ev.id || ev.call_id);
      return;
    }

    if (type === "assistant" || type === "message") {
      forEachBlock(ev.message?.content, (block) => {
        if (block.type === "text" && typeof block.text === "string" && block.text) {
          if (!state.emittedPartialForTurn) delta(block.text);
          else state.emittedAnyText = true;
        } else if (block.type === "tool_use" && block.name) {
          toolStatus(block.name, block.id);
        }
      });
      const fallback = extractText(ev.message?.text ?? ev.text);
      if (fallback && !state.emittedPartialForTurn) delta(fallback);
      return;
    }

    if (type === "result") {
      if (ev.is_error) {
        if (ev.result || ev.error) errorText(extractErrorText(ev.result ?? ev.error, "Agy error"));
      } else if (!state.emittedAnyText) {
        const text = extractText(ev.result ?? ev.text ?? ev.content);
        if (text) delta(text);
      }
      return;
    }

    if (type === "error") {
      errorText(extractErrorText(ev.message ?? ev.error, "Agy error"));
    }
  }

  /** @param {any} ev */
  function handleEvent(ev) {
    switch (mode) {
      case "claude-stream-json":
        handleClaude(ev);
        return;
      case "opencode-json":
        handleOpencode(ev);
        return;
      case "hermes-stream-json":
        handleHermes(ev);
        return;
      case "codex-jsonl":
        handleCodex(ev);
        return;
      case "pi-json":
        handlePi(ev);
        return;
      case "agy-stream-json":
        handleAgy(ev);
        return;
      default:
        return;
    }
  }

  /**
   * Non-JSON output. Never throws: startup noise is dropped, and a CLI that
   * forgot `--format stream-json` still produces readable text (Hermes only,
   * which is the one whose plain-text mode is a legitimate output shape).
   *
   * @param {string} line
   */
  function handlePlainLine(line) {
    if (NOISE_LINE_RE.test(line)) {
      state.ignoredLines += 1;
      return;
    }
    if (mode !== "hermes-stream-json") {
      state.ignoredLines += 1;
      return;
    }
    // Hermes fell back to plain text: pass it through, but only while no
    // structured delta has been seen (otherwise it would duplicate stdout).
    if (state.emittedPartial || state.emittedAnyText) {
      state.ignoredLines += 1;
      return;
    }
    state.emittedPartial = true;
    delta(line);
  }

  /**
   * Feed one stdout line (without its trailing newline).
   *
   * @param {string} line
   */
  function pushLine(line) {
    if (typeof line !== "string") return;
    const text = line.replace(/\r+$/, "").trim();
    if (!text) return;
    state.lines += 1;

    let ev;
    try {
      ev = JSON.parse(text);
    } catch {
      handlePlainLine(text);
      return;
    }

    if (Array.isArray(ev)) {
      for (const item of ev) {
        if (item && typeof item === "object") {
          state.events += 1;
          handleEvent(item);
        }
      }
      if (!ev.length) state.ignoredLines += 1;
      return;
    }

    if (!ev || typeof ev !== "object") {
      handlePlainLine(text);
      return;
    }

    state.events += 1;
    handleEvent(ev);
  }

  /** @returns {Record<string, any>} a read-only snapshot of the parser state. */
  function getState() {
    return {
      mode,
      sessionId: state.sessionId,
      lines: state.lines,
      events: state.events,
      ignoredLines: state.ignoredLines,
      deltas: state.deltas,
      statuses: state.statuses,
      errors: state.errors,
      emittedAnyText: state.emittedAnyText,
      emittedPartialForTurn: state.emittedPartialForTurn,
      emittedPartial: state.emittedPartial,
      lastEmittedEndedWithSpace: state.lastEmittedEndedWithSpace,
      sawThinking: state.sawThinking,
      tools: [...state.toolNames],
    };
  }

  return { pushLine, getState };
}
