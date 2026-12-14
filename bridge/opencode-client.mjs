/**
 * OpenCode server client (zero dependencies, Node 18+).
 *
 * Provides:
 *  - a managed `opencode serve` lifecycle that reuses an already-running
 *    external server only when it can be authenticated (or the operator
 *    explicitly opts in to an unauthenticated one), single-flight boots, and
 *    never kills an external server;
 *  - process-group lifecycle for the managed server (SIGTERM, then SIGKILL);
 *  - Basic-auth header construction matching OPENCODE_SERVER_PASSWORD;
 *  - `provider/model[#variant]` parsing that respects local providers;
 *  - true SSE streaming from `/event` + `/prompt_async`, with automatic
 *    fallback to the synchronous `/message` endpoint.
 */

import { spawn as nodeSpawn } from "node:child_process";
import { existsSync } from "node:fs";
import net from "node:net";
import path from "node:path";

const HOST = "127.0.0.1";
const DEFAULT_EXTERNAL_URL = "http://127.0.0.1:4096";
const HEALTH_PATH = "/global/health";
const DEFAULT_WAIT_MS = 4500;
const PROBE_TIMEOUT_MS = 700;
const QUICK_PROBE_TIMEOUT_MS = 300;
const HEALTH_PROBE_TIMEOUT_MS = 400;
const POLL_INTERVAL_MS = 150;
const MAX_BUDGET_MS = 10 * 60 * 1000;
const ABORT_POST_TIMEOUT_MS = 1500;
const MAX_TOOL_LABEL_LENGTH = 80;
const MAX_ERROR_BODY_LENGTH = 400;
/** Grace period before the managed server's process group is SIGKILLed. */
const KILL_ESCALATION_MS = 350;
/** Opt-in escape hatch for adopting an unauthenticated loopback OpenCode server. */
const INSECURE_ADOPT_ENV = "BPA_ADOPT_UNAUTHENTICATED_OPENCODE";
const INSECURE_ADOPT_REFUSED = "OPENCODE_INSECURE_EXTERNAL_REFUSED";

/** Providers that do not support reasoning variants at all. */
const LOCAL_PROVIDERS = new Set(["ollama", "llamacpp", "llama-cpp", "lmstudio"]);
/** Reasoning efforts OpenCode exposes as model variants. */
const OPENCODE_VARIANTS = new Set(["low", "medium", "high", "max"]);

const noop = () => {};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function toCallback(fn) {
  return typeof fn === "function" ? fn : noop;
}

function isTruthyFlag(value) {
  return /^(1|true|yes|on)$/i.test(String(value ?? "").trim());
}

function defaultWarn(message) {
  try {
    process.stderr.write(`[opencode-client] ${message}\n`);
  } catch {
    /* stderr unavailable: never fail a boot over a warning */
  }
}

function is2xx(status) {
  return status >= 200 && status < 300;
}

function statusOf(probe) {
  if (!probe) return 0;
  if (typeof probe === "number") return probe;
  if (typeof probe.status === "number") return probe.status;
  if (probe.reachable === true) return 200;
  return 0;
}

function toBudget(value, fallback = DEFAULT_WAIT_MS) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(n, MAX_BUDGET_MS);
}

