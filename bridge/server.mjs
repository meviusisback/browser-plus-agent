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
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

const HOST = "127.0.0.1";
const PORT = Number(process.env.PORT || process.env.BPA_BRIDGE_PORT || 4773);
const HOME = os.homedir();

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
  return {
    ...process.env,
    PATH: merged.join(path.delimiter),
    NO_COLOR: "1",
    FORCE_COLOR: "0",
  };
}

const RUNTIME_ENV = buildEnv();

/** Track in-flight chat processes so the UI can abort them cleanly. */
const activeRuns = new Map();

/** Short-lived discovery cache so opening the panel responds immediately. */
let discoverCache = { at: 0, promise: null, data: null };
const DISCOVER_TTL_MS = 8000;

/** Managed background OpenCode server for warm, zero-cold-start runs (ephemeral port + ephemeral auth). */
let opencodeServerUrl = "";
const OPENCODE_BRIDGE_PASSWORD = crypto.randomBytes(24).toString("hex");
let opencodeServerProc = null;
let opencodeServerReady = false;
let opencodeServerBoot = null;
let opencodeServerWanted = false;

/** Track the currently preloaded agent so switching agents closes the previous one. */
let currentWarmed = { agentId: "", model: "", ollamaUrl: "" };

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

async function unloadOllamaModel(model, ollamaUrl) {
  if (!model) return;
  const baseUrl = (ollamaUrl || "http://127.0.0.1:11434").replace(/\/$/, "");
  await fetch(`${baseUrl}/api/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model, prompt: "", keep_alive: 0 }),
  }).catch(() => {});
}

async function cooldownPreviousAgent(nextAgentId, nextModel = "", nextOllamaUrl = "") {
  const prev = currentWarmed;
  if (!prev.agentId) return;

  if (prev.agentId === "opencode" && nextAgentId !== "opencode") {
    stopOpenCodeServer();
  }

  if (
    prev.agentId === "ollama" &&
    prev.model &&
    (nextAgentId !== "ollama" || prev.model !== nextModel || prev.ollamaUrl !== nextOllamaUrl)
  ) {
    await unloadOllamaModel(prev.model, prev.ollamaUrl);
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

async function warmupAgent({ agentId, model, ollamaUrl, llamaCppUrl }) {
  const nextAgentId = String(agentId || "").trim();
  const baseUrl = (ollamaUrl || "http://127.0.0.1:11434").replace(/\/$/, "");
  const llamaBaseUrl = (llamaCppUrl || "http://127.0.0.1:8080").replace(/\/$/, "");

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
    let targetModel = model || "";
    if (!targetModel) {
      const tags = await probeHttp(`${baseUrl}/api/tags`, 1200);
      if (tags.reachable) {
        try {
          targetModel = JSON.parse(tags.text)?.models?.[0]?.name || "";
        } catch {
          targetModel = "";
        }
      }
    }
    await cooldownPreviousAgent("ollama", targetModel, baseUrl);
    if (targetModel) {
      fetch(`${baseUrl}/api/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: targetModel, prompt: "", keep_alive: "10m" }),
      }).catch(() => {});
    }
    currentWarmed = { agentId: "ollama", model: targetModel, ollamaUrl: baseUrl };
    return { ok: true, agentId: "ollama", warm: Boolean(targetModel), model: targetModel };
  }

  if (nextAgentId === "llamacpp") {
    await cooldownPreviousAgent("llamacpp", model || "", "");
    const probe = await probeHttp(`${llamaBaseUrl}/v1/models`, 1200);
    let targetModel = model || "";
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

  await cooldownPreviousAgent(nextAgentId, model || "", "");
  currentWarmed = { agentId: nextAgentId, model: model || "", ollamaUrl: "" };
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
    browseSupport: "context-only",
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
    const res = await fetch(url, { signal: controller.signal, cache: "no-store" });
    const text = await res.text().catch(() => "");
    return { reachable: true, status: res.status, text };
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

function discoverHermesModels() {
  const cfgPath = path.join(HOME, ".hermes", "config.yaml");
  if (!existsSync(cfgPath)) return [];
  try {
    const text = readFileSync(cfgPath, "utf8");
    const found = [];
    for (const match of text.matchAll(/^\s*(?:default|model):\s*["']?([^\s"'#]+)["']?/gm)) {
      if (match[1] && match[1] !== "{}" && !match[1].endsWith(":")) {
        found.push(match[1]);
      }
    }
    return Array.from(new Set(found));
  } catch {
    return [];
  }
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
  ] = await Promise.all([
    discoverBrowse(),
    probeHttp("http://127.0.0.1:11434/api/tags", 1200),
    probeHttp("http://127.0.0.1:8080/v1/models", 1200),
    probeHttp("http://127.0.0.1:3773/api/auth/session", 1200),
    probeHttp("http://127.0.0.1:4096/global/health", 1200),
    probeHttp("http://127.0.0.1:9119/", 1200),
    discoverOpenCodeModels(),
    discoverPiModels(),
    discoverAgyModels(),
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

  const hermesModels = discoverHermesModels();
  const ompModels = discoverOmpModels();
  const codexModels = discoverCodexModels();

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
      if (running) statusNote = "CLI + HTTP server running (:4096)";
    } else if (def.id === "pi") {
      models = piModels;
    } else if (def.id === "omp") {
      models = Array.from(new Set([...ompModels, ...piModels]));
    } else if (def.id === "hermes") {
      running = hermesProbe.reachable;
      models = hermesModels;
      if (running) statusNote = "CLI + Dashboard running (:9119)";
    } else if (def.id === "claude") {
      models = ["sonnet", "opus", "haiku"];
    } else if (def.id === "codex") {
      models = codexModels;
    } else if (def.id === "agy") {
      models = agyModels;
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
  if (res.writableEnded) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

async function getDiscovery({ force = false } = {}) {
  const now = Date.now();
  if (!force && discoverCache.data && now - discoverCache.at < DISCOVER_TTL_MS) {
    return discoverCache.data;
  }
  if (!force && discoverCache.promise) return discoverCache.promise;

  discoverCache.promise = discoverAll()
    .then((data) => {
      discoverCache = { at: Date.now(), promise: null, data };
      return data;
    })
    .catch((err) => {
      discoverCache.promise = null;
      throw err;
    });

  return discoverCache.promise;
}

function buildAgentCommand(agentId, { message, sessionId, model, reasoning, useOpenCodeServer = false }) {
  const effort = String(reasoning || "").trim().toLowerCase();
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
      if (sessionId && sessionId.startsWith("ses")) {
        args.push("--session", sessionId);
      }
      if (model) {
        const isLocalProvider = /^(ollama|llamacpp|llama-cpp|lmstudio)\//i.test(model);
        const modelArg = effort && !model.includes("#") && !isLocalProvider ? `${model}#${effort}` : model;
        args.push("--model", modelArg);
      }
      args.push(message);
      return { bin, args, mode: "opencode-json", sessionMode: "discovered" };
    }
    case "hermes": {
      const bin = findBinary(["hermes"]);
      if (!bin) throw new Error("Hermes CLI not found on this machine.");
      const args = ["chat", "-q", message, "--oneshot", "-Q"];
      if (sessionId) args.push("--resume", sessionId);
      if (model) args.push("-m", model);
      if (effort) args.push("--reasoning", effort === "max" ? "high" : effort);
      return { bin, args, mode: "text", sessionMode: "discovered" };
    }
    case "pi": {
      const bin = findBinary(["pi"]);
      if (!bin) throw new Error("Pi CLI not found on this machine.");
      const args = ["--print"];
      if (sessionId) args.push("--continue");
      if (model) args.push("--model", model);
      if (effort) args.push("--thinking", effort);
      args.push(message);
      return { bin, args, mode: "text", sessionMode: "boolean" };
    }
    case "omp": {
      const bin = findBinary(["omp"]);
      if (!bin) throw new Error("OMP CLI not found on this machine.");
      const args = ["-p"];
      if (sessionId) args.push("-c");
      if (model) args.push(`--model=${model}`);
      if (effort) args.push(`--thinking=${effort}`);
      args.push(message);
      return { bin, args, mode: "text", sessionMode: "boolean" };
    }
    case "claude": {
      const bin = findBinary(["claude"]);
      if (!bin) throw new Error("Claude Code CLI not found on this machine.");
      const args = ["-p", "--output-format", "stream-json", "--verbose"];
      if (sessionId) args.push("--resume", sessionId);
      if (model) args.push("--model", model);
      if (effort) args.push("--effort", effort === "max" ? "high" : effort);
      args.push(message);
      return { bin, args, mode: "claude-stream-json", sessionMode: "discovered" };
    }
    case "codex": {
      const bin = findBinary(["codex"]);
      if (!bin) throw new Error("Codex CLI not found on this machine.");
      const reasoningOpt = effort
        ? ["-c", `model_reasoning_effort=${effort === "max" ? "high" : effort}`]
        : [];
      const args = sessionId
        ? ["exec", "resume", "--last", ...reasoningOpt, message]
        : ["exec", "--skip-git-repo-check", ...reasoningOpt, ...(model ? ["-m", model] : []), message];
      return { bin, args, mode: "text", sessionMode: "boolean" };
    }
    case "agy": {
      const bin = findBinary(["agy"]);
      if (!bin) throw new Error("Antigravity CLI (`agy`) not found on this machine.");
      const args = ["-p", message, "--output-format", "text", "--mode", "auto"];
      if (sessionId) args.push("--continue");
      if (model) args.push("--model", model);
      if (effort) args.push("--effort", effort);
      return { bin, args, mode: "text", sessionMode: "boolean" };
    }
    case "gemini": {
      const bin = findBinary(["gemini"]);
      if (!bin) throw new Error("Gemini CLI not found on this machine.");
      const args = ["-p", message];
      if (model) args.push("-m", model);
      return { bin, args, mode: "text", sessionMode: "none" };
    }
    default:
      throw new Error(`Agent "${agentId}" does not support native CLI streaming.`);
  }
}

async function handleOllamaChat(req, res, body) {
  const requestId = body.requestId || crypto.randomUUID();
  const baseUrl = (body.ollamaUrl || "http://127.0.0.1:11434").replace(/\/$/, "");
  let model = body.model;

  if (!model) {
    const tags = await probeHttp(`${baseUrl}/api/tags`, 2000);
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
    res.end();
    return;
  }

  const controller = new AbortController();
  activeRuns.set(requestId, { abort: () => controller.abort() });
  req.on("close", () => {
    controller.abort();
    activeRuns.delete(requestId);
  });

  sendSse(res, "start", { requestId, agentId: "ollama", model });

  try {
    const messages = Array.isArray(body.history) && body.history.length > 0
      ? body.history
      : [{ role: "user", content: body.message }];

    const upstream = await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, messages, stream: true }),
      signal: controller.signal,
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
            sendSse(res, "delta", { text: chunk.message.content });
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
    activeRuns.delete(requestId);
    res.end();
  }
}

