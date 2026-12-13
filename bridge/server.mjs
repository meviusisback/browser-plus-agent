/**
 * Browse Plus Agent - Local Multi-Agent & Auto-Discovery Bridge.
 *
 * Zero-dependency Node.js HTTP/SSE server bound strictly to 127.0.0.1.
 * Enables the Chrome/Vivaldi extension to:
 *   1. Auto-discover installed AI agents (OpenCode, Hermes, Pi, OMP, Claude,
 *      Codex, Gemini, Ollama, T3 Code, Orca) and their MCP/Browse status.
 *   2. Check whether `browse` is installed, running, and paired with the
 *      browser extension, and configure it for detected agents in one click.
 *   3. Stream chat responses from any detected backend directly into the
 *      extension's native Side Panel UI (no iframe or DOM injection needed).
 *
 * Usage:
 *   npm run bridge
 *   PORT=4773 node bridge/server.mjs
 */

import http from "node:http";
import net from "node:net";
import { execFile, spawn } from "node:child_process";
import * as fs from "node:fs";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import {
  KNOWN_HERMES_PROVIDER_SLUGS,
  discoverHermesModelsFull,
  parseHermesConfigYaml,
  splitHermesModelArg,
} from "./hermes-models.mjs";
import {
  applyImagesToAgentSpec,
  attachImagesToOllamaMessages,
  attachImagesToOpenAiMessages,
  materializeBridgeImages,
  validateBridgeImages,
} from "./screenshot-utils.mjs";

const HOST = "127.0.0.1";
const PORT = Number(process.env.PORT || process.env.BPA_BRIDGE_PORT || 4773);
const HOME = os.homedir();
const ALLOWED_EXTENSION_ID = String(process.env.BPA_ALLOWED_EXTENSION_ID || "").trim();
const REQUIRE_EXTENSION_ID = process.env.BPA_REQUIRE_EXTENSION_ID === "1";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function validateLoopbackUrl(raw, fallback) {
  const candidate = String(raw || "").trim() || fallback;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`Invalid loopback URL: ${candidate}`);
  }
  if (parsed.protocol !== "http:" || !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(`Upstream URL must use http:// on loopback (127.0.0.1 / localhost): ${candidate}`);
  }
  parsed.username = "";
  parsed.password = "";
  parsed.search = "";
  parsed.hash = "";
  return parsed.href.replace(/\/$/, "");
}

/** Pinned loopback upstream URLs (never taken from HTTP request bodies). */
const OLLAMA_BASE_URL = validateLoopbackUrl(process.env.BPA_OLLAMA_URL, "http://127.0.0.1:11434");
const LLAMACPP_BASE_URL = validateLoopbackUrl(process.env.BPA_LLAMACPP_URL, "http://127.0.0.1:8080");

const ALLOWED_HTTP_HOSTS = new Set([
  `127.0.0.1:${PORT}`,
  `localhost:${PORT}`,
  `[::1]:${PORT}`,
  ...(PORT === 80 ? ["127.0.0.1", "localhost", "[::1]"] : []),
]);

function loadOrCreateBridgeToken() {
  const envToken = String(process.env.BPA_BRIDGE_TOKEN || "").trim();
  if (envToken) {
    if (envToken.length < 16) {
      throw new Error("BPA_BRIDGE_TOKEN must be at least 16 characters.");
    }
    return { token: envToken, source: "env", file: null };
  }

  const tokenFile =
    String(process.env.BPA_BRIDGE_TOKEN_FILE || "").trim() ||
    path.join(HOME, ".config", "browse-plus-agent", "bridge.token");
  const rotate = process.argv.includes("--rotate-token");

  if (!rotate && existsSync(tokenFile)) {
    try {
      const existing = readFileSync(tokenFile, "utf8").trim();
      if (existing.length >= 16) {
        try {
          chmodSync(tokenFile, 0o600);
        } catch {
          /* ignore on platforms without POSIX chmod */
        }
        return { token: existing, source: "file", file: tokenFile };
      }
    } catch {
      /* regenerate below */
    }
  }

  const token = crypto.randomBytes(32).toString("hex");
  mkdirSync(path.dirname(tokenFile), { recursive: true, mode: 0o700 });

  if (!rotate) {
    try {
      const fd = openSync(tokenFile, "wx", 0o600);
      try {
        writeSync(fd, `${token}\n`, 0, "utf8");
      } finally {
        closeSync(fd);
      }
      try {
        chmodSync(tokenFile, 0o600);
      } catch {
        /* ignore */
      }
      return { token, source: "created", file: tokenFile };
    } catch (error) {
      if (error?.code === "EEXIST") {
        try {
          const existing = readFileSync(tokenFile, "utf8").trim();
          if (existing.length >= 16) {
            return { token: existing, source: "file", file: tokenFile };
          }
        } catch {
          /* fall through to atomic replace */
        }
      } else {
        throw error;
      }
    }
  }

  const tmpFile = `${tokenFile}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
  try {
    const fd = openSync(tmpFile, "wx", 0o600);
    try {
      writeSync(fd, `${token}\n`, 0, "utf8");
    } finally {
      closeSync(fd);
    }
    try {
      chmodSync(tmpFile, 0o600);
    } catch {
      /* ignore */
    }
    renameSync(tmpFile, tokenFile);
  } catch (error) {
    try {
      unlinkSync(tmpFile);
    } catch {
      /* ignore */
    }
    throw error;
  }
  return { token, source: rotate ? "rotated" : "created", file: tokenFile };
}

function isPortInUse(port, host) {
  return new Promise((resolve) => {
    const tester = net.createServer();
    tester.unref();
    tester.once("error", (err) => {
      resolve(Boolean(err && err.code === "EADDRINUSE"));
    });
    tester.once("listening", () => {
      tester.close(() => resolve(false));
    });
    tester.listen(port, host);
  });
}

if (process.argv.includes("--rotate-token") && (await isPortInUse(PORT, HOST))) {
  console.error(
    `Error: Bridge is already listening on http://${HOST}:${PORT}. Stop the running bridge before running --rotate-token so the live process and token file stay in sync.`,
  );
  process.exit(1);
}

let BRIDGE_AUTH = loadOrCreateBridgeToken();
let BRIDGE_TOKEN_BUF = Buffer.from(BRIDGE_AUTH.token, "utf8");

/** Extra binary directories that non-login shells / desktop launchers often omit from PATH. */
const EXTRA_BIN_DIRS = [
  path.join(HOME, ".local", "bin"),
  path.join(HOME, ".opencode", "bin"),
  path.join(HOME, ".local", "state", "omarchy", "agent-accounts", "bin"),
  path.join(HOME, ".local", "share", "mise", "shims"),
  path.join(HOME, ".npm-global", "bin"),
  path.join(HOME, ".bun", "bin"),
  "/opt/stably-orca",
  "/usr/local/bin",
  "/usr/bin",
];

function buildEnv() {
  const existing = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const merged = Array.from(new Set([...EXTRA_BIN_DIRS, ...existing]));
  const env = {
    ...process.env,
    PATH: merged.join(path.delimiter),
    NO_COLOR: "1",
    FORCE_COLOR: "0",
  };
  // Never leak bridge credentials into spawned agent or discovery child processes.
  delete env.BPA_BRIDGE_TOKEN;
  delete env.BPA_BRIDGE_TOKEN_FILE;
  delete env.OPENCODE_PASSWORD;
  delete env.OPENCODE_SERVER_PASSWORD;
  return env;
}

const RUNTIME_ENV = buildEnv();

function buildChildEnv({ includeOpenCodePassword = false } = {}) {
  const env = { ...RUNTIME_ENV };
  delete env.BPA_BRIDGE_TOKEN;
  delete env.BPA_BRIDGE_TOKEN_FILE;
  if (includeOpenCodePassword) {
    env.OPENCODE_PASSWORD = OPENCODE_BRIDGE_PASSWORD;
  } else {
    delete env.OPENCODE_PASSWORD;
    delete env.OPENCODE_SERVER_PASSWORD;
  }
  return env;
}

/** Track in-flight chat processes so the UI can abort them cleanly. */
const activeRuns = new Map();
const MAX_CONCURRENT_CHATS = Math.max(1, Number(process.env.BPA_MAX_CONCURRENT_CHATS || 4) || 4);

function deleteRunIfSame(requestId, runEntry) {
  if (activeRuns.get(requestId) === runEntry) {
    activeRuns.delete(requestId);
  }
}

/** Short-lived discovery cache so opening the panel responds immediately. */
let discoverCache = { at: 0, promise: null, data: null, gen: 0 };
const DISCOVER_TTL_MS = 8000;
const MIN_FORCE_DISCOVER_INTERVAL_MS = 2000;