function truncateText(value, max = MAX_ERROR_BODY_LENGTH) {
  const text = String(value ?? "").trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function errorText(err) {
  if (!err) return "unknown error";
  if (typeof err === "string") return err;
  return String(err.message || err.name || err);
}

function sanitizeHeaderName(name) {
  const clean = String(name ?? "").replace(/[^A-Za-z0-9-]/g, "");
  return clean;
}

function sanitizeHeaderValue(value) {
  return String(value ?? "").replace(/[\r\n\0]/g, "").trim();
}

export function createAbortError(message = "The operation was aborted.") {
  if (typeof DOMException === "function") {
    try {
      return new DOMException(message, "AbortError");
    } catch {
      /* fall through to plain Error */
    }
  }
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

/**
 * Build request headers, adding HTTP Basic auth when a server password is set.
 * Header names/values are sanitized so a hostile password cannot inject headers.
 */
export function buildOpenCodeAuthHeaders(password, extra = {}) {
  const headers = {};
  if (extra && typeof extra === "object") {
    for (const [key, value] of Object.entries(extra)) {
      if (value === undefined || value === null) continue;
      const name = sanitizeHeaderName(key);
      if (!name) continue;
      headers[name] = sanitizeHeaderValue(value);
    }
  }
  const secret = sanitizeHeaderValue(password);
  if (secret) {
    headers.Authorization = `Basic ${Buffer.from(`opencode:${secret}`, "utf8").toString("base64")}`;
  }
  return headers;
}

// ---------------------------------------------------------------------------
// Model parsing
// ---------------------------------------------------------------------------

/**
 * Split `provider/model` (optionally `provider/model#variant`) into its parts.
 * A reasoning effort is only folded in as a variant for non-local providers.
 */
export function parseOpenCodeModel(rawModel, reasoning = "") {
  const raw = String(rawModel ?? "").trim();
  if (!raw) return { providerID: "", modelID: "", variant: "" };

  let base = raw;
  let variant = "";
  const hashAt = base.indexOf("#");
  if (hashAt > 0) {
    variant = base.slice(hashAt + 1).trim().toLowerCase();
    base = base.slice(0, hashAt).trim();
  }

  const slashAt = base.indexOf("/");
  const providerID = slashAt > 0 ? base.slice(0, slashAt).trim() : "";
  const modelID = slashAt > 0 ? base.slice(slashAt + 1).trim() : base;

  if (!modelID) return { providerID: "", modelID: "", variant: "" };
  if (variant && !/^[a-z0-9._-]{1,32}$/.test(variant)) variant = "";

  const isLocal = Boolean(providerID) && LOCAL_PROVIDERS.has(providerID.toLowerCase());
  if (!variant && providerID && !isLocal) {
    const effort = String(reasoning ?? "").trim().toLowerCase();
    if (OPENCODE_VARIANTS.has(effort)) variant = effort;
  }

  return { providerID, modelID, variant };
}

function mimeFromDataUrl(dataUrl) {
  const match = /^data:([^;,]+)[;,]/.exec(String(dataUrl || ""));
  return match ? match[1].trim().toLowerCase() : "";
}

function extFromMime(mimeType) {
  switch (String(mimeType || "").toLowerCase()) {
    case "image/jpeg":
    case "image/jpg":
      return "jpg";
    case "image/webp":
      return "webp";
    case "image/png":
      return "png";
    default:
      return "png";
  }
}

function buildPromptBody({ message, model, reasoning, profile, imageFiles }) {
  const parts = [];
  const images = Array.isArray(imageFiles) ? imageFiles : [];
  let index = 0;
  for (const image of images) {
    if (!image || typeof image !== "object") continue;
    const dataUrl = typeof image.dataUrl === "string" ? image.dataUrl.trim() : "";
    if (!dataUrl) continue;
    const mimeType = String(image.mimeType || mimeFromDataUrl(dataUrl) || "image/png");
    const ext = String(image.ext || extFromMime(mimeType));
    index += 1;
    parts.push({
      type: "file",
      mime: mimeType,
      filename: `screenshot-${index}.${ext}`,
      url: dataUrl,
    });
  }
  parts.push({ type: "text", text: String(message ?? "") });

  const body = { parts };

  const agent = String(profile ?? "").trim();
  if (agent) body.agent = agent;

  const parsed = parseOpenCodeModel(model, reasoning);
  if (parsed.providerID && parsed.modelID) {
    body.model = { providerID: parsed.providerID, modelID: parsed.modelID };
  }
  // OpenCode's prompt API takes the reasoning variant at the top level.
  if (parsed.variant) body.variant = parsed.variant;

  return body;
}

// ---------------------------------------------------------------------------
// SSE parsing
// ---------------------------------------------------------------------------

function createSseParser(onEvent) {
  let buffer = "";
  let dataLines = [];

  const emit = () => {
    if (!dataLines.length) return;
    const payload = dataLines.join("\n").trim();
    dataLines = [];
    if (!payload || payload === "[DONE]") return;
    let parsed;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return;
    }
    onEvent(parsed);
  };

  const handleLine = (line) => {
    if (line === "") {
      emit();
      return;
    }
    if (line.startsWith(":")) return; // comment / heart-beat
    const colonAt = line.indexOf(":");
    const field = colonAt === -1 ? line : line.slice(0, colonAt);
    let value = colonAt === -1 ? "" : line.slice(colonAt + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") dataLines.push(value);
    // `event:`, `id:` and `retry:` carry no payload we need.
  };

  return {
    push(chunk) {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        let line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        handleLine(line);
      }
    },
    end() {
      if (buffer) {
        let line = buffer;
        buffer = "";
        if (line.endsWith("\r")) line = line.slice(0, -1);
        handleLine(line);
      }
      handleLine("");
    },
  };
}

async function cancelBody(res) {
  if (!res || !res.body) return;
  try {
    await res.body.cancel();
  } catch {
    /* already consumed/closed */
  }
}

function readableError(err, fallback) {
  if (!err) return new Error(fallback);
  if (typeof err === "string") return new Error(`${fallback}: ${truncateText(err)}`);
  const message =
    err.data?.message || err.message || err.error?.message || err.error || err.name || err.type || "";
  const text = truncateText(message);
  return new Error(text ? `${fallback}: ${text}` : fallback);
}

// ---------------------------------------------------------------------------
// Streaming chat
// ---------------------------------------------------------------------------

/**
 * Stream one prompt through an OpenCode server.
 *
 * @returns {Promise<{ sessionId: string, emittedText: boolean }>}
 */
export async function streamOpenCodeServerChat(options = {}) {
  const {
    baseUrl,
    password = "",
    message = "",
    sessionId = "",
    model = "",
    reasoning = "",
    profile = "",
    imageFiles = [],
    signal,
    onSessionId,
    onDelta,
    onStatus,
  } = options || {};

  const base = String(baseUrl ?? "").trim().replace(/\/+$/, "");
  if (!base) throw new Error("OpenCode server base URL is required.");

  const emitSession = toCallback(onSessionId);
  const emitDelta = toCallback(onDelta);
  const emitStatus = toCallback(onStatus);

  const callerSignal = signal && typeof signal === "object" ? signal : null;
  if (callerSignal?.aborted) throw createAbortError();

  const jsonHeaders = buildOpenCodeAuthHeaders(password, {
    "Content-Type": "application/json",
    Accept: "application/json",
  });
  const sseHeaders = buildOpenCodeAuthHeaders(password, {
    Accept: "text/event-stream",
    "Cache-Control": "no-cache",
  });

  const streamController = new AbortController();
  const streamSignal = streamController.signal;

  let emittedText = false;
  const pushDelta = (text) => {
    if (!text) return;
    emittedText = true;
    try {
      emitDelta(text);
    } catch {
      /* listener failures must not break the stream */
    }
  };
  const pushStatus = (text) => {
    try {
      emitStatus(text);
    } catch {
      /* ignore */
    }
  };
  const emitSessionSafely = (sid) => {
    try {
      emitSession(sid);
    } catch {
      /* ignore */
    }
  };

  /** Text already emitted per part id (avoids delta/snapshot duplication). */
  const partTextByKey = new Map();
  const userMessageIds = new Set();
  const seenToolCalls = new Set();

  let activeSid = "";
  let finished = false;
  let taskDone = false;
  let selfAborted = false;
  let readerRef = null;

  let resolveDone;
  let rejectDone;
  const donePromise = new Promise((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  donePromise.catch(() => {});

  const finish = () => {
    if (finished) return;
    finished = true;
    resolveDone();
  };
  const fail = (err) => {
    if (finished) return;
    finished = true;
    rejectDone(err);
  };

  let abortPostPromise = null;
  const postAbort = () => {
    if (abortPostPromise) return abortPostPromise;
    const target = activeSid;
    if (!target) return Promise.resolve();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ABORT_POST_TIMEOUT_MS);
    abortPostPromise = fetch(`${base}/session/${encodeURIComponent(target)}/abort`, {
      method: "POST",
      headers: jsonHeaders,
      body: "{}",
      redirect: "manual",
      signal: controller.signal,
    })
      .then(() => undefined, () => undefined)
      .finally(() => clearTimeout(timer));
    return abortPostPromise;
  };

  const abortNow = () => {
    if (selfAborted) return;
    selfAborted = true;
    try {
      streamController.abort();
    } catch {
      /* ignore */
    }
    if (!taskDone) void postAbort();
  };
  const onCallerAbort = () => {
    if (taskDone) return;
    abortNow();
  };
  if (callerSignal?.addEventListener) {
    callerSignal.addEventListener("abort", onCallerAbort, { once: true });
  }

  const stopReader = async () => {
    const reader = readerRef;
    readerRef = null;
    finish();
    if (!reader) return;
    try {
      await reader.cancel();
    } catch {
      /* ignore */
    }
  };

  /** Append delta text, tracking the running text so snapshots can be diffed. */
  const applyDelta = (key, delta) => {
    if (!delta) return "";
    const prev = partTextByKey.get(key) || "";
    partTextByKey.set(key, prev + delta);
    return delta;
  };

  /** Emit only the unseen suffix of a full-text snapshot. */
  const applySnapshot = (key, fullText) => {
    const prev = partTextByKey.get(key) || "";
    if (fullText === prev) return "";
    if (fullText.startsWith(prev)) {
      partTextByKey.set(key, fullText);
      return fullText.slice(prev.length);
    }
    // Diverged (retry/regeneration) or stale snapshot: resync without emitting.
    partTextByKey.set(key, fullText.length > prev.length ? fullText : prev);
    return "";
  };

  const handleEvent = (raw) => {
    if (finished || !raw || typeof raw !== "object") return;

    let event = raw;
    if (raw.payload && typeof raw.payload === "object" && typeof raw.payload.type === "string") {
      event = raw.payload; // global `/event` wrapper: { directory, payload }
    }

    const type = String(event.type || "");
    if (!type) return;
    const props = event.properties && typeof event.properties === "object" ? event.properties : {};
    const sessionOf = (value) => String(value || "");

    if (type === "session.error") {
      const eventSid = sessionOf(props.sessionID || props.session?.id);
      if (eventSid && eventSid !== activeSid) return;
      fail(readableError(props.error, "OpenCode session error"));
      return;
    }

    if (type === "session.idle") {
      const eventSid = sessionOf(props.sessionID || props.session?.id);
      if (eventSid && eventSid !== activeSid) return;
      finish();
      return;
    }

    if (type === "session.status") {
      const eventSid = sessionOf(props.sessionID || props.session?.id);
      if (eventSid && eventSid !== activeSid) return;
      const statusType = String(props.status?.type || props.status || "");
      if (statusType === "idle") finish();
      return;
    }

    if (type === "message.updated") {
      const info = props.info || props.message || {};
      const eventSid = sessionOf(info.sessionID || props.sessionID);
      if (eventSid && eventSid !== activeSid) return;
      const role = String(info.role || "");
      const messageId = String(info.id || info.messageID || "");
      if (role === "user") {
        if (messageId) userMessageIds.add(messageId);
        return;
      }
      if (role === "assistant") {
        if (info.error) {
          fail(readableError(info.error, "OpenCode message error"));
        }
        return;
      }
      return;
    }

    if (type === "message.part.delta") {
      const eventSid = sessionOf(props.sessionID);
      if (eventSid && eventSid !== activeSid) return;
      const messageId = String(props.messageID || "");
      if (messageId && userMessageIds.has(messageId)) return;
      const field = String(props.field || "");
      if (field && field !== "text") return;
      const delta = typeof props.delta === "string" ? props.delta : "";
      if (!delta) return;
      const key = String(props.partID || `msg:${messageId}`);
      pushDelta(applyDelta(key, delta));
      return;
    }

    if (type === "message.part.updated") {
      const part = props.part;
      if (!part || typeof part !== "object") return;
      const eventSid = sessionOf(part.sessionID || props.sessionID);
      if (eventSid && eventSid !== activeSid) return;
      const messageId = String(part.messageID || "");
      if (messageId && userMessageIds.has(messageId)) return;
      if (part.synthetic === true || part.ignored === true) return;

      const partId = String(part.id || "");

      if (part.type === "text") {
        const fullText = typeof part.text === "string" ? part.text : "";
        if (!fullText) return;
        pushDelta(applySnapshot(partId || `msg:${messageId}`, fullText));
        return;
      }

      if (part.type === "tool") {
        const callId = String(part.callID || part.id || `${messageId}:${part.tool || "tool"}`);
        if (seenToolCalls.has(callId)) return;
        const stateStatus = String(part.state?.status || "");
        if (stateStatus && stateStatus !== "pending" && stateStatus !== "running") return;
        seenToolCalls.add(callId);
        const label = truncateText(part.tool || part.state?.title || part.title || "tool", MAX_TOOL_LABEL_LENGTH);
        pushStatus(`Using tool: ${label}`);
      }
    }
  };

  const pump = (reader) => {
    readerRef = reader;
    const parser = createSseParser(handleEvent);
    const decoder = new TextDecoder();
    (async () => {
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          if (finished) return;
          parser.push(decoder.decode(chunk.value, { stream: true }));
          if (finished) return;
        }
        if (!finished) {
          parser.push(decoder.decode());
          parser.end();
        }
      } catch (err) {
        if (finished) return;
        if (selfAborted || callerSignal?.aborted || err?.name === "AbortError") {
          fail(createAbortError());
        } else {
          fail(new Error(`OpenCode event stream failed: ${errorText(err)}`));
        }
        return;
      }
      if (!finished) finish();
    })();
  };

  const promptBody = buildPromptBody({ message, model, reasoning, profile, imageFiles });

  const createSession = async () => {
    const res = await fetch(`${base}/session`, {
      method: "POST",
      headers: jsonHeaders,
      body: "{}",
      redirect: "manual",
      signal: streamSignal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(
        `OpenCode session creation failed (HTTP ${res.status})${text ? `: ${truncateText(text)}` : ""}`,
      );
    }
    const data = await res.json().catch(() => null);
    const id = String(data?.id || data?.sessionID || data?.session?.id || "").trim();
    if (!id) throw new Error("OpenCode returned no session id.");
    return id;
  };

  const emitResponseText = (data) => {
    if (!data) return;
    const parts = Array.isArray(data)
      ? data
      : Array.isArray(data.parts)
        ? data.parts
        : Array.isArray(data.info?.parts)
          ? data.info.parts
          : Array.isArray(data.message?.parts)
            ? data.message.parts
            : [];
    const info = Array.isArray(data) ? {} : data.info || data.message || {};
    const messageId = String(info.id || info.messageID || "");
    if (messageId && userMessageIds.has(messageId)) return;
    for (const part of parts) {
      if (!part || part.type !== "text") continue;
      if (typeof part.text !== "string" || !part.text) continue;
      if (part.synthetic === true || part.ignored === true) continue;
      const key = `sync:${String(part.id || part.messageID || "text")}`;
      pushDelta(applySnapshot(key, part.text));
    }
  };

  const runSyncFallback = async (startSid) => {
    let target = startSid;
    let recovered = false;
    for (;;) {
      if (selfAborted || callerSignal?.aborted) throw createAbortError();
      let res;
      try {
        res = await fetch(`${base}/session/${encodeURIComponent(target)}/message`, {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify(promptBody),
          redirect: "manual",
          signal: streamSignal,
        });
      } catch (err) {
        if (selfAborted || callerSignal?.aborted) throw createAbortError();
        throw new Error(`OpenCode request failed: ${errorText(err)}`);
      }

      if (res.status === 404) {
        await cancelBody(res);
        if (!recovered) {
          recovered = true;
          target = await createSession();
          activeSid = target;
          emitSessionSafely(target);
          continue;
        }
        throw new Error("OpenCode server does not support this session (HTTP 404).");
      }
      if (res.status === 405) {
        await cancelBody(res);
        throw new Error("OpenCode server does not support message delivery (HTTP 405).");
      }
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(
          `OpenCode message failed (HTTP ${res.status})${text ? `: ${truncateText(text)}` : ""}`,
        );
      }

      const data = await res.json().catch(() => null);
      emitResponseText(data);
      return { sessionId: target, emittedText };
    }
  };

  try {
    let sid = String(sessionId ?? "").trim();
    let reused = sid.startsWith("ses");
    if (!reused) {
      sid = await createSession();
      emitSessionSafely(sid);
    }
    activeSid = sid;

    if (selfAborted || callerSignal?.aborted) throw createAbortError();

    // Open the SSE stream *before* prompting so no early events are missed.
    let reader = null;
    try {
      const sseRes = await fetch(`${base}/event`, {
        method: "GET",
        headers: sseHeaders,
        redirect: "manual",
        signal: streamSignal,
      });
      const contentType = String(sseRes.headers?.get?.("content-type") || "");
      if (sseRes.status === 200 && /text\/event-stream/i.test(contentType) && sseRes.body) {
        reader = sseRes.body.getReader();
      } else {
        await cancelBody(sseRes);
      }
    } catch (err) {
      if (selfAborted || callerSignal?.aborted) throw createAbortError();
      reader = null;
    }

    if (!reader) {
      return await runSyncFallback(sid);
    }

    pump(reader);

    let useFallback = false;
    let recovered = false;
    for (;;) {
      let res;
      try {
        res = await fetch(`${base}/session/${encodeURIComponent(sid)}/prompt_async`, {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify(promptBody),
          redirect: "manual",
          signal: streamSignal,
        });
      } catch (err) {
        if (selfAborted || callerSignal?.aborted) throw createAbortError();
        useFallback = true;
        break;
      }

      if (res.status === 404) {
        await cancelBody(res);
        if (reused && !recovered) {
          // The remembered session is gone: create a fresh one and retry.
          recovered = true;
          reused = false;
          sid = await createSession();
          activeSid = sid;
          emitSessionSafely(sid);
          continue;
        }
        useFallback = true;
        break;
      }
      if (res.status === 405) {
        await cancelBody(res);
        useFallback = true;
        break;
      }
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        await stopReader();
        throw new Error(
          `OpenCode prompt failed (HTTP ${res.status})${text ? `: ${truncateText(text)}` : ""}`,
        );
      }

      await cancelBody(res);
      break;
    }

    if (useFallback) {
      await stopReader();
      return await runSyncFallback(sid);
    }

    await donePromise;
    return { sessionId: sid, emittedText };
  } finally {
    taskDone = true;
    if (callerSignal?.removeEventListener) {
      callerSignal.removeEventListener("abort", onCallerAbort);
    }
    try {
      streamController.abort();
    } catch {
      /* ignore */
    }
  }
}

