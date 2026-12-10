import path from "node:path";
import { existsSync, readFileSync } from "node:fs";

/**
 * Unambiguous Hermes provider slugs that should always be recognized as
 * `<provider>/<model>` prefixes even before async discovery has populated
 * the runtime provider set (e.g., on a cold bridge start with a persisted choice).
 */
export const KNOWN_HERMES_PROVIDER_SLUGS = new Set([
  "opencode-go",
  "opencode-zen",
  "openai-codex",
  "openrouter",
  "ollama",
  "llamacpp",
  "nous",
  "commandcode",
  "commandcode-anthropic",
  "kilocode",
  "alibaba",
  "alibaba-cn",
  "alibaba-coding-plan",
  "alibaba-coding-plan-cn",
  "alibaba-token-plan",
  "alibaba-token-plan-cn",
  "huggingface",
  "bedrock",
  "fireworks",
  "togetherai",
  "mistral",
  "cohere",
  "minimax",
  "minimax-cn",
  "ai-gateway",
  "meta-ai",
]);

function stripYamlScalar(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).trim();
  }
  return s.replace(/\s+#.*$/, "").trim();
}

function addProviderModel(providersMap, slug, modelId) {
  const cleanSlug = String(slug || "").trim();
  const cleanModel = String(modelId || "").trim();
  if (!cleanSlug) return;
  if (!providersMap.has(cleanSlug)) {
    providersMap.set(cleanSlug, []);
  }
  if (!cleanModel || cleanModel === "{}" || cleanModel === "[]" || cleanModel.endsWith(":")) return;
  const list = providersMap.get(cleanSlug);
  if (!list.includes(cleanModel)) {
    list.push(cleanModel);
  }
}

/**
 * Section-aware parser for ~/.hermes/config.yaml that reads ONLY chat-model
 * sections (`model`, `providers`, `custom_providers`) and ignores non-chat
 * sections like `stt`, `tts`, `image_gen`, `video_gen`, `vision`, `auxiliary`.
 */
export function parseHermesConfigYaml(text) {
  const providers = new Map();
  let currentProvider = "";
  let currentModel = "";

  const lines = String(text || "").split(/\r?\n/);
  let topSection = "";
  let activeProviderKey = "";
  let activeProviderIndent = -1;
  let inModelsMap = false;
  let modelsMapIndent = -1;
  let customItemSlug = "";
  let customItemIndent = -1;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const indent = rawLine.length - rawLine.trimStart().length;

    // Top-level YAML key (indent === 0)
    if (indent === 0) {
      const topMatch = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(rawLine);
      if (!topMatch) {
        topSection = "";
        continue;
      }
      topSection = topMatch[1];
      activeProviderKey = "";
      activeProviderIndent = -1;
      inModelsMap = false;
      modelsMapIndent = -1;
      customItemSlug = "";
      customItemIndent = -1;

      // Legacy scalar form: `model: some-model`
      if (topSection === "model" && topMatch[2].trim()) {
        const val = stripYamlScalar(topMatch[2]);
        if (val && val !== "{}") currentModel = val;
      }
      continue;
    }

    if (topSection === "model") {
      if (indent === 2) {
        const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(trimmed);
        if (!kv) continue;
        const key = kv[1];
        const val = stripYamlScalar(kv[2]);
        if ((key === "default" || key === "name") && val && val !== "{}") {
          currentModel = val;
        } else if (key === "provider" && val && val !== "{}") {
          currentProvider = val;
        }
      }
      continue;
    }

    if (topSection === "providers") {
      // Provider slug header under `providers:` (typically indent 2)
      if (indent === 2) {
        inModelsMap = false;
        modelsMapIndent = -1;
        const provMatch = /^([A-Za-z0-9._:-]+):\s*$/.exec(trimmed);
        if (provMatch) {
          activeProviderKey = provMatch[1];
          activeProviderIndent = indent;
          if (activeProviderKey !== "custom") {
            addProviderModel(providers, activeProviderKey, "");
          }
        } else {
          activeProviderKey = "";
          activeProviderIndent = -1;
        }
        continue;
      }

      if (!activeProviderKey || indent <= activeProviderIndent) continue;

      if (inModelsMap) {
        if (indent <= modelsMapIndent) {
          inModelsMap = false;
          modelsMapIndent = -1;
        } else {
          // Model ID key inside `models:` map (or list item `- model-id`)
          if (trimmed.startsWith("- ")) {
            const val = stripYamlScalar(trimmed.slice(2));
            if (val) addProviderModel(providers, activeProviderKey, val);
          } else if (indent === modelsMapIndent + 2) {
            const mKey = /^["']?([^"':#]+?)["']?:\s*(.*)$/.exec(trimmed);
            if (mKey && mKey[1]) {
              addProviderModel(providers, activeProviderKey, mKey[1].trim());
            }
          }
          continue;
        }
      }

      const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(trimmed);
      if (!kv) continue;
      const key = kv[1];
      const val = stripYamlScalar(kv[2]);
      if (key === "model" && val && val !== "{}") {
        addProviderModel(providers, activeProviderKey, val);
      } else if (key === "models" && (!val || val === "")) {
        inModelsMap = true;
        modelsMapIndent = indent;
      }
      continue;
    }

    if (topSection === "custom_providers") {
      // Start of a new list item: `  - name: Foo`
      const listMatch = /^-\s*(.*)$/.exec(trimmed);
      if (listMatch && (customItemIndent === -1 || indent <= customItemIndent)) {
        customItemIndent = indent;
        customItemSlug = "";
        inModelsMap = false;
        modelsMapIndent = -1;
        const rest = listMatch[1].trim();
        const nameKv = /^name:\s*(.*)$/.exec(rest);
        if (nameKv) {
          const nameVal = stripYamlScalar(nameKv[1]);
          if (nameVal) {
            customItemSlug = `custom:${nameVal.toLowerCase()}`;
            addProviderModel(providers, customItemSlug, "");
          }
        }
        continue;
      }

      if (inModelsMap) {
        if (indent <= modelsMapIndent) {
          inModelsMap = false;
          modelsMapIndent = -1;
        } else if (customItemSlug) {
          if (trimmed.startsWith("- ")) {
            const val = stripYamlScalar(trimmed.slice(2));
            if (val) addProviderModel(providers, customItemSlug, val);
          } else if (indent === modelsMapIndent + 2) {
            const mKey = /^["']?([^"':#]+?)["']?:\s*(.*)$/.exec(trimmed);
            if (mKey && mKey[1]) {
              addProviderModel(providers, customItemSlug, mKey[1].trim());
            }
          }
          continue;
        }
      }

      const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(trimmed);
      if (!kv) continue;
      const key = kv[1];
      const val = stripYamlScalar(kv[2]);
      if (key === "name" && val && !customItemSlug) {
        customItemSlug = `custom:${val.toLowerCase()}`;
        addProviderModel(providers, customItemSlug, "");
      } else if (key === "model" && val && val !== "{}" && customItemSlug) {
        addProviderModel(providers, customItemSlug, val);
      } else if (key === "models" && (!val || val === "") && customItemSlug) {
        inModelsMap = true;
        modelsMapIndent = indent;
      }
    }
  }

  if (currentProvider && currentModel) {
    const existing = providers.get(currentProvider) || [];
    providers.set(currentProvider, [currentModel, ...existing.filter((m) => m !== currentModel)]);
  }

  return { currentProvider, currentModel, providers };
}

