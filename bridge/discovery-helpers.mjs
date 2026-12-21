/**
 * Discovery helpers (zero dependencies).
 *
 * Two independently useful pieces:
 *
 * - {@link createStaleWhileRevalidateCache}: a TTL cache that serves stale data
 *   immediately while refreshing once in the background, with a throttle for
 *   explicit `force` refreshes.
 * - {@link createFastBrowseDiscoverer}: the `/api/browse/status` fast path. The
 *   side panel polls status every 1-4s, so it must never spawn
 *   `browse status --json` on a poll: the relay is probed over HTTP and the
 *   expensive CLI setup metadata is cached for `setupTtlMs`.
 */

import { spawn } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  statSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { ARDIA_PROBE_NONCE_PATTERN, isValidArdiaProbeNonce } from "../lib/ardia.js";

export const DEFAULT_RELAY_URL = "http://127.0.0.1:19988/extension/status";
export const DEFAULT_SETUP_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_MIN_FORCE_INTERVAL_MS = 2000;

const BROWSE_BINARIES = ["browse", "opencode-browse"];
const NOT_INSTALLED_NEXT_STEP = "Install browse CLI and pair the browser extension.";

// ---------------------------------------------------------------------------
// Default (dependency-free) adapters
// ---------------------------------------------------------------------------

/**
 * PATH scan, mirroring `bridge/server.mjs`'s `findBinary()`.
 *
 * @param {string[]} names
 * @returns {string | null}
 */
function defaultFindBinary(names) {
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

export const DEFAULT_EXEC_GRACE_MS = 300;

/** Process-group registry for in-flight boundedExecAsync children. */
const activeBoundedChildren = new Map();

function registerBoundedChild(child) {
  if (child && child.pid) activeBoundedChildren.set(child, { pid: child.pid });
}

function unregisterBoundedChild(child) {
  if (child) activeBoundedChildren.delete(child);
}

/**
 * Synchronously kill every tracked boundedExecAsync child process group.
 * Safe to call repeatedly; intended for bridge SIGINT/SIGTERM/exit cleanup.
 */
export function terminateBoundedExecChildren(signal = "SIGKILL", killImpl = process.kill) {
  const sig = typeof signal === "string" && signal ? signal : "SIGKILL";
  const killer = typeof killImpl === "function" ? killImpl : process.kill;
  const children = Array.from(activeBoundedChildren.keys());
  let killed = 0;
  for (const child of children) {
    let delivered = false;
    try {
      delivered = killExecTree(child, sig, killer);
    } catch {
      delivered = false;
    }
    if (delivered) {
      activeBoundedChildren.delete(child);
      killed += 1;
    }
  }
  return killed;
}

/** Number of tracked in-flight bounded children (test/diagnostic helper). */
export function getTrackedBoundedChildCount() {
  return activeBoundedChildren.size;
}

function boundedErrorMessage(error) {
  const raw = String(
    typeof error === "object" && error !== null ? error.message || error.code || "" : error ?? "",
  )
    .replace(/\s+/g, " ")
    .trim();
  return raw.slice(0, 200);
}

function killExecTree(child, signal, killImpl = process.kill) {
  if (!child || !child.pid) return false;
  if (process.platform !== "win32") {
    try {
      // Negative pid targets the detached process group so grandchildren cannot
      // keep stdio open and survive after the direct child is killed.
      if (killImpl(-child.pid, signal) === false) return false;
      return true;
    } catch (error) {
      // ESRCH: the whole process group is already gone, so nothing remains to kill.
      if (error?.code === "ESRCH") return true;
      /* EPERM/invalid signal: fall back to a direct signal */
    }
  }
  try {
    return child.kill(signal) !== false;
  } catch {
    /* already gone */
    return false;
  }
}

/**
 * Bounded child execution with an independent hard deadline and SIGTERM ->
 * SIGKILL escalation. The child is spawned detached (POSIX) so process-group
 * kills also stop grandchildren that would otherwise hold stdio open; a child
 * that ignores SIGTERM is force-killed after `graceMs` and the promise always
 * settles even if its `close` event never fires.
 *
 * @param {string} bin
 * @param {string[]} args
 * @param {{
 *   timeout?: number,
 *   cwd?: string,
 *   env?: Record<string, string | undefined>,
 *   maxBuffer?: number,
 *   graceMs?: number,
 *   spawnImpl?: typeof spawn,
 *   killImpl?: typeof process.kill,
 * }} [options]
 * @returns {Promise<{ ok: boolean, code: number | string | null, stdout: string, stderr: string, timedOut: boolean, signal: string | null, error?: string }>}
 */
export function boundedExecAsync(
  bin,
  args,
  {
    timeout = 4000,
    cwd = os.homedir(),
    env = process.env,
    maxBuffer = 2 * 1024 * 1024,
    graceMs = DEFAULT_EXEC_GRACE_MS,
    spawnImpl = spawn,
    killImpl = process.kill,
  } = {},
) {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let deadlineTimer = null;
    let killTimer = null;
    let child = null;
    let closeInfo = null;
    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;

    const clearTimers = () => {
      if (deadlineTimer) clearTimeout(deadlineTimer);
      if (killTimer) clearTimeout(killTimer);
      deadlineTimer = null;
      killTimer = null;
    };

    const settle = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const finishImmediate = (result) => {
      if (settled) return;
      settle(result);
      clearTimers();
      unregisterBoundedChild(child);
    };

    const output = () => ({
      stdout: Buffer.concat(stdoutChunks).toString("utf8"),
      stderr: Buffer.concat(stderrChunks).toString("utf8"),
    });

    const boundedTimeout = Math.max(0, Number(timeout) || 0);
    const boundedGrace = Math.max(0, Number(graceMs) || 0);
    const boundedMaxBuffer = Math.max(1, Number(maxBuffer) || 2 * 1024 * 1024);

    try {
      child = spawnImpl(bin, args, {
        env,
        cwd,
        shell: false,
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      settle({
        ok: false,
        code: typeof error?.code === "string" ? error.code : "ERROR",
        timedOut: false,
        signal: null,
        stdout: "",
        stderr: "",
        error: boundedErrorMessage(error) || "Failed to start process.",
      });
      return;
    }
    registerBoundedChild(child);

    const collect = (chunk, streamName) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      if (streamName === "stdout") {
        stdoutBytes += buf.length;
        stdoutChunks.push(buf);
        if (stdoutBytes > boundedMaxBuffer) {
          const killed = killExecTree(child, "SIGKILL", killImpl);
          const result = {
            ok: false,
            code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
            timedOut: Boolean(timedOut),
            signal: "SIGKILL",
            ...output(),
            error: `stdout exceeded maxBuffer of ${boundedMaxBuffer} bytes`,
          };
          settle(result);
          clearTimers();
          if (killed) unregisterBoundedChild(child);
        }
      } else {
        stderrBytes += buf.length;
        stderrChunks.push(buf);
        if (stderrBytes > boundedMaxBuffer) {
          const killed = killExecTree(child, "SIGKILL", killImpl);
          const result = {
            ok: false,
            code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
            timedOut: Boolean(timedOut),
            signal: "SIGKILL",
            ...output(),
            error: `stderr exceeded maxBuffer of ${boundedMaxBuffer} bytes`,
          };
          settle(result);
          clearTimers();
          if (killed) unregisterBoundedChild(child);
        }
      }
    };

    child.stdout?.on("data", (chunk) => collect(chunk, "stdout"));
    child.stderr?.on("data", (chunk) => collect(chunk, "stderr"));

    child.on("error", (error) => {
      if (settled) return;
      finishImmediate({
        ok: false,
        code: typeof error?.code === "string" ? error.code : "ERROR",
        timedOut: Boolean(timedOut),
        signal: null,
        ...output(),
        error: boundedErrorMessage(error) || "Failed to start process.",
      });
    });

    child.on("close", (code, signal) => {
      if (settled) return;
      const numericCode = typeof code === "number" ? code : null;
      if (timedOut) {
        // S4: keep the SIGKILL grace timer armed even if the direct child closed
        // early; SIGTERM-trapping grandchildren in the group must still be killed.
        closeInfo = { code: numericCode, signal: signal || null };
        return;
      }
      finishImmediate({
        ok: numericCode === 0 && !signal,
        code: numericCode ?? (signal ? null : 0),
        timedOut: false,
        signal: signal || null,
        ...output(),
      });
    });

    deadlineTimer = setTimeout(() => {
      deadlineTimer = null;
      if (settled) return;
      timedOut = true;
      killExecTree(child, "SIGTERM", killImpl);
      killTimer = setTimeout(() => {
        killTimer = null;
        const groupKilled = killExecTree(child, "SIGKILL", killImpl);
        // Remove only after successful process-group SIGKILL delivery.
        if (groupKilled) unregisterBoundedChild(child);
        if (settled) return;
        // C7: report the real close code/signal when the child closed early;
        // never synthesize SIGTERM for a normal close.
        const code = closeInfo
          ? closeInfo.code ?? (closeInfo.signal ? null : 0)
          : null;
        const signal = closeInfo ? closeInfo.signal : "SIGKILL";
        settle({
          ok: false,
          code,
          timedOut: true,
          signal,
          ...output(),
          error: `Timed out after ${boundedTimeout}ms`,
        });
        clearTimers();
      }, boundedGrace);
    }, boundedTimeout);
  });
}

