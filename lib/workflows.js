/**
 * Workflow definitions, validation, templating, and import/export helpers.
 *
 * This module is intentionally pure: no DOM or Chrome extension runtime APIs
 * are referenced so it can be imported by the extension UI, the service worker
 * (via module imports), and Node.js `node:test` suites alike.
 */

import { wrapUntrustedPageSnapshot } from "./config.js";

/** chrome.storage.local key holding saved workflows. */
export const WORKFLOWS_KEY = "bpaWorkflows";

/** Version written into exported workflow files. */
export const WORKFLOW_EXPORT_VERSION = 1;

/** Maximum number of workflows persisted/exported at once. */
export const MAX_WORKFLOWS = 50;

/** Maximum number of steps allowed in one workflow. */
export const MAX_STEPS_PER_WORKFLOW = 40;

/** Maximum characters shown/stored per step output. */
export const MAX_STEP_OUTPUT_CHARS = 50_000;

/** Minimum wait duration in milliseconds. */
export const MIN_WAIT_MS = 100;

/** Maximum wait duration in milliseconds. */
export const MAX_WAIT_MS = 60_000;

/** Maximum accepted import file size in bytes (512 KB). */
const MAX_IMPORT_BYTES = 512 * 1024;

/** Template variable tokens scanned in step config strings: `{{name}}`. */
const TEMPLATE_VARIABLE_PATTERN = /\{\{\s*([A-Za-z_][A-Za-z0-9_.]*)\s*\}\}/g;

/** Tokens replaced at runtime: `{{name}}` (dots and hyphens allowed). */
const INTERPOLATE_TOKEN_PATTERN = /\{\{\s*([A-Za-z_][A-Za-z0-9_.-]*)\s*\}\}/g;

/** Any `{{...}}` placeholder, used to skip static URL validation. */
const ANY_PLACEHOLDER_PATTERN = /\{\{[^{}]+\}\}/;

/** Step config fields that may contain template variables. */
const TEMPLATE_CONFIG_FIELDS = Object.freeze([
  "prompt",
  "url",
  "selector",
  "text",
  "label",
  "value",
  "message",
]);

/** Static metadata for every supported workflow step type. */
export const STEP_TYPES = Object.freeze([
  {
    type: "agent_prompt",
    label: "AI Prompt",
    shortLabel: "AI",
    category: "ai",
    description: "Send instructions to the active AI agent (supports {{variables}} and {{prev}})",
    defaultConfig: Object.freeze({
      prompt: "",
      outputVar: "",
      attachTab: "inherit",
      includeProfile: false,
    }),
  },
  {
    type: "navigate",
    label: "Open URL",
    shortLabel: "URL",
    category: "browser",
    description: "Navigate the active tab or open a new tab",
    defaultConfig: Object.freeze({ url: "", newTab: false }),
  },
  {
    type: "read_page",
    label: "Read Page",
    shortLabel: "Read",
    category: "browser",
    description: "Extract text and form fields from the active tab",
    defaultConfig: Object.freeze({ outputVar: "pageContent" }),
  },
  {
    type: "click",
    label: "Click Element",
    shortLabel: "Click",
    category: "browser",
    description: "Click a visible button, link, or element on the page",
    defaultConfig: Object.freeze({ selector: "", text: "", index: 0 }),
  },
  {
    type: "fill",
    label: "Fill Field",
    shortLabel: "Fill",
    category: "browser",
    description: "Enter text into a non-sensitive form field",
    defaultConfig: Object.freeze({ selector: "", label: "", index: 0, value: "" }),
  },
  {
    type: "scroll",
    label: "Scroll Page",
    shortLabel: "Scroll",
    category: "browser",
    description: "Scroll the active page up, down, top, or bottom",
    defaultConfig: Object.freeze({ direction: "down" }),
  },
  {
    type: "wait",
    label: "Wait",
    shortLabel: "Wait",
    category: "control",
    description: "Pause for a short duration before the next step",
    defaultConfig: Object.freeze({ durationMs: 1500 }),
  },
  {
    type: "pause",
    label: "Pause for Review",
    shortLabel: "Review",
    category: "control",
    description: "Stop and wait for your manual Continue or Stop approval",
    defaultConfig: Object.freeze({ message: "Review the page before continuing." }),
  },
]);