/**
 * Merge Hermes's live Python inventory output (if available) with the parsed
 * `~/.hermes/config.yaml` chat sections.
 *
 * Returns `{ models: string[], providers: string[] }` where models are formatted
 * as `<provider>/<model>` (or bare `<model>` if no provider is known), ordered
 * with the active provider & default model first.
 */
export function mergeHermesInventory(inventoryPayload, configParsed) {
  const providerOrder = [];
  const providerModels = new Map();

  const ensureProvider = (slug) => {
    const clean = String(slug || "").trim();
    if (!clean) return "";
    if (!providerModels.has(clean)) {
      providerModels.set(clean, []);
      providerOrder.push(clean);
    }
    return clean;
  };

  const pushModel = (slug, modelId, prepend = false) => {
    const cleanSlug = ensureProvider(slug);
    const cleanModel = String(modelId || "").trim();
    if (!cleanSlug || !cleanModel) return;
    const list = providerModels.get(cleanSlug);
    const idx = list.indexOf(cleanModel);
    if (prepend) {
      if (idx >= 0) list.splice(idx, 1);
      list.unshift(cleanModel);
    } else if (idx === -1) {
      list.push(cleanModel);
    }
  };

  const invProviders = Array.isArray(inventoryPayload?.providers) ? inventoryPayload.providers : [];
  const currentProvider = String(
    inventoryPayload?.current_provider || configParsed?.currentProvider || "",
  ).trim();
  const currentModel = String(
    inventoryPayload?.current_model || configParsed?.currentModel || "",
  ).trim();

  // 1. Place the current provider first
  const sortedInv = [...invProviders].sort((a, b) => {
    const aCur = Boolean(a?.is_current) || (currentProvider && a?.slug === currentProvider);
    const bCur = Boolean(b?.is_current) || (currentProvider && b?.slug === currentProvider);
    return Number(bCur) - Number(aCur);
  });

  if (currentProvider) {
    ensureProvider(currentProvider);
    if (currentModel) pushModel(currentProvider, currentModel, true);
  }

  // 2. Add models from Hermes's inventory (opencode-go, commandcode, ollama, etc.)
  for (const row of sortedInv) {
    const slug = String(row?.slug || "").trim();
    if (!slug) continue;
    const models = Array.isArray(row?.models) ? row.models : [];
    if (models.length === 0 && slug === "custom") continue;
    for (const m of models) {
      pushModel(slug, m);
    }
  }

  // 3. Merge in any models declared in config.yaml (`providers:` and `custom_providers:`)
  if (configParsed?.providers instanceof Map) {
    for (const [slug, models] of configParsed.providers.entries()) {
      for (const m of models) {
        pushModel(slug, m);
      }
    }
  }

  // Ensure currentModel stays at index 0 of currentProvider
  if (currentProvider && currentModel) {
    pushModel(currentProvider, currentModel, true);
  }

  const outModels = [];
  const seen = new Set();
  for (const slug of providerOrder) {
    const list = providerModels.get(slug) || [];
    for (const m of list) {
      const full = `${slug}/${m}`;
      if (!seen.has(full)) {
        seen.add(full);
        outModels.push(full);
      }
    }
  }

  // Fallback for legacy configs with `model: foo` and no provider
  if (outModels.length === 0 && currentModel) {
    outModels.push(currentModel);
  }

  return {
    models: outModels,
    providers: providerOrder,
  };
}