/** Managed background OpenCode server for warm, zero-cold-start runs (ephemeral port + ephemeral auth). */
let opencodeServerUrl = "";
const OPENCODE_BRIDGE_PASSWORD = crypto.randomBytes(24).toString("hex");
let opencodeServerProc = null;
let opencodeServerReady = false;
let opencodeServerBoot = null;
let opencodeServerWanted = false;

/** Track the currently preloaded agent so switching agents closes the previous one. */
let currentWarmed = { agentId: "", model: "", ollamaUrl: "" };
let warmupQueue = Promise.resolve();

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, HOST, () => {
      const { port } = srv.address();
      srv.close(() => resolve(String(port)));
    });
  });
}

function stopOpenCodeServer() {
  opencodeServerWanted = false;
  const proc = opencodeServerProc;
  opencodeServerProc = null;
  opencodeServerReady = false;
  opencodeServerUrl = "";
  if (proc) {
    try {
      proc.kill("SIGTERM");
    } catch {
      /* ignore */
    }
  }
}

async function unloadOllamaModel(model) {
  if (!model) return;
  await fetch(`${OLLAMA_BASE_URL}/api/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model, prompt: "", keep_alive: 0 }),
    redirect: "manual",
  }).catch(() => {});
}

async function cooldownPreviousAgent(nextAgentId, nextModel = "") {
  const prev = currentWarmed;
  if (!prev.agentId) return;

  if (prev.agentId === "opencode" && nextAgentId !== "opencode") {
    stopOpenCodeServer();
  }

  if (
    prev.agentId === "ollama" &&
    prev.model &&
    (nextAgentId !== "ollama" || prev.model !== nextModel)
  ) {
    await unloadOllamaModel(prev.model);
  }
}

async function ensureOpenCodeServer() {
  opencodeServerWanted = true;
  if (opencodeServerReady && opencodeServerProc && opencodeServerUrl) return true;
  if (opencodeServerBoot) return opencodeServerBoot;

  const bin = findBinary(["opencode"]);
  if (!bin) return false;

  opencodeServerBoot = (async () => {
    try {
      const port = await findFreePort();
      if (!opencodeServerWanted) return false;
      const targetUrl = `http://127.0.0.1:${port}`;
      const serverEnv = {
        ...RUNTIME_ENV,
        OPENCODE_SERVER_PASSWORD: OPENCODE_BRIDGE_PASSWORD,
        OPENCODE_PASSWORD: OPENCODE_BRIDGE_PASSWORD,
      };

      const proc = spawn(
        bin,
        ["serve", "--hostname", "127.0.0.1", "--port", port],
        {
          cwd: HOME,
          env: serverEnv,
          stdio: "ignore",
        },
      );
      opencodeServerProc = proc;
      proc.on("exit", () => {
        if (opencodeServerProc === proc) {
          opencodeServerProc = null;
          opencodeServerReady = false;
          opencodeServerUrl = "";
        }
      });

      const deadline = Date.now() + 4500;
      while (Date.now() < deadline) {
        if (!opencodeServerWanted || opencodeServerProc !== proc) {
          try {
            proc.kill("SIGTERM");
          } catch {
            /* ignore */
          }
          return false;
        }
        const probe = await probeHttp(`${targetUrl}/global/health`, 400);
        if (probe.reachable) {
          if (!opencodeServerWanted || opencodeServerProc !== proc) {
            try {
              proc.kill("SIGTERM");
            } catch {
              /* ignore */
            }
            return false;
          }
          opencodeServerUrl = targetUrl;
          opencodeServerReady = true;
          return true;
        }
        await new Promise((r) => setTimeout(r, 200));
      }
    } catch {
      /* ignore warmup failure; standalone cold run still works */
    } finally {
      opencodeServerBoot = null;
    }
    return false;
  })();

  return opencodeServerBoot;
}

function warmupAgent(params) {
  const run = warmupQueue.then(
    () => runWarmupAgent(params),
    () => runWarmupAgent(params),
  );
  warmupQueue = run.catch(() => {});
  return run;
}