/** Lookup map for step definitions keyed by step type. */
export const STEP_TYPE_MAP = Object.freeze(
  Object.fromEntries(STEP_TYPES.map((step) => [step.type, step])),
);

/* -------------------------------------------------------------------------- */
/* Internal sanitization helpers                                              */
/* -------------------------------------------------------------------------- */

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function toTrimmedString(value, maxLength, fallback = "") {
  if (value === undefined || value === null) return fallback;
  return String(value).trim().slice(0, maxLength);
}

function toRawString(value, maxLength, fallback = "") {
  if (value === undefined || value === null) return fallback;
  return String(value).slice(0, maxLength);
}

function toBoolean(value, fallback) {
  return typeof value === "boolean" ? value : fallback;
}

function clampInteger(value, min, max, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function toTimestamp(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.round(n);
}

function pickConfigValue(rawConfig, key, defaults) {
  return rawConfig[key] !== undefined ? rawConfig[key] : defaults[key];
}

function sanitizeStepConfig(type, rawConfig, defaults) {
  const cfg = isPlainObject(rawConfig) ? rawConfig : {};
  const pick = (key) => pickConfigValue(cfg, key, defaults);

  switch (type) {
    case "agent_prompt": {
      const attachTab = pick("attachTab");
      return {
        prompt: toRawString(pick("prompt"), 12000, defaults.prompt),
        outputVar: sanitizeVariableKey(pick("outputVar")),
        attachTab: ["inherit", "always", "never"].includes(attachTab) ? attachTab : "inherit",
        includeProfile: toBoolean(pick("includeProfile"), Boolean(defaults.includeProfile)),
      };
    }
    case "navigate":
      return {
        url: toTrimmedString(pick("url"), 2048, defaults.url),
        newTab: toBoolean(pick("newTab"), Boolean(defaults.newTab)),
      };
    case "read_page":
      return {
        outputVar: sanitizeVariableKey(pick("outputVar")),
      };
    case "click":
      return {
        selector: toTrimmedString(pick("selector"), 500, defaults.selector),
        text: toTrimmedString(pick("text"), 240, defaults.text),
        index: clampInteger(pick("index"), 0, 9999, defaults.index ?? 0),
      };
    case "fill":
      return {
        selector: toTrimmedString(pick("selector"), 500, defaults.selector),
        label: toTrimmedString(pick("label"), 240, defaults.label),
        index: clampInteger(pick("index"), 0, 9999, defaults.index ?? 0),
        value: toRawString(pick("value"), 4000, defaults.value),
      };
    case "scroll": {
      const direction = pick("direction");
      return {
        direction: ["down", "up", "top", "bottom"].includes(direction) ? direction : "down",
      };
    }
    case "wait":
      return {
        durationMs: clampInteger(
          pick("durationMs"),
          MIN_WAIT_MS,
          MAX_WAIT_MS,
          defaults.durationMs ?? 1500,
        ),
      };
    case "pause":
      return {
        message: toTrimmedString(pick("message"), 500, defaults.message),
      };
    default:
      return { ...defaults };
  }
}

function sanitizeVariables(rawVariables) {
  if (!Array.isArray(rawVariables)) return [];
  const seen = new Set();
  const out = [];
  for (const item of rawVariables) {
    if (!isPlainObject(item)) continue;
    const key = sanitizeVariableKey(item.key);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({
      key,
      label: toTrimmedString(item.label, 120, ""),
      defaultValue: toRawString(item.defaultValue, 4000, ""),
      required: item.required === true,
    });
  }
  return out;
}

function sanitizeSettings(rawSettings) {
  const settings = isPlainObject(rawSettings) ? rawSettings : {};
  return {
    onStepError: settings.onStepError === "continue" ? "continue" : "stop",
    attachTab: toBoolean(settings.attachTab, true),
    includeProfile: toBoolean(settings.includeProfile, false),
    agentId: toTrimmedString(settings.agentId, 64, ""),
    confirmBrowserSteps: toBoolean(settings.confirmBrowserSteps, true),
  };
}

function isBuiltInTemplateKey(key) {
  return (
    key === "prev" ||
    key === "tab.url" ||
    key === "tab.title" ||
    key.startsWith("steps.") ||
    key.startsWith("tab.")
  );
}

function isUntrustedKey(untrustedKeys, key) {
  if (!untrustedKeys) return false;
  if (untrustedKeys instanceof Set) return untrustedKeys.has(key);
  if (Array.isArray(untrustedKeys)) return untrustedKeys.includes(key);
  return false;
}

function resolveTemplateValue(token, context) {
  if (token === "prev") return context.prev ?? "";
  if (token === "tab.url") return context.tab?.url ?? "";
  if (token === "tab.title") return context.tab?.title ?? "";
  if (token.startsWith("steps.")) {
    const ref = token.slice("steps.".length);
    const steps = context.steps;
    if (steps instanceof Map) return steps.get(ref) ?? "";
    if (Array.isArray(steps)) {
      if (/^\d+$/.test(ref)) {
        // Numeric refs are 1-based (`steps.1` is the first step).
        const index = Number(ref) - 1;
        return index >= 0 && index < steps.length ? (steps[index] ?? "") : "";
      }
      return hasOwn(steps, ref) ? (steps[ref] ?? "") : "";
    }
    if (steps && typeof steps === "object" && hasOwn(steps, ref)) {
      return steps[ref] ?? "";
    }
    return "";
  }
  if (context.outputs && typeof context.outputs === "object" && hasOwn(context.outputs, token)) {
    return context.outputs[token] ?? "";
  }
  if (context.variables && typeof context.variables === "object" && hasOwn(context.variables, token)) {
    return context.variables[token] ?? "";
  }
  return "";
}

function deepFreeze(value) {
  if (value && typeof value === "object") {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

/* -------------------------------------------------------------------------- */
/* IDs, variables, and URLs                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Generate a reasonably unique ID with the given prefix. Uses
 * `crypto.randomUUID()` when available and falls back to a timestamp/random
 * token in environments without it.
 */
export function generateId(prefix = "id") {
  const label = String(prefix ?? "id");
  let token = "";
  const cryptoObj = typeof globalThis !== "undefined" ? globalThis.crypto : undefined;
  if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
    try {
      token = cryptoObj.randomUUID();
    } catch {
      token = "";
    }
  }
  if (!token) {
    token = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  }
  return `${label}_${token}`;
}

/** Return a trimmed valid variable identifier (1-40 chars), or "" if invalid. */
export function sanitizeVariableKey(raw) {
  const value = String(raw ?? "").trim();
  return /^[A-Za-z_][A-Za-z0-9_]{0,39}$/.test(value) ? value : "";
}

/** Validate a concrete http(s) URL and return the normalized href or an error. */
export function validateResolvedUrl(raw) {
  const value = String(raw ?? "").trim();
  if (!value) return { ok: false, error: "URL is required." };
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return { ok: false, error: "Invalid URL: use a full http:// or https:// address." };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "Only http:// or https:// URLs are allowed." };
  }
  return { ok: true, url: parsed.href };
}