/**
 * Promise-shaped bounded exec, mirroring `bridge/server.mjs`'s `execAsync()`.
 *
 * @param {string} bin
 * @param {string[]} args
 * @param {{ timeout?: number, cwd?: string }} [options]
 * @returns {Promise<{ ok: boolean, code: number | string | null, stdout: string, stderr: string, timedOut: boolean, signal: string | null, error?: string }>}
 */
function defaultExecAsync(bin, args, { timeout = 4000, cwd = os.homedir() } = {}) {
  return boundedExecAsync(bin, args, {
    timeout,
    cwd,
    env: process.env,
    maxBuffer: 2 * 1024 * 1024,
    graceMs: DEFAULT_EXEC_GRACE_MS,
  });
}

/**
 * Read the local browse relay bearer token (stored next to the relay state).
 * @returns {string}
 */
function defaultReadRelayToken() {
  const dataDirs = [
    process.env.OPENCODE_BROWSER_HOME ? path.join(process.env.OPENCODE_BROWSER_HOME, "browse") : "",
    process.env.OPENCODE_BROWSER_HOME || "",
    process.env.XDG_DATA_HOME ? path.join(process.env.XDG_DATA_HOME, "browse") : "",
    path.join(os.homedir(), ".local", "share", "browse"),
  ].filter(Boolean);
  for (const dir of dataDirs) {
    try {
      const file = path.join(dir, "relay-token");
      if (!existsSync(file)) continue;
      const token = readFileSync(file, "utf8").trim();
      if (token) return token;
    } catch {
      /* try the next candidate */
    }
  }
  return "";
}

/**
 * @param {string} url
 * @param {number} [timeoutMs]
 * @param {Record<string, string>} [headers]
 * @returns {Promise<{ reachable: boolean, status: number, text: string }>}
 */
