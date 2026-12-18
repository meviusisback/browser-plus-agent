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

import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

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

/**
 * Promise-shaped `execFile`, mirroring `bridge/server.mjs`'s `execAsync()`.
 *
 * @param {string} bin
 * @param {string[]} args
 * @param {{ timeout?: number, cwd?: string }} [options]
 * @returns {Promise<{ ok: boolean, code: number | string, stdout: string, stderr: string }>}
 */
function defaultExecAsync(bin, args, { timeout = 4000, cwd = os.homedir() } = {}) {
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      { env: process.env, timeout, cwd, maxBuffer: 2 * 1024 * 1024 },
      (error, stdout, stderr) => {
        resolve({
          ok: !error,
          code: error?.code ?? 0,
          stdout: String(stdout || ""),
          stderr: String(stderr || ""),
        });
      },
    );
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

  /** Cached value (no fetch, no refresh), or `null`. */
  function peek() {
    return hasValue ? data : null;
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