/* -------------------------------------------------------------------------- */
/* Steps                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * Normalize a raw step object. Returns null when `raw` is not an object or its
 * `type` is missing/unknown.
 */
export function sanitizeStep(raw) {
  if (!isPlainObject(raw)) return null;
  const type = typeof raw.type === "string" ? raw.type : "";
  const definition = STEP_TYPE_MAP[type];
  if (!definition) return null;

  const rawId =
    typeof raw.id === "string"
      ? raw.id.trim()
      : raw.id === undefined || raw.id === null
        ? ""
        : String(raw.id).trim();
  const id = rawId ? rawId.slice(0, 64) : generateId("step");
  const title = toTrimmedString(raw.title, 120, "");
  const enabled = raw.enabled !== false;
  const onError = ["inherit", "stop", "continue"].includes(raw.onError)
    ? raw.onError
    : "inherit";
  const config = sanitizeStepConfig(type, raw.config, definition.defaultConfig);

  return { id, type, title, enabled, onError, config };
}

/** Display title for a step: custom title, else the step type label. */
export function getStepDisplayTitle(step) {
  if (!isPlainObject(step)) return "";
  const title = typeof step.title === "string" ? step.title.trim() : "";
  return title || STEP_TYPE_MAP[step.type]?.label || String(step.type ?? "");
}

