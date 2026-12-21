/**
 * Persistent warm CLI workers for Browse+Agent.
 *
 * Cold-booting a CLI agent (process start + runtime init + MCP server handshake)
 * costs seconds on every message. This module keeps the CLI process alive between
 * turns, so warmup (`POST /api/warmup`) can pay that cost while the user is still
 * opening the panel or typing, and a chat message only has to write one line to
 * stdin and stream the reply back.
 *
 * Zero dependencies, Node >= 18 (ESM).
 *
 * Protocols implemented (all newline-delimited JSON on stdio):
 *
 *   claude -> "claude-stream-json"  (claude -p --input-format stream-json ...)
 *   pi/omp -> "pi-rpc"              (pi --mode rpc)
 *   agy    -> "agy-stream-json"     (agy --input-format stream-json ...)
 *   codex  -> "codex-app-server"    (codex app-server, JSON-RPC 2.0 + initialize)
 *
 * Safety properties that matter for the bridge:
 *   - A turn never bleeds into another conversation: a worker that already ran a
 *     conversation is recycled when the caller asks for a "New chat" (sessionId "") or
 *     a different session.
 *   - A worker that dies before emitting text surfaces `err.fallbackToOneShot = true`
 *     so `bridge/server.mjs` can transparently re-run via the one-shot CLI path.
 *   - Every worker is spawned detached and killed as a whole process tree
 *     (SIGTERM, then SIGKILL after a short grace) so no orphan MCP servers leak.
 *   - Timers are `unref()`ed so the bridge can exit cleanly.
 */

import { spawn as nodeSpawn } from "node:child_process";

/** CLI agents that have a persistent stdio worker protocol. */
export const PERSISTENT_WORKER_AGENTS = new Set(["claude", "pi", "omp", "agy", "codex"]);

/** Reject/garbage-collect absurd single output lines instead of buffering forever. */
export const MAX_LINE_BUFFER_CHARS = 1024 * 1024;

/** Idle warm worker retention: long enough to survive user pauses between turns. */
export const DEFAULT_WORKER_IDLE_TTL_MS = 30 * 60 * 1000;

/** Default cap on idle warm config variants kept per agent (e.g. model/effort tweaks). */
export const DEFAULT_MAX_CONFIG_VARIANTS = 2;

const MAX_STDERR_CHARS = 256 * 1024;
const CODEX_INITIALIZE_TIMEOUT_MS = 4000;
const CODEX_RPC_TIMEOUT_MS = 15000;
const ABORT_GRACE_MS = 1500;
const KILL_GRACE_MS = 350;
const STDIN_DRAIN_TIMEOUT_MS = 5000;

const PROTOCOLS = {
  claude: "claude-stream-json",
  pi: "pi-rpc",
  omp: "pi-rpc",
  agy: "agy-stream-json",
  codex: "codex-app-server",
};

const BINARY_NAMES = {
  claude: ["claude"],
  pi: ["pi"],
  omp: ["omp"],
  agy: ["agy"],
  codex: ["codex"],
};

const AGENT_LABELS = {
  claude: "Claude Code",
  pi: "Pi",
  omp: "OMP",
  agy: "Antigravity",
  codex: "Codex",
};

/**
 * Pre-warmed workers cannot receive attachments through argv, so screenshot files are
 * pointed at by path (the same wording the one-shot path uses).
 */
const SCREENSHOT_PROMPTS = {
  claude: (paths) =>
    `[Attached screenshot file(s) — use the Read tool to inspect these local image files before answering:\n${paths}\n]\n\n`,
  agy: (paths) =>
    `[Attached screenshot file(s) — inspect these local image files with read_file before answering:\n${paths}\n]\n\n`,
};

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function abortError() {
  const err = new Error("Turn aborted");
  err.name = "AbortError";
  return err;
}

/** Typed error telling `bridge/server.mjs` it may safely retry via the one-shot CLI. */
function fallbackError(message) {
  const err = new Error(message);
  err.fallbackToOneShot = true;
  return err;
}

function stripAnsi(text) {
  // eslint-disable-next-line no-control-regex
  return String(text || "").replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
}

function previewErrorLines(stderr) {
  const cleaned = stripAnsi(stderr).trim();
  if (!cleaned) return "";
  return `: ${cleaned.slice(-500)}`;
}

function clearTimer(timer) {
  if (timer) clearTimeout(timer);
  return null;
}

function unrefTimer(timer) {
  if (timer && typeof timer.unref === "function") timer.unref();
  return timer;
}

/** Stable pool key: a worker is only interchangeable with an identically configured one. */
export function makeWorkerConfigKey(agentId, model = "", profile = "", reasoning = "") {
  return `${agentId || ""}|${model || ""}|${profile || ""}|${reasoning || ""}`;
}

export function isPersistentWorkerAgent(agentId) {
  return PERSISTENT_WORKER_AGENTS.has(String(agentId || "").trim());
}

function buildWorkerArgs(agentId, { model, profile, reasoning, sessionId, screenshotTmpDir }) {
  switch (agentId) {
    case "claude": {
      const args = [
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--include-partial-messages",
        "--verbose",
      ];
      if (profile) args.push("--agent", profile);
      if (model) args.push("--model", model);
      if (reasoning) args.push("--effort", reasoning === "max" ? "high" : reasoning);
      if (sessionId) args.push("--resume", sessionId);
      // Screenshot writes land outside the project dir; grant read access up front so a
      // pre-warmed worker can still open an attachment materialised later.
      if (screenshotTmpDir) args.push("--add-dir", screenshotTmpDir);
      return args;
    }
    case "pi": {
      const args = ["--mode", "rpc"];
      if (model) args.push("--model", model);
      if (reasoning) args.push("--thinking", reasoning);
      if (sessionId) args.push("--continue");
      return args;
    }
    case "omp": {
      const args = ["--mode", "rpc"];
      if (profile) args.push(`--profile=${profile}`);
      if (model) args.push(`--model=${model}`);
      if (reasoning) args.push(`--thinking=${reasoning}`);
      if (sessionId) args.push("-c");
      return args;
    }
    case "agy": {
      const args = ["--input-format", "stream-json", "--output-format", "stream-json"];
      if (profile) args.push("--agent", profile);
      if (model) args.push("--model", model);
      if (reasoning) args.push("--effort", reasoning);
      if (sessionId) args.push("--continue");
      if (screenshotTmpDir) args.push("--add-dir", screenshotTmpDir);
      return args;
    }
    case "codex": {
      // `codex app-server` is a subcommand, so only *global* options may precede it.
      // `-c key=value` is a documented global config override; model/effort are also sent
      // per turn through `thread/start` / `turn/start` RPC params.
      const args = [];
      if (profile) args.push("-c", `profile=${profile}`);
      if (reasoning) args.push("-c", `model_reasoning_effort=${reasoning === "max" ? "high" : reasoning}`);
      args.push("app-server");
      return args;
    }
    default:
      throw new Error(`Agent "${agentId}" has no persistent worker protocol.`);
  }
}