async function handleLlamaCppChat(req, res, body) {
  const requestId = body.requestId || crypto.randomUUID();
  const baseUrl = (body.llamaCppUrl || "http://127.0.0.1:8080").replace(/\/$/, "");
  let model = body.model || "";

  if (!model) {
    const modelsProbe = await probeHttp(`${baseUrl}/v1/models`, 2000);
    if (modelsProbe.reachable) {
      try {
        const parsed = JSON.parse(modelsProbe.text);
        model = parsed?.data?.[0]?.id || parsed?.models?.[0]?.name || "";
      } catch {
        model = "";
      }
    }
  }

  const controller = new AbortController();
  activeRuns.set(requestId, { abort: () => controller.abort() });
  req.on("close", () => {
    controller.abort();
    activeRuns.delete(requestId);
  });

  sendSse(res, "start", { requestId, agentId: "llamacpp", model: model || "default" });

  try {
    const messages =
      Array.isArray(body.history) && body.history.length > 0
        ? body.history
        : [{ role: "user", content: body.message }];

    const payload = { messages, stream: true };
    if (model) payload.model = model;

    const upstream = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    }).catch((err) => {
      if (err?.name === "AbortError") throw err;
      const code = err?.cause?.code || err?.code || "";
      if (code === "ECONNREFUSED" || /fetch failed/i.test(String(err?.message || ""))) {
        throw new Error(
          `Cannot reach llama.cpp server at ${baseUrl}. Start \`llama-server -m <model.gguf> --port 8080\` or update the URL in Settings.`,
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
          if (delta) sendSse(res, "delta", { text: delta });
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
    activeRuns.delete(requestId);
    res.end();
  }
}

async function handleChat(req, res, body) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    ...corsHeaders(req),
  });

  const agentId = String(body.agentId || "").trim();
  const message = String(body.message || "").trim();
  if (!agentId || !message) {
    sendSse(res, "error", { message: "Missing agentId or message." });
    res.end();
    return;
  }

  if (agentId === "ollama") {
    await handleOllamaChat(req, res, body);
    return;
  }
  if (agentId === "llamacpp") {
    await handleLlamaCppChat(req, res, body);
    return;
  }

  const requestId = body.requestId || crypto.randomUUID();
  const useOpenCodeServer =
    agentId === "opencode" && Boolean(opencodeServerReady && opencodeServerProc && opencodeServerUrl);
  let spec;
  try {
    spec = buildAgentCommand(agentId, {
      message,
      sessionId: body.sessionId || "",
      model: body.model || "",
      reasoning: body.reasoning || "",
      useOpenCodeServer,
    });
  } catch (error) {
    sendSse(res, "error", { message: error.message });
    res.end();
    return;
  }

  const cwd = body.cwd && existsSync(body.cwd) ? body.cwd : HOME;
  const childEnv = useOpenCodeServer
    ? { ...RUNTIME_ENV, OPENCODE_PASSWORD: OPENCODE_BRIDGE_PASSWORD }
    : RUNTIME_ENV;
  const child = spawn(spec.bin, spec.args, {
    cwd,
    env: childEnv,
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });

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

  activeRuns.set(requestId, {
    abort: () => {
      killProcessTree();
      if (!res.writableEnded) res.end();
    },
  });

  req.on("close", () => {
    if (!res.writableEnded) killProcessTree();
    activeRuns.delete(requestId);
  });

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
  let emittedAnyText = false;
  let lastEmittedEndedWithSpace = true;
  let lineBuffer = "";
  let stderrText = "";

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
              sendSse(res, "delta", { text: block.text });
            } else if (block.type === "tool_use" && block.name) {
              sendSse(res, "status", { text: `Using tool: ${block.name}` });
            }
          }
        } else if (ev.type === "result" && ev.result && !emittedAnyText) {
          emittedAnyText = true;
          sendSse(res, "delta", { text: String(ev.result) });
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
          sendSse(res, "delta", { text: prefix + chunkText });
        } else if (ev.type === "tool_use") {
          const toolName = ev.part?.tool || ev.part?.state?.title || ev.part?.name;
          if (toolName) {
            sendSse(res, "status", { text: `Using tool: ${toolName}` });
          }
        } else if (ev.type === "error") {
          const msg = ev.error?.data?.message || ev.error?.message || ev.message;
          if (msg) stderrText += (stderrText ? "\n" : "") + String(msg);
        }
      }
    } catch {
      /* ignore non-JSON debug line */
    }
  }

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    if (spec.mode === "claude-stream-json" || spec.mode === "opencode-json") {
      lineBuffer += chunk;
      const lines = lineBuffer.split("\n");
      lineBuffer = lines.pop() || "";
      for (const line of lines) {
        processJsonLine(line);
      }
      return;
    }

    emittedAnyText = true;
    sendSse(res, "delta", { text: chunk });
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderrText += chunk;
  });

  child.on("error", (error) => {
    activeRuns.delete(requestId);
    sendSse(res, "error", { message: `Failed to start ${agentId}: ${error.message}` });
    res.end();
  });

  child.on("close", (code) => {
    activeRuns.delete(requestId);
    if ((spec.mode === "claude-stream-json" || spec.mode === "opencode-json") && lineBuffer.trim()) {
      processJsonLine(lineBuffer);
      lineBuffer = "";
    }
    if (code !== 0 && !emittedAnyText) {
      const detail = stripAnsi(stderrText).trim().slice(0, 500) || `${agentId} exited with code ${code}`;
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

function corsHeaders(req) {
  const origin = req.headers.origin || "";
  const allowed =
    origin.startsWith("chrome-extension://") ||
    origin.startsWith("http://127.0.0.1") ||
    origin.startsWith("http://localhost");
  return {
    "Access-Control-Allow-Origin": allowed ? origin : "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
}

function sendJson(req, res, status, payload) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    ...corsHeaders(req),
  });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 2 * 1024 * 1024) reject(new Error("Request body too large"));
    });
    req.on("end", () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (error) {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${HOST}:${PORT}`);

  if (req.method === "OPTIONS") {
    res.writeHead(204, corsHeaders(req));
    res.end();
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
      const args = body.agent
        ? ["install", "-a", String(body.agent), "--no-open", "--no-wait"]
        : ["install", "-y", "--no-open", "--no-wait"];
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
      const body = await readJsonBody(req);
      await handleChat(req, res, body);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/chat/abort") {
      const body = await readJsonBody(req);
      const run = activeRuns.get(body.requestId);
      if (run) {
        run.abort();
        activeRuns.delete(body.requestId);
      }
      sendJson(req, res, 200, { ok: true, aborted: Boolean(run) });
      return;
    }

    sendJson(req, res, 404, { ok: false, error: "Not found" });
  } catch (error) {
    sendJson(req, res, 500, { ok: false, error: error.message || String(error) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Browse Plus Agent Bridge listening on http://${HOST}:${PORT}`);
  console.log(`Endpoints: GET /api/discover, POST /api/warmup, POST /api/chat, POST /api/browse/configure`);
  // Background warm discovery cache on bridge startup.
  getDiscovery().catch(() => {});
});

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