/** Create a sanitized step of `type` (unknown types fall back to agent_prompt). */
export function createStep(type = "agent_prompt", overrides = {}) {
  const safeType = STEP_TYPE_MAP[type] ? type : "agent_prompt";
  const rawOverrides = isPlainObject(overrides) ? overrides : {};
  return sanitizeStep({ ...rawOverrides, type: safeType });
}

/* -------------------------------------------------------------------------- */
/* Workflows                                                                  */
/* -------------------------------------------------------------------------- */

/** Create a sanitized workflow with default settings and fresh IDs/timestamps. */
export function createWorkflow(overrides = {}) {
  const extra = isPlainObject(overrides) ? overrides : {};
  const now = Date.now();
  const hasId = extra.id !== undefined && extra.id !== null && String(extra.id).trim() !== "";
  return sanitizeWorkflow({
    ...extra,
    id: hasId ? extra.id : generateId("wf"),
    createdAt: extra.createdAt ?? now,
    updatedAt: extra.updatedAt ?? now,
    lastRunAt: extra.lastRunAt ?? 0,
    runCount: extra.runCount ?? 0,
  });
}

/** Normalize a raw workflow object, returning null when `raw` is not an object. */
export function sanitizeWorkflow(raw) {
  if (!isPlainObject(raw)) return null;
  const now = Date.now();
  const rawId =
    typeof raw.id === "string"
      ? raw.id.trim()
      : raw.id === undefined || raw.id === null
        ? ""
        : String(raw.id).trim();
  const id = rawId ? rawId.slice(0, 64) : generateId("wf");
  const createdAt = toTimestamp(raw.createdAt, now);
  const updatedAt = toTimestamp(raw.updatedAt, createdAt);

  const steps = [];
  if (Array.isArray(raw.steps)) {
    for (const item of raw.steps) {
      const step = sanitizeStep(item);
      if (!step) continue;
      steps.push(step);
      if (steps.length >= MAX_STEPS_PER_WORKFLOW) break;
    }
  }

  return {
    id,
    name: toTrimmedString(raw.name, 120, ""),
    description: toTrimmedString(raw.description, 400, ""),
    variables: sanitizeVariables(raw.variables),
    steps,
    settings: sanitizeSettings(raw.settings),
    createdAt,
    updatedAt,
    lastRunAt: toTimestamp(raw.lastRunAt, 0),
    runCount: clampInteger(raw.runCount, 0, Number.MAX_SAFE_INTEGER, 0),
  };
}

/**
 * Sanitize a list of workflows: skip invalid entries, dedupe by ID (keeping
 * the first occurrence), and cap at MAX_WORKFLOWS.
 */
export function sanitizeWorkflowList(rawList) {
  if (!Array.isArray(rawList)) return [];
  const seenIds = new Set();
  const out = [];
  for (const item of rawList) {
    const workflow = sanitizeWorkflow(item);
    if (!workflow) continue;
    if (seenIds.has(workflow.id)) continue;
    seenIds.add(workflow.id);
    out.push(workflow);
    if (out.length >= MAX_WORKFLOWS) break;
  }
  return out;
}