async function runWarmupAgent({ agentId, model }) {
  const nextAgentId = String(agentId || "").trim();

  // Always make sure browse relay is alive if browse is installed.
  const relay = await probeHttp("http://127.0.0.1:19988/status", 500);
  if (!relay.reachable) {
    const browseBin = findBinary(["browse", "opencode-browse"]);
    if (browseBin) execAsync(browseBin, ["status", "--json"], { timeout: 3000 }).catch(() => {});
  }

  if (!nextAgentId) {
    await cooldownPreviousAgent("");
    currentWarmed = { agentId: "", model: "", ollamaUrl: "" };
    return { ok: true, agentId: "", warm: false, mode: "closed" };
  }

  if (nextAgentId === "opencode") {
    await cooldownPreviousAgent("opencode");
    const ready = await ensureOpenCodeServer();
    currentWarmed = { agentId: "opencode", model: "", ollamaUrl: "" };
    return { ok: true, agentId: "opencode", warm: ready, mode: ready ? "server" : "cold" };
  }

  if (nextAgentId === "ollama") {
    let targetModel = String(model || "").trim();
    if (!targetModel) {
      const tags = await probeHttp(`${OLLAMA_BASE_URL}/api/tags`, 1200);
      if (tags.reachable) {
        try {
          targetModel = JSON.parse(tags.text)?.models?.[0]?.name || "";
        } catch {
          targetModel = "";
        }
      }
    }
    await cooldownPreviousAgent("ollama", targetModel);
    if (targetModel) {
      fetch(`${OLLAMA_BASE_URL}/api/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: targetModel, prompt: "", keep_alive: "10m" }),
        redirect: "manual",
      }).catch(() => {});
    }
    currentWarmed = { agentId: "ollama", model: targetModel, ollamaUrl: OLLAMA_BASE_URL };
    return { ok: true, agentId: "ollama", warm: Boolean(targetModel), model: targetModel };
  }

  if (nextAgentId === "llamacpp") {
    await cooldownPreviousAgent("llamacpp", model || "");
    const probe = await probeHttp(`${LLAMACPP_BASE_URL}/v1/models`, 1200);
    let targetModel = String(model || "").trim();
    if (!targetModel && probe.reachable) {
      try {
        const parsed = JSON.parse(probe.text);
        targetModel = parsed?.data?.[0]?.id || parsed?.models?.[0]?.name || "";
      } catch {
        targetModel = "";
      }
    }
    currentWarmed = { agentId: "llamacpp", model: targetModel, ollamaUrl: "" };
    return { ok: true, agentId: "llamacpp", warm: probe.reachable, model: targetModel, mode: "server" };
  }

  await cooldownPreviousAgent(nextAgentId, model || "");
  currentWarmed = { agentId: nextAgentId, model: String(model || "").trim(), ollamaUrl: "" };
  return { ok: true, agentId: nextAgentId, warm: true, mode: "relay" };
}

// ---------------------------------------------------------------------------
// Agent catalog
// ---------------------------------------------------------------------------

const AGENT_DEFS = [
  {
    id: "opencode",
    name: "OpenCode",
    description: "Multi-provider coding agent with native MCP & HTTP server",
    binaries: ["opencode"],
    browseKey: "opencode",
    browseSupport: "mcp",
    mcpConfigPaths: [
      path.join(HOME, ".config", "opencode", "opencode.json"),
      path.join(HOME, ".config", "opencode", "opencode.jsonc"),
    ],
    supportsNativeChat: true,
    profileKind: "agent",
    defaultHttpUrl: "http://127.0.0.1:4096",
  },
  {
    id: "hermes",
    name: "Hermes Agent",
    description: "Nous Research agent with built-in web tools & MCP",
    binaries: ["hermes"],
    browseKey: "hermes",
    browseSupport: "builtin+mcp",
    mcpConfigPaths: [path.join(HOME, ".hermes", "config.yaml")],
    supportsNativeChat: true,
    profileKind: "profile",
    defaultHttpUrl: "http://127.0.0.1:9119",
  },
  {
    id: "pi",
    name: "Pi",
    description: "Minimalist coding agent with RPC mode & MCP extensions",
    binaries: ["pi"],
    browseKey: "pi",
    browseSupport: "mcp",
    mcpConfigPaths: [path.join(HOME, ".pi", "agent", "mcp.json")],
    supportsNativeChat: true,
  },
  {
    id: "omp",
    name: "OMP (Oh My Pi)",
    description: "Batteries-included Pi fork with built-in browser & MCP",
    binaries: ["omp"],
    browseKey: "omp",
    browseSupport: "builtin+mcp",
    mcpConfigPaths: [path.join(HOME, ".omp", "agent", "mcp.json")],
    supportsNativeChat: true,
    profileKind: "profile",
  },
  {
    id: "claude",
    name: "Claude Code",
    description: "Anthropic CLI agent with full MCP Browse support",
    binaries: ["claude"],
    browseKey: "claude",
    browseSupport: "mcp",
    mcpConfigPaths: [
      path.join(HOME, ".claude.json"),
      path.join(HOME, ".claude", "settings.json"),
    ],
    supportsNativeChat: true,
    profileKind: "agent",
  },
  {
    id: "codex",
    name: "Codex CLI",
    description: "OpenAI Codex CLI with MCP Browse support",
    binaries: ["codex"],
    browseKey: "codex",
    browseSupport: "mcp",
    mcpConfigPaths: [path.join(HOME, ".codex", "config.toml")],
    supportsNativeChat: true,
    profileKind: "profile",
  },
  {
    id: "agy",
    name: "Antigravity (agy)",
    description: "Antigravity CLI with MCP Browse & reasoning effort",
    binaries: ["agy"],
    browseKey: "antigravity",
    browseSupport: "mcp",
    mcpConfigPaths: [path.join(HOME, ".gemini", "config", "mcp_config.json")],
    supportsNativeChat: true,
    profileKind: "agent",
  },
  {
    id: "gemini",
    name: "Gemini CLI",
    description: "Google Gemini CLI with MCP Browse support",
    binaries: ["gemini"],
    browseKey: "gemini",
    browseSupport: "mcp",
    mcpConfigPaths: [path.join(HOME, ".gemini", "settings.json")],
    supportsNativeChat: true,
  },
  {
    id: "ollama",
    name: "Ollama",
    description: "Local LLMs via HTTP API (with built-in browser tools)",
    binaries: ["ollama"],
    browseKey: null,
    browseSupport: "extension",
    mcpConfigPaths: [],
    supportsNativeChat: true,
    defaultHttpUrl: "http://127.0.0.1:11434",
  },
  {
    id: "llamacpp",
    name: "llama.cpp",
    description: "Local LLMs via llama-server OpenAI-compatible HTTP API",
    binaries: ["llama-server", "llama-cli"],
    browseKey: null,
    browseSupport: "extension",
    mcpConfigPaths: [],
    supportsNativeChat: true,
    defaultHttpUrl: "http://127.0.0.1:8080",
  },
  {
    id: "t3",
    name: "T3 Code",
    description: "Multi-agent orchestrator (Embedded Web UI + MCP Browse)",
    binaries: ["t3"],
    browseKey: "t3",
    browseSupport: "mcp",
    mcpConfigPaths: [
      path.join(HOME, ".t3", "userdata", "settings.json"),
      path.join(HOME, ".gemini", "config", "mcp_config.json"),
    ],
    supportsNativeChat: false,
    supportsEmbed: true,
    defaultHttpUrl: "http://127.0.0.1:3773",
  },
  {
    id: "orca",
    name: "Orca",
    description: "Orca IDE / agent runtime with built-in browser & MCP",
    binaries: ["orca", "orca-ide", "stably-orca"],
    browseKey: "orca",
    browseSupport: "builtin+mcp",
    mcpConfigPaths: [
      path.join(HOME, ".config", "orca", "mcp.json"),
      path.join(HOME, ".orca", "mcp.json"),
    ],
    supportsNativeChat: false,
    supportsEmbed: false,
  },
];

// ---------------------------------------------------------------------------
// Discovery helpers
// ---------------------------------------------------------------------------

function findBinary(names) {
  const dirs = RUNTIME_ENV.PATH.split(path.delimiter).filter(Boolean);
  for (const name of names) {
    for (const dir of dirs) {
      const candidate = path.join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function execAsync(bin, args, { timeout = 4000, cwd = HOME } = {}) {
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      { env: RUNTIME_ENV, timeout, cwd, maxBuffer: 2 * 1024 * 1024 },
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

async function probeHttp(url, timeoutMs = 1500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal, cache: "no-store", redirect: "manual" });
    const text = await res.text().catch(() => "");
    return { reachable: res.status >= 200 && res.status < 500, status: res.status, text };
  } catch {
    return { reachable: false, status: 0, text: "" };
  } finally {
    clearTimeout(timer);
  }
}

function fileMentionsBrowse(filePath) {
  if (!filePath || !existsSync(filePath)) return false;
  try {
    const content = readFileSync(filePath, "utf8");
    return /["']?browse["']?\s*[:=]|\bopencode-browse\b|["']browse["']\s*,\s*["']mcp["']/i.test(content);
  } catch {
    return false;
  }
}

async function discoverBrowse() {
  const executable = findBinary(["browse", "opencode-browse"]);
  const relayProbe = await probeHttp("http://127.0.0.1:19988/status", 1200);

  if (!executable) {
    return {
      installed: false,
      version: null,
      executable: null,
      relayRunning: relayProbe.reachable,
      relayEndpoint: "http://127.0.0.1:19988",
      extensionConnected: false,
      browsers: [],
      tabs: [],
      configuredAgents: [],
      nextStep: "Install browse CLI and pair the browser extension.",
    };
  }

  const res = await execAsync(executable, ["status", "--json"], { timeout: 5000 });
  let parsed = null;
  try {
    parsed = JSON.parse(res.stdout);
  } catch {
    parsed = null;
  }

  const configuredAgents = Array.isArray(parsed?.setup?.agents) ? parsed.setup.agents : [];

  return {
    installed: Boolean(parsed?.setup?.installed ?? true),
    version: parsed?.setup?.version || parsed?.relay?.version || null,
    executable: parsed?.setup?.executable || executable,
    relayRunning: Boolean(parsed?.relay?.endpoint || relayProbe.reachable),
    relayEndpoint: parsed?.relay?.endpoint || "http://127.0.0.1:19988",
    extensionConnected: Boolean(parsed?.extension?.connected || parsed?.connected),
    browsers: Array.isArray(parsed?.extension?.browsers)
      ? parsed.extension.browsers.map((b) => ({
          id: b.id,
          name: b.name,
          connected: Boolean(b.connected),
          tabs: b.tabs ?? 0,
        }))
      : [],
    tabs: Array.isArray(parsed?.tabs)
      ? parsed.tabs.map((t) => ({
          id: t.tab ?? t.id ?? t.tabId ?? null,
          url: t.url || "",
          title: t.title || "",
          lent: Boolean(t.lent),
          owner: t.owner || "",
          lastUsed: t.lastUsed || "",
          busy: Boolean(t.busy),
        }))
      : [],
    configuredAgents,
    nextStep: parsed?.nextStep || null,
  };
}

const REASONING_LEVELS = {
  opencode: ["", "low", "medium", "high", "max"],
  hermes: ["", "low", "medium", "high"],
  pi: ["", "off", "minimal", "low", "medium", "high", "xhigh", "max"],
  omp: ["", "off", "minimal", "low", "medium", "high", "xhigh", "max"],
  claude: ["", "low", "medium", "high"],
  codex: ["", "low", "medium", "high", "xhigh"],
  agy: ["", "low", "medium", "high", "xhigh", "max"],
  gemini: [],
  ollama: [],
  t3: [],
  orca: [],
};

async function discoverOpenCodeModels() {
  const bin = findBinary(["opencode"]);
  if (!bin) return [];
  const res = await execAsync(bin, ["models"], { timeout: 5000 });
  if (!res.ok) return [];
  return res.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("=") && l.includes("/"));
}

async function discoverPiModels() {
  const bin = findBinary(["pi"]);
  if (!bin) return [];
  const res = await execAsync(bin, ["--list-models"], { timeout: 5000 });
  if (!res.ok) return [];
  const out = [];
  for (const raw of res.stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("provider ")) continue;
    const cols = line.split(/\s+/);
    if (cols.length >= 2) {
      out.push(`${cols[0]}/${cols[1]}`);
    }
  }
  return out;
}

const knownHermesProviders = new Set(KNOWN_HERMES_PROVIDER_SLUGS);

function getKnownHermesProviders() {
  const cfgPath = path.join(HOME, ".hermes", "config.yaml");
  if (existsSync(cfgPath)) {
    try {
      const parsed = parseHermesConfigYaml(readFileSync(cfgPath, "utf8"));
      if (parsed.currentProvider) knownHermesProviders.add(parsed.currentProvider);
      for (const slug of parsed.providers.keys()) {
        knownHermesProviders.add(slug);
      }
    } catch {
      /* ignore */
    }
  }
  return knownHermesProviders;
}

async function discoverHermesModels() {
  const result = await discoverHermesModelsFull({
    homeDir: HOME,
    execAsync,
    timeoutMs: 5000,
  });
  for (const slug of result.providers) {
    knownHermesProviders.add(slug);
  }
  return result.models;
}

function discoverOmpModels() {
  const cfgPath = path.join(HOME, ".omp", "agent", "config.yml");
  const found = [];
  if (existsSync(cfgPath)) {
    try {
      const text = readFileSync(cfgPath, "utf8");
      for (const match of text.matchAll(/^\s*(?:default|smol|slow|plan):\s*["']?([^\s"'#]+)["']?/gm)) {
        const clean = match[1].replace(/:(off|minimal|low|medium|high|xhigh|max|auto)$/i, "");
        if (clean) found.push(clean);
      }
    } catch {
      /* ignore */
    }
  }
  return Array.from(new Set(found));
}

function discoverCodexModels() {
  const cfgPath = path.join(HOME, ".codex", "config.toml");
  const found = [];
  if (existsSync(cfgPath)) {
    try {
      const text = readFileSync(cfgPath, "utf8");
      for (const match of text.matchAll(/^\s*model\s*=\s*["']([^"']+)["']/gm)) {
        if (match[1]) found.push(match[1]);
      }
    } catch {
      /* ignore */
    }
  }
  return Array.from(new Set([...found, "gpt-5.3-codex", "gpt-5.2", "o3"]));
}

async function discoverAgyModels() {
  const bin = findBinary(["agy"]);
  if (!bin) return [];
  const res = await execAsync(bin, ["models"], { timeout: 3500 });
  if (!res.ok) return [];
  return res.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^error:/i.test(l) && !/^NAME\b/i.test(l) && !/^[-=]+$/.test(l))
    .map((l) => l.split(/\s+/)[0])
    .filter(Boolean);
}

function readYamlScalar(text, key) {
  const m = new RegExp(`^${key}\\s*:\\s*["']?([^"'\\r\\n#]+)["']?`, "m").exec(String(text || ""));
  return m ? m[1].trim() : "";
}

async function discoverHermesProfiles(hermesDashboardUp = false) {
  const profiles = [];
  const seen = new Set();
  let defaultLabel = "";

  try {
    const defaultCfg = fs.readFileSync(path.join(HOME, ".hermes", "config.yaml"), "utf8");
    const name = readYamlScalar(defaultCfg, "profile_name");
    if (name) defaultLabel = `${name} (default)`;
  } catch {
    /* ignore */
  }

  if (hermesDashboardUp) {
    const apiRes = await probeHttp("http://127.0.0.1:9119/api/profiles", 1000);
    if (apiRes.reachable) {
      try {
        const parsed = JSON.parse(apiRes.text);
        const list = Array.isArray(parsed) ? parsed : parsed?.profiles || [];
        for (const p of list) {
          const id = String(p?.name || p?.id || "").trim();
          if (!id || id === "default") {
            if (p?.display_name || p?.profile_name) {
              defaultLabel = `${p.display_name || p.profile_name} (default)`;
            }
            continue;
          }
          if (seen.has(id)) continue;
          seen.add(id);
          const display = String(p?.display_name || p?.profile_name || "").trim();
          profiles.push({
            id,
            label: display && display !== id ? `${display} (${id})` : id,
            description: String(p?.description || "").trim(),
          });
        }
      } catch {
        /* ignore */
      }
    }
  }

  const profilesDir = path.join(HOME, ".hermes", "profiles");
  try {
    const entries = fs.readdirSync(profilesDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const id = entry.name;
      if (seen.has(id)) continue;
      const dir = path.join(profilesDir, id);
      const hasIdentity = ["config.yaml", ".env", "SOUL.md", "memories", "sessions"].some((f) =>
        fs.existsSync(path.join(dir, f)),
      );
      if (!hasIdentity) continue;
      seen.add(id);
      let display = "";
      try {
        const cfg = fs.readFileSync(path.join(dir, "config.yaml"), "utf8");
        display = readYamlScalar(cfg, "profile_name");
      } catch {
        /* ignore */
      }
      profiles.push({
        id,
        label: display && display !== id ? `${display} (${id})` : id,
      });
    }
  } catch {
    /* ignore */
  }

  return { profiles, defaultLabel };
}

function discoverCodexProfiles() {
  const cfgPath = path.join(HOME, ".codex", "config.toml");
  try {
    const text = fs.readFileSync(cfgPath, "utf8");
    const seen = new Set();
    const profiles = [];
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*\[profiles\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))\]/.exec(line);
      if (!m) continue;
      const id = (m[1] || m[2] || m[3] || "").trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      profiles.push({ id, label: id });
    }
    return profiles;
  } catch {
    return [];
  }
}

function discoverOmpProfiles() {
  const profilesDir = path.join(HOME, ".omp", "profiles");
  try {
    return fs
      .readdirSync(profilesDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => ({ id: e.name, label: e.name }));
  } catch {
    return [];
  }
}

async function discoverClaudeAgents() {
  const bin = findBinary(["claude"]);
  if (!bin) return [];
  const res = await execAsync(bin, ["agents", "--json"], { timeout: 3500 });
  if (!res.ok) return [];
  try {
    const parsed = JSON.parse(res.stdout);
    const list = Array.isArray(parsed) ? parsed : parsed?.agents || [];
    const seen = new Set();
    const agents = [];
    for (const item of list) {
      const id = typeof item === "string" ? item.trim() : String(item?.name || item?.id || "").trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      agents.push({
        id,
        label: id,
        description: typeof item === "object" ? String(item?.description || "").trim() : "",
      });
    }
    return agents;
  } catch {
    return [];
  }
}

async function discoverAgyAgents() {
  const bin = findBinary(["agy"]);
  if (!bin) return [];
  const res = await execAsync(bin, ["agent"], { timeout: 3500 });
  if (!res.ok) return [];
  const seen = new Set();
  const agents = [];
  for (const rawLine of res.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^error:/i.test(line) || /^NAME\b/i.test(line) || /^[-=]+$/.test(line)) continue;
    const id = line.split(/\s+/)[0];
    if (!id || seen.has(id)) continue;
    seen.add(id);
    agents.push({ id, label: id });
  }
  return agents;
}

async function discoverOpenCodeAgents(opencodeServerUp = false) {
  const seen = new Set();
  const agents = [];

  if (opencodeServerUp) {
    const res = await probeHttp("http://127.0.0.1:4096/agent", 1200);
    if (res.reachable) {
      try {
        const list = JSON.parse(res.text);
        if (Array.isArray(list)) {
          for (const item of list) {
            const id = String(item?.name || item?.id || "").trim();
            if (!id || seen.has(id) || item?.mode === "subagent") continue;
            seen.add(id);
            agents.push({
              id,
              label: id,
              description: String(item?.description || "").trim(),
            });
          }
        }
      } catch {
        /* ignore */
      }
    }
  }

  for (const cfgPath of [
    path.join(HOME, ".config", "opencode", "opencode.json"),
    path.join(HOME, ".opencode", "opencode.json"),
  ]) {
    try {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      const agentMap = parsed?.agent && typeof parsed.agent === "object" ? parsed.agent : null;
      if (!agentMap) continue;
      for (const [id, cfg] of Object.entries(agentMap)) {
        const cleanId = String(id || "").trim();
        if (!cleanId || seen.has(cleanId) || cfg?.mode === "subagent") continue;
        seen.add(cleanId);
        agents.push({
          id: cleanId,
          label: cleanId,
          description: String(cfg?.description || "").trim(),
        });
      }
    } catch {
      /* ignore */
    }
  }

  return agents;
}

async function discoverAll() {
  const [
    browse,
    ollamaProbe,
    llamaCppProbe,
    t3Probe,
    opencodeProbe,
    hermesProbe,
    opencodeModels,
    piModels,
    agyModels,
    hermesModels,
    claudeAgents,
    agyAgents,
  ] = await Promise.all([
    discoverBrowse(),
    probeHttp(`${OLLAMA_BASE_URL}/api/tags`, 1200),
    probeHttp(`${LLAMACPP_BASE_URL}/v1/models`, 1200),
    probeHttp("http://127.0.0.1:3773/api/auth/session", 1200),
    probeHttp("http://127.0.0.1:4096/global/health", 1200),
    probeHttp("http://127.0.0.1:9119/", 1200),
    discoverOpenCodeModels(),
    discoverPiModels(),
    discoverAgyModels(),
    discoverHermesModels(),
    discoverClaudeAgents(),
    discoverAgyAgents(),
  ]);

  const [hermesProfileInfo, opencodeAgents] = await Promise.all([
    discoverHermesProfiles(hermesProbe.reachable),
    discoverOpenCodeAgents(opencodeProbe.reachable),
  ]);

  let ollamaModels = [];
  if (ollamaProbe.reachable) {
    try {
      const data = JSON.parse(ollamaProbe.text);
      ollamaModels = (data.models || []).map((m) => m.name).filter(Boolean);
    } catch {
      /* ignore */
    }
  }

  let llamaCppModels = [];
  if (llamaCppProbe.reachable) {
    try {
      const data = JSON.parse(llamaCppProbe.text);
      llamaCppModels = (data.data || data.models || []).map((m) => m.id || m.name).filter(Boolean);
    } catch {
      /* ignore */
    }
  }

  const ompModels = discoverOmpModels();
  const codexModels = discoverCodexModels();
  const codexProfiles = discoverCodexProfiles();
  const ompProfiles = discoverOmpProfiles();

  const browseAgentSet = new Set(
    (browse.configuredAgents || []).map((a) => String(a.name || "").toLowerCase()),
  );

  const agents = [];
  for (const def of AGENT_DEFS) {
    const binaryPath = findBinary(def.binaries);
    let installed = Boolean(binaryPath);
    let running = false;
    let statusNote = installed ? "CLI ready" : "Not found on this machine";
    let models = [];
    let profiles = [];
    let defaultProfileLabel = "";

    if (def.id === "ollama") {
      running = ollamaProbe.reachable;
      installed = installed || running;
      models = ollamaModels;
      statusNote = running
        ? `${ollamaModels.length} model(s) available`
        : installed
          ? "Installed (start with `ollama serve`)"
          : "Not installed";
    } else if (def.id === "llamacpp") {
      running = llamaCppProbe.reachable;
      installed = installed || running;
      models = llamaCppModels;
      statusNote = running
        ? llamaCppModels.length > 0
          ? `${llamaCppModels.length} model(s) available`
          : "Server running (:8080)"
        : installed
          ? "Installed (start with `llama-server`)"
          : "Not installed";
    } else if (def.id === "t3") {
      running = t3Probe.reachable;
      installed = installed || running;
      statusNote = running
        ? "Running at http://127.0.0.1:3773 (use Embedded Web UI)"
        : installed
          ? "Installed (start with `t3`)"
          : "Not installed";
    } else if (def.id === "opencode") {
      running = opencodeProbe.reachable;
      models = opencodeModels;
      profiles = opencodeAgents;
      if (running) statusNote = "CLI + HTTP server running (:4096)";
    } else if (def.id === "pi") {
      models = piModels;
    } else if (def.id === "omp") {
      models = Array.from(new Set([...ompModels, ...piModels]));
      profiles = ompProfiles;
    } else if (def.id === "hermes") {
      running = hermesProbe.reachable;
      models = hermesModels;
      profiles = hermesProfileInfo.profiles;
      defaultProfileLabel = hermesProfileInfo.defaultLabel;
      if (running) statusNote = "CLI + Dashboard running (:9119)";
    } else if (def.id === "claude") {
      models = ["sonnet", "opus", "haiku"];
      profiles = claudeAgents;
    } else if (def.id === "codex") {
      models = codexModels;
      profiles = codexProfiles;
    } else if (def.id === "agy") {
      models = agyModels;
      profiles = agyAgents;
    } else if (def.id === "gemini") {
      models = ["gemini-2.5-pro", "gemini-2.5-flash"];
    } else if (def.id === "orca" && binaryPath) {
      statusNote = "Orca IDE detected (MCP / CLI available)";
    }

    const browseConfigured =
      (def.browseKey && browseAgentSet.has(def.browseKey)) ||
      def.mcpConfigPaths.some((p) => fileMentionsBrowse(p)) ||
      def.browseSupport === "builtin+mcp" ||
      (def.browseSupport === "extension" && running);

    agents.push({
      id: def.id,
      name: def.name,
      description: def.description,
      installed,
      running,
      binaryPath,
      statusNote,
      browseSupport: def.browseSupport,
      browseConfigured: Boolean(browseConfigured),
      supportsNativeChat: Boolean(def.supportsNativeChat),
      supportsEmbed: Boolean(def.supportsEmbed),
      defaultHttpUrl: def.defaultHttpUrl || null,
      models,
      profileKind: def.profileKind || "",
      profiles,
      defaultProfileLabel,
      reasoningLevels: REASONING_LEVELS[def.id] || [],
    });
  }

  return {
    ok: true,
    bridge: {
      version: "1.0.0",
      host: HOST,
      port: PORT,
      cwd: HOME,
      platform: process.platform,
    },
    browse,
    agents,
  };
}

// ---------------------------------------------------------------------------
// Chat / Streaming execution
// ---------------------------------------------------------------------------

const ANSI_ESCAPE_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

function stripAnsi(text) {
  return String(text || "").replace(ANSI_ESCAPE_RE, "");
}

function sendSse(res, event, data) {
  if (res.writableEnded || res.destroyed) return true;
  return res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

async function sendSseWithBackpressure(res, event, data) {
  if (sendSse(res, event, data)) return;
  await new Promise((resolve) => {
    const done = () => {
      res.off("drain", done);
      res.off("close", done);
      res.off("error", done);
      resolve();
    };
    res.once("drain", done);
    res.once("close", done);
    res.once("error", done);
  });
}

async function getDiscovery({ force = false } = {}) {
  const now = Date.now();
  if (discoverCache.promise) return discoverCache.promise;
  if (discoverCache.data) {
    const age = now - discoverCache.at;
    if (!force && age < DISCOVER_TTL_MS) return discoverCache.data;
    if (force && age < MIN_FORCE_DISCOVER_INTERVAL_MS) return discoverCache.data;
  }

  const gen = (discoverCache.gen || 0) + 1;
  discoverCache.gen = gen;
  const inflight = discoverAll()
    .then((data) => {
      if (discoverCache.gen === gen) {
        discoverCache = { at: Date.now(), promise: null, data, gen };
      }
      return data;
    })
    .catch((err) => {
      if (discoverCache.gen === gen) {
        discoverCache.promise = null;
      }
      throw err;
    });
  discoverCache.promise = inflight;
  return inflight;
}

const ALLOWED_BROWSE_AGENTS = new Set(AGENT_DEFS.map((d) => d.browseKey).filter(Boolean));
const PROFILE_SUPPORTED_AGENTS = new Set(AGENT_DEFS.filter((d) => d.profileKind).map((d) => d.id));
const SAFE_MODEL_RE = /^[A-Za-z0-9._:/@#+-]+$/;
const SAFE_SESSION_RE = /^[A-Za-z0-9_.:-]+$/;
const SAFE_PROFILE_RE = /^[A-Za-z0-9_.:@/ -]+$/;

function validateCliArgs(agentId, { message, sessionId, model, reasoning, profile }) {
  const cleanMessage = String(message ?? "");
  if (!cleanMessage.trim()) {
    throw new Error("Prompt cannot be empty.");
  }
  if (cleanMessage.includes("\0")) {
    throw new Error("Prompt contains invalid null byte.");
  }
  if (cleanMessage.trimStart().startsWith("-")) {
    throw new Error("Prompts cannot start with '-'. Add leading text before dashes or flags.");
  }

  const cleanModel = String(model || "").trim();
  if (cleanModel) {
    if (cleanModel.startsWith("-") || !SAFE_MODEL_RE.test(cleanModel)) {
      throw new Error("Invalid model identifier.");
    }
  }

  const cleanSessionId = String(sessionId || "").trim();
  if (cleanSessionId) {
    if (cleanSessionId.startsWith("-") || !SAFE_SESSION_RE.test(cleanSessionId)) {
      throw new Error("Invalid session identifier.");
    }
  }

  const cleanProfile = String(profile || "").trim();
  if (cleanProfile) {
    if (!PROFILE_SUPPORTED_AGENTS.has(agentId)) {
      throw new Error(`Agent "${agentId}" does not support profiles or bots.`);
    }
    if (cleanProfile.startsWith("-") || !SAFE_PROFILE_RE.test(cleanProfile)) {
      throw new Error("Invalid profile or bot identifier.");
    }
  }

  const effort = String(reasoning || "").trim().toLowerCase();
  if (effort) {
    const allowedLevels = REASONING_LEVELS[agentId] || [];
    if (!allowedLevels.includes(effort)) {
      throw new Error(`Invalid reasoning level "${effort}" for ${agentId}.`);
    }
  }

  return {
    message: cleanMessage,
    model: cleanModel,
    sessionId: cleanSessionId,
    profile: cleanProfile,
    effort,
  };
}

function buildAgentCommand(agentId, { message, sessionId, model, reasoning, profile, useOpenCodeServer = false }) {
  const safe = validateCliArgs(agentId, { message, sessionId, model, reasoning, profile });
  const { effort } = safe;
  switch (agentId) {
    case "opencode": {
      const bin = findBinary(["opencode"]);
      if (!bin) throw new Error("OpenCode CLI not found on this machine.");
      const args = ["run"];
      if (useOpenCodeServer && opencodeServerUrl) {
        args.push("--server", opencodeServerUrl);
      } else {
        args.push("--standalone");
      }
      args.push("--format", "json");
      if (safe.sessionId && safe.sessionId.startsWith("ses")) {
        args.push("--session", safe.sessionId);
      }
      if (safe.profile) {
        args.push("--agent", safe.profile);
      }
      if (safe.model) {
        const isLocalProvider = /^(ollama|llamacpp|llama-cpp|lmstudio)\//i.test(safe.model);
        const modelArg =
          effort && !safe.model.includes("#") && !isLocalProvider ? `${safe.model}#${effort}` : safe.model;
        args.push("--model", modelArg);
      }
      args.push("--", safe.message);
      return { bin, args, mode: "opencode-json", sessionMode: "discovered" };
    }
    case "hermes": {
      const bin = findBinary(["hermes"]);
      if (!bin) throw new Error("Hermes CLI not found on this machine.");
      // Pass prompt over stdin (`--query-file -`) so it stays out of process argv.
      // `--profile` must precede the `chat` subcommand.
      const args = [];
      if (safe.profile) args.push("--profile", safe.profile);
      args.push("chat", "--query-file", "-", "--oneshot", "-Q");
      if (safe.sessionId) args.push("--resume", safe.sessionId);
      if (safe.model) {
        const resolved = splitHermesModelArg(safe.model, getKnownHermesProviders());
        if (resolved.provider) args.push("--provider", resolved.provider);
        if (resolved.model) args.push("-m", resolved.model);
      }
      if (effort) args.push("--reasoning", effort === "max" ? "high" : effort);
      return { bin, args, stdin: safe.message, mode: "text", sessionMode: "discovered" };
    }
    case "pi": {
      const bin = findBinary(["pi"]);
      if (!bin) throw new Error("Pi CLI not found on this machine.");
      const args = ["--print"];
      if (safe.sessionId) args.push("--continue");
      if (safe.model) args.push("--model", safe.model);
      if (effort) args.push("--thinking", effort);
      args.push("--", safe.message);
      return { bin, args, mode: "text", sessionMode: "boolean" };
    }
    case "omp": {
      const bin = findBinary(["omp"]);
      if (!bin) throw new Error("OMP CLI not found on this machine.");
      const args = ["-p"];
      if (safe.profile) args.push(`--profile=${safe.profile}`);
      if (safe.sessionId) args.push("-c");
      if (safe.model) args.push(`--model=${safe.model}`);
      if (effort) args.push(`--thinking=${effort}`);
      args.push("--", safe.message);
      return { bin, args, mode: "text", sessionMode: "boolean" };
    }
    case "claude": {
      const bin = findBinary(["claude"]);
      if (!bin) throw new Error("Claude Code CLI not found on this machine.");
      // `-p` reads the prompt from piped stdin so it stays out of process argv.
      const args = ["-p", "--output-format", "stream-json", "--verbose"];
      if (safe.profile) args.push("--agent", safe.profile);
      if (safe.sessionId) args.push("--resume", safe.sessionId);
      if (safe.model) args.push("--model", safe.model);
      if (effort) args.push("--effort", effort === "max" ? "high" : effort);
      return { bin, args, stdin: safe.message, mode: "claude-stream-json", sessionMode: "discovered" };
    }
    case "codex": {
      const bin = findBinary(["codex"]);
      if (!bin) throw new Error("Codex CLI not found on this machine.");
      const reasoningOpt = effort
        ? ["-c", `model_reasoning_effort=${effort === "max" ? "high" : effort}`]
        : [];
      const profileOpt = safe.profile ? ["-p", safe.profile] : [];
      // `-` reads the prompt from stdin (documented for both `exec` and `exec resume`).
      const args = safe.sessionId
        ? [...profileOpt, "exec", "resume", "--last", ...reasoningOpt, "-"]
        : [...profileOpt, "exec", "--skip-git-repo-check", ...reasoningOpt, ...(safe.model ? ["-m", safe.model] : []), "-"];
      return { bin, args, stdin: safe.message, mode: "text", sessionMode: "boolean" };
    }
    case "agy": {
      const bin = findBinary(["agy"]);
      if (!bin) throw new Error("Antigravity CLI (`agy`) not found on this machine.");
      // Run under agy's own approval gate, never an auto-approval mode (`--mode auto`).
      const args = ["-p", safe.message, "--output-format", "text"];
      if (safe.profile) args.push("--agent", safe.profile);
      if (safe.sessionId) args.push("--continue");
      if (safe.model) args.push("--model", safe.model);
      if (effort) args.push("--effort", effort);
      return { bin, args, mode: "text", sessionMode: "boolean" };
    }
    case "gemini": {
      const bin = findBinary(["gemini"]);
      if (!bin) throw new Error("Gemini CLI not found on this machine.");
      const args = ["-p", safe.message];
      if (safe.model) args.push("-m", safe.model);
      return { bin, args, mode: "text", sessionMode: "none" };
    }
    default:
      throw new Error(`Agent "${agentId}" does not support native CLI streaming.`);
  }
}