async function defaultProbeHttp(url, timeoutMs = 1500, headers = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      cache: "no-store",
      redirect: "manual",
      headers,
    });
    const text = await res.text().catch(() => "");
    return { reachable: res.status >= 200 && res.status < 500, status: res.status, text };
  } catch {
    return { reachable: false, status: 0, text: "" };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Stale-while-revalidate cache
// ---------------------------------------------------------------------------

/**
 * A single-flight TTL cache that never makes a reader wait for a stale refresh.
 *
 * Behaviour of `get()`:
 * - no data yet, or an explicit `force` after `minForceIntervalMs`: await the
 *   (deduplicated) fetch.
 * - fresh data: return it immediately.
 * - stale data: return it immediately and refresh once in the background, with
 *   background errors swallowed so they can never become unhandled rejections.
 * - `force` while younger than `minForceIntervalMs`: return cached data.
 *
 * @param {{
 *   ttlMs?: number,
 *   minForceIntervalMs?: number,
 *   fetcher: () => Promise<any> | any,
 *   now?: () => number,
 * }} options
 * @returns {{
 *   get: (options?: { force?: boolean }) => Promise<any>,
 *   invalidate: () => void,
 *   peek: () => any,
 * }}
 */
export function createStaleWhileRevalidateCache({
  ttlMs = DEFAULT_SETUP_TTL_MS,
  minForceIntervalMs = DEFAULT_MIN_FORCE_INTERVAL_MS,
  fetcher,
  now = () => Date.now(),
} = {}) {
  if (typeof fetcher !== "function") {
    throw new TypeError("createStaleWhileRevalidateCache requires a fetcher function");
  }

  const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? Number(ttlMs) : 0;
  const forceWindow = Number.isFinite(minForceIntervalMs) && minForceIntervalMs > 0 ? Number(minForceIntervalMs) : 0;

  let data = null;
  let at = 0;
  let hasValue = false;
  let inflight = null;
  let gen = 0;

  function age(nowMs = now()) {
    return hasValue ? Math.max(0, nowMs - at) : Infinity;
  }

  function startFetch() {
    if (inflight) return inflight;
    const startedGen = gen;
    const run = Promise.resolve()
      .then(() => fetcher())
      .then((value) => {
        if (gen === startedGen) {
          data = value;
          at = now();
          hasValue = true;
        }
        return value;
      })
      .finally(() => {
        if (inflight === run) inflight = null;
      });
    inflight = run;
    return run;
  }

  function refreshInBackground() {
    // Single-flight: a second stale read joins the refresh already running.
    if (inflight) return;
    startFetch().catch(() => {
      /* background refresh failures must never surface as unhandled rejections */
    });
  }

  /**
   * @param {{ force?: boolean }} [options]
   * @returns {Promise<any>}
   */
  async function get({ force = false } = {}) {
    if (!hasValue) return startFetch();

    const currentAge = age();
    if (!force && currentAge < ttl) return data;
    if (!force) {
      // Stale: answer now, refresh behind the caller's back.
      refreshInBackground();
      return data;
    }
    if (currentAge < forceWindow) return data;
    return startFetch();
  }

  function invalidate() {
    gen += 1;
    data = null;
    at = 0;
    hasValue = false;
    inflight = null;
  }

  /**
   * Fresh cached value only. Past the TTL this returns `null` so callers fall
   * back to the normal stale-while-revalidate `get()` path instead of serving an
   * expired snapshot indefinitely.
   */
  function peek() {
    if (!hasValue) return null;
    return age() < ttl ? data : null;
  }

  return { get, invalidate, peek };
}

// ---------------------------------------------------------------------------
// Fast browse discoverer
// ---------------------------------------------------------------------------

/**
 * @param {string} relayUrl
 * @returns {string} the relay origin, e.g. `http://127.0.0.1:19988`
 */
function endpointFromUrl(relayUrl) {
  try {
    const url = new URL(relayUrl);
    return `${url.protocol}//${url.host}`;
  } catch {
    return "http://127.0.0.1:19988";
  }
}

/**
 * @param {unknown} value
 * @param {(entry: any) => any} map
 * @returns {any[]}
 */
function mapEntries(value, map) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const entry of value) {
    if (entry && typeof entry === "object") out.push(map(entry));
  }
  return out;
}

/**
 * @param {unknown} value
 * @returns {Array<{ id: any, name: any, connected: boolean, tabs: number }>}
 */
function normalizeBrowsers(value) {
  return mapEntries(value, (b) => {
    const tabs = Number(b.tabs ?? b.tabCount ?? (Array.isArray(b.tabList) ? b.tabList.length : 0));
    return {
      id: b.id ?? b.browser ?? b.name ?? null,
      name: b.name ?? b.label ?? "",
      connected: Boolean(b.connected ?? b.ready ?? true),
      tabs: Number.isFinite(tabs) ? tabs : 0,
    };
  });
}

/**
 * @param {unknown} value
 * @returns {Array<{ id: any, url: string, title: string, lent: boolean, owner: string, lastUsed: string, busy: boolean }>}
 */
function normalizeTabs(value) {
  return mapEntries(value, (t) => ({
    id: t.tab ?? t.id ?? t.tabId ?? null,
    url: typeof t.url === "string" ? t.url : "",
    title: typeof t.title === "string" ? t.title : "",
    lent: Boolean(t.lent),
    owner: typeof t.owner === "string" ? t.owner : "",
    lastUsed: typeof t.lastUsed === "string" ? t.lastUsed : "",
    busy: Boolean(t.busy),
  }));
}

/**
 * @param {string} text
 * @returns {any | null}
 */
function parseRelayBody(text) {
  if (typeof text !== "string" || !text.trim()) return null;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    // Some endpoints wrap the payload: `{ ok: true, browse: { ... } }`.
    if (parsed.browse && typeof parsed.browse === "object" && !Array.isArray(parsed.browse)) {
      return parsed.browse;
    }
    return parsed;
  }
  return null;
}

/**
 * Does this relay payload actually describe the browser/relay state? Accepts
 * both the nested shape (`{ relay, extension: { connected, browsers }, tabs }`)
 * and the flat shape (`{ connected, browsers, tabs }`).
 *
 * @param {any} relay
 * @returns {boolean}
 */
function relayHasShape(relay) {
  if (!relay || typeof relay !== "object") return false;
  if (Array.isArray(relay.tabs)) return true;
  if (Array.isArray(relay.targets)) return true;
  if (Array.isArray(relay.browsers)) return true;
  if (relay.extension && typeof relay.extension === "object" && !Array.isArray(relay.extension)) {
    return true;
  }
  return false;
}

/**
 * Flatten a relay payload (from HTTP or from `browse status --json`) into the
 * canonical fields used by the `/api/browse/status` payload.
 *
 * @param {any} relay
 * @returns {{
 *   endpoint: string,
 *   version: string | null,
 *   extensionConnected: boolean,
 *   browsers: any[],
 *   tabs: any[],
 * } | null}
 */
function readRelayFields(relay) {
  if (!relay || typeof relay !== "object") return null;
  const nested = relay.relay && typeof relay.relay === "object" ? relay.relay : {};
  const extension = relay.extension && typeof relay.extension === "object" ? relay.extension : {};

  const browsers = normalizeBrowsers(Array.isArray(relay.browsers) ? relay.browsers : extension.browsers);
  const tabs = normalizeTabs(
    Array.isArray(relay.tabs)
      ? relay.tabs
      : Array.isArray(relay.targets)
        ? relay.targets
        : Array.isArray(relay.tabList)
          ? relay.tabList
          : Array.isArray(extension.tabs)
            ? extension.tabs
            : [],
  );

  return {
    endpoint:
      (typeof nested.endpoint === "string" && nested.endpoint) ||
      (typeof relay.endpoint === "string" && relay.endpoint) ||
      "",
    version: nested.version || relay.version || null,
    extensionConnected: Boolean(extension.connected ?? relay.connected ?? relay.extensionConnected),
    browsers,
    tabs,
  };
}

/**
 * CLI-derived setup metadata, from `browse status --json`.
 *
 * @param {any} parsed
 * @param {string | null} executable
 * @returns {{ installed: boolean, version: string | null, executable: string | null, configuredAgents: any[], relayEndpoint: string, nextStep: string | null }}
 */