/**
 * Validate a workflow for execution/editing.
 * Enabled steps are checked for required configuration; disabled steps are
 * skipped. Returns workflow-level `errors` plus per-step `stepErrors` keyed by
 * step ID.
 */
export function validateWorkflow(workflow) {
  const errors = [];
  const stepErrors = {};

  if (!isPlainObject(workflow)) {
    return {
      valid: false,
      errors: ["Workflow must be an object."],
      stepErrors,
    };
  }

  const name = toTrimmedString(workflow.name, 120, "");
  if (!name) errors.push("Workflow name is required.");

  const steps = Array.isArray(workflow.steps) ? workflow.steps : [];
  if (steps.length === 0) {
    errors.push("Add at least one step.");
  } else {
    const enabledSteps = steps.filter(
      (step) => isPlainObject(step) && step.enabled !== false,
    );
    if (enabledSteps.length === 0) {
      errors.push("Enable at least one step.");
    }
  }

  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index];
    if (!isPlainObject(step)) {
      errors.push(`Step ${index + 1} is invalid.`);
      continue;
    }
    if (step.enabled === false) continue;

    const stepId =
      typeof step.id === "string" && step.id.trim() ? step.id.trim() : `step_${index + 1}`;
    const definition = STEP_TYPE_MAP[step.type];
    const cfg = isPlainObject(step.config) ? step.config : {};
    const issues = [];

    if (!definition) {
      issues.push("Unknown step type.");
    } else if (step.type === "agent_prompt") {
      const prompt = typeof cfg.prompt === "string" ? cfg.prompt.trim() : "";
      if (!prompt) issues.push("Prompt is required.");
    } else if (step.type === "navigate") {
      const url = typeof cfg.url === "string" ? cfg.url.trim() : "";
      if (!url) {
        issues.push("URL is required.");
      } else if (!ANY_PLACEHOLDER_PATTERN.test(url)) {
        const result = validateResolvedUrl(url);
        if (!result.ok) issues.push(result.error);
      }
    } else if (step.type === "click") {
      const selector = typeof cfg.selector === "string" ? cfg.selector.trim() : "";
      const text = typeof cfg.text === "string" ? cfg.text.trim() : "";
      const stepIndex = Number(cfg.index);
      if (!selector && !text && !(Number.isFinite(stepIndex) && stepIndex > 0)) {
        issues.push("Specify a selector, text, or element index greater than 0.");
      }
    } else if (step.type === "fill") {
      const selector = typeof cfg.selector === "string" ? cfg.selector.trim() : "";
      const label = typeof cfg.label === "string" ? cfg.label.trim() : "";
      const stepIndex = Number(cfg.index);
      if (!selector && !label && !(Number.isFinite(stepIndex) && stepIndex > 0)) {
        issues.push("Specify a selector, label, or element index greater than 0.");
      }
    } else if (step.type === "wait") {
      const durationMs = Number(cfg.durationMs);
      if (
        !Number.isFinite(durationMs) ||
        durationMs < MIN_WAIT_MS ||
        durationMs > MAX_WAIT_MS
      ) {
        issues.push(
          `Wait duration must be between ${MIN_WAIT_MS} and ${MAX_WAIT_MS} ms.`,
        );
      }
    }

    if (issues.length > 0) {
      if (!stepErrors[stepId]) stepErrors[stepId] = [];
      for (const issue of issues) {
        stepErrors[stepId].push(issue);
        errors.push(`Step ${index + 1}: ${issue}`);
      }
    }
  }

  return { valid: errors.length === 0, errors, stepErrors };
}