// ---------------------------------------------------------------------------
// Server lifecycle
// ---------------------------------------------------------------------------

function defaultProbeHttp(target, timeoutMs = PROBE_TIMEOUT_MS, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
  const headers = options && typeof options === "object" ? options.headers : null;
  const init = { signal: controller.signal, cache: "no-store", redirect: "manual" };
  if (headers && typeof headers === "object" && Object.keys(headers).length > 0) init.headers = headers;
  return fetch(target, init)
    .then(async (res) => ({
      reachable: res.status >= 200 && res.status < 500,
      status: res.status,
      text: await res.text().catch(() => ""),
    }))
    .catch(() => ({ reachable: false, status: 0, text: "" }))
    .finally(() => clearTimeout(timer));
}

function defaultFindFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once("error", reject);
    srv.listen(0, HOST, () => {
      const address = srv.address();
      const port = address && typeof address === "object" ? address.port : 0;
      srv.close(() => resolve(String(port)));
    });
  });
}

function defaultFindBinary(names = ["opencode"]) {
  const dirs = String(process.env.PATH || "")
    .split(path.delimiter)
    .filter(Boolean);
  for (const name of names) {
    for (const dir of dirs) {
      const candidate = path.join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function defaultBuildServerEnv({ password = "" } = {}) {
  const env = { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" };
  if (password) {
    env.OPENCODE_SERVER_PASSWORD = password;
    env.OPENCODE_PASSWORD = password;
  }
  return env;
}

/**
 * Signal a managed child's whole process group on POSIX (the child is spawned
 * detached, so it is the group leader). Falls back to the direct child on
 * Windows, when the group is already gone (`ESRCH`), or when it is not the
 * group leader.
 */
function signalProcessTree(proc, signal) {
  if (!proc) return false;
  const pid = proc.pid;
  if (process.platform !== "win32" && Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(-pid, signal);
      return true;
    } catch {
      /* group already gone or not a leader: fall back to the direct child */
    }
  }
  if (typeof proc.kill !== "function") return false;
  try {
    proc.kill(signal);
    return true;
  } catch {
    return false;
  }
}

/**
 * Terminate a managed server and any children it forked: SIGTERM to the whole
 * process group, then a non-blocking SIGKILL escalation after a short grace
 * period (the group is signalled even if the leader already exited, so a
 * grandchild that ignores SIGTERM cannot survive).
 */
function killProc(proc) {
  if (!proc) return;
  signalProcessTree(proc, "SIGTERM");
  if (process.platform === "win32") return;
  const pid = proc.pid;
  if (!Number.isInteger(pid) || pid <= 0) return;
  const timer = setTimeout(() => signalProcessTree(proc, "SIGKILL"), KILL_ESCALATION_MS);
  if (typeof timer.unref === "function") timer.unref();
}

/**
 * Create a manager for a background `opencode serve` instance.
 *
 * An already-running external OpenCode server (default `:4096`) is adopted
 * only when the manager can prove it authenticates with the configured
 * password, or when the operator explicitly opts in to an unauthenticated
 * loopback server (`BPA_ADOPT_UNAUTHENTICATED_OPENCODE=1` / option
 * `allowUnauthenticatedAdopt: true`). Otherwise a managed server with an
 * ephemeral password is spawned on a free loopback port. Boots are
 * single-flighted and only a subprocess the manager spawned itself is stopped.
 */
export function createOpenCodeManager(options = {}) {
  const {
    findBinary = defaultFindBinary,
    probeHttp = defaultProbeHttp,
    findFreePort = defaultFindFreePort,
    buildServerEnv = defaultBuildServerEnv,
    spawnProcess = nodeSpawn,
    homeDir = process.cwd(),
    password = process.env.OPENCODE_SERVER_PASSWORD || "",
    externalUrl = DEFAULT_EXTERNAL_URL,
    autoSpawn = true,
    allowUnauthenticatedAdopt,
    warn = defaultWarn,
  } = options || {};

  const serverPassword = String(password ?? "");
  const externalBase = String(externalUrl || DEFAULT_EXTERNAL_URL).trim().replace(/\/+$/, "");
  const canSpawn = autoSpawn !== false;
  const allowInsecureAdopt =
    typeof allowUnauthenticatedAdopt === "boolean"
      ? allowUnauthenticatedAdopt
      : isTruthyFlag(process.env[INSECURE_ADOPT_ENV]);
  const warnFn = typeof warn === "function" ? warn : defaultWarn;

  let managedProc = null;
  let managedUrl = "";
  let managedReady = false;
  let externalAdopted = false;
  let externalPassword = "";
  let bootPromise = null;
  let generation = 0;

  const hasManagedServer = () => managedReady && Boolean(managedUrl) && Boolean(managedProc);

  const snapshot = () => {
    if (hasManagedServer()) {
      return { ready: true, url: managedUrl, password: serverPassword, managed: true };
    }
    if (externalAdopted) {
      return { ready: true, url: externalBase, password: externalPassword, managed: false };
    }
    return { ready: false, url: "", password: "", managed: false };
  };

  const adoptExternal = (passwordUsed = "") => {
    externalAdopted = true;
    externalPassword = String(passwordUsed ?? "");
  };

  /** Clear refusal: never silently fall back to an unauthenticated listener. */
  const refusedSnapshot = (reason) => ({
    ready: false,
    url: "",
    password: "",
    managed: false,
    error: {
      code: INSECURE_ADOPT_REFUSED,
      message: reason,
    },
  });

  const clearManaged = (proc) => {
    if (proc && managedProc !== proc) return;
    managedProc = null;
    managedReady = false;
    managedUrl = "";
  };

  const resolveServerEnv = () => {
    let env = null;
    if (typeof buildServerEnv === "function") {
      try {
        env = buildServerEnv({ password: serverPassword, homeDir, env: { ...process.env } });
      } catch {
        env = null;
      }
    }
    if (!env || typeof env !== "object") env = defaultBuildServerEnv({ password: serverPassword });
    env = { ...env };
    if (serverPassword) {
      if (!env.OPENCODE_SERVER_PASSWORD) env.OPENCODE_SERVER_PASSWORD = serverPassword;
      if (!env.OPENCODE_PASSWORD) env.OPENCODE_PASSWORD = serverPassword;
    }
    return env;
  };

  const probeStatus = async (path, timeoutMs, headers) => {
    const probe = await probeHttp(
      `${externalBase}${path}`,
      timeoutMs,
      headers && Object.keys(headers).length > 0 ? { headers } : undefined,
    );
    return statusOf(probe);
  };

  /** First definitive answer from a read-only endpoint: open, locked, or unknown. */
  const probeAccess = async (timeoutMs, headers) => {
    for (const route of ["/session", "/agent"]) {
      const status = await probeStatus(route, timeoutMs, headers);
      if (is2xx(status)) return "open";
      if (status === 401 || status === 403) return "locked";
    }
    return "unknown";
  };

  /**
   * Classify an already-running external server without adopting it.
   *
   * Returns `{ status: "adopt", password }`, `{ status: "refused", reason }`
   * (a healthy listener we will not trust), or `{ status: "absent" }`.
   */
  const probeExternalAccess = async (timeoutMs) => {
    const authHeaders = serverPassword ? buildOpenCodeAuthHeaders(serverPassword) : null;

    let healthOk = is2xx(await probeStatus(HEALTH_PATH, timeoutMs));
    if (!healthOk && authHeaders) {
      healthOk = is2xx(await probeStatus(HEALTH_PATH, timeoutMs, authHeaders));
    }
    if (!healthOk) return { status: "absent" };

    const anonymous = await probeAccess(timeoutMs);

    if (anonymous === "open") {
      // The listener answers without credentials: any local user could be
      // behind it, so adoption needs an explicit, audited opt-in.
      if (!allowInsecureAdopt) {
        const reason =
          `Refusing to adopt the unauthenticated OpenCode server at ${externalBase}. ` +
          `Start it with OPENCODE_SERVER_PASSWORD, or set ${INSECURE_ADOPT_ENV}=1 ` +
          "(allowUnauthenticatedAdopt: true) only if you trust every local user.";
        warnFn(reason);
        return { status: "refused", reason };
      }
      warnFn(
        `Adopting the unauthenticated OpenCode server at ${externalBase} because ` +
          `${INSECURE_ADOPT_ENV} is set: any local process can send prompts to it and read screenshots.`,
      );
      return { status: "adopt", password: "" };
    }

    if (anonymous === "locked") {
      if (!authHeaders) {
        return {
          status: "refused",
          reason: `The OpenCode server at ${externalBase} requires authentication but no password is configured.`,
        };
      }
      // Only adopt when our configured password is actually accepted.
      const authenticated = await probeAccess(timeoutMs, authHeaders);
      if (authenticated === "open") return { status: "adopt", password: serverPassword };
      return {
        status: "refused",
        reason: `The OpenCode server at ${externalBase} rejected the configured OpenCode password.`,
      };
    }

    return {
      status: "refused",
      reason: `Refusing to adopt the OpenCode server at ${externalBase}: its authentication could not be verified.`,
    };
  };

  /** Probe, and adopt on success. Never adopts an unverified server. */
  const probeAndAdopt = async (timeoutMs) => {
    const result = await probeExternalAccess(timeoutMs);
    if (result.status === "adopt") adoptExternal(result.password);
    return result;
  };

  const waitForBoot = async (budget) => {
    const boot = bootPromise;
    if (!boot) return;
    if (!(budget > 0)) return;
    let timer = null;
    try {
      await Promise.race([
        boot.then(
          () => undefined,
          () => undefined,
        ),
        new Promise((resolve) => {
          timer = setTimeout(resolve, budget);
          if (typeof timer.unref === "function") timer.unref();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const startBoot = (waitMs) => {
    if (bootPromise) return bootPromise;
    const budget = toBudget(waitMs);
    const gen = generation;

    const run = Promise.resolve().then(async () => {
      let proc = null;
      try {
        const bin = typeof findBinary === "function" ? findBinary(["opencode"]) : null;
        if (!bin) return snapshot();

        const port = await (typeof findFreePort === "function" ? findFreePort() : defaultFindFreePort());
        if (gen !== generation) return snapshot();

        const targetUrl = `http://${HOST}:${port}`;
        const env = resolveServerEnv();

        proc = spawnProcess(String(bin), ["serve", "--hostname", HOST, "--port", String(port)], {
          cwd: homeDir,
          env,
          detached: process.platform !== "win32",
          stdio: "ignore",
        });

        managedProc = proc;
        managedUrl = targetUrl;
        managedReady = false;
        externalAdopted = false;
        externalPassword = "";

        if (proc && typeof proc.on === "function") {
          proc.on("exit", () => clearManaged(proc));
          proc.on("error", () => clearManaged(proc));
        }

        const deadline = Date.now() + budget;
        while (Date.now() < deadline) {
          if (gen !== generation || managedProc !== proc) {
            killProc(proc);
            return snapshot();
          }
          const status = statusOf(await probeHttp(`${targetUrl}${HEALTH_PATH}`, HEALTH_PROBE_TIMEOUT_MS));
          if (is2xx(status)) {
            if (gen !== generation || managedProc !== proc) {
              killProc(proc);
              return snapshot();
            }
            managedReady = true;
            return snapshot();
          }
          await sleep(POLL_INTERVAL_MS);
        }
      } catch {
        /* warmup failures are non-fatal: a cold standalone run still works */
      }
      return snapshot();
    });

    bootPromise = run;
    run
      .finally(() => {
        if (bootPromise === run) bootPromise = null;
      })
      .catch(() => {});
    return run;
  };

  const ensureReady = async ({ waitMs = DEFAULT_WAIT_MS } = {}) => {
    const budget = toBudget(waitMs);

    if (hasManagedServer()) return snapshot();

    if (bootPromise) {
      await waitForBoot(budget);
      if (hasManagedServer()) return snapshot();
    }

    const external = await probeAndAdopt(PROBE_TIMEOUT_MS);
    if (external.status === "adopt") return snapshot();
    if (external.status === "refused" && !canSpawn) return refusedSnapshot(external.reason);

    await startBoot(budget);
    if (hasManagedServer()) return snapshot();

    return snapshot();
  };

  const getReadyOrAwait = async ({ maxWaitMs = DEFAULT_WAIT_MS } = {}) => {
    const budget = toBudget(maxWaitMs);

    if (hasManagedServer()) return snapshot();

    if (bootPromise) {
      await waitForBoot(budget);
      if (hasManagedServer()) return snapshot();
    }

    const external = await probeAndAdopt(QUICK_PROBE_TIMEOUT_MS);
    if (external.status === "adopt") return snapshot();
    if (external.status === "refused" && !canSpawn) return refusedSnapshot(external.reason);

    return ensureReady({ waitMs: budget });
  };

  const stop = () => {
    generation += 1;
    const proc = managedProc;
    managedProc = null;
    managedReady = false;
    managedUrl = "";
    externalAdopted = false;
    externalPassword = "";
    bootPromise = null;
    killProc(proc);
  };

  const getState = () => {
    const state = snapshot();
    return {
      ready: state.ready,
      url: state.url,
      managed: state.managed,
      booting: Boolean(bootPromise),
    };
  };

  return { ensureReady, getReadyOrAwait, stop, getState };
}