function setupFromCli(parsed, executable) {
  return {
    installed: Boolean(parsed?.setup?.installed ?? Boolean(executable)),
    version: parsed?.setup?.version || parsed?.relay?.version || null,
    executable: parsed?.setup?.executable || executable || null,
    configuredAgents: Array.isArray(parsed?.setup?.agents) ? parsed.setup.agents : [],
    relayEndpoint:
      (typeof parsed?.relay?.endpoint === "string" && parsed.relay.endpoint) || "",
    nextStep: parsed?.nextStep || null,
  };
}

/**
 * @param {{
 *   setupMeta: any,
 *   relayInfo: ReturnType<typeof readRelayFields> | null,
 *   relayRunning: boolean,
 *   fallbackEndpoint: string,
 * }} parts
 * @returns the exact `browse` payload shape used by `bridge/server.mjs`.
 */
function buildBrowsePayload({ setupMeta, relayInfo, relayRunning, fallbackEndpoint }) {
  const meta = setupMeta && typeof setupMeta === "object" ? setupMeta : {};
  const installed = meta.installed !== undefined ? Boolean(meta.installed) : false;

  return {
    installed,
    version: meta.version || relayInfo?.version || null,
    executable: meta.executable ?? null,
    relayRunning: Boolean(relayInfo?.endpoint || relayRunning),
    relayEndpoint: relayInfo?.endpoint || meta.relayEndpoint || fallbackEndpoint,
    extensionConnected: Boolean(relayInfo?.extensionConnected),
    browsers: relayInfo?.browsers ?? [],
    tabs: relayInfo?.tabs ?? [],
    configuredAgents: Array.isArray(meta.configuredAgents) ? meta.configuredAgents : [],
    nextStep: meta.nextStep ?? null,
  };
}

/**
 * Create the fast `/api/browse/status` discoverer.
 *
 * The side panel polls every 1-4 seconds, so:
 * - a poll with no `includeCliSetup`/`forceCli` probes the relay over HTTP and
 *   answers from cached CLI metadata; `browse status --json` is only spawned
 *   when the relay cannot be read at all (and the binary exists);
 * - `/api/discover` and `/api/browse/configure` pass `includeCliSetup`/`forceCli`
 *   and get fresh CLI setup data, cached for `setupTtlMs`.
 *
 * @param {{
 *   relayUrl?: string,
 *   probeHttp?: (url: string, timeoutMs?: number, headers?: Record<string, string>) => Promise<{ reachable: boolean, status?: number, text?: string }>,
 *   readRelayToken?: () => string,
 *   findBinary?: (names: string[]) => string | null,
 *   execAsync?: (bin: string, args: string[], options?: { timeout?: number }) => Promise<{ ok: boolean, stdout?: string, stderr?: string }>,
 *   setupTtlMs?: number,
 *   now?: () => number,
 * }} options
 * @returns {{
 *   discover: (options?: { includeCliSetup?: boolean, forceCli?: boolean }) => Promise<any>,
 *   invalidateSetup: () => void,
 * }}
 */
export function createFastBrowseDiscoverer({
  relayUrl = DEFAULT_RELAY_URL,
  probeHttp = defaultProbeHttp,
  readRelayToken = defaultReadRelayToken,
  findBinary = defaultFindBinary,
  execAsync = defaultExecAsync,
  setupTtlMs = DEFAULT_SETUP_TTL_MS,
  now = () => Date.now(),
} = {}) {
  const ttl = Number.isFinite(setupTtlMs) && setupTtlMs > 0 ? Number(setupTtlMs) : 0;
  const fallbackEndpoint = endpointFromUrl(relayUrl);

  function relayStatusUrls() {
    const urls = [relayUrl];
    try {
      const parsed = new URL(relayUrl);
      // Current browse relays expose `/extension/status`; older builds used `/status`.
      if (parsed.pathname === "/extension/status") {
        parsed.pathname = "/status";
        urls.push(parsed.toString());
      }
    } catch {
      /* keep the configured URL only */
    }
    return urls;
  }

  function relayAuthHeaders() {
    let token = "";
    try {
      token = String(readRelayToken?.() || "").trim();
    } catch {
      token = "";
    }
    if (!token) return {};
    try {
      const host = new URL(relayUrl).hostname.toLowerCase();
      const loopback = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
      if (!loopback) return {};
    } catch {
      return {};
    }
    return { Authorization: `Bearer ${token}` };
  }

  let setup = null; // { at, meta, relay }
  let setupInflight = null;
  let setupGen = 0;

  function binary() {
    try {
      return findBinary(BROWSE_BINARIES) || null;
    } catch {
      return null;
    }
  }

  async function probeRelay() {
    const headers = relayAuthHeaders();
    let reachable = false;
    for (const url of relayStatusUrls()) {
      let res = null;
      try {
        res = await probeHttp(url, 800, headers);
      } catch {
        res = null;
      }
      if (res?.reachable) reachable = true;
      const relay = res?.reachable ? parseRelayBody(res?.text) : null;
      if (relayHasShape(relay)) return { reachable: true, relay };
      if (res?.status === 401 || res?.status === 403) break;
    }
    return { reachable, relay: null };
  }

  /**
   * Spawn `browse status --json` once and normalise the result.
   *
   * @param {string | null} executable
   */
  async function runCli(executable) {
    if (!executable) {
      return {
        meta: {
          installed: false,
          version: null,
          executable: null,
          configuredAgents: [],
          relayEndpoint: "",
          nextStep: NOT_INSTALLED_NEXT_STEP,
        },
        relay: null,
      };
    }
    let res = null;
    try {
      res = await execAsync(executable, ["status", "--json"], { timeout: 5000 });
    } catch {
      res = null;
    }
    let parsed = null;
    try {
      parsed = JSON.parse(String(res?.stdout || ""));
    } catch {
      parsed = null;
    }
    return { meta: setupFromCli(parsed, executable), relay: readRelayFields(parsed) };
  }

  /**
   * Cached, single-flight CLI setup. Runs the CLI only when the cache is cold,
   * older than `setupTtlMs`, or explicitly forced.
   *
   * @param {{ force?: boolean, executable: string | null }} options
   */
  async function ensureSetup({ force = false, executable }) {
    if (!force && setup && now() - setup.at < ttl) return setup;
    if (setupInflight) return setupInflight;

    const gen = setupGen;
    const inflight = (async () => {
      const fresh = await runCli(executable);
      const entry = { at: now(), meta: fresh.meta, relay: fresh.relay };
      if (gen === setupGen) setup = entry;
      return entry;
    })().finally(() => {
      if (setupInflight === inflight) setupInflight = null;
    });
    setupInflight = inflight;
    return inflight;
  }

  function cachedMeta(executable) {
    if (setup?.meta) return setup.meta;
    return {
      installed: Boolean(executable),
      version: null,
      executable: executable || null,
      configuredAgents: [],
      relayEndpoint: "",
      nextStep: executable ? null : NOT_INSTALLED_NEXT_STEP,
    };
  }

  /**
   * @param {{ includeCliSetup?: boolean, forceCli?: boolean }} [options]
   */
  async function discover({ includeCliSetup = false, forceCli = false } = {}) {
    const probe = await probeRelay();
    const liveRelay = relayHasShape(probe.relay) ? readRelayFields(probe.relay) : null;
    const executable = binary();

    // Fast path: the side panel's 1-4s poll. No `browse status --json` spawn
    // unless the relay is unreadable and the CLI actually exists.
    if (!includeCliSetup && !forceCli) {
      if (liveRelay) {
        return buildBrowsePayload({
          setupMeta: cachedMeta(executable),
          relayInfo: liveRelay,
          relayRunning: true,
          fallbackEndpoint,
        });
      }
      if (!executable) {
        return buildBrowsePayload({
          setupMeta: cachedMeta(null),
          relayInfo: null,
          relayRunning: probe.reachable,
          fallbackEndpoint,
        });
      }
      const entry = await ensureSetup({ force: false, executable });
      return buildBrowsePayload({
        setupMeta: entry.meta,
        relayInfo: entry.relay,
        relayRunning: probe.reachable,
        fallbackEndpoint,
      });
    }

    // Full path (`/api/discover`, `/api/browse/configure`): cached setup merged
    // with a live relay probe, refreshed at most once per `setupTtlMs`.
    if (!executable) {
      return buildBrowsePayload({
        setupMeta: cachedMeta(null),
        relayInfo: liveRelay,
        relayRunning: probe.reachable,
        fallbackEndpoint,
      });
    }

    const entry = await ensureSetup({ force: forceCli, executable });
    return buildBrowsePayload({
      setupMeta: entry.meta,
      relayInfo: liveRelay || entry.relay,
      relayRunning: probe.reachable || Boolean(entry.relay?.endpoint),
      fallbackEndpoint,
    });
  }

  function invalidateSetup() {
    setupGen += 1;
    setup = null;
    setupInflight = null;
  }

  return { discover, invalidateSetup };
}