async function handleOllamaChat(req, res, body, requestId, runEntry, imageFiles = []) {
  let model = String(body.model || "").trim();
  const controller = new AbortController();
  runEntry.abort = () => controller.abort();
  req.on("close", () => {
    controller.abort();
    deleteRunIfSame(requestId, runEntry);
  });

  try {
    if (!model) {
      const tags = await probeHttp(`${OLLAMA_BASE_URL}/api/tags`, 2000);
      if (tags.reachable) {
        try {
          model = JSON.parse(tags.text)?.models?.[0]?.name || "";
        } catch {
          model = "";
        }
      }
    }
    if (!model) {
      sendSse(res, "error", { message: "No Ollama model found. Pull one first (e.g. `ollama pull llama3.2`)." });
      return;
    }

    sendSse(res, "start", { requestId, agentId: "ollama", model });

    const baseMessages = Array.isArray(body.history) && body.history.length > 0
      ? body.history
      : [{ role: "user", content: body.message }];
    const messages = attachImagesToOllamaMessages(baseMessages, imageFiles);

    const rawCtx = Number(body.ollamaNumCtx);
    const numCtx = Number.isFinite(rawCtx) && rawCtx > 0
      ? Math.max(2048, Math.min(262144, Math.round(rawCtx)))
      : 16384;

    const upstream = await fetch(`${OLLAMA_BASE_URL}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, messages, stream: true, options: { num_ctx: numCtx } }),
      signal: controller.signal,
      redirect: "manual",
    });

    if (!upstream.ok || !upstream.body) {
      throw new Error(`Ollama returned HTTP ${upstream.status}`);
    }

    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const chunk = JSON.parse(line);
          if (chunk.message?.content) {
            await sendSseWithBackpressure(res, "delta", { text: chunk.message.content });
          }
        } catch {
          /* skip partial line */
        }
      }
    }

    sendSse(res, "done", { sessionId: body.sessionId || requestId, exitCode: 0 });
  } catch (error) {
    if (error.name !== "AbortError") {
      sendSse(res, "error", { message: error.message || String(error) });
    }
  } finally {
    deleteRunIfSame(requestId, runEntry);
    if (!res.writableEnded) res.end();
  }
}

async function handleLlamaCppChat(req, res, body, requestId, runEntry, imageFiles = []) {
  let model = String(body.model || "").trim();
  const controller = new AbortController();
  runEntry.abort = () => controller.abort();
  req.on("close", () => {
    controller.abort();
    deleteRunIfSame(requestId, runEntry);
  });

  try {
    if (!model) {
      const modelsProbe = await probeHttp(`${LLAMACPP_BASE_URL}/v1/models`, 2000);
      if (modelsProbe.reachable) {
        try {
          const parsed = JSON.parse(modelsProbe.text);
          model = parsed?.data?.[0]?.id || parsed?.models?.[0]?.name || "";
        } catch {
          model = "";
        }
      }
    }

    sendSse(res, "start", { requestId, agentId: "llamacpp", model: model || "default" });

    const baseMessages =
      Array.isArray(body.history) && body.history.length > 0
        ? body.history
        : [{ role: "user", content: body.message }];
    const messages = attachImagesToOpenAiMessages(baseMessages, imageFiles);

    const payload = { messages, stream: true };
    if (model) payload.model = model;

    const upstream = await fetch(`${LLAMACPP_BASE_URL}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
      redirect: "manual",
    }).catch((err) => {
      if (err?.name === "AbortError") throw err;
      const code = err?.cause?.code || err?.code || "";
      if (code === "ECONNREFUSED" || /fetch failed/i.test(String(err?.message || ""))) {
        throw new Error(
          `Cannot reach llama.cpp server at ${LLAMACPP_BASE_URL}. Start \`llama-server -m <model.gguf> --port 8080\` or set BPA_LLAMACPP_URL.`,
        );
      }
      throw err;
    });

    if (!upstream.ok || !upstream.body) {
      throw new Error(`llama.cpp returned HTTP ${upstream.status}`);
    }

    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const dataStr = trimmed.slice(5).trim();
        if (!dataStr || dataStr === "[DONE]") continue;
        try {
          const chunk = JSON.parse(dataStr);
          const delta = chunk.choices?.[0]?.delta?.content;
          if (delta) await sendSseWithBackpressure(res, "delta", { text: delta });
        } catch {
          /* skip partial SSE line */
        }
      }
    }

    sendSse(res, "done", { sessionId: body.sessionId || requestId, exitCode: 0 });
  } catch (error) {
    if (error.name !== "AbortError") {
      sendSse(res, "error", { message: error.message || String(error) });
    }
  } finally {
    deleteRunIfSame(requestId, runEntry);
    if (!res.writableEnded) res.end();
  }
}