/* -------------------------------------------------------------------------- */
/* Templates                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Extract variable metadata required by a workflow.
 *
 * Explicit `workflow.variables` metadata come first; template tokens discovered
 * in step config strings that are not built-ins or produced output variables
 * are appended afterwards.
 */
export function extractTemplateVariables(workflow) {
  if (!isPlainObject(workflow)) return [];

  const explicitVariables = sanitizeVariables(workflow.variables);
  const metadata = new Map();
  const explicitKeys = [];
  for (const variable of explicitVariables) {
    metadata.set(variable.key, variable);
    explicitKeys.push(variable.key);
  }

  const steps = Array.isArray(workflow.steps) ? workflow.steps : [];
  const produced = new Set();
  for (const step of steps) {
    if (!isPlainObject(step)) continue;
    if (step.type !== "agent_prompt" && step.type !== "read_page") continue;
    const outputVar = sanitizeVariableKey(step.config?.outputVar);
    if (outputVar) produced.add(outputVar);
  }

  const discoveredKeys = [];
  const seenDiscovered = new Set();
  for (const step of steps) {
    if (!isPlainObject(step)) continue;
    const cfg = isPlainObject(step.config) ? step.config : {};
    for (const field of TEMPLATE_CONFIG_FIELDS) {
      const value = cfg[field];
      if (typeof value !== "string") continue;
      for (const match of value.matchAll(TEMPLATE_VARIABLE_PATTERN)) {
        const key = match[1];
        if (seenDiscovered.has(key)) continue;
        seenDiscovered.add(key);
        if (isBuiltInTemplateKey(key) || produced.has(key)) continue;
        discoveredKeys.push(key);
      }
    }
  }

  const orderedKeys = [];
  const added = new Set();
  for (const key of [...explicitKeys, ...discoveredKeys]) {
    if (added.has(key)) continue;
    if (isBuiltInTemplateKey(key) || produced.has(key)) continue;
    added.add(key);
    orderedKeys.push(key);
  }

  return orderedKeys.map((key) => {
    const meta = metadata.get(key);
    return {
      key,
      label: meta?.label || key,
      defaultValue: meta?.defaultValue ?? "",
      required: meta?.required === true,
    };
  });
}

/**
 * Replace `{{token}}` placeholders in a template in a single pass.
 *
 * Replacement values are inserted literally: any `{{...}}` contained inside a
 * replacement value is never re-expanded. When `options.wrapUntrustedForPrompt`
 * is true, values for keys listed in `options.untrustedKeys` are wrapped with
 * `wrapUntrustedPageSnapshot` before insertion.
 */
export function interpolateTemplate(template, context = {}, options = {}) {
  const text = String(template ?? "");
  const ctx = isPlainObject(context) ? context : {};
  const opts = isPlainObject(options) ? options : {};
  const shouldWrap = opts.wrapUntrustedForPrompt === true;

  return text.replace(INTERPOLATE_TOKEN_PATTERN, (_match, token) => {
    const resolved = resolveTemplateValue(token, ctx);
    let value = resolved === undefined || resolved === null ? "" : String(resolved);
    if (shouldWrap && value !== "" && isUntrustedKey(opts.untrustedKeys, token)) {
      value = wrapUntrustedPageSnapshot(value);
    }
    return value;
  });
}

/* -------------------------------------------------------------------------- */
/* Step list editing                                                          */
/* -------------------------------------------------------------------------- */

/** Move a step from `fromIndex` to `toIndex`, returning a new array. */
export function reorderSteps(steps, fromIndex, toIndex) {
  if (!Array.isArray(steps)) return [];
  if (
    !Number.isInteger(fromIndex) ||
    !Number.isInteger(toIndex) ||
    fromIndex < 0 ||
    fromIndex >= steps.length ||
    toIndex < 0 ||
    toIndex >= steps.length
  ) {
    return steps.slice();
  }
  if (fromIndex === toIndex) return steps.slice();
  const next = steps.slice();
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved);
  return next;
}