/**
 * Split a Hermes model string into `{ provider, model }` when it starts with
 * a known Hermes provider slug (e.g. `opencode-go/glm-5.3` -> `{ provider: "opencode-go", model: "glm-5.3" }`,
 * `commandcode/deepseek/deepseek-v4-pro` -> `{ provider: "commandcode", model: "deepseek/deepseek-v4-pro" }`).
 * Leaves bare models or unknown prefixes untouched so manual OpenRouter IDs
 * like `anthropic/claude-sonnet-4` continue to pass straight to `-m`.
 */
export function splitHermesModelArg(rawModel, knownProviders = KNOWN_HERMES_PROVIDER_SLUGS) {
  const clean = String(rawModel || "").trim();
  if (!clean) return { provider: "", model: "" };
  const slashIdx = clean.indexOf("/");
  if (slashIdx > 0) {
    const prefix = clean.slice(0, slashIdx);
    const rest = clean.slice(slashIdx + 1);
    if (rest && knownProviders && knownProviders.has(prefix)) {
      return { provider: prefix, model: rest };
    }
  }
  return { provider: "", model: clean };
}

const HERMES_INVENTORY_PY = `
import json, sys
sys.path.insert(0, sys.argv[1])
from hermes_cli.inventory import load_picker_context, build_models_payload
ctx = load_picker_context()
payload = build_models_payload(
    ctx,
    non_blocking_catalogs=True,
    probe_custom_providers=False,
    explicit_only=True,
)
providers = []
for p in payload.get("providers") or []:
    slug = str(p.get("slug") or p.get("id") or "").strip()
    if not slug:
        continue
    raw_models = p.get("models") or []
    models = []
    for m in raw_models:
        mid = str(m.get("id") if isinstance(m, dict) else m or "").strip()
        if mid:
            models.append(mid)
    providers.append({
        "slug": slug,
        "is_current": bool(p.get("is_current")),
        "models": models,
    })
print(json.dumps({
    "current_provider": str(payload.get("provider") or "").strip(),
    "current_model": str(payload.get("model") or "").strip(),
    "providers": providers,
}))
`.trim();

function findHermesPython(hermesAgentDir) {
  const candidates = [
    path.join(hermesAgentDir, "venv", "bin", "python"),
    path.join(hermesAgentDir, ".venv", "bin", "python"),
    path.join(hermesAgentDir, "venv", "Scripts", "python.exe"),
    path.join(hermesAgentDir, ".venv", "Scripts", "python.exe"),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return "";
}

/**
 * Discover Hermes chat models by querying Hermes's own `hermes_cli.inventory`
 * (using disk-cached / non-blocking catalogs for all explicitly configured
 * providers, including OpenCode Go) and merging with a section-aware parse of
 * `~/.hermes/config.yaml`.
 */
export async function discoverHermesModelsFull({ homeDir, execAsync, timeoutMs = 5000 }) {
  const cfgPath = path.join(homeDir, ".hermes", "config.yaml");
  let configParsed = { currentProvider: "", currentModel: "", providers: new Map() };
  if (existsSync(cfgPath)) {
    try {
      configParsed = parseHermesConfigYaml(readFileSync(cfgPath, "utf8"));
    } catch {
      /* ignore */
    }
  }

  let inventoryPayload = null;
  const hermesAgentDir = path.join(homeDir, ".hermes", "hermes-agent");
  const pythonBin = findHermesPython(hermesAgentDir);
  if (pythonBin && typeof execAsync === "function") {
    try {
      const res = await execAsync(pythonBin, ["-c", HERMES_INVENTORY_PY, hermesAgentDir], {
        timeout: timeoutMs,
      });
      if (res?.ok && res.stdout) {
        const trimmed = res.stdout.trim();
        const jsonStart = trimmed.indexOf("{");
        if (jsonStart >= 0) {
          inventoryPayload = JSON.parse(trimmed.slice(jsonStart));
        }
      }
    } catch {
      /* fall back to configParsed */
    }
  }

  return mergeHermesInventory(inventoryPayload, configParsed);
}