async function handleChat(req, res, body) {
  const requestId = String(body.requestId || "").trim() || crypto.randomUUID();
  if (activeRuns.has(requestId)) {
    sendJson(req, res, 409, {
      ok: false,
      error: "Duplicate requestId: a chat with this ID is already active.",
    });
    return;
  }
  if (activeRuns.size >= MAX_CONCURRENT_CHATS) {
    sendJson(req, res, 429, {
      ok: false,
      error: `Too many concurrent chat requests (max ${MAX_CONCURRENT_CHATS}).`,
    });
    return;
  }

  const runEntry = { abort: () => {} };
  activeRuns.set(requestId, runEntry);

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    ...corsHeaders(req),
  });

  const agentId = String(body.agentId || "").trim();
  const message = String(body.message || "").trim();
  if (!agentId || !message) {
    deleteRunIfSame(requestId, runEntry);
    sendSse(res, "error", { message: "Missing agentId or message." });
    res.end();
    return;
  }

  if (agentId === "ollama" || agentId === "llamacpp") {
    let imageFiles = [];
    try {
      imageFiles = validateBridgeImages(body.images);
    } catch (error) {
      deleteRunIfSame(requestId, runEntry);
      sendSse(res, "error", { message: error.message });
      res.end();
      return;
    }
    if (agentId === "ollama") {
      await handleOllamaChat(req, res, body, requestId, runEntry, imageFiles);
    } else {
      await handleLlamaCppChat(req, res, body, requestId, runEntry, imageFiles);
    }
    return;
  }

  const useOpenCodeServer =
    agentId === "opencode" && Boolean(opencodeServerReady && opencodeServerProc && opencodeServerUrl);
  let spec;
  let imageCleanup = () => {};
  try {
    spec = buildAgentCommand(agentId, {
      message,
      sessionId: body.sessionId || "",
      model: body.model || "",
      reasoning: body.reasoning || "",
      profile: body.profile || "",
      useOpenCodeServer,
    });
    const materialized = materializeBridgeImages(body.images);
    imageCleanup = materialized.cleanup;
    if (materialized.files.length > 0) {
      spec = applyImagesToAgentSpec(agentId, spec, materialized.files, {
        hasSession: Boolean(String(body.sessionId || "").trim()),
        tmpDir: materialized.tmpDir,
      });
    }
  } catch (error) {
    imageCleanup();
    deleteRunIfSame(requestId, runEntry);
    sendSse(res, "error", { message: error.message });
    res.end();
    return;
  }

  // Never accept cwd from HTTP request bodies.
  const cwd = HOME;
  const childEnv = buildChildEnv({ includeOpenCodePassword: useOpenCodeServer });
  const hasStdin = typeof spec.stdin === "string";
  let child;
  try {
    child = spawn(spec.bin, spec.args, {
      cwd,
      env: childEnv,
      detached: process.platform !== "win32",
      stdio: [hasStdin ? "pipe" : "ignore", "pipe", "pipe"],
    });
  } catch (error) {
    imageCleanup();
    deleteRunIfSame(requestId, runEntry);
    sendSse(res, "error", { message: `Failed to start ${agentId}: ${error.message}` });
    if (!res.writableEnded) res.end();
    return;
  }
  if (hasStdin && child.stdin) {
    child.stdin.on("error", () => {});
    child.stdin.end(spec.stdin);
  }

  const killProcessTree = () => {
    if (!child.pid || child.exitCode !== null) return;
    if (process.platform !== "win32") {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        try {
          child.kill("SIGTERM");
        } catch {
          /* ignore */
        }
      }
      setTimeout(() => {
        if (child.exitCode === null) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            try {
              child.kill("SIGKILL");
            } catch {
              /* ignore */
            }
          }
        }
      }, 350);
    } else {
      try {
        child.kill("SIGTERM");
      } catch {
        /* ignore */
      }
    }
  };

  runEntry.abort = () => {
    killProcessTree();
    imageCleanup();
    if (!res.writableEnded) res.end();
  };

  const handleAbortClose = () => {
    if (!res.writableEnded) {
      killProcessTree();
      imageCleanup();
    }
    deleteRunIfSame(requestId, runEntry);
  };

  req.on("close", handleAbortClose);
  res.on("close", handleAbortClose);

  sendSse(res, "start", { requestId, agentId });

  let discoveredSessionId =
    spec.sessionMode === "boolean"
      ? body.sessionId || requestId
      : spec.sessionMode === "discovered"
        ? body.sessionId || ""
        : "";
  if (agentId === "opencode" && !discoveredSessionId.startsWith("ses")) {
    discoveredSessionId = "";
  }
  const MAX_STDERR_CHARS = 256 * 1024;
  const MAX_LINE_BUFFER_CHARS = 1024 * 1024;
  let emittedAnyText = false;
  let lastEmittedEndedWithSpace = true;
  let lineBuffer = "";
  let skippingOversizedLine = false;
  let stderrText = "";

  function appendStderr(text) {
    if (!text) return;
    stderrText += text;
    if (stderrText.length > MAX_STDERR_CHARS) {
      stderrText = stderrText.slice(-MAX_STDERR_CHARS);
    }
  }

  function writeChildSse(event, data) {
    const ok = sendSse(res, event, data);
    if (!ok && child.stdout && !child.stdout.isPaused()) {
      child.stdout.pause();
      res.once("drain", () => {
        if (!child.stdout.destroyed) child.stdout.resume();
      });
    }
  }

  function processJsonLine(line) {
    if (!line.trim()) return;
    try {
      const ev = JSON.parse(line);
      if (spec.mode === "claude-stream-json") {
        if (ev.session_id) discoveredSessionId = ev.session_id;
        if (ev.type === "assistant" && Array.isArray(ev.message?.content)) {
          for (const block of ev.message.content) {
            if (block.type === "text" && block.text) {
              emittedAnyText = true;
              writeChildSse("delta", { text: block.text });
            } else if (block.type === "tool_use" && block.name) {
              writeChildSse("status", { text: `Using tool: ${block.name}` });
            }
          }
        } else if (ev.type === "result" && ev.result && !emittedAnyText) {
          emittedAnyText = true;
          writeChildSse("delta", { text: String(ev.result) });
        }
      } else if (spec.mode === "opencode-json") {
        const sid = ev.sessionID || ev.part?.sessionID;
        if (typeof sid === "string" && sid.startsWith("ses")) {
          discoveredSessionId = sid;
        }
        if (ev.type === "text" && ev.part?.text) {
          const chunkText = String(ev.part.text);
          const prefix =
            emittedAnyText && !lastEmittedEndedWithSpace && !/^\s/.test(chunkText) ? "\n\n" : "";
          emittedAnyText = true;
          lastEmittedEndedWithSpace = /\s$/.test(chunkText);
          writeChildSse("delta", { text: prefix + chunkText });
        } else if (ev.type === "tool_use") {
          const toolName = ev.part?.tool || ev.part?.state?.title || ev.part?.name;
          if (toolName) {
            writeChildSse("status", { text: `Using tool: ${toolName}` });
          }
        } else if (ev.type === "error") {
          const msg = ev.error?.data?.message || ev.error?.message || ev.message;
          if (msg) appendStderr((stderrText ? "\n" : "") + String(msg));
        }
      }
    } catch {
      /* ignore non-JSON debug line */
    }
  }

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    if (spec.mode === "claude-stream-json" || spec.mode === "opencode-json") {
      let data = chunk;
      if (skippingOversizedLine) {
        const nlIdx = data.indexOf("\n");
        if (nlIdx === -1) return;
        skippingOversizedLine = false;
        data = data.slice(nlIdx + 1);
        if (!data) return;
      }
      lineBuffer += data;
      const lines = lineBuffer.split("\n");
      lineBuffer = lines.pop() || "";
      for (const line of lines) {
        if (line.length <= MAX_LINE_BUFFER_CHARS) {
          processJsonLine(line);
        }
      }
      if (lineBuffer.length > MAX_LINE_BUFFER_CHARS) {
        lineBuffer = "";
        skippingOversizedLine = true;
      }
      return;
    }

    emittedAnyText = true;
    writeChildSse("delta", { text: chunk });
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    appendStderr(chunk);
  });

  child.on("error", (error) => {
    imageCleanup();
    deleteRunIfSame(requestId, runEntry);
    sendSse(res, "error", { message: `Failed to start ${agentId}: ${error.message}` });
    if (!res.writableEnded) res.end();
  });

  child.on("close", (code) => {
    imageCleanup();
    deleteRunIfSame(requestId, runEntry);
    if ((spec.mode === "claude-stream-json" || spec.mode === "opencode-json") && !skippingOversizedLine && lineBuffer.trim()) {
      processJsonLine(lineBuffer);
      lineBuffer = "";
    }
    if (code !== 0 && !emittedAnyText) {
      const detail = stripAnsi(stderrText).trim().slice(-500) || `${agentId} exited with code ${code}`;
      sendSse(res, "error", { message: detail });
    } else {
      sendSse(res, "done", { sessionId: discoveredSessionId, exitCode: code ?? 0 });
    }
    res.end();
  });
}