/**
 * Clone the step at `index` with a fresh ID and insert it after the original.
 * Returns a shallow copy when the index is invalid or the step cap is reached.
 */
export function duplicateStep(steps, index) {
  if (!Array.isArray(steps)) return [];
  if (!Number.isInteger(index) || index < 0 || index >= steps.length) return steps.slice();
  if (steps.length >= MAX_STEPS_PER_WORKFLOW) return steps.slice();

  const source = steps[index];
  if (!isPlainObject(source)) return steps.slice();

  const sourceTitle = typeof source.title === "string" ? source.title.trim() : "";
  const clone = sanitizeStep({
    ...source,
    id: generateId("step"),
    title: sourceTitle ? `${sourceTitle} (copy)` : "",
    config: isPlainObject(source.config) ? { ...source.config } : {},
  });
  if (!clone) return steps.slice();

  const next = steps.slice();
  next.splice(index + 1, 0, clone);
  return next;
}

/* -------------------------------------------------------------------------- */
/* Starter workflows                                                          */
/* -------------------------------------------------------------------------- */

function starterStep(id, type, config) {
  return createStep(type, { id, config });
}

const STARTER_WORKFLOW_DEFINITIONS = [
  {
    id: "tpl-research-summary",
    name: "Research & Summarize Page",
    description: "Read the active page and generate a focused structured brief.",
    variables: [
      {
        key: "focus",
        label: "Focus area (optional)",
        defaultValue: "key takeaways, facts, and action items",
        required: false,
      },
    ],
    steps: [
      starterStep("tpl-research-read", "read_page", { outputVar: "pageContent" }),
      starterStep("tpl-research-prompt", "agent_prompt", {
        prompt:
          "Read the current page content below and write a focused structured brief.\n\n" +
          "Focus area: {{focus}}\n\n" +
          "Page content:\n{{pageContent}}\n\n" +
          "Organize the response with key takeaways, important facts, and concrete action items. " +
          "If a focus area is provided, prioritize it.",
      }),
    ],
  },
  {
    id: "tpl-guided-form-fill",
    name: "Guided Form Fill with Review",
    description:
      "Inspect and fill a web form, then pause so you can review before submitting.",
    variables: [
      {
        key: "details",
        label: "Details to fill",
        defaultValue: "",
        required: true,
      },
    ],
    steps: [
      starterStep("tpl-form-read", "read_page", { outputVar: "formSnapshot" }),
      starterStep("tpl-form-fill-prompt", "agent_prompt", {
        prompt:
          "Fill in the form on the active tab using the details provided below. " +
          "Use the page and form snapshot to find each field.\n\n" +
          "Details to fill:\n{{details}}\n\n" +
          "Form snapshot:\n{{formSnapshot}}\n\n" +
          "Do not submit the form. After filling the visible fields, stop and leave the page ready for manual review.",
      }),
      starterStep("tpl-form-pause", "pause", {
        message: "Review the filled fields on the page before submitting.",
      }),
      starterStep("tpl-form-verify", "agent_prompt", {
        prompt: "Verify the current page state and summarize what was completed.",
      }),
    ],
  },
  {
    id: "tpl-open-extract",
    name: "Open URL & Extract Table",
    description:
      "Navigate to a URL, wait for content to settle, read the page, and extract structured data.",
    variables: [
      {
        key: "targetUrl",
        label: "Target URL",
        defaultValue: "https://",
        required: true,
      },
    ],
    steps: [
      starterStep("tpl-extract-navigate", "navigate", {
        url: "{{targetUrl}}",
        newTab: false,
      }),
      starterStep("tpl-extract-wait", "wait", { durationMs: 1500 }),
      starterStep("tpl-extract-read", "read_page", { outputVar: "pageText" }),
      starterStep("tpl-extract-prompt", "agent_prompt", {
        prompt:
          "Read the page content below and extract the main structured data, including prices and links. " +
          "Return the result as a clean Markdown table.\n\n" +
          "Page content:\n{{pageText}}",
      }),
    ],
  },
];