// ---------------------------------------------------------------------------
// Native Ardia CLI provider
// ---------------------------------------------------------------------------

export const DEFAULT_ARDIA_TTL_MS = 10_000;
export const DEFAULT_ARDIA_TIMEOUT_MS = 2_000;
export const DEFAULT_ARDIA_ACTIVATE_TIMEOUT_MS = 5_000;
export const ARDIA_CLI_CONTROL_TOGGLE = "Let the ardia command control Ardia";
export const ARDIA_SETUP_HINT = `Open Ardia → Settings and enable "${ARDIA_CLI_CONTROL_TOGGLE}".`;
export const ARDIA_CLI_CONTROL_OFF_MESSAGE = `Ardia CLI control is off or Ardia is unreachable. ${ARDIA_SETUP_HINT}`;

export { ARDIA_PROBE_NONCE_PATTERN, isValidArdiaProbeNonce };
export const ARDIA_BROWSER_PROBE_NONCE_RE = ARDIA_PROBE_NONCE_PATTERN;
export const ARDIA_EXTENSION_ID_RE = /^[a-p]{32}$/;
const ARDIA_PROFILE_DIR_RE = /^(?:Default|Profile \d+)$/;
const DEFAULT_ARDIA_PROBE_MAX_FILES = 16;
const DEFAULT_ARDIA_PROBE_MAX_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_ARDIA_PROBE_MAX_TOTAL_BYTES = 8 * 1024 * 1024;

const defaultArdiaProbeFs = {
  lstatSync,
  readdirSync,
  openSync,
  fstatSync,
  readSync,
  closeSync,
};

/**
 * Ardia data roots that can contain the Chromium profile used by its extension
 * storage. ARDIA_DATA_DIR is terminal (only `<ARDIA_DATA_DIR>/Chromium` is used).
 * macOS also gets the conventional Application Support location, preferred
 * before XDG.
 *
 * Contract: `ARDIA_DATA_DIR` and every ancestor up to the filesystem root must
 * be real directories, not symlinks. `probeArdiaProfileStorageForNonce` rejects
 * symlinked ancestors by design, so callers/tests on macOS must pass a canonical
 * path (e.g. `realpath` of a `/tmp` or `/var/folders` location; `/var` is a
 * symlink to `private/var`).
 */
export function resolveArdiaChromiumRoots({
  env = process.env,
  home = os.homedir(),
  platform = process.platform,
} = {}) {
  const explicit = String(env.ARDIA_DATA_DIR ?? "").trim();
  if (explicit) return [path.join(explicit, "Chromium")];
  const xdgDataHome = String(env.XDG_DATA_HOME ?? "").trim() || path.join(home, ".local", "share");
  const roots = [];
  if (platform === "darwin") {
    // Prefer the conventional macOS Application Support location over XDG.
    roots.push(path.join(home, "Library", "Application Support", "ardia-gpui", "Chromium"));
  }
  roots.push(path.join(xdgDataHome, "ardia-gpui", "Chromium"));
  return Array.from(new Set(roots));
}

function isNoFollowDirectory(fsImpl, target) {
  try {
    const stats = fsImpl.lstatSync(target);
    return Boolean(stats && stats.isDirectory() && !stats.isSymbolicLink?.());
  } catch {
    return false;
  }
}

/**
 * Validate that every path component from the filesystem root to `target`
 * exists, is not a symbolic link, and that intermediate components are
 * directories and the final component is a directory. This rejects ancestor
 * symlinks (for example ~/.local/share or ARDIA_DATA_DIR parents) before any
 * profile data is read.
 */