// ---------------------------------------------------------------------------
// HTTP server & routing
// ---------------------------------------------------------------------------

function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (ALLOWED_EXTENSION_ID) {
    return origin === `chrome-extension://${ALLOWED_EXTENSION_ID}`;
  }
  if (REQUIRE_EXTENSION_ID) return false;
  return /^chrome-extension:\/\/[a-p]{32}$/.test(origin);
}

function isAllowedHost(req) {
  const host = String(req.headers.host || "").trim().toLowerCase();
  return ALLOWED_HTTP_HOSTS.has(host);
}

function verifyBearerToken(req) {
  const auth = String(req.headers.authorization || "");
  const match = /^Bearer\s+(\S+)$/i.exec(auth);
  if (!match) return false;
  const presented = Buffer.from(match[1], "utf8");
  if (presented.length !== BRIDGE_TOKEN_BUF.length) return false;
  return crypto.timingSafeEqual(presented, BRIDGE_TOKEN_BUF);
}

function corsHeaders(req) {
  const origin = req.headers.origin || "";
  if (!isAllowedOrigin(origin)) {
    return { Vary: "Origin" };
  }
  return {
    "Access-Control-Allow-Origin": origin,
    Vary: "Origin",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
  };
}

function sendJson(req, res, status, payload, extraHeaders = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    ...corsHeaders(req),
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

function createHttpError(status, message) {
  const err = new Error(message);
  err.statusCode = status;
  return err;
}

function readJsonBody(req, { maxBytes = 2 * 1024 * 1024 } = {}) {
  const contentType = String(req.headers["content-type"] || "");
  if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
    return Promise.reject(createHttpError(415, "Content-Type must be application/json."));
  }

  return new Promise((resolve, reject) => {
    let raw = "";
    let settled = false;
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      if (settled) return;
      raw += chunk;
      if (raw.length > maxBytes) {
        settled = true;
        reject(createHttpError(413, "Request body too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      if (!raw.trim()) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          return reject(createHttpError(400, "JSON body must be an object"));
        }
        resolve(parsed);
      } catch {
        reject(createHttpError(400, "Invalid JSON body"));
      }
    });
    req.on("error", (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

const server = http.createServer(async (req, res) => {
  // 1. Strict Host header validation (defends against DNS rebinding).
  if (!isAllowedHost(req)) {
    res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: false, error: "Forbidden host." }));
    return;
  }

  // 2. Strict Origin validation (deny-by-default; never allow web pages).
  const origin = req.headers.origin;
  if (origin !== undefined && !isAllowedOrigin(origin)) {
    res.writeHead(403, { "Content-Type": "application/json; charset=utf-8", Vary: "Origin" });
    res.end(JSON.stringify({ ok: false, error: "Forbidden origin." }));
    return;
  }

  // Defense-in-depth against browser cross-site / no-cors fetches lacking an allowed Origin.
  const fetchSite = String(req.headers["sec-fetch-site"] || "").toLowerCase();
  if (fetchSite && fetchSite !== "none" && !isAllowedOrigin(origin || "")) {
    res.writeHead(403, { "Content-Type": "application/json; charset=utf-8", Vary: "Origin" });
    res.end(JSON.stringify({ ok: false, error: "Forbidden cross-site request." }));
    return;
  }

  const url = new URL(req.url || "/", `http://${HOST}:${PORT}`);

  if (req.method === "OPTIONS") {
    res.writeHead(204, corsHeaders(req));
    res.end();
    return;
  }

  // 3. Require valid Bearer token on every endpoint.
  if (!verifyBearerToken(req)) {
    sendJson(
      req,
      res,
      401,
      { ok: false, error: "Unauthorized: valid Bearer token required." },
      { "WWW-Authenticate": 'Bearer realm="browse-plus-bridge"' },
    );
    return;
  }

  try {
    if (req.method === "GET" && url.pathname === "/api/health") {
      sendJson(req, res, 200, { ok: true, service: "browse-plus-bridge", version: "1.0.0" });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/discover") {
      const force = url.searchParams.get("refresh") === "1";
      const data = await getDiscovery({ force });
      sendJson(req, res, 200, data);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/warmup") {
      const body = await readJsonBody(req);
      const status = await warmupAgent(body);
      sendJson(req, res, 200, status);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/browse/status") {
      const browse = await discoverBrowse();
      sendJson(req, res, 200, { ok: true, browse });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/browse/configure") {
      const body = await readJsonBody(req);
      const bin = findBinary(["browse", "opencode-browse"]);
      if (!bin) {
        sendJson(req, res, 404, {
          ok: false,
          error: "`browse` CLI is not installed yet. Follow Step 1 in Settings to install it.",
        });
        return;
      }
      let args = ["install", "-y", "--no-open", "--no-wait"];
      if (body.agent !== undefined && body.agent !== null && String(body.agent).trim() !== "") {
        const agentKey = String(body.agent).trim();
        if (!ALLOWED_BROWSE_AGENTS.has(agentKey)) {
          sendJson(req, res, 400, { ok: false, error: `Unsupported browse agent: ${agentKey}` });
          return;
        }
        args = ["install", "-a", agentKey, "--no-open", "--no-wait"];
      }
      const result = await execAsync(bin, args, { timeout: 15000 });
      const browse = await discoverBrowse();
      sendJson(req, res, result.ok ? 200 : 500, {
        ok: result.ok,
        stdout: result.stdout.trim(),
        stderr: result.stderr.trim(),
        browse,
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/chat") {
      const body = await readJsonBody(req, { maxBytes: 12 * 1024 * 1024 });
      await handleChat(req, res, body);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/chat/abort") {
      const body = await readJsonBody(req);
      const reqId = String(body.requestId || "").trim();
      const run = reqId ? activeRuns.get(reqId) : null;
      if (run) {
        run.abort();
        deleteRunIfSame(reqId, run);
      }
      sendJson(req, res, 200, { ok: true, aborted: Boolean(run) });
      return;
    }

    sendJson(req, res, 404, { ok: false, error: "Not found" });
  } catch (error) {
    const status = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
    sendJson(req, res, status, { ok: false, error: error.message || String(error) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Browse Plus Agent Bridge listening on http://${HOST}:${PORT}`);
  if (BRIDGE_AUTH.file) {
    console.log(`Bridge auth token (${BRIDGE_AUTH.source}): ${BRIDGE_AUTH.file}`);
    console.log(`Run \`cat ${BRIDGE_AUTH.file}\` and paste it into Extension Settings -> Local Bridge Token.`);
  } else {
    console.log(`Bridge auth token: loaded from BPA_BRIDGE_TOKEN`);
  }
  if (ALLOWED_EXTENSION_ID) {
    console.log(`Allowed extension origin pinned to: chrome-extension://${ALLOWED_EXTENSION_ID}`);
  } else {
    console.warn(
      `WARNING: BPA_ALLOWED_EXTENSION_ID is not set; any local Chrome extension origin presenting the bearer token is accepted. Pin your extension ID with BPA_ALLOWED_EXTENSION_ID=<32-char-id> (or set BPA_REQUIRE_EXTENSION_ID=1 to enforce).`,
    );
  }
  console.log(`Endpoints: GET /api/discover, POST /api/warmup, POST /api/chat, POST /api/browse/configure`);
  // Background warm discovery cache on bridge startup.
  getDiscovery().catch(() => {});
});

if (process.platform !== "win32") {
  process.on("SIGHUP", () => {
    if (!BRIDGE_AUTH.file) {
      console.log("SIGHUP received, but bridge token is loaded from BPA_BRIDGE_TOKEN env var.");
      return;
    }
    try {
      const reloaded = readFileSync(BRIDGE_AUTH.file, "utf8").trim();
      if (reloaded.length < 16) {
        console.warn("SIGHUP ignored: token file must be at least 16 characters.");
        return;
      }
      BRIDGE_AUTH = { ...BRIDGE_AUTH, token: reloaded, source: "reloaded" };
      BRIDGE_TOKEN_BUF = Buffer.from(reloaded, "utf8");
      console.log(`Bridge auth token reloaded live from ${BRIDGE_AUTH.file}.`);
    } catch (error) {
      console.warn(`SIGHUP failed to reload token file: ${error.message}`);
    }
  });
}

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    try {
      opencodeServerProc?.kill("SIGTERM");
    } catch {
      /* ignore */
    }
    process.exit(0);
  });
}