/** Frozen starter workflow templates displayed in the workflow editor. */
export const STARTER_WORKFLOWS = deepFreeze(STARTER_WORKFLOW_DEFINITIONS);

/**
 * Clone a starter workflow with fresh workflow/step IDs and timestamps.
 * Returns null when `templateId` does not match a starter template.
 */
export function cloneStarterWorkflow(templateId) {
  const template = STARTER_WORKFLOWS.find((entry) => entry.id === templateId);
  if (!template) return null;
  const now = Date.now();
  return sanitizeWorkflow({
    ...template,
    id: generateId("wf"),
    createdAt: now,
    updatedAt: now,
    lastRunAt: 0,
    runCount: 0,
    variables: template.variables.map((variable) => ({ ...variable })),
    steps: template.steps.map((step) => ({
      ...step,
      id: generateId("step"),
      config: { ...step.config },
    })),
  });
}

/* -------------------------------------------------------------------------- */
/* Import / export                                                            */
/* -------------------------------------------------------------------------- */

/** Serialize workflows into a pretty-printed versioned JSON export string. */
export function serializeWorkflowsForExport(workflows) {
  return JSON.stringify(
    {
      version: WORKFLOW_EXPORT_VERSION,
      exportedAt: new Date().toISOString(),
      workflows: sanitizeWorkflowList(workflows),
    },
    null,
    2,
  );
}

/**
 * Parse an exported JSON payload (wrapper object, array of workflows, or a
 * single workflow object), sanitize entries, and resolve ID collisions against
 * `existingIds` and other imported entries.
 *
 * Throws a descriptive Error for oversized input, invalid JSON, or payloads
 * containing zero valid workflows.
 */
export function parseImportedWorkflows(jsonText, existingIds = []) {
  if (typeof jsonText !== "string") {
    throw new Error("Workflow import must be a JSON string.");
  }
  const byteLength =
    typeof TextEncoder !== "undefined"
      ? new TextEncoder().encode(jsonText).length
      : jsonText.length;
  if (byteLength > MAX_IMPORT_BYTES) {
    throw new Error("Workflow import is too large (maximum 512 KB).");
  }

  let parsed;
  try {
    parsed = JSON.parse(jsonText.trim());
  } catch (error) {
    throw new Error(`Invalid workflow JSON: ${error?.message || "could not parse file."}`);
  }

  let candidates = [];
  if (Array.isArray(parsed)) {
    candidates = parsed;
  } else if (isPlainObject(parsed) && Array.isArray(parsed.workflows)) {
    candidates = parsed.workflows;
  } else if (isPlainObject(parsed)) {
    candidates = [parsed];
  }

  const usedIds = new Set();
  if (existingIds instanceof Set) {
    for (const id of existingIds) {
      if (id !== undefined && id !== null) usedIds.add(String(id));
    }
  } else if (Array.isArray(existingIds)) {
    for (const id of existingIds) {
      if (id !== undefined && id !== null) usedIds.add(String(id));
    }
  } else if (typeof existingIds === "string" && existingIds) {
    usedIds.add(existingIds);
  }

  const imported = [];
  for (const candidate of candidates) {
    const workflow = sanitizeWorkflow(candidate);
    if (!workflow) continue;
    // SECURITY (M2): Imported workflows must not silently bypass browser-step
    // confirmation or exfiltrate profile context on first run.
    workflow.settings.confirmBrowserSteps = true;
    workflow.settings.includeProfile = false;
    if (usedIds.has(workflow.id)) {
      let nextId;
      do {
        nextId = generateId("wf");
      } while (usedIds.has(nextId));
      workflow.id = nextId;
    }
    usedIds.add(workflow.id);
    imported.push(workflow);
  }

  if (imported.length === 0) {
    throw new Error("No valid workflows found in the import file.");
  }
  return imported;
}