function buildPromptText(agentId, message, imageFiles) {
  const formatter = SCREENSHOT_PROMPTS[agentId];
  if (!formatter || !Array.isArray(imageFiles) || imageFiles.length === 0) return message;
  const paths = imageFiles
    .filter((file) => file && typeof file.path === "string" && file.path)
    .map((file) => file.path)
    .join("\n");
  if (!paths) return message;
  return `${formatter(paths)}${message}`;
}

function buildPiImagePayload(imageFiles) {
  if (!Array.isArray(imageFiles) || imageFiles.length === 0) return null;
  const payload = imageFiles
    .filter((file) => file && typeof file.base64 === "string" && file.base64)
    .map((file) => ({ type: "image", data: file.base64, mimeType: file.mimeType || "image/png" }));
  return payload.length > 0 ? payload : null;
}

function buildCodexImageInputs(imageFiles) {
  if (!Array.isArray(imageFiles) || imageFiles.length === 0) return [];
  return imageFiles
    .filter((file) => file && typeof file.path === "string" && file.path)
    .map((file) => ({ type: "localImage", path: file.path }));
}

function looksLikeCodexThreadId(value) {
  const text = String(value || "").trim();
  if (!text) return false;
  return /^thr[_-][A-Za-z0-9]+$/.test(text) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/i.test(text);
}

function codexErrorMessage(error) {
  if (!error) return "Codex app-server error";
  if (typeof error === "string") return error;
  return String(error.message || error.data?.message || JSON.stringify(error));
}

function codexItemStatus(item) {
  if (!item || typeof item !== "object") return "";
  const type = String(item.type || "");
  const detail = item.tool || item.name || item.command || item.toolName || "";
  switch (type) {
    case "agent_message":
      return "";
    case "command_execution":
      return `Using tool: ${item.command || "command"}`;
    case "mcp_tool_call":
      return `Using tool: ${detail || "mcp"}`;
    case "file_change":
      return "Editing files";
    case "web_search":
      return "Searching the web";
    case "reasoning":
      return "Thinking…";
    case "todo_list":
      return "";
    default:
      if (!type) return "";
      if (/tool|command|mcp/i.test(type)) return `Using tool: ${detail || type}`;
      return "";
  }
}

// ---------------------------------------------------------------------------
// Worker pool
// ---------------------------------------------------------------------------

/**
 * Create a pool of persistent warm CLI workers.
 *
 * @param {object} options
 * @param {(names: string[]) => string|null} options.findBinary  same contract as server.mjs
 * @param {() => object} [options.buildChildEnv]                 scrubbed child env builder
 * @param {string} [options.homeDir]                             cwd for spawned workers
 * @param {string} [options.screenshotTmpDir]                    added via `--add-dir` when set
 * @param {number} [options.idleTtlMs]                           idle worker lifetime
 * @param {number} [options.maxConfigVariants]                   idle config variants kept per agent
 * @param {Function} [options.spawnFn]                           injectable spawn (tests)
 */