function isNoFollowDirectoryChain(fsImpl, target) {
  if (typeof target !== "string" || !target) return false;
  const resolved = path.resolve(target);
  const parsed = path.parse(resolved);
  let current = parsed.root;
  if (!current) return false;
  try {
    const rootStats = fsImpl.lstatSync(current);
    if (!rootStats || !rootStats.isDirectory() || rootStats.isSymbolicLink?.()) return false;
  } catch {
    return false;
  }
  const segments = resolved.slice(parsed.root.length).split(path.sep).filter(Boolean);
  for (let index = 0; index < segments.length; index += 1) {
    current = path.join(current, segments[index]);
    let stats;
    try {
      stats = fsImpl.lstatSync(current);
    } catch {
      return false;
    }
    if (!stats || stats.isSymbolicLink?.()) return false;
    if (index === segments.length - 1) {
      if (!stats.isDirectory()) return false;
    } else if (!stats.isDirectory()) {
      return false;
    }
  }
  return true;
}

function listArdiaProfileDirs(fsImpl, chromiumRoot) {
  let names = [];
  try {
    names = fsImpl.readdirSync(chromiumRoot);
  } catch {
    return [];
  }
  return names
    .filter((name) => typeof name === "string" && ARDIA_PROFILE_DIR_RE.test(name))
    .sort((a, b) => (a === "Default" ? -1 : b === "Default" ? 1 : a.localeCompare(b, "en", { numeric: true })))
    .filter((name) => isNoFollowDirectory(fsImpl, path.join(chromiumRoot, name)));
}

function readBoundedRegularFile(fsImpl, filePath, maxBytes) {
  if (maxBytes <= 0) return null;
  const constants = fsImpl.constants?.O_RDONLY !== undefined ? fsImpl.constants : fsConstants;
  // O_NONBLOCK prevents a FIFO race from blocking the event loop before fstat;
  // O_NOFOLLOW rejects a final-component symlink swap on POSIX. On Windows both
  // constants are unavailable (0), so the pre-open lstat and post-open fstat
  // regular-file checks are the fallback protection.
  const openFlags =
    constants.O_RDONLY |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0);
  let fd = -1;
  try {
    fd = fsImpl.openSync(filePath, openFlags);
    const stats = fsImpl.fstatSync(fd);
    if (!stats || !stats.isFile()) return null;
    const size = Number(stats.size) || 0;
    const length = Math.min(size, maxBytes);
    if (length <= 0) return Buffer.alloc(0);
    const start = size - length;
    const buffer = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const read = fsImpl.readSync(fd, buffer, offset, length - offset, start + offset);
      if (!read) break;
      offset += read;
    }
    return offset === length ? buffer : buffer.subarray(0, offset);
  } catch {
    return null;
  } finally {
    if (fd >= 0) {
      try {
        fsImpl.closeSync(fd);
      } catch {
        /* best effort */
      }
    }
  }
}

/**
 * Scan the Ardia Chromium profile storage for an extension-page probe nonce.
 * Only regular files under fixed profile dirs and the validated extension id
 * are read; symlinks are skipped and bytes are capped (newest files first,
 * bounded tail when a file is larger than maxBytesPerFile).
 */
export function probeArdiaProfileStorageForNonce({
  extensionId,
  nonce,
  env = process.env,
  home = os.homedir(),
  platform = process.platform,
  roots = null,
  fsImpl = defaultArdiaProbeFs,
  maxFilesPerDir = DEFAULT_ARDIA_PROBE_MAX_FILES,
  maxBytesPerFile = DEFAULT_ARDIA_PROBE_MAX_FILE_BYTES,
  maxTotalBytes = DEFAULT_ARDIA_PROBE_MAX_TOTAL_BYTES,
} = {}) {
  const id = typeof extensionId === "string" ? extensionId : "";
  const probe = typeof nonce === "string" ? nonce : "";
  if (!ARDIA_EXTENSION_ID_RE.test(id)) return false;
  if (!isValidArdiaProbeNonce(probe)) return false;

  const search = Buffer.from(probe, "utf8");
  const candidateRoots = Array.isArray(roots)
    ? roots
    : resolveArdiaChromiumRoots({ env, home, platform });
  const fileLimit = Math.max(1, Number(maxFilesPerDir) || DEFAULT_ARDIA_PROBE_MAX_FILES);
  const fileBytes = Math.max(1, Number(maxBytesPerFile) || DEFAULT_ARDIA_PROBE_MAX_FILE_BYTES);
  const profileBudget = Math.max(1, Number(maxTotalBytes) || DEFAULT_ARDIA_PROBE_MAX_TOTAL_BYTES);

  for (const root of candidateRoots) {
    if (typeof root !== "string" || !isNoFollowDirectoryChain(fsImpl, root)) continue;
    for (const profileName of listArdiaProfileDirs(fsImpl, root)) {
      // Give every root/profile its own byte budget so an exhausted Default
      // profile cannot starve Profile 1 or a later macOS/XDG root.
      let remainingTotal = profileBudget;
      const storageRoot = path.join(root, profileName, "Local Extension Settings");
      if (!isNoFollowDirectory(fsImpl, storageRoot)) continue;
      const extensionDir = path.join(storageRoot, id);
      if (!isNoFollowDirectory(fsImpl, extensionDir)) continue;

      let entries = [];
      try {
        entries = fsImpl.readdirSync(extensionDir);
      } catch {
        continue;
      }
      const files = [];
      for (const name of entries) {
        if (typeof name !== "string" || !name) continue;
        const filePath = path.join(extensionDir, name);
        let stats;
        try {
          stats = fsImpl.lstatSync(filePath);
        } catch {
          continue;
        }
        if (!stats || !stats.isFile() || stats.isSymbolicLink?.()) continue;
        files.push({
          filePath,
          mtimeMs: Number(stats.mtimeMs) || 0,
          size: Number(stats.size) || 0,
        });
      }
      files.sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const file of files.slice(0, fileLimit)) {
        if (remainingTotal <= 0) break;
        const cap = Math.min(fileBytes, remainingTotal);
        const data = readBoundedRegularFile(fsImpl, file.filePath, cap);
        if (!data || data.length === 0) continue;
        remainingTotal -= data.length;
        if (data.indexOf(search) !== -1) return true;
      }
    }
  }
  return false;
}