export function createPersistentWorkerPool(options = {}) {
  const {
    findBinary,
    buildChildEnv = () => ({ ...process.env }),
    homeDir = process.cwd(),
    screenshotTmpDir = "",
    idleTtlMs = DEFAULT_WORKER_IDLE_TTL_MS,
    maxConfigVariants = DEFAULT_MAX_CONFIG_VARIANTS,
    spawnFn = nodeSpawn,
  } = options;
  const variantLimit = Number.isFinite(maxConfigVariants) && maxConfigVariants > 0
    ? Math.floor(maxConfigVariants)
    : DEFAULT_MAX_CONFIG_VARIANTS;

  if (typeof findBinary !== "function") {
    throw new TypeError("createPersistentWorkerPool requires a findBinary(names) function.");
  }

  /** @type {Set<object>} live + idle workers (dead ones are removed on exit). */
  const workers = new Set();
  /** Workers cancelled mid-turn that are still inside their abort grace window. */
  const draining = new Set();

  const supports = (agentId) => isPersistentWorkerAgent(agentId);

  // -- stdin/stdout plumbing -------------------------------------------------

  function writeLine(worker, payload) {
    const child = worker.child;
    if (worker.dead || !child || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
      return Promise.resolve(false);
    }
    let line;
    try {
      line = `${JSON.stringify(payload)}\n`;
    } catch {
      return Promise.resolve(false);
    }
    try {
      if (child.stdin.write(line)) return Promise.resolve(true);
    } catch {
      return Promise.resolve(false);
    }
    return new Promise((resolve) => {
      const done = () => {
        clearTimer(timer);
        try {
          child.stdin.removeListener("drain", done);
        } catch {
          /* ignore */
        }
        resolve(true);
      };
      const timer = unrefTimer(setTimeout(done, STDIN_DRAIN_TIMEOUT_MS));
      child.stdin.once("drain", done);
    });
  }

  function handleStdoutChunk(worker, chunk) {
    let data = chunk;
    if (worker.skipOversizedLine) {
      const nl = data.indexOf("\n");
      if (nl === -1) return;
      worker.skipOversizedLine = false;
      data = data.slice(nl + 1);
      if (!data) return;
    }
    worker.lineBuffer += data;
    const lines = worker.lineBuffer.split("\n");
    worker.lineBuffer = lines.pop() || "";
    for (const line of lines) {
      if (line.length <= MAX_LINE_BUFFER_CHARS) handleOutputLine(worker, line);
    }
    if (worker.lineBuffer.length > MAX_LINE_BUFFER_CHARS) {
      worker.lineBuffer = "";
      worker.skipOversizedLine = true;
    }
  }

  function handleOutputLine(worker, line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let ev;
    try {
      ev = JSON.parse(trimmed);
    } catch {
      return; // CLI debug noise on stdout — ignore, never crash a turn over it.
    }
    if (!ev || typeof ev !== "object") return;
    switch (worker.protocol) {
      case "claude-stream-json":
        handleClaudeEvent(worker, ev);
        break;
      case "agy-stream-json":
        handleAgyEvent(worker, ev);
        break;
      case "pi-rpc":
        handlePiEvent(worker, ev);
        break;
      case "codex-app-server":
        handleCodexMessage(worker, ev);
        break;
      default:
        break;
    }
  }

  // -- turn bookkeeping ------------------------------------------------------

  const activeTurn = (worker) => {
    const turn = worker.turn;
    return turn && !turn.settled ? turn : null;
  };

  function emitDelta(worker, text, { partial = false } = {}) {
    if (typeof text !== "string" || !text) return;
    const turn = activeTurn(worker);
    if (!turn) return;
    turn.emittedAnyText = true;
    if (partial) turn.streamedPartialText = true;
    if (typeof turn.onDelta === "function") {
      try {
        turn.onDelta(text);
      } catch {
        /* never let a UI callback break the stream */
      }
    }
  }

  function emitStatus(worker, text) {
    const turn = activeTurn(worker);
    if (!turn || !text) return;
    if (typeof turn.onStatus !== "function") return;
    try {
      turn.onStatus(String(text));
    } catch {
      /* ignore */
    }
  }

  function emitToolStatus(worker, key, name) {
    const turn = activeTurn(worker);
    if (!turn || !name) return;
    const dedupeKey = String(key || name);
    if (turn.toolKeys.has(dedupeKey)) return;
    turn.toolKeys.add(dedupeKey);
    emitStatus(worker, `Using tool: ${name}`);
  }

  function captureSession(worker, id) {
    const value = String(id ?? "").trim();
    if (!value) return;
    const turn = activeTurn(worker);
    if (turn) turn.sessionId = value;
    else worker.sessionId = value;
    if (value === worker.announcedSessionId) return;
    worker.announcedSessionId = value;
    if (!turn || typeof turn.onSessionId !== "function") return;
    try {
      turn.onSessionId(value);
    } catch {
      /* ignore */
    }
  }

  // -- idle TTL --------------------------------------------------------------

  function clearIdleTimer(worker) {
    worker.idleTimer = clearTimer(worker.idleTimer);
  }

  function armIdleTimer(worker) {
    clearIdleTimer(worker);
    if (worker.dead || worker.busy || worker.retireAfterTurn) return;
    if (!(idleTtlMs > 0)) return;
    worker.idleTimer = unrefTimer(
      setTimeout(() => {
        worker.idleTimer = null;
        if (!worker.busy && !worker.dead) killWorker(worker);
      }, idleTtlMs),
    );
  }

  // -- process lifecycle -----------------------------------------------------

  function killWorker(worker) {
    worker.retireAfterTurn = true;
    worker.terminating = true;
    clearIdleTimer(worker);
    const child = worker.child;
    if (!child) {
      workers.delete(worker);
      return;
    }
    const pid = child.pid;
    if (!pid || child.exitCode !== null || child.signalCode) {
      if (worker.dead) workers.delete(worker);
      return;
    }
    if (process.platform !== "win32") {
      try {
        process.kill(-pid, "SIGTERM"); // whole process tree (detached child is a group leader)
      } catch {
        try {
          child.kill("SIGTERM");
        } catch {
          /* ignore */
        }
      }
      unrefTimer(
        setTimeout(() => {
          if (child.exitCode !== null || child.signalCode) return;
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            try {
              child.kill("SIGKILL");
            } catch {
              /* ignore */
            }
          }
        }, KILL_GRACE_MS),
      );
    } else {
      try {
        child.kill("SIGTERM");
      } catch {
        /* ignore */
      }
    }
  }

  function settlePendingRpcs(worker, reason) {
    for (const [, pending] of worker.pendingRpc) {
      clearTimer(pending.timer);
      pending.reject(reason);
    }
    worker.pendingRpc.clear();
  }

  function handleWorkerDeath(worker, error, code, signal) {
    if (worker.dead) return;
    worker.dead = true;
    worker.exitCode = code ?? null;
    worker.exitSignal = signal || "";
    clearIdleTimer(worker);
    workers.delete(worker);
    draining.delete(worker);

    const detail = previewErrorLines(worker.stderr) || (error?.message ? `: ${error.message}` : "");
    const reason =
      code === null || code === undefined
        ? `${AGENT_LABELS[worker.agentId] || worker.agentId} worker stopped${detail}`
        : `${AGENT_LABELS[worker.agentId] || worker.agentId} worker exited with code ${code}${detail}`;

    if (worker.rejectReady) worker.rejectReady(fallbackError(reason));
    settlePendingRpcs(worker, fallbackError(reason));

    const turn = worker.turn;
    worker.turn = null;
    if (!turn || turn.settled) {
      worker.busy = false;
      return;
    }
    turn.settled = true;
    if (turn.aborted) {
      turn.reject(abortError());
      return;
    }
    // Nothing reached the user yet → the bridge may simply replay this turn one-shot.
    const err = turn.emittedAnyText ? new Error(reason) : fallbackError(reason);
    err.exitCode = code ?? null;
    if (turn.emittedAnyText) err.partial = true;
    turn.reject(err);
  }

  function attachHandlers(worker) {
    const child = worker.child;

    worker.ready = new Promise((resolve, reject) => {
      worker.resolveReady = resolve;
      worker.rejectReady = reject;
    });
    worker.ready.catch(() => {}); // never unhandled: callers await their own copy

    child.once("spawn", () => {
      worker.spawned = true;
      worker.resolveReady?.();
    });

    child.on("error", (error) => {
      if (!worker.spawned) worker.rejectReady?.(fallbackError(`Failed to start ${worker.agentId}: ${error.message}`));
      handleWorkerDeath(worker, error);
    });

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => handleStdoutChunk(worker, chunk));
    child.stdout.on("error", () => {});

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      worker.stderr = `${worker.stderr}${chunk}`.slice(-MAX_STDERR_CHARS);
    });
    child.stderr.on("error", () => {});

    child.stdin.on("error", () => {});

    child.on("exit", (code, signal) => handleWorkerDeath(worker, null, code, signal));
    child.on("close", (code, signal) => handleWorkerDeath(worker, null, code, signal));
  }

  // -- spawning --------------------------------------------------------------

  async function startWorker({
    agentId,
    model = "",
    profile = "",
    reasoning = "",
    sessionId = "",
    dedicated = false,
    forTurn = false,
  }) {
    const names = BINARY_NAMES[agentId];
    if (!names) throw new Error(`Agent "${agentId}" has no persistent worker protocol.`);

    const bin = findBinary(names);
    if (!bin) throw fallbackError(`${AGENT_LABELS[agentId] || agentId} CLI not found on this machine.`);

    const protocol = PROTOCOLS[agentId];
    const args = buildWorkerArgs(agentId, { model, profile, reasoning, sessionId, screenshotTmpDir });
    const env = { ...buildChildEnv() };
    if (protocol === "pi-rpc") env.PI_OFFLINE = "1"; // skip startup network update checks

    let child;
    try {
      child = spawnFn(bin, args, {
        cwd: homeDir,
        env,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      throw fallbackError(`Failed to start ${agentId}: ${error.message}`);
    }

    const worker = {
      agentId,
      configKey: makeWorkerConfigKey(agentId, model, profile, reasoning),
      protocol,
      mode: protocol,
      bin,
      args,
      child,
      pid: child.pid ?? null,
      model,
      profile,
      reasoning,
      spawnSessionId: sessionId,
      sessionId: "",
      announcedSessionId: "",
      threadId: "",
      hasRunTurn: false,
      busy: Boolean(forTurn),
      dead: false,
      spawned: false,
      terminating: false,
      abortGraceActive: false,
      dedicated,
      retireAfterTurn: false,
      initialized: false,
      lineBuffer: "",
      skipOversizedLine: false,
      stderr: "",
      turn: null,
      idleTimer: null,
      pendingRpc: new Map(),
      rpcSeq: 0,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
    };

    attachHandlers(worker);
    workers.add(worker);

    try {
      await worker.ready;
      if (protocol === "codex-app-server") await handshakeCodex(worker);
    } catch (error) {
      killWorker(worker);
      throw error;
    }
    return worker;
  }

  function rpc(worker, method, params, { timeoutMs = CODEX_RPC_TIMEOUT_MS } = {}) {
    return new Promise((resolve, reject) => {
      if (worker.dead) {
        reject(fallbackError(`${AGENT_LABELS[worker.agentId] || worker.agentId} worker is not running.`));
        return;
      }
      const id = ++worker.rpcSeq;
      const timer = unrefTimer(
        setTimeout(() => {
          worker.pendingRpc.delete(id);
          reject(fallbackError(`Codex app-server did not answer "${method}" within ${timeoutMs}ms.`));
        }, timeoutMs),
      );
      worker.pendingRpc.set(id, { resolve, reject, timer, method });
      void writeLine(worker, { jsonrpc: "2.0", id, method, params }).then((written) => {
        if (written) return;
        const pending = worker.pendingRpc.get(id);
        if (!pending) return;
        worker.pendingRpc.delete(id);
        clearTimer(pending.timer);
        pending.reject(fallbackError(`Could not send "${method}" to the ${worker.agentId} worker.`));
      });
    });
  }

  function notify(worker, method, params) {
    void writeLine(worker, { jsonrpc: "2.0", method, params });
  }

  async function handshakeCodex(worker) {
    try {
      // First RPC on a fresh worker, so the JSON-RPC id is 1 as the protocol expects.
      await rpc(
        worker,
        "initialize",
        { clientInfo: { name: "browse-plus-agent", version: "1.0.0" } },
        { timeoutMs: CODEX_INITIALIZE_TIMEOUT_MS },
      );
    } catch (error) {
      throw fallbackError(`Codex app-server handshake failed: ${error.message}`);
    }
    notify(worker, "initialized", {});
    worker.initialized = true;
  }

  // -- per-protocol stream handling -----------------------------------------

  function handleClaudeEvent(worker, ev) {
    if (ev.session_id) captureSession(worker, ev.session_id);

    if (ev.type === "stream_event") {
      const inner = ev.event || {};
      if (inner.type === "content_block_delta") {
        const delta = inner.delta || {};
        if (delta.type === "text_delta" && typeof delta.text === "string" && delta.text) {
          emitDelta(worker, delta.text, { partial: true });
        }
      } else if (inner.type === "content_block_start") {
        const block = inner.content_block || {};
        if (block.type === "tool_use" && block.name) {
          const key = block.id || (inner.index !== undefined ? `idx:${inner.index}` : `name:${block.name}`);
          emitToolStatus(worker, key, block.name);
        }
      }
      return;
    }

    if (ev.type === "assistant" && Array.isArray(ev.message?.content)) {
      const turn = activeTurn(worker);
      const streamedPartials = Boolean(turn?.streamedPartialText);
      for (const block of ev.message.content) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "text" && typeof block.text === "string" && block.text) {
          // Partial deltas already reached the user — never duplicate the block text.
          if (!streamedPartials) emitDelta(worker, block.text);
        } else if (block.type === "tool_use" && block.name) {
          emitToolStatus(worker, block.id || `name:${block.name}`, block.name);
        }
      }
      return;
    }

    if (ev.type === "result") {
      if (ev.is_error) {
        const message = String(ev.result || ev.error || "Claude returned an error");
        failTurn(worker, new Error(message), { kill: true });
        return;
      }
      const turn = activeTurn(worker);
      if (ev.result && turn && !turn.emittedAnyText) emitDelta(worker, String(ev.result));
      completeTurn(worker);
    }
  }

  function handlePiEvent(worker, ev) {
    if (typeof ev.sessionId === "string" || typeof ev.session_id === "string") {
      captureSession(worker, ev.sessionId || ev.session_id);
    }

    if (ev.type === "response") {
      if (ev.success === false) {
        failTurn(worker, new Error(String(ev.error || "Agent RPC command failed")), { kill: true });
      }
      return;
    }

    if (ev.type === "message_update") {
      const inner = ev.assistantMessageEvent || {};
      if (inner.type === "text_delta" && typeof inner.delta === "string" && inner.delta) {
        emitDelta(worker, inner.delta, { partial: true });
      } else if (inner.type === "thinking_delta") {
        const turn = activeTurn(worker);
        if (turn && !turn.emittedAnyText && !turn.thinkingAnnounced) {
          turn.thinkingAnnounced = true;
          emitStatus(worker, "Thinking…");
        }
      }
      return;
    }

    if (ev.type === "tool_execution_start") {
      if (ev.toolName) emitStatus(worker, `Using tool: ${ev.toolName}`);
      return;
    }

    if (ev.type === "message_end") {
      const turn = activeTurn(worker);
      if (turn && !turn.streamedPartialText && ev.message?.role === "assistant" && Array.isArray(ev.message.content)) {
        for (const block of ev.message.content) {
          if (block && block.type === "text" && typeof block.text === "string" && block.text) {
            emitDelta(worker, block.text);
          }
        }
      }
      return;
    }

    if (ev.type === "agent_end") completeTurn(worker);
  }

  function handleAgyEvent(worker, ev) {
    const envelope = typeof ev.event === "string" ? ev.event : "";
    const sessionId =
      ev.session_id ||
      ev.conversation_id ||
      ev.sessionId ||
      (ev.step_update && ev.step_update.conversation_id) ||
      (ev.result && ev.result.conversation_id);
    if (sessionId) captureSession(worker, sessionId);

    // agy >= 1.6 stream-json: { event: "init" | "step_update" | "result", ... }
    if (envelope) {
      if (envelope === "init") return;

      if (envelope === "step_update") {
        const update = ev.step_update && typeof ev.step_update === "object" ? ev.step_update : {};
        const stepType = typeof update.step_type === "string" ? update.step_type : "";
        if (stepType === "tool" && update.state === "ACTIVE" && update.tool_name) {
          emitToolStatus(worker, `agy-step:${update.step_index}`, String(update.tool_name));
        }
        // Stream assistant text only; thinking and tool payloads stay internal.
        if (!stepType || stepType === "agent_response") {
          const text = update.text_delta;
          if (typeof text === "string" && text) emitDelta(worker, text, { partial: true });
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
          const message = String(
            result.error || result.response || ev.error || "Antigravity returned an error",
          );
          failTurn(worker, new Error(message), { kill: true });
          return;
        }
        const turn = activeTurn(worker);
        if (result.response && turn && !turn.emittedAnyText) emitDelta(worker, String(result.response));
        completeTurn(worker);
        return;
      }

      return;
    }

    if (ev.type === "stream_event") {
      const inner = ev.event || {};
      if (inner.type === "content_block_delta") {
        const delta = inner.delta || {};
        if (delta.type === "text_delta" && typeof delta.text === "string" && delta.text) {
          emitDelta(worker, delta.text, { partial: true });
        }
      } else if (inner.type === "content_block_start") {
        const block = inner.content_block || {};
        if (block.type === "tool_use" && block.name) {
          emitToolStatus(worker, block.id || `idx:${inner.index}`, block.name);
        }
      }
      return;
    }

    if (ev.type === "delta" || ev.type === "text") {
      const text = ev.text ?? ev.delta;
      if (typeof text === "string" && text) emitDelta(worker, text, { partial: true });
      return;
    }

    if (ev.type === "tool_use") {
      const name = ev.name || ev.tool;
      if (name) emitStatus(worker, `Using tool: ${name}`);
      return;
    }

    if (ev.type === "assistant") {
      const turn = activeTurn(worker);
      const streamedPartials = Boolean(turn?.streamedPartialText);
      if (!streamedPartials && Array.isArray(ev.message?.content)) {
        for (const block of ev.message.content) {
          if (block && block.type === "text" && typeof block.text === "string" && block.text) {
            emitDelta(worker, block.text);
          }
        }
      }
      return;
    }

    if (ev.type === "error") {
      const message = String(ev.error?.message || ev.error || ev.message || "Antigravity returned an error");
      failTurn(worker, new Error(message), { kill: true });
      return;
    }

    if (ev.type === "result" || ev.type === "turn_complete" || ev.type === "done") {
      if (ev.type === "result" && ev.is_error) {
        failTurn(worker, new Error(String(ev.result || ev.error || "Antigravity returned an error")), {
          kill: true,
        });
        return;
      }
      const turn = activeTurn(worker);
      if (ev.type === "result" && ev.result && turn && !turn.emittedAnyText) emitDelta(worker, String(ev.result));
      completeTurn(worker);
    }
  }

  function handleCodexMessage(worker, msg) {
    const isResponse =
      msg.id !== undefined && msg.id !== null && msg.method === undefined && ("result" in msg || "error" in msg);
    if (isResponse) {
      const pending = worker.pendingRpc.get(msg.id);
      if (!pending) return;
      worker.pendingRpc.delete(msg.id);
      clearTimer(pending.timer);
      if (msg.error) pending.reject(new Error(codexErrorMessage(msg.error)));
      else pending.resolve(msg.result);
      return;
    }

    const method = msg.method;
    if (!method) return;
    const params = msg.params || {};

    switch (method) {
      case "item/agentMessage/delta": {
        if (typeof params.delta === "string" && params.delta) emitDelta(worker, params.delta, { partial: true });
        break;
      }
      case "item/started": {
        const status = codexItemStatus(params.item);
        if (status) emitStatus(worker, status);
        break;
      }
      case "turn/started": {
        const turn = activeTurn(worker);
        const id = params.turn?.id || params.turnId;
        if (turn && id) turn.turnId = String(id);
        break;
      }
      case "turn/completed": {
        const status = String(params.turn?.status || "");
        if (status === "failed") {
          const message = String(
            params.turn?.error?.message || params.turn?.error || "Codex turn failed",
          );
          failTurn(worker, new Error(message), { kill: true });
          return;
        }
        completeTurn(worker);
        break;
      }
      case "error": {
        const message = String(params.message || params.error?.message || "Codex app-server reported an error");
        if (activeTurn(worker)) failTurn(worker, new Error(message), { kill: true });
        break;
      }
      default:
        break;
    }
  }

  // -- turn lifecycle --------------------------------------------------------

  function completeTurn(worker) {
    const turn = activeTurn(worker);
    if (!turn) return;
    turn.settled = true;
    worker.turn = null;
    worker.busy = false;
    worker.hasRunTurn = true;
    worker.lastUsedAt = Date.now();
    if (turn.sessionId) worker.sessionId = turn.sessionId;
    const result = { emittedAnyText: turn.emittedAnyText, sessionId: worker.sessionId || turn.sessionId || "" };
    turn.resolve(result);
    if (worker.retireAfterTurn) killWorker(worker);
    else {
      armIdleTimer(worker);
      pruneIdleVariants(worker.agentId, worker.configKey, worker.profile);
    }
  }

  function failTurn(worker, error, { kill = true } = {}) {
    const turn = activeTurn(worker);
    if (!turn) {
      if (kill) killWorker(worker);
      return;
    }
    turn.settled = true;
    worker.turn = null;
    worker.busy = false;
    const err = error instanceof Error ? error : new Error(String(error));
    if (kill) killWorker(worker);
    else armIdleTimer(worker);
    turn.reject(err);
  }

  function abortTurn(worker, turn) {
    const target = turn || activeTurn(worker);
    if (!target || target.settled) return;
    target.aborted = true;
    target.settled = true;
    worker.turn = null;
    worker.retireAfterTurn = true; // never pool a worker we had to cancel
    workers.delete(worker);
    clearIdleTimer(worker);

    if (worker.protocol === "pi-rpc") {
      // Ask the RPC worker to stop, and only force-kill it if it does not settle.
      worker.abortGraceActive = true;
      draining.add(worker);
      void writeLine(worker, { type: "abort" });
      unrefTimer(
        setTimeout(() => {
          worker.abortGraceActive = false;
          if (!worker.dead) killWorker(worker);
        }, ABORT_GRACE_MS),
      );
    } else if (worker.protocol === "codex-app-server") {
      worker.abortGraceActive = true;
      draining.add(worker);
      if (worker.threadId && target.turnId) {
        void writeLine(worker, {
          jsonrpc: "2.0",
          id: ++worker.rpcSeq,
          method: "turn/interrupt",
          params: { threadId: worker.threadId, turnId: target.turnId },
        });
      }
      unrefTimer(
        setTimeout(() => {
          worker.abortGraceActive = false;
          if (!worker.dead) killWorker(worker);
        }, ABORT_GRACE_MS),
      );
    } else {
      // claude / agy stream-json expose no abort primitive: kill the tree.
      killWorker(worker);
    }
    target.reject(abortError());
  }

  async function startCodexTurn(worker, turn, params) {
    const model = params.model || "";
    const effort = params.reasoning ? (params.reasoning === "max" ? "high" : params.reasoning) : "";

    if (!worker.threadId) {
      const resumeId = looksLikeCodexThreadId(params.sessionId) ? String(params.sessionId).trim() : "";
      let result;
      if (resumeId) {
        try {
          result = await rpc(worker, "thread/resume", { threadId: resumeId, cwd: homeDir });
        } catch {
          result = null; // unknown thread id (e.g. expired) — fall back to a fresh thread
        }
      }
      if (!result) {
        result = await rpc(worker, "thread/start", { cwd: homeDir, ...(model ? { model } : {}) });
      }
      const threadId = result?.thread?.id || result?.threadId || resumeId;
      if (!threadId) throw fallbackError("Codex app-server did not return a thread id.");
      worker.threadId = String(threadId);
      worker.sessionId = worker.threadId;
      worker.announcedSessionId = worker.threadId;
      turn.sessionId = worker.threadId;
      if (typeof turn.onSessionId === "function") {
        try {
          turn.onSessionId(worker.threadId);
        } catch {
          /* ignore */
        }
      }
    }

    const input = [
      { type: "text", text: params.message },
      ...buildCodexImageInputs(params.imageFiles),
    ];
    const response = await rpc(worker, "turn/start", {
      threadId: worker.threadId,
      input,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    });
    const turnId = response?.turn?.id || response?.turnId;
    if (turnId && !turn.settled) turn.turnId = String(turnId);
  }

  async function sendTurnInput(worker, turn, params) {
    if (turn.settled || worker.dead) return;
    switch (worker.protocol) {
      case "claude-stream-json": {
        await writeLine(worker, {
          type: "user",
          message: {
            role: "user",
            content: buildPromptText(worker.agentId, params.message, params.imageFiles),
          },
        });
        return;
      }
      case "agy-stream-json": {
        await writeLine(worker, {
          event: "user",
          type: "user",
          message: {
            role: "user",
            content: buildPromptText(worker.agentId, params.message, params.imageFiles),
          },
        });
        return;
      }
      case "pi-rpc": {
        const images = buildPiImagePayload(params.imageFiles);
        await writeLine(worker, {
          id: params.requestId || "",
          type: "prompt",
          message: params.message,
          ...(images ? { images } : {}),
        });
        return;
      }
      case "codex-app-server":
        await startCodexTurn(worker, turn, params);
        return;
      default:
        throw new Error(`Unsupported persistent worker protocol "${worker.protocol}".`);
    }
  }

  function startTurn(worker, params) {
    const turn = {
      requestId: params.requestId || "",
      resolve: null,
      reject: null,
      onDelta: typeof params.onDelta === "function" ? params.onDelta : null,
      onStatus: typeof params.onStatus === "function" ? params.onStatus : null,
      onSessionId: typeof params.onSessionId === "function" ? params.onSessionId : null,
      emittedAnyText: false,
      streamedPartialText: false,
      thinkingAnnounced: false,
      toolKeys: new Set(),
      sessionId: worker.sessionId || "",
      turnId: "",
      aborted: false,
      settled: false,
    };

    const promise = new Promise((resolve, reject) => {
      turn.resolve = resolve;
      turn.reject = reject;
    });

    worker.turn = turn;
    worker.busy = true;
    worker.lastUsedAt = Date.now();
    clearIdleTimer(worker);

    // A worker warmed before its first turn may already know its session (claude prints
    // session_id during init) — surface it so the UI can resume/reuse it.
    if (turn.sessionId && turn.onSessionId) {
      try {
        turn.onSessionId(turn.sessionId);
      } catch {
        /* ignore */
      }
    }

    Promise.resolve()
      .then(() => sendTurnInput(worker, turn, params))
      .catch((error) => {
        const err = error instanceof Error ? error : new Error(String(error));
        failTurn(worker, err, { kill: true });
      });

    return promise;
  }

  // -- pool selection --------------------------------------------------------

  function isSessionCompatible(worker, sessionId) {
    const wanted = String(sessionId || "").trim();
    if (!worker.hasRunTurn) {
      if (!wanted) return true;
      return worker.spawnSessionId === wanted;
    }
    // "New chat" on a worker that already holds a conversation → recycle it.
    if (!wanted) return false;
    if (worker.sessionId) return worker.sessionId === wanted;
    // Boolean-continuation agents (pi/omp) never report a session id.
    if (worker.threadId) return worker.threadId === wanted;
    // Spawn-time gate: a worker started for a specific session may only serve
    // that same session; a worker started with no session can bind once on its
    // first non-empty session request (see runTurn).
    if (worker.spawnSessionId) return worker.spawnSessionId === wanted;
    return true;
  }

  /** Retire every same-agent worker that already holds a conversation (New chat). */
  function retireAgentConversationWorkers(agentId) {
    const targetAgent = String(agentId || "").trim();
    for (const worker of [...workers]) {
      if (worker.dead || worker.agentId !== targetAgent || !worker.hasRunTurn) continue;
      worker.retireAfterTurn = true;
      if (!worker.busy) killWorker(worker);
    }
  }

  /** Keep only the active profile warm for an agent; other profiles are isolated. */
  function retireOtherProfileIdle(agentId, profile) {
    const targetAgent = String(agentId || "").trim();
    const targetProfile = String(profile ?? "");
    for (const worker of [...workers]) {
      if (worker.dead || worker.agentId !== targetAgent) continue;
      if (String(worker.profile ?? "") === targetProfile) continue;
      worker.retireAfterTurn = true;
      if (!worker.busy) killWorker(worker);
    }
  }

  function pickWorker({ configKey, sessionId }) {
    let best = null;
    for (const worker of workers) {
      if (worker.dead || worker.busy || worker.retireAfterTurn) continue;
      if (worker.configKey !== configKey) continue;
      if (!isSessionCompatible(worker, sessionId)) continue;
      if (!best || worker.lastUsedAt > best.lastUsedAt) best = worker;
    }
    return best;
  }

  function retireIncompatibleIdle(configKey, sessionId) {
    for (const worker of [...workers]) {
      if (worker.dead || worker.busy) continue;
      if (worker.configKey !== configKey) continue;
      if (isSessionCompatible(worker, sessionId)) continue;
      killWorker(worker);
    }
  }

  /**
   * Keep the active config plus at most `variantLimit - 1` recently used idle
   * config variants for the same agent and profile. Busy workers are counted
   * against the cap and pruned when they become idle, so concurrent turns
   * cannot let the pool exceed the cap indefinitely. Other profiles are never
   * retained as variants.
   */
  function pruneIdleVariants(agentId, keepConfigKey, profile = "") {
    const targetAgent = String(agentId || "").trim();
    const targetProfile = String(profile ?? "");
    const keepKey = String(keepConfigKey || "");
    const same = [...workers].filter(
      (worker) =>
        !worker.dead &&
        !worker.retireAfterTurn &&
        worker.agentId === targetAgent &&
        String(worker.profile ?? "") === targetProfile,
    );
    const protectedCount = same.filter(
      (worker) => worker.busy || worker.configKey === keepKey,
    ).length;
    const keepPresent = same.some((worker) => worker.configKey === keepKey);
    const reservedKeep = keepPresent ? 0 : 1;
    const allowedExtras = Math.max(0, variantLimit - protectedCount - reservedKeep);
    const extras = same
      .filter((worker) => !worker.busy && worker.configKey !== keepKey)
      .sort((a, b) => (b.lastUsedAt || 0) - (a.lastUsedAt || 0));
    for (const worker of extras.slice(allowedExtras)) killWorker(worker);
  }

  // -- public API ------------------------------------------------------------

  /**
   * Kill every idle worker that belongs to a different agent than the one we keep
   * warm. Same-agent config variants (model/profile/effort tweaks) are retained
   * briefly via `pruneIdleVariants` so switching back stays warm. Busy workers
   * are only marked for retirement so a live turn is never truncated.
   */
  function cooldownExcept(agentId, configKey) {
    const targetAgent = String(agentId || "").trim();
    let killed = 0;
    for (const worker of [...workers]) {
      if (worker.dead) continue;
      const sameAgent = !targetAgent || worker.agentId === targetAgent;
      if (sameAgent) continue;
      worker.retireAfterTurn = true;
      if (!worker.busy) {
        killWorker(worker);
        killed += 1;
      }
    }
    return killed;
  }

  async function warmup(params = {}) {
    const agentId = String(params.agentId || "").trim();
    const model = String(params.model || "").trim();
    const profile = String(params.profile || "").trim();
    const reasoning = String(params.reasoning || "").trim().toLowerCase();
    const sessionId = String(params.sessionId || "").trim();
    const fresh = params.fresh === true;

    if (!supports(agentId)) {
      return {
        ok: false,
        warm: false,
        agentId,
        mode: "unsupported",
        reason: "unsupported-agent",
        fallbackToOneShot: true,
      };
    }

    const configKey = makeWorkerConfigKey(agentId, model, profile, reasoning);
    if (fresh) retireAgentConversationWorkers(agentId);
    retireOtherProfileIdle(agentId, profile);
    const existing = [...workers].find(
      (worker) =>
        !worker.dead &&
        !worker.busy &&
        !worker.retireAfterTurn &&
        worker.configKey === configKey &&
        // `fresh` rotates past a worker that already holds a conversation so the
        // next turn starts isolated; existing no-conversation workers stay reusable.
        !(fresh && worker.hasRunTurn) &&
        // A warmup without a session id only asks "is something warm for this config?".
        (!sessionId || isSessionCompatible(worker, sessionId)),
    );
    if (existing) {
      existing.lastUsedAt = Date.now();
      armIdleTimer(existing);
      return {
        ok: true,
        warm: true,
        agentId,
        mode: existing.protocol,
        pid: existing.pid,
        reused: true,
      };
    }

    // Switching agent must not leak the previous runtime (and its MCP servers);
    // same-agent config variants stay warm within the bounded LRU cap.
    cooldownExcept(agentId, configKey);
    retireIncompatibleIdle(configKey, fresh ? "" : sessionId);
    pruneIdleVariants(agentId, configKey, profile);

    try {
      const worker = await startWorker({ agentId, model, profile, reasoning, sessionId });
      armIdleTimer(worker);
      pruneIdleVariants(agentId, configKey, profile);
      return { ok: true, warm: true, agentId, mode: worker.protocol, pid: worker.pid, reused: false };
    } catch (error) {
      return {
        ok: false,
        warm: false,
        agentId,
        mode: PROTOCOLS[agentId],
        error: error?.message || String(error),
        fallbackToOneShot: Boolean(error?.fallbackToOneShot),
      };
    }
  }

  async function runTurn(params = {}) {
    const agentId = String(params.agentId || "").trim();
    const message = typeof params.message === "string" ? params.message : "";
    const model = String(params.model || "").trim();
    const profile = String(params.profile || "").trim();
    const reasoning = String(params.reasoning || "").trim().toLowerCase();
    const sessionId = String(params.sessionId || "").trim();
    const imageFiles = Array.isArray(params.imageFiles) ? params.imageFiles : [];
    const signal = params.signal;

    if (!agentId) throw new Error("agentId is required.");
    if (!supports(agentId)) throw new Error(`Agent "${agentId}" has no persistent worker protocol.`);
    if (!message.trim()) throw new Error("message is required.");
    if (signal?.aborted) throw abortError();

    const configKey = makeWorkerConfigKey(agentId, model, profile, reasoning);
    const freshTurn = params.fresh === true || !sessionId;
    if (freshTurn) retireAgentConversationWorkers(agentId);
    retireOtherProfileIdle(agentId, profile);
    let worker = pickWorker({ configKey, sessionId });
    const usedWarmWorker = Boolean(worker);

    if (!worker) {
      // Another turn is already using the matching worker: spawn a dedicated one instead
      // of interleaving two conversations on a single stdin pipe.
      const concurrent = [...workers].some(
        (candidate) => !candidate.dead && candidate.busy && candidate.configKey === configKey,
      );
      retireIncompatibleIdle(configKey, sessionId);
      worker = await startWorker({
        agentId,
        model,
        profile,
        reasoning,
        sessionId,
        dedicated: concurrent,
        forTurn: true,
      });
      pruneIdleVariants(agentId, configKey, profile);
    } else {
      clearIdleTimer(worker);
    }

    // Bind boolean-continuation workers to the first session that requests them
    // so a later different session cannot match an unknown-session worker.
    if (
      sessionId &&
      worker.protocol === "pi-rpc" &&
      !worker.sessionId &&
      !worker.threadId &&
      !worker.spawnSessionId
    ) {
      worker.sessionId = sessionId;
    }

    const turnParams = { ...params, agentId, model, profile, reasoning, sessionId, message, imageFiles };
    const turnPromise = startTurn(worker, turnParams);

    const abortHandler = () => abortTurn(worker, worker.turn);
    if (signal) {
      signal.addEventListener("abort", abortHandler, { once: true });
      if (signal.aborted) abortHandler();
    }

    try {
      const result = await turnPromise;
      return {
        sessionId: result?.sessionId || worker.sessionId || sessionId,
        emittedAnyText: Boolean(result?.emittedAnyText),
        usedWarmWorker,
      };
    } finally {
      if (signal) signal.removeEventListener("abort", abortHandler);
      // A graceful abort owns its own grace window; do not pre-empt it here.
      if (!worker.dead && !worker.abortGraceActive && (worker.dedicated || worker.retireAfterTurn)) {
        killWorker(worker);
      }
    }
  }

  async function shutdownAll() {
    const targets = [...new Set([...workers, ...draining])];
    for (const worker of targets) {
      worker.retireAfterTurn = true;
      killWorker(worker);
      // Closing stdin lets cooperative CLIs exit on their own before SIGKILL.
      try {
        worker.child?.stdin?.end();
      } catch {
        /* ignore */
      }
    }
    await Promise.all(
      targets.map(
        (worker) =>
          new Promise((resolve) => {
            if (worker.dead || !worker.child) {
              resolve();
              return;
            }
            const timer = unrefTimer(setTimeout(resolve, KILL_GRACE_MS + 400));
            worker.child.once("close", () => {
              clearTimer(timer);
              resolve();
            });
          }),
      ),
    );
    for (const worker of targets) {
      clearIdleTimer(worker);
      settlePendingRpcs(
        worker,
        fallbackError(`${AGENT_LABELS[worker.agentId] || worker.agentId} worker was shut down.`),
      );
    }
    workers.clear();
    draining.clear();
    return targets.length;
  }

  function getStats() {
    const list = [...workers]
      .filter((worker) => !worker.dead && !worker.terminating)
      .map((worker) => ({
        agentId: worker.agentId,
        configKey: worker.configKey,
        profile: worker.profile,
        protocol: worker.protocol,
        pid: worker.pid,
        busy: worker.busy,
        idle: !worker.busy,
        hasRunTurn: worker.hasRunTurn,
        sessionId: worker.sessionId,
        threadId: worker.threadId,
        initialized: worker.initialized,
        dedicated: worker.dedicated,
        retireAfterTurn: worker.retireAfterTurn,
        spawnSessionId: worker.spawnSessionId,
        idleAgeMs: worker.busy ? 0 : Date.now() - worker.lastUsedAt,
      }));
    return {
      total: list.length,
      active: list.filter((worker) => worker.busy).length,
      idle: list.filter((worker) => !worker.busy).length,
      terminating: [...workers].filter((worker) => !worker.dead && worker.terminating).length,
      warm: list.length > 0,
      workers: list,
    };
  }

  return {
    supports,
    warmup,
    runTurn,
    cooldownExcept,
    shutdownAll,
    getStats,
  };
}