export const ARDIA_TAB_ID_PATTERN = /^tab-[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Accept only regular executable files (rejects directories, 0644 files, broken links). */
function defaultIsExecutableFile(candidate) {
  try {
    if (!statSync(candidate).isFile()) return false;
    accessSync(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Locate the Ardia CLI without spawning anything.
 *
 * Searches PATH plus the XDG and per-user locations Ardia installs its
 * launcher/CLI into (`~/.local/bin`, `$XDG_BIN_HOME`, and the
 * `ardia-gpui/ProgramsV3/cli` data directory). Candidates are accepted only
 * when they are regular executable files.
 *
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   home?: string,
 *   isExecutableFile?: (candidate: string) => boolean,
 * }} [options]
 * @returns {string | null}
 */
export function findArdiaBinary({
  env = process.env,
  home = os.homedir(),
  isExecutableFile = defaultIsExecutableFile,
} = {}) {
  const pathDirs = String(env.PATH || "")
    .split(path.delimiter)
    .filter(Boolean);
  const xdgBinHome = String(env.XDG_BIN_HOME || "").trim() || path.join(home, ".local", "bin");
  const xdgDataHome = String(env.XDG_DATA_HOME || "").trim() || path.join(home, ".local", "share");

  const plainDirs = Array.from(
    new Set([
      xdgBinHome,
      path.join(home, ".local", "bin"),
      ...pathDirs,
      "/usr/local/bin",
      "/usr/bin",
      "/opt/ardia/bin",
    ]),
  );
  for (const dir of plainDirs) {
    const candidate = path.join(dir, "ardia");
    try {
      if (isExecutableFile(candidate)) return candidate;
    } catch {
      /* try the next candidate */
    }
  }

  const cliDirs = Array.from(
    new Set([
      path.join(xdgDataHome, "ardia-gpui", "ProgramsV3", "cli"),
      path.join(home, ".local", "share", "ardia-gpui", "ProgramsV3", "cli"),
      path.join(xdgDataHome, "ardia", "cli"),
    ]),
  );
  for (const dir of cliDirs) {
    for (const name of [".browser-launcher", "ardia"]) {
      const candidate = path.join(dir, name);
      try {
        if (isExecutableFile(candidate)) return candidate;
      } catch {
        /* try the next candidate */
      }
    }
  }
  return null;
}

/**
 * Parse and normalise `ardia tabs --flat --json` output into the extension's
 * tab model (the same canonical fields as relay tabs, plus Ardia metadata).
 *
 * @param {string} stdout
 * @returns {{
 *   ok: boolean,
 *   error?: string,
 *   tabs: any[],
 *   activeTabId: string | null,
 *   windows: number,
 *   profiles: string[],
 * }}
 */
export function parseArdiaTabs(stdout) {
  const text = typeof stdout === "string" ? stdout.trim() : "";
  if (!text) {
    return {
      ok: false,
      error: "ardia tabs returned empty output.",
      tabs: [],
      activeTabId: null,
      windows: 0,
      profiles: [],
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      ok: false,
      error: "ardia tabs returned malformed JSON.",
      tabs: [],
      activeTabId: null,
      windows: 0,
      profiles: [],
    };
  }
  if (!Array.isArray(parsed)) {
    return {
      ok: false,
      error: "ardia tabs JSON must be an array.",
      tabs: [],
      activeTabId: null,
      windows: 0,
      profiles: [],
    };
  }

  const tabs = [];
  const windows = new Set();
  const profiles = new Set();
  let activeTabId = null;
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    if (entry.type !== undefined && entry.type !== "tab") continue;
    const id = typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : null;
    if (!id || !ARDIA_TAB_ID_PATTERN.test(id)) continue;
    const customTitle = typeof entry.customTitle === "string" ? entry.customTitle : "";
    const rawTitle = typeof entry.title === "string" ? entry.title : "";
    const title = customTitle.trim() || rawTitle;
    const windowId = typeof entry.window === "string" ? entry.window : "";
    const profile = typeof entry.profile === "string" ? entry.profile : "";
    const index = Number(entry.index);
    const active = Boolean(entry.active);
    if (windowId) windows.add(windowId);
    if (profile) profiles.add(profile);
    if (active && !activeTabId) activeTabId = id;
    tabs.push({
      id,
      url: typeof entry.url === "string" ? entry.url : "",
      title,
      lent: false,
      owner: "ardia",
      lastUsed: "",
      busy: false,
      active,
      index: Number.isFinite(index) ? index : 0,
      window: windowId,
      profile,
      pinned: Boolean(entry.pinned),
      muted: Boolean(entry.muted),
      asleep: Boolean(entry.asleep),
      section: typeof entry.section === "string" ? entry.section : "",
      customTitle,
    });
  }

  return {
    ok: true,
    tabs,
    activeTabId: activeTabId || tabs.find((t) => t.active)?.id || null,
    windows: windows.size,
    profiles: Array.from(profiles),
  };
}

/**
 * Create the cached Ardia provider discoverer.
 *
 * `status()` is backed by a stale-while-revalidate TTL cache so the side panel's
 * 1-4s poll never spawns the CLI on every poll; an initial/forced read is
 * bounded by `timeoutMs` and a stale read answers immediately. `activateTab()`
 * always runs a fresh `ardia tabs activate --json <id>` with an argument array.
 *
 * @param {{
 *   findBinary?: () => string | null,
 *   execAsync?: (bin: string, args: string[], options?: { timeout?: number }) => Promise<{ ok: boolean, code?: number | string, stdout?: string, stderr?: string, timedOut?: boolean }>,
 *   ttlMs?: number,
 *   minForceIntervalMs?: number,
 *   timeoutMs?: number,
 *   activateTimeoutMs?: number,
 *   now?: () => number,
 * }} options
 */
export function createArdiaDiscoverer({
  findBinary = () => findArdiaBinary(),
  execAsync = defaultExecAsync,
  ttlMs = DEFAULT_ARDIA_TTL_MS,
  minForceIntervalMs = DEFAULT_MIN_FORCE_INTERVAL_MS,
  timeoutMs = DEFAULT_ARDIA_TIMEOUT_MS,
  activateTimeoutMs = DEFAULT_ARDIA_ACTIVATE_TIMEOUT_MS,
  now = () => Date.now(),
} = {}) {
  const statusCache = createStaleWhileRevalidateCache({
    ttlMs,
    minForceIntervalMs,
    now,
    fetcher: () => fetchStatus(),
  });

  function currentBinary() {
    try {
      return findBinary() || null;
    } catch {
      return null;
    }
  }

  function baseStatus(executable) {
    return {
      provider: "ardia",
      installed: Boolean(executable),
      executable: executable || null,
      connected: false,
      cliControl: null,
      status: executable ? "unreachable" : "not-installed",
      message: executable
        ? "Checking Ardia CLI…"
        : "Ardia CLI not found. Install Ardia or add the `ardia` command to PATH.",
      nextStep: executable
        ? null
        : "Install Ardia and make sure `ardia` is on PATH or in ~/.local/bin.",
      tabs: [],
      activeTabId: null,
      tabCount: 0,
      windows: 0,
      profiles: [],
    };
  }

  function cliOffStatus(executable) {
    return {
      ...baseStatus(executable),
      cliControl: false,
      status: "cli-control-off",
      message: ARDIA_CLI_CONTROL_OFF_MESSAGE,
      nextStep: ARDIA_SETUP_HINT,
    };
  }

  function failureStatus(executable, status, message, nextStep = ARDIA_SETUP_HINT) {
    return {
      ...baseStatus(executable),
      status,
      message,
      nextStep,
    };
  }

  async function fetchStatus() {
    const executable = currentBinary();
    if (!executable) return baseStatus(null);

    let res = null;
    try {
      res = await execAsync(executable, ["tabs", "--flat", "--json"], { timeout: timeoutMs });
    } catch (error) {
      return failureStatus(
        executable,
        "error",
        `Could not run ardia: ${boundedErrorMessage(error) || "unknown error"}`.slice(0, 200),
      );
    }

    if (res?.timedOut) {
      return failureStatus(
        executable,
        "unreachable",
        `ardia tabs timed out after ${timeoutMs}ms. ${ARDIA_SETUP_HINT}`,
      );
    }
    if (res?.ok === false && Number(res?.code) === 2) {
      return cliOffStatus(executable);
    }
    if (!res?.ok) {
      const code = res?.code ?? "unknown";
      const spawnError = typeof code === "string" && !/^\d+$/.test(code);
      const rawDetail = spawnError && res?.error
        ? String(res.error)
        : String(res?.stderr || "").trim().split(/\r?\n/)[0];
      const prefix = `ardia tabs failed (exit ${code})`;
      const detail = rawDetail.replace(/\s+/g, " ").trim().slice(0, Math.max(20, 200 - prefix.length - 2));
      return failureStatus(
        executable,
        "error",
        `${prefix}${detail ? `: ${detail}` : "."}`.slice(0, 200),
      );
    }

    const parsed = parseArdiaTabs(String(res?.stdout || ""));
    if (!parsed.ok) {
      return failureStatus(executable, "error", parsed.error);
    }
    return {
      ...baseStatus(executable),
      connected: true,
      cliControl: true,
      status: "ready",
      message: parsed.tabs.length
        ? `${parsed.tabs.length} Ardia tab${parsed.tabs.length === 1 ? "" : "s"} available.`
        : "Ardia is reachable (no open tabs).",
      nextStep: null,
      tabs: parsed.tabs,
      activeTabId: parsed.activeTabId,
      tabCount: parsed.tabs.length,
      windows: parsed.windows,
      profiles: parsed.profiles,
    };
  }

  /** @param {{ force?: boolean }} [options] */
  async function status({ force = false } = {}) {
    return statusCache.get({ force });
  }

  /** Explicit fresh check through the force path (honours minForceIntervalMs and single-flight). */
  async function refresh() {
    return statusCache.get({ force: true });
  }

  function invalidate() {
    statusCache.invalidate();
  }

  function peek() {
    return statusCache.peek();
  }

  /**
   * Focus/show one Ardia tab in its window (`ardia tabs activate --json <id>`).
   * The tab id is validated as an Ardia `tab-…` id and passed as one argument.
   *
   * @param {string} tabId
   * @param {{ timeout?: number }} [options]
   */
  async function activateTab(tabId, { timeout = activateTimeoutMs } = {}) {
    const id = typeof tabId === "string" ? tabId.trim() : "";
    if (!ARDIA_TAB_ID_PATTERN.test(id)) {
      return {
        ok: false,
        status: "error",
        error: "Invalid Ardia tab id.",
        nextStep: null,
      };
    }
    const executable = currentBinary();
    if (!executable) {
      return {
        ok: false,
        status: "not-installed",
        error: "Ardia CLI not found. Install Ardia or add the `ardia` command to PATH.",
        nextStep: "Install Ardia and make sure `ardia` is on PATH or in ~/.local/bin.",
      };
    }

    let res = null;
    try {
      res = await execAsync(executable, ["tabs", "activate", "--json", id], { timeout });
    } catch (error) {
      return {
        ok: false,
        status: "error",
        error: `Could not run ardia: ${boundedErrorMessage(error) || "unknown error"}`.slice(0, 200),
        nextStep: ARDIA_SETUP_HINT,
      };
    }
    if (res?.timedOut) {
      return {
        ok: false,
        status: "unreachable",
        error: `ardia tabs activate timed out after ${timeout}ms. ${ARDIA_SETUP_HINT}`,
        nextStep: ARDIA_SETUP_HINT,
      };
    }
    if (res?.ok === false && Number(res?.code) === 2) {
      return {
        ok: false,
        status: "cli-control-off",
        code: 2,
        error: ARDIA_CLI_CONTROL_OFF_MESSAGE,
        nextStep: ARDIA_SETUP_HINT,
      };
    }
    if (!res?.ok) {
      const code = res?.code ?? "unknown";
      const spawnError = typeof code === "string" && !/^\d+$/.test(code);
      const rawDetail = spawnError && res?.error
        ? String(res.error)
        : String(res?.stderr || "").trim().split(/\r?\n/)[0];
      const prefix = `ardia tabs activate failed (exit ${code})`;
      const detail = rawDetail.replace(/\s+/g, " ").trim().slice(0, Math.max(20, 200 - prefix.length - 2));
      return {
        ok: false,
        status: "error",
        code: typeof res?.code === "number" ? res.code : code,
        error: `${prefix}${detail ? `: ${detail}` : "."}`.slice(0, 200),
        nextStep: ARDIA_SETUP_HINT,
      };
    }

    let parsed = null;
    try {
      parsed = JSON.parse(String(res?.stdout || ""));
    } catch {
      parsed = null;
    }
    if (parsed && typeof parsed === "object" && parsed.ok === false) {
      return {
        ok: false,
        status: "error",
        error: "Ardia refused to activate the tab.",
        nextStep: ARDIA_SETUP_HINT,
      };
    }
    return {
      ok: true,
      status: "ready",
      tabId: id,
      applied: Number.isFinite(Number(parsed?.applied)) ? Number(parsed.applied) : 1,
    };
  }

  return { status, refresh, activateTab, invalidate, peek };
}
