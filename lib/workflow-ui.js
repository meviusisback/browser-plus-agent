/**
 * Interactive Workflow UI for Browse Plus Agent's Chrome side panel.
 *
 * Handles:
 *  - Workflow list + starter template gallery
 *  - Workflow editor (metadata, steps, variables, settings)
 *  - Run inputs form for template variables
 *  - Live run monitor + compact run banner + toolbar run dot
 *
 * All dynamic values are escaped with `escapeHtml` before injection into DOM.
 * Event handling is delegated on the panel/banner roots so re-renders never
 * leak listeners.
 */

import { escapeHtml } from "./markdown.js";
import {
  MAX_STEPS_PER_WORKFLOW,
  MAX_WAIT_MS,
  MAX_WORKFLOWS,
  MIN_WAIT_MS,
  STARTER_WORKFLOWS,
  STEP_TYPES,
  STEP_TYPE_MAP,
  cloneStarterWorkflow,
  createStep,
  createWorkflow,
  duplicateStep,
  extractTemplateVariables,
  generateId,
  parseImportedWorkflows,
  reorderSteps,
  sanitizeStep,
  sanitizeVariableKey,
  sanitizeWorkflow,
  sanitizeWorkflowList,
  serializeWorkflowsForExport,
  validateWorkflow,
} from "./workflows.js";
import {
  STEP_RUN_STATUS,
  WORKFLOW_RUN_STATUS,
  createWorkflowRunner,
} from "./workflow-runner.js";

const PANEL_VIEWS = Object.freeze(["list", "editor", "run-inputs", "run", "help"]);

const STEP_HELP_TEXT = Object.freeze({
  agent_prompt:
    "Ask the active AI agent to analyze, summarize, write, or transform content. Reference earlier outputs with {{prev}} or a saved variable such as {{pageContent}}.",
  navigate:
    "Open a URL in the active tab or a new tab — for example to jump to a starting page or follow up on a found link.",
  read_page:
    "Capture visible text, links, and form fields from the current tab so later AI or browser steps can use the snapshot.",
  click:
    "Press a visible button, link, or element, targeted by CSS selector, visible text, or index.",
  fill:
    "Type a value into a text field or textarea. Passwords, one-time codes, and payment fields are blocked from automated filling.",
  scroll:
    "Scroll the page up, down, to the top, or to the bottom — useful before reading lazy-loaded content.",
  wait:
    "Pause briefly so a page, animation, or network request can settle before the next step runs.",
  pause:
    "Stop and wait for you to review the page and press Continue before an irreversible action.",
});

const RUN_STATUS_LABELS = Object.freeze({
  idle: "Idle",
  running: "Running",
  paused: "Paused",
  completed: "Completed",
  failed: "Failed",
  aborted: "Aborted",
});

const STEP_STATUS_LABELS = Object.freeze({
  pending: "Pending",
  running: "Running",
  paused: "Paused",
  done: "Done",
  skipped: "Skipped",
  error: "Error",
  aborted: "Aborted",
});

const BUSY_TOAST_MESSAGE = "Wait for the active chat reply to finish first.";
const OUTPUT_PREVIEW_LIMIT = 2000;

/* -------------------------------------------------------------------------- */
/* Small pure helpers                                                         */
/* -------------------------------------------------------------------------- */

function esc(value) {
  return escapeHtml(value);
}

function cloneWorkflow(workflow) {
  if (!workflow || typeof workflow !== "object") return null;
  return JSON.parse(JSON.stringify(workflow));
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function formatDuration(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return "0ms";
  if (value < 1000) return `${Math.round(value)}ms`;
  const seconds = value / 1000;
  if (seconds < 60) return `${Math.round(seconds * 10) / 10}s`;
  const minutes = Math.floor(seconds / 60);
  const remaining = Math.round(seconds % 60);
  return `${minutes}m ${remaining}s`;
}

function formatRelativeTime(timestamp) {
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const diff = Math.max(0, Date.now() - ts);
  const seconds = Math.floor(diff / 1000);
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  try {
    return new Date(ts).toLocaleDateString();
  } catch {
    return `${days}d ago`;
  }
}

function normalizeRunStatus(status) {
  return Object.prototype.hasOwnProperty.call(RUN_STATUS_LABELS, status)
    ? status
    : WORKFLOW_RUN_STATUS.IDLE;
}

function normalizeStepStatus(status) {
  return Object.prototype.hasOwnProperty.call(STEP_STATUS_LABELS, status)
    ? status
    : STEP_RUN_STATUS.PENDING;
}

function computeProgress(state) {
  if (!state || typeof state !== "object") return 0;
  const status = normalizeRunStatus(state.status);
  if (status === WORKFLOW_RUN_STATUS.COMPLETED) return 100;
  const completed = Number(state.completedSteps) || 0;
  const total = Number(state.totalEnabledSteps) || 0;
  if (total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((completed / total) * 100)));
}

function formatRunDuration(state) {
  const startedAt = Number(state?.startedAt) || 0;
  if (!startedAt) return "0ms";
  const finishedAt = Number(state?.finishedAt) || 0;
  const end = finishedAt > 0 ? finishedAt : Date.now();
  return formatDuration(Math.max(0, end - startedAt));
}

function getCurrentStepInfo(state) {
  if (!state || !Array.isArray(state.steps)) return null;
  const index = Number(state.currentStepIndex);
  if (!Number.isInteger(index) || index < 0 || index >= state.steps.length) return null;
  const step = state.steps[index];
  if (!step) return null;

  let number = 0;
  for (let i = 0; i <= index; i += 1) {
    const entry = state.steps[i];
    if (
      entry &&
      entry.status !== STEP_RUN_STATUS.SKIPPED &&
      entry.enabled !== false
    ) {
      number += 1;
    }
  }
  if (number <= 0) number = index + 1;

  const definition = STEP_TYPE_MAP[step.type];
  const title = step.title || definition?.label || `Step ${index + 1}`;
  return { step, index, number, title };
}

function renderOptions(options, selected) {
  return options
    .map(
      ([value, label]) =>
        `<option value="${esc(value)}"${value === selected ? " selected" : ""}>${esc(label)}</option>`,
    )
    .join("");
}

function summarizeStep(step) {
  const safeStep = step && typeof step === "object" ? step : {};
  const cfg =
    safeStep.config && typeof safeStep.config === "object"
      ? safeStep.config
      : {};
  const singleLine = (value) =>
    String(value ?? "")
      .replace(/\s+/g, " ")
      .trim();

  switch (safeStep.type) {
    case "agent_prompt": {
      const prompt = singleLine(cfg.prompt);
      return prompt ? prompt.slice(0, 56) : "Write an AI prompt...";
    }
    case "navigate": {
      const url = String(cfg.url ?? "").trim() || "Set destination URL...";
      return `${url}${cfg.newTab ? " (new tab)" : ""}`;
    }
    case "read_page":
      return cfg.outputVar
        ? `Save page as {{${String(cfg.outputVar)}}}`
        : "Read active tab snapshot";
    case "click":
      return cfg.text
        ? `Click "${String(cfg.text)}"`
        : cfg.selector ||
            (Number(cfg.index) > 0
              ? `Element #${cfg.index}`
              : "Choose element...");
    case "fill": {
      const target =
        cfg.label ||
        cfg.selector ||
        (Number(cfg.index) > 0 ? `#${cfg.index}` : "field");
      const valueText = String(cfg.value ?? "");
      return valueText
        ? `${target} = "${valueText.slice(0, 28)}"`
        : `Fill ${target}`;
    }
    case "scroll":
      return `Scroll ${cfg.direction || "down"}`;
    case "wait":
      return `Wait ${Math.round((Number(cfg.durationMs) || 1500) / 100) / 10}s`;
    case "pause": {
      const message = singleLine(cfg.message).slice(0, 56);
      return message || "Pause for manual review";
    }
    default:
      return "Configure step...";
  }
}

function createStepFieldHelpers(stepId, cfg) {
  const id = String(stepId || "");
  const config = cfg && typeof cfg === "object" ? cfg : {};

  const textField = (field, label, placeholder = "", extra = {}) => {
    const type = extra.type || "text";
    const value = config[field] ?? "";
    const attrs = [];
    if (extra.min !== undefined) attrs.push(`min="${esc(String(extra.min))}"`);
    if (extra.max !== undefined) attrs.push(`max="${esc(String(extra.max))}"`);
    if (extra.step !== undefined) {
      attrs.push(`step="${esc(String(extra.step))}"`);
    }
    return `<label class="wf-field">
      <span class="wf-field-label">${esc(label)}</span>
      <input type="${esc(type)}" class="wf-input" data-step-id="${esc(id)}" data-step-cfg="${esc(field)}" value="${esc(String(value))}" placeholder="${esc(placeholder)}" autocomplete="off"${attrs.length ? ` ${attrs.join(" ")}` : ""} />
    </label>`;
  };

  const selectField = (field, label, options, fallback) => {
    const current = config[field] ?? fallback;
    return `<label class="wf-field">
      <span class="wf-field-label">${esc(label)}</span>
      <select class="wf-select" data-step-id="${esc(id)}" data-step-cfg="${esc(field)}">${renderOptions(options, current)}</select>
    </label>`;
  };

  const checkField = (field, label) => {
    const checked = Boolean(config[field]);
    return `<label class="wf-check">
      <input type="checkbox" data-step-id="${esc(id)}" data-step-cfg="${esc(field)}"${checked ? " checked" : ""} />
      <span>${esc(label)}</span>
    </label>`;
  };

  return { textField, selectField, checkField };
}

/* -------------------------------------------------------------------------- */
/* Main factory                                                               */
/* -------------------------------------------------------------------------- */

export function createWorkflowUI(options = {}) {
  const opts = options || {};
  const panelEl = opts.panelEl || null;
  const bannerEl = opts.bannerEl || null;
  const toggleBtnEl = opts.toggleBtnEl || null;
  const runDotEl = opts.runDotEl || null;

  /* ------------------------------ State -------------------------------- */

  let workflows = [];
  let currentView = "list";
  let helpReturnView = "list";
  let panelOpen = Boolean(panelEl && panelEl.hidden === false);

  let editorDraft = null;
  let editorIsNew = false;
  let editorErrors = [];
  let editorStepErrors = {};
  let expandedStepId = "";
  let addStepMenuOpen = false;

  let confirmDeleteId = "";

  let runInputsWorkflow = null;
  let runVariables = [];
  let runInputValues = {};
  let runInputErrors = [];

  let runState = null;
  let lastBannerRunId = "";
  let bannerDismissed = false;
  const finalizedRunIds = new Set();

  /* ---------------------------- Safe callbacks ------------------------- */

  function toast(message, isError = false) {
    if (typeof opts.toast === "function") {
      try {
        opts.toast(message, isError);
      } catch {
        // Toast failures must not break UI updates.
      }
    }
  }

  function safeIsChatBusy() {
    if (typeof opts.isChatBusy !== "function") return false;
    try {
      return Boolean(opts.isChatBusy());
    } catch {
      return false;
    }
  }

  function safeGetAvailableAgents() {
    if (typeof opts.getAvailableAgents !== "function") return [];
    try {
      const agents = opts.getAvailableAgents();
      return Array.isArray(agents) ? agents : [];
    } catch {
      return [];
    }
  }

  function getWorkflowById(id) {
    if (!id) return null;
    return workflows.find((workflow) => workflow.id === id) || null;
  }

  function lookupWorkflowName(id) {
    const workflow = getWorkflowById(id);
    return workflow?.name || "";
  }

  function persistWorkflows() {
    if (typeof opts.saveWorkflows !== "function") return;
    const snapshot = workflows
      .map((workflow) => cloneWorkflow(workflow))
      .filter(Boolean);
    try {
      const result = opts.saveWorkflows(snapshot);
      if (result && typeof result.catch === "function") {
        result.catch((error) => {
          toast(error?.message || "Could not save workflows.", true);
        });
      }
    } catch (error) {
      toast(error?.message || "Could not save workflows.", true);
    }
  }

  /* --------------------------- Runner wiring --------------------------- */

  function handleRunUpdate(state) {
    runState =
      state && typeof state === "object"
        ? state
        : runner.getState();

    if (
      runState.runId &&
      runState.runId !== lastBannerRunId &&
      runState.status !== WORKFLOW_RUN_STATUS.IDLE
    ) {
      lastBannerRunId = runState.runId;
      bannerDismissed = false;
    }

    if (runState.status === WORKFLOW_RUN_STATUS.COMPLETED) {
      finalizeCompletedRun(runState);
    }

    updateRunDot();
    renderBanner();

    if (panelOpen && (currentView === "run" || currentView === "list")) {
      renderPanel();
    }

    if (typeof opts.onRunStateChange === "function") {
      try {
        opts.onRunStateChange(runState);
      } catch {
        // Consumer callback errors must not corrupt workflow execution.
      }
    }
  }

  function finalizeCompletedRun(state) {
    const runId = String(state?.runId || "");
    if (runId) {
      if (finalizedRunIds.has(runId)) return;
      finalizedRunIds.add(runId);
    }

    const workflowId = state?.workflowId;
    if (!workflowId) return;
    const index = workflows.findIndex((workflow) => workflow.id === workflowId);
    if (index < 0) return;

    const current = workflows[index];
    const finishedAt = Number(state?.finishedAt) || Date.now();
    workflows[index] = {
      ...current,
      lastRunAt: finishedAt,
      runCount: (Number(current.runCount) || 0) + 1,
    };
    persistWorkflows();
  }

  const runner = createWorkflowRunner({
    runAgentStep:
      typeof opts.runAgentStep === "function"
        ? (args) => opts.runAgentStep(args)
        : undefined,
    runBrowserTool:
      typeof opts.runBrowserTool === "function"
        ? (args) => opts.runBrowserTool(args)
        : undefined,
    confirmBrowserStep:
      typeof opts.confirmBrowserStep === "function"
        ? (args) => opts.confirmBrowserStep(args)
        : undefined,
    getActiveTab:
      typeof opts.getActiveTab === "function"
        ? () => opts.getActiveTab()
        : undefined,
    onUpdate: handleRunUpdate,
  });

  runState = runner.getState();

  /* --------------------------- Panel visibility ------------------------ */

  function syncPanelVisibility() {
    if (panelEl) panelEl.hidden = !panelOpen;
    if (toggleBtnEl) {
      if (typeof toggleBtnEl.setAttribute === "function") {
        toggleBtnEl.setAttribute("aria-expanded", panelOpen ? "true" : "false");
      }
      if (toggleBtnEl.classList) {
        toggleBtnEl.classList.toggle("is-active", panelOpen);
      }
    }
  }

  function updateRunDot() {
    if (!runDotEl) return;
    const running = runner.isRunning();
    runDotEl.hidden = !running;
    if (runDotEl.classList) {
      runDotEl.classList.toggle(
        "is-paused",
        runState?.status === WORKFLOW_RUN_STATUS.PAUSED,
      );
      runDotEl.classList.toggle(
        "is-running",
        runState?.status === WORKFLOW_RUN_STATUS.RUNNING,
      );
    }
    if ("title" in runDotEl) {
      runDotEl.title = running
        ? runState?.status === WORKFLOW_RUN_STATUS.PAUSED
          ? "Workflow paused"
          : "Workflow running"
        : "";
    }
  }

  /* ---------------------------- View rendering ------------------------- */

  function renderDotChain(steps) {
    const list = Array.isArray(steps) ? steps : [];
    if (list.length === 0) {
      return `<div class="wf-dot-chain"><span class="wf-flow-empty">No steps</span></div>`;
    }
    const shown = list.slice(0, 5);
    const extra = list.length - shown.length;
    const parts = [];
    shown.forEach((step, index) => {
      if (index > 0) {
        parts.push(`<span class="wf-dot-line" aria-hidden="true"></span>`);
      }
      const definition = STEP_TYPE_MAP[step?.type];
      const label = definition?.shortLabel || step?.type || "Step";
      const category = definition?.category || "control";
      parts.push(
        `<span class="wf-dot-node"><span class="wf-cat-dot wf-dot-${esc(category)}"></span>${esc(label)}</span>`,
      );
    });
    if (extra > 0) {
      parts.push(`<span class="wf-dot-line" aria-hidden="true"></span>`);
      parts.push(
        `<span class="wf-dot-node wf-dot-more">+${extra}</span>`,
      );
    }
    return `<div class="wf-dot-chain">${parts.join("")}</div>`;
  }

  function renderErrorsBox(errors) {
    const list = Array.isArray(errors) ? errors.filter(Boolean) : [];
    if (list.length === 0) return "";
    return `<div class="wf-error-box" role="alert"><ul class="wf-error-list">${list
      .map((error) => `<li>${esc(error)}</li>`)
      .join("")}</ul></div>`;
  }

  function renderActiveRunCard() {
    if (!runState || normalizeRunStatus(runState.status) === WORKFLOW_RUN_STATUS.IDLE) {
      return "";
    }
    const status = normalizeRunStatus(runState.status);
    const name =
      runState.workflowName ||
      lookupWorkflowName(runState.workflowId) ||
      "Workflow";
    const completed = Number(runState.completedSteps) || 0;
    const total = Number(runState.totalEnabledSteps) || 0;
    const percent = computeProgress(runState);

    return `<div class="wf-card wf-active-run-card">
      <div class="wf-active-run-head">
        <div class="wf-card-name">${esc(name)}</div>
        <span class="wf-status-badge is-${esc(status)}">${esc(RUN_STATUS_LABELS[status])}</span>
      </div>
      <div class="wf-progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}">
        <div class="wf-progress-fill is-${esc(status)}" style="width:${percent}%"></div>
      </div>
      <div class="wf-active-run-meta">
        <span class="wf-run-progress-text">${completed}/${total} steps</span>
        <button type="button" class="btn btn-tonal btn-sm" data-wf-action="view-run">View Run</button>
      </div>
    </div>`;
  }

  function renderWorkflowCard(workflow) {
    const steps = Array.isArray(workflow.steps) ? workflow.steps : [];
    const name = workflow.name || "Untitled workflow";
    const description = workflow.description || "";
    const stepCount = steps.length;
    const runDisabled = runner.isRunning() || safeIsChatBusy();
    const confirming = confirmDeleteId === workflow.id;
    const runCount = Number(workflow.runCount) || 0;
    const lastRunMeta =
      runCount > 0
        ? `<span class="wf-card-meta-inline">Ran ${runCount} time${runCount === 1 ? "" : "s"}${
            workflow.lastRunAt
              ? ` · Last run ${esc(formatRelativeTime(workflow.lastRunAt))}`
              : ""
          }</span>`
        : "";

    return `<div class="wf-card wf-flow-card" data-wf-id="${esc(workflow.id)}">
      <div class="wf-flow-card-head">
        <button type="button" class="wf-flow-card-main" data-wf-action="edit-wf" data-wf-id="${esc(workflow.id)}">
          <span class="wf-card-name">${esc(name)}</span>
          <span class="wf-card-meta-inline">${stepCount} step${stepCount === 1 ? "" : "s"}</span>
        </button>
        <button type="button" class="btn wf-cta-btn btn-sm" data-wf-action="run-wf" data-wf-id="${esc(workflow.id)}"${runDisabled ? " disabled" : ""}>Run</button>
      </div>
      ${
        description
          ? `<div class="wf-card-desc wf-clamp-2">${esc(description)}</div>`
          : ""
      }
      ${renderDotChain(steps)}
      <div class="wf-flow-card-footer">
        <span class="wf-flow-card-meta">${lastRunMeta}</span>
        <div class="wf-flow-card-actions">
          <button type="button" class="btn btn-ghost btn-sm wf-text-btn" data-wf-action="edit-wf" data-wf-id="${esc(workflow.id)}">Edit</button>
          <button type="button" class="btn btn-ghost btn-sm wf-text-btn" data-wf-action="dup-wf" data-wf-id="${esc(workflow.id)}">Duplicate</button>
          <button type="button" class="btn btn-ghost btn-sm wf-text-btn wf-btn-danger${confirming ? " is-confirming" : ""}" data-wf-action="del-wf" data-wf-id="${esc(workflow.id)}">${confirming ? "Confirm?" : "Delete"}</button>
        </div>
      </div>
    </div>`;
  }

  function renderSavedWorkflowsSection() {
    const count = workflows.length;
    let content;
    if (count === 0) {
      content = `<div class="wf-empty">
        <p class="wf-empty-text">No workflows yet. Create a custom workflow or start from a template below.</p>
        <button type="button" class="btn wf-cta-btn btn-sm" data-wf-action="new">+ Create workflow</button>
      </div>`;
    } else {
      content = `<div class="wf-list">${workflows
        .map((workflow) => renderWorkflowCard(workflow))
        .join("")}</div>`;
    }

    return `<section class="wf-section wf-saved-section">
      ${content}
    </section>`;
  }

  function renderTemplatesSection() {
    const cards = STARTER_WORKFLOWS.map((template) => {
      const steps = Array.isArray(template.steps) ? template.steps : [];
      return `<div class="wf-card wf-template-card" data-template-id="${esc(template.id)}">
        <div class="wf-template-card-head">
          <div class="wf-card-name">${esc(template.name)}</div>
          <button type="button" class="btn btn-tonal btn-sm" data-wf-action="use-template" data-template-id="${esc(template.id)}">Use</button>
        </div>
        <div class="wf-card-desc">${esc(template.description || "")}</div>
        ${renderDotChain(steps)}
      </div>`;
    }).join("");

    return `<section class="wf-section wf-templates-section">
      <div class="wf-divider" aria-hidden="true"></div>
      <div class="wf-eyebrow">TEMPLATES</div>
      <div class="wf-template-list">${cards}</div>
    </section>`;
  }

  function renderListView() {
    const importIcon = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 16V4"></path><path d="m7 9 5-5 5 5"></path><path d="M4 20h16"></path></svg>`;
    const exportIcon = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v12"></path><path d="m7 11 5 5 5-5"></path><path d="M4 20h16"></path></svg>`;

    return `<div class="wf-header">
      <h2 class="wf-title">Workflows</h2>
      <div class="wf-header-actions">
        <button type="button" class="icon-btn wf-help-btn" data-wf-action="open-help" title="How workflows work" aria-label="How workflows work">?</button>
        <button type="button" class="icon-btn wf-icon-btn" data-wf-action="import" title="Import workflows JSON" aria-label="Import workflows JSON">${importIcon}</button>
        <button type="button" class="icon-btn wf-icon-btn" data-wf-action="export" title="Export workflows JSON" aria-label="Export workflows JSON"${workflows.length === 0 ? " disabled" : ""}>${exportIcon}</button>
        <button type="button" class="btn wf-cta-btn btn-sm" data-wf-action="new">+ New</button>
        <button type="button" class="icon-btn wf-close-btn" data-wf-action="close" aria-label="Close workflows">×</button>
      </div>
    </div>
    <div class="wf-body">
      <input type="file" class="wf-import-input" accept=".json,application/json" hidden />
      ${renderActiveRunCard()}
      ${renderSavedWorkflowsSection()}
      ${renderTemplatesSection()}
    </div>`;
  }

  /* ------------------------- Editor field helpers ---------------------- */

  function renderStepPrimaryFields(step, definition) {
    const id = String(step.id || "");
    const cfg =
      step.config && typeof step.config === "object" ? step.config : {};
    const { textField, selectField } = createStepFieldHelpers(id, cfg);

    switch (step.type) {
      case "agent_prompt":
        return `<label class="wf-field">
          <span class="wf-field-label">Prompt</span>
          <textarea class="wf-textarea" rows="3" data-step-id="${esc(id)}" data-step-cfg="prompt" placeholder="What should the agent do? Use {{prev}} or {{var}}...">${esc(cfg.prompt || "")}</textarea>
        </label>`;

      case "navigate":
        return textField(
          "url",
          "URL",
          "https://example.com or {{targetUrl}}",
        );

      case "read_page":
        return textField(
          "outputVar",
          "Save page text as",
          "pageContent",
        );

      case "click":
        return `${textField("text", "Button or link text", "e.g. Submit")}${
          cfg.selector
            ? textField("selector", "CSS selector", "button.submit")
            : ""
        }`;

      case "fill":
        return `<div class="wf-field-row">
          ${textField("label", "Field label", "e.g. Email")}
          ${textField("value", "Value", "Text or {{var}}")}
        </div>`;

      case "scroll":
        return selectField(
          "direction",
          "Direction",
          [
            ["down", "Down"],
            ["up", "Up"],
            ["top", "Top"],
            ["bottom", "Bottom"],
          ],
          "down",
        );

      case "wait":
        return textField("durationMs", "Wait duration (ms)", "1500", {
          type: "number",
          min: MIN_WAIT_MS,
          max: MAX_WAIT_MS,
          step: 100,
        });

      case "pause":
        return textField(
          "message",
          "Review message",
          "Review before continuing...",
        );

      default:
        return `<div class="wf-hint">Unsupported step type: ${esc(
          definition?.type || step.type || "unknown",
        )}</div>`;
    }
  }

  function renderStepMoreOptions(step, definition) {
    const id = String(step.id || "");
    const cfg =
      step.config && typeof step.config === "object" ? step.config : {};
    const { textField, selectField, checkField } = createStepFieldHelpers(
      id,
      cfg,
    );

    let secondaryFields = "";
    switch (step.type) {
      case "agent_prompt":
        secondaryFields = `<div class="wf-field-row">
            ${textField("outputVar", "Save output as", "e.g. summary")}
            ${selectField(
              "attachTab",
              "Active tab",
              [
                ["inherit", "Use workflow default"],
                ["always", "Always attach"],
                ["never", "Never attach"],
              ],
              "inherit",
            )}
          </div>
          ${checkField("includeProfile", "Attach saved profile")}`;
        break;

      case "navigate":
        secondaryFields = checkField("newTab", "Open in new tab");
        break;

      case "click":
        secondaryFields = `${textField("selector", "CSS selector", "button.submit")}
          ${textField("index", "Element #", "0", {
            type: "number",
            min: 0,
            step: 1,
          })}`;
        break;

      case "fill":
        secondaryFields = `${textField("selector", "CSS selector", "input[name='email']")}
          ${textField("index", "Element #", "0", {
            type: "number",
            min: 0,
            step: 1,
          })}`;
        break;

      default:
        secondaryFields = "";
    }

    const disabled = step.enabled === false;
    return `<details class="wf-node-more">
      <summary>More options</summary>
      <div class="wf-node-more-body">
        <label class="wf-field">
          <span class="wf-field-label">Custom step label</span>
          <input type="text" class="wf-input" data-step-id="${esc(id)}" data-step-prop="title" value="${esc(step.title || "")}" placeholder="${esc(definition.label)}" maxlength="120" autocomplete="off" />
        </label>
        ${secondaryFields}
        <label class="wf-field wf-field-compact">
          <span class="wf-field-label">On error</span>
          <select class="wf-select" data-step-id="${esc(id)}" data-step-prop="onError">
            ${renderOptions(
              [
                ["inherit", "Use workflow default"],
                ["stop", "Stop workflow"],
                ["continue", "Continue next step"],
              ],
              step.onError || "inherit",
            )}
          </select>
        </label>
        <div class="wf-step-footer wf-node-more-footer">
          <label class="wf-check">
            <input type="checkbox" data-step-id="${esc(id)}" data-step-prop="enabled"${disabled ? "" : " checked"} />
            <span>Enabled</span>
          </label>
          <button type="button" class="btn btn-ghost btn-sm" data-wf-action="step-dup" data-step-id="${esc(id)}">Duplicate</button>
        </div>
      </div>
    </details>`;
  }

  function renderStepNode(step, index, total) {
    const safeStep = step && typeof step === "object" ? step : {};
    const definition = STEP_TYPE_MAP[safeStep.type] || {
      type: safeStep.type || "unknown",
      label: "Step",
      shortLabel: "Step",
      category: "control",
      description: "",
    };
    const stepId = String(safeStep.id || "");
    const isExpanded = Boolean(stepId) && expandedStepId === stepId;
    const stepErrors = Array.isArray(editorStepErrors[stepId])
      ? editorStepErrors[stepId]
      : [];
    const disabled = safeStep.enabled === false;
    const category = definition.category || "control";
    const classes = ["wf-node"];
    if (isExpanded) classes.push("is-expanded");
    if (disabled) classes.push("is-disabled");
    if (stepErrors.length > 0) classes.push("has-error");

    const errorBlock =
      stepErrors.length > 0
        ? `<div class="wf-step-errors"><ul class="wf-error-list">${stepErrors
            .map((error) => `<li>${esc(error)}</li>`)
            .join("")}</ul></div>`
        : "";

    const toggleContent = isExpanded
      ? `<span class="wf-type-badge wf-cat-${esc(category)}">${esc(definition.shortLabel)}</span>
         <span class="wf-node-label">${esc(definition.label)}</span>`
      : `<span class="wf-node-summary-text">
           <span class="wf-node-label">${esc(safeStep.title || definition.label)}</span>
           <span class="wf-node-preview">${esc(summarizeStep(safeStep))}</span>
         </span>`;

    const connector =
      index > 0
        ? `<div class="wf-node-connector" aria-hidden="true"></div>`
        : "";
    const expandedBody = isExpanded
      ? `<div class="wf-node-body">
          ${errorBlock}
          <div class="wf-node-fields">${renderStepPrimaryFields(
            safeStep,
            definition,
          )}</div>
          ${renderStepMoreOptions(safeStep, definition)}
        </div>`
      : "";

    return `<div class="wf-node-item">
      ${connector}
      <div class="${classes.join(" ")}" data-step-id="${esc(stepId)}">
        ${
          index > 0
            ? `<span class="wf-node-port wf-node-port-top" aria-hidden="true"></span>`
            : ""
        }
        <span class="wf-node-port wf-node-port-bottom" aria-hidden="true"></span>
        <div class="wf-node-bar">
          <button type="button" class="wf-node-toggle" data-wf-action="toggle-step" data-step-id="${esc(stepId)}" aria-expanded="${isExpanded ? "true" : "false"}">
            <span class="wf-cat-dot wf-dot-${esc(category)}"></span>
            <span class="wf-node-index">${index + 1}</span>
            ${toggleContent}
          </button>
          <div class="wf-node-actions">
            <button type="button" class="icon-btn wf-node-action" data-wf-action="step-up" data-step-id="${esc(stepId)}"${index === 0 ? " disabled" : ""} title="Move up" aria-label="Move step up">↑</button>
            <button type="button" class="icon-btn wf-node-action" data-wf-action="step-down" data-step-id="${esc(stepId)}"${index === total - 1 ? " disabled" : ""} title="Move down" aria-label="Move step down">↓</button>
            <button type="button" class="icon-btn wf-node-action wf-btn-danger" data-wf-action="step-del" data-step-id="${esc(stepId)}" title="Remove step" aria-label="Remove step">×</button>
            <button type="button" class="icon-btn wf-node-chevron" data-wf-action="toggle-step" data-step-id="${esc(stepId)}" aria-expanded="${isExpanded ? "true" : "false"}" title="${isExpanded ? "Collapse step" : "Expand step"}" aria-label="${isExpanded ? "Collapse step" : "Expand step"}">${isExpanded ? "▾" : "▸"}</button>
          </div>
        </div>
        ${expandedBody}
      </div>
    </div>`;
  }

  function renderVariableRows(variables) {
    if (!Array.isArray(variables) || variables.length === 0) {
      return `<div class="wf-hint">No input variables. Use {{varName}} in steps or add one.</div>`;
    }
    const rows = variables
      .map((variable) => {
        const key = variable.key;
        return `<div class="wf-var-row wf-var-card" data-var-key="${esc(key)}">
          <div class="wf-field-row">
            <label class="wf-field wf-field-compact">
              <span class="wf-field-label">Key</span>
              <input type="text" class="wf-input" data-var-field="key" data-var-key="${esc(key)}" value="${esc(key)}" placeholder="variableName" spellcheck="false" autocomplete="off" />
            </label>
            <label class="wf-field wf-field-compact">
              <span class="wf-field-label">Label</span>
              <input type="text" class="wf-input" data-var-field="label" data-var-key="${esc(key)}" value="${esc(variable.label || "")}" placeholder="Label" autocomplete="off" />
            </label>
          </div>
          <label class="wf-field wf-field-compact">
            <span class="wf-field-label">Default</span>
            <input type="text" class="wf-input" data-var-field="defaultValue" data-var-key="${esc(key)}" value="${esc(variable.defaultValue ?? "")}" placeholder="Default value" autocomplete="off" />
          </label>
          <div class="wf-var-footer">
            <label class="wf-check wf-var-required">
              <input type="checkbox" data-var-field="required" data-var-key="${esc(key)}"${variable.required ? " checked" : ""} />
              <span>Required</span>
            </label>
            <button type="button" class="btn btn-ghost btn-sm wf-btn-danger" data-wf-action="del-var" data-var-key="${esc(key)}" title="Delete variable definition" aria-label="Delete variable">×</button>
          </div>
        </div>`;
      })
      .join("");
    return `<div class="wf-var-list">${rows}</div>`;
  }

  function renderEditorView() {
    if (!editorDraft) {
      createNewEditorDraft();
      if (!expandedStepId) {
        expandedStepId =
          (editorDraft.steps || []).find((step) => step && step.id)?.id || "";
      }
    }
    const draft = editorDraft;
    const steps = Array.isArray(draft.steps) ? draft.steps : [];
    const variables = extractTemplateVariables(draft);
    const settings =
      draft.settings && typeof draft.settings === "object" ? draft.settings : {};
    const agents = safeGetAvailableAgents();

    const stepNodes = steps
      .map((step, index) => renderStepNode(step, index, steps.length))
      .join("");

    const stepPicker = STEP_TYPES.map((definition) => {
      const category = definition.category || "control";
      return `<button type="button" class="btn btn-ghost btn-sm wf-step-picker-btn" data-wf-action="add-step" data-step-type="${esc(definition.type)}" title="${esc(definition.description)}"><span class="wf-cat-dot wf-dot-${esc(category)}"></span><span>${esc(definition.label)}</span></button>`;
    }).join("");

    const agentId = String(settings.agentId || "");
    let agentOptions = `<option value="">Use current active agent</option>`;
    const seenAgentIds = new Set();
    for (const agent of agents) {
      if (!agent || typeof agent !== "object") continue;
      const id = String(agent.id ?? "");
      if (!id || seenAgentIds.has(id)) continue;
      seenAgentIds.add(id);
      const name = String(agent.name ?? id);
      agentOptions += `<option value="${esc(id)}"${id === agentId ? " selected" : ""}>${esc(name)}</option>`;
    }
    if (agentId && !seenAgentIds.has(agentId)) {
      agentOptions += `<option value="${esc(agentId)}" selected>${esc(agentId)}</option>`;
    }

    return `<div class="wf-header">
      <div class="wf-header-left">
        <button type="button" class="btn btn-ghost btn-sm" data-wf-action="back-list">← Back</button>
      </div>
      <div class="wf-header-actions">
        <button type="button" class="icon-btn wf-help-btn" data-wf-action="open-help" title="How workflows work" aria-label="How workflows work">?</button>
        <button type="button" class="btn btn-ghost btn-sm" data-wf-action="save-wf">Save</button>
        <button type="button" class="btn wf-cta-btn btn-sm" data-wf-action="save-run-wf">Run</button>
      </div>
    </div>
    <div class="wf-body">
      ${renderErrorsBox(editorErrors)}
      <div class="wf-editor-head">
        <input type="text" class="wf-name-input" data-wf-field="name" value="${esc(draft.name || "")}" placeholder="Untitled workflow" maxlength="120" autocomplete="off" aria-label="Workflow name" />
        <input type="text" class="wf-desc-input" data-wf-field="description" value="${esc(draft.description || "")}" placeholder="Add a short description (optional)" maxlength="400" autocomplete="off" aria-label="Workflow description" />
      </div>
      <div class="wf-node-chain">
        ${stepNodes}
        ${
          steps.length > 0
            ? `<div class="wf-node-connector" aria-hidden="true"></div>`
            : ""
        }
        <div class="wf-add-node-wrap">
          <button type="button" class="wf-add-node-btn" data-wf-action="toggle-add-step" aria-expanded="${addStepMenuOpen ? "true" : "false"}">+ Add step</button>
          ${
            addStepMenuOpen
              ? `<div class="wf-step-picker">${stepPicker}</div>`
              : ""
          }
        </div>
      </div>
      <div class="wf-footer-drawers">
        <div class="wf-divider" aria-hidden="true"></div>
        <details class="wf-details">
          <summary class="wf-details-summary">Variables <span class="wf-pill">${variables.length}</span></summary>
          <div class="wf-details-body">
            <div class="wf-details-actions">
              <button type="button" class="btn btn-tonal btn-sm" data-wf-action="sync-vars">Sync {{vars}}</button>
              <button type="button" class="btn btn-ghost btn-sm" data-wf-action="add-var">+ Add</button>
            </div>
            ${renderVariableRows(variables)}
          </div>
        </details>
        <details class="wf-details">
          <summary class="wf-details-summary">Settings</summary>
          <div class="wf-details-body wf-settings-grid">
            <label class="wf-field">
              <span class="wf-field-label">On step error</span>
              <select class="wf-select" data-wf-setting="onStepError">
                ${renderOptions(
                  [
                    ["stop", "Stop workflow"],
                    ["continue", "Continue next step"],
                  ],
                  settings.onStepError === "continue" ? "continue" : "stop",
                )}
              </select>
            </label>
            <label class="wf-field">
              <span class="wf-field-label">Agent</span>
              <select class="wf-select" data-wf-setting="agentId">${agentOptions}</select>
            </label>
            <label class="wf-check">
              <input type="checkbox" data-wf-setting="attachTab"${settings.attachTab !== false ? " checked" : ""} />
              <span>Attach active tab context to AI steps</span>
            </label>
            <label class="wf-check">
              <input type="checkbox" data-wf-setting="confirmBrowserSteps"${settings.confirmBrowserSteps !== false ? " checked" : ""} />
              <span>Require confirmation for browser actions</span>
            </label>
            <label class="wf-check">
              <input type="checkbox" data-wf-setting="includeProfile"${settings.includeProfile ? " checked" : ""} />
              <span>Include saved personal profile in AI steps</span>
            </label>
          </div>
        </details>
      </div>
    </div>`;
  }

  function renderRunInputsView() {
    const header = `<div class="wf-header">
      <div class="wf-header-left">
        <button type="button" class="btn btn-ghost btn-sm" data-wf-action="back-list">← Back</button>
        <h2 class="wf-title">Run Workflow</h2>
      </div>
      <div class="wf-header-actions">
        <button type="button" class="icon-btn wf-close-btn" data-wf-action="close" aria-label="Close workflows">×</button>
      </div>
    </div>`;

    const workflow = runInputsWorkflow;
    if (!workflow) {
      return `${header}
      <div class="wf-body">
        <div class="wf-empty">
          <p class="wf-empty-text">No workflow selected to run.</p>
        </div>
      </div>`;
    }

    const steps = Array.isArray(workflow.steps) ? workflow.steps : [];
    const variables = Array.isArray(runVariables)
      ? runVariables
      : extractTemplateVariables(workflow);

    const summary = `<div class="wf-card wf-run-inputs-summary">
      <div class="wf-card-head">
        <div class="wf-card-name">${esc(workflow.name || "Untitled workflow")}</div>
        <span class="wf-pill">${steps.length} step${steps.length === 1 ? "" : "s"}</span>
      </div>
      ${
        workflow.description
          ? `<div class="wf-card-desc">${esc(workflow.description)}</div>`
          : ""
      }
      ${renderDotChain(steps)}
    </div>`;

    const fields = variables
      .map((variable) => {
        const key = variable.key;
        const label = variable.label || key;
        const value = String(
          Object.prototype.hasOwnProperty.call(runInputValues, key)
            ? runInputValues[key]
            : variable.defaultValue ?? "",
        );
        const placeholder = String(variable.defaultValue ?? "");
        return `<label class="wf-field wf-run-var-field">
          <span class="wf-field-head">
            <span class="wf-field-label">${esc(label)}</span>
            <code class="wf-var-token">{{${esc(key)}}}</code>
            ${variable.required ? `<span class="wf-pill wf-required-badge">Required</span>` : ""}
          </span>
          <input type="text" class="wf-input wf-run-input" data-run-var="${esc(key)}" name="${esc(key)}" value="${esc(value)}" placeholder="${esc(placeholder)}" autocomplete="off" />
        </label>`;
      })
      .join("");

    const form = `<form class="wf-run-inputs-form" data-wf-form="run-inputs">
      <div class="wf-form-fields">${
        fields || `<p class="wf-hint">No inputs required.</p>`
      }</div>
      ${renderErrorsBox(runInputErrors)}
      <div class="wf-form-actions">
        <button type="button" class="btn btn-sm" data-wf-action="back-list">Cancel</button>
        <button type="button" class="btn btn-primary" data-wf-action="start-run">Start Workflow</button>
      </div>
    </form>`;

    return `${header}<div class="wf-body">${summary}${form}</div>`;
  }

  function renderStepOutput(output) {
    const text = typeof output === "string" ? output : String(output ?? "");
    if (!text) return "";
    const fullLength = text.length;
    const preview = fullLength > OUTPUT_PREVIEW_LIMIT
      ? text.slice(0, OUTPUT_PREVIEW_LIMIT)
      : text;
    return `<details class="wf-step-output">
      <summary class="wf-step-output-summary">Output (${fullLength} char${fullLength === 1 ? "" : "s"})</summary>
      <pre class="wf-step-output-text">${esc(preview)}</pre>
      ${
        fullLength > OUTPUT_PREVIEW_LIMIT
          ? `<div class="wf-step-output-more">Showing first ${OUTPUT_PREVIEW_LIMIT} of ${fullLength} characters</div>`
          : ""
      }
    </details>`;
  }

  function renderRunMonitorView() {
    const state =
      runState && typeof runState === "object"
        ? runState
        : {
            status: WORKFLOW_RUN_STATUS.IDLE,
            steps: [],
            completedSteps: 0,
            totalEnabledSteps: 0,
          };
    const status = normalizeRunStatus(state.status);
    const completed = Number(state.completedSteps) || 0;
    const total = Number(state.totalEnabledSteps) || 0;
    const percent = computeProgress(state);
    const workflowName =
      state.workflowName ||
      lookupWorkflowName(state.workflowId) ||
      (status === WORKFLOW_RUN_STATUS.IDLE ? "No active run" : "Workflow");
    const duration = formatRunDuration(state);

    const errorBox =
      status === WORKFLOW_RUN_STATUS.FAILED && state.error
        ? renderErrorsBox([state.error])
        : "";

    const pauseCard =
      status === WORKFLOW_RUN_STATUS.PAUSED
        ? `<div class="wf-pause-card">
            <div class="wf-pause-title">Paused for review</div>
            <p class="wf-pause-message">${esc(
              state.pauseInfo?.message || "Waiting for review before continuing.",
            )}</p>
            <div class="wf-pause-actions">
              <button type="button" class="btn btn-primary btn-sm" data-wf-action="resume-run">Continue</button>
              <button type="button" class="btn btn-ghost btn-sm wf-btn-danger" data-wf-action="abort-run">Stop</button>
            </div>
          </div>`
        : "";

    let actions = "";
    if (status === WORKFLOW_RUN_STATUS.RUNNING) {
      actions = `<div class="wf-run-actions">
        <button type="button" class="btn btn-ghost btn-sm wf-btn-danger" data-wf-action="abort-run">Stop</button>
      </div>`;
    } else if (
      status === WORKFLOW_RUN_STATUS.COMPLETED ||
      status === WORKFLOW_RUN_STATUS.FAILED ||
      status === WORKFLOW_RUN_STATUS.ABORTED
    ) {
      actions = `<div class="wf-run-actions">
        <button type="button" class="btn btn-primary btn-sm" data-wf-action="run-again">Run Again</button>
        <button type="button" class="btn btn-tonal btn-sm" data-wf-action="edit-wf" data-wf-id="${esc(state.workflowId || "")}">Edit</button>
      </div>`;
    }

    const steps = Array.isArray(state.steps) ? state.steps : [];
    const stepsHtml = steps
      .map((step, index) => {
        const stepStatus = normalizeStepStatus(step.status);
        const definition = STEP_TYPE_MAP[step.type];
        const typeLabel = definition?.shortLabel || step.type || "Step";
        const category = definition?.category || "control";
        const title =
          step.title || definition?.label || `Step ${index + 1}`;
        const outputBlock = renderStepOutput(step.output);
        const connector =
          index > 0
            ? `<div class="wf-node-connector" aria-hidden="true"></div>`
            : "";
        return `<div class="wf-node-item wf-run-node-item">
          ${connector}
          <div class="wf-node wf-run-node is-${esc(stepStatus)}" data-step-id="${esc(step.stepId || "")}">
            ${
              index > 0
                ? `<span class="wf-node-port wf-node-port-top" aria-hidden="true"></span>`
                : ""
            }
            <span class="wf-node-port wf-node-port-bottom" aria-hidden="true"></span>
            <div class="wf-node-bar">
              <span class="wf-cat-dot wf-dot-${esc(category)}"></span>
              <span class="wf-node-index">${index + 1}</span>
              <span class="wf-node-label">${esc(title)}</span>
              <span class="wf-status-pill is-${esc(stepStatus)}">${esc(STEP_STATUS_LABELS[stepStatus])}</span>
              <span class="wf-type-badge wf-cat-${esc(category)}">${esc(typeLabel)}</span>
              <span class="wf-run-step-duration">${esc(formatDuration(step.durationMs))}</span>
            </div>
            ${step.error ? `<div class="wf-step-error">${esc(step.error)}</div>` : ""}
            ${outputBlock}
          </div>
        </div>`;
      })
      .join("");

    return `<div class="wf-header">
      <div class="wf-header-left">
        <button type="button" class="btn btn-ghost btn-sm" data-wf-action="back-list">← Flows</button>
        <h2 class="wf-title">Run Monitor</h2>
      </div>
      <div class="wf-header-actions">
        <button type="button" class="btn btn-tonal btn-sm" data-wf-action="close">View Chat</button>
      </div>
    </div>
    <div class="wf-body">
      <div class="wf-card wf-run-summary">
        <div class="wf-run-summary-head">
          <div class="wf-card-name">${esc(workflowName)}</div>
          <span class="wf-status-badge is-${esc(status)}">${esc(RUN_STATUS_LABELS[status])}</span>
        </div>
        <div class="wf-progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}">
          <div class="wf-progress-fill is-${esc(status)}" style="width:${percent}%"></div>
        </div>
        <div class="wf-run-summary-meta">
          <span class="wf-run-progress-text">${completed}/${total} steps</span>
          <span class="wf-run-duration">${esc(duration)}</span>
        </div>
        ${errorBox}
        ${pauseCard}
        ${actions}
      </div>
      <section class="wf-section wf-run-timeline">
        <div class="wf-section-head">
          <h3 class="wf-section-title">Steps</h3>
          <span class="wf-pill">${steps.length}</span>
        </div>
        <div class="wf-node-chain wf-run-chain">${
          stepsHtml || `<div class="wf-empty wf-empty-sm"><p class="wf-empty-text">No steps recorded.</p></div>`
        }</div>
      </section>
    </div>`;
  }

  function renderHelpView() {
    const stepItems = STEP_TYPES.map((definition) => {
      const category = definition.category || "control";
      const usage =
        STEP_HELP_TEXT[definition.type] || definition.description || "";
      return `<div class="wf-help-step">
        <span class="wf-type-badge wf-cat-${esc(category)}">${esc(definition.shortLabel || definition.label || definition.type)}</span>
        <div class="wf-help-step-body">
          <div class="wf-help-step-name">${esc(definition.label || definition.type)}</div>
          <div class="wf-help-step-desc">${esc(usage)}</div>
        </div>
      </div>`;
    }).join("");

    return `<div class="wf-header">
      <div class="wf-header-left">
        <button type="button" class="btn btn-ghost btn-sm" data-wf-action="help-back">← Back</button>
        <h2 class="wf-title">How Workflows Work</h2>
      </div>
      <div class="wf-header-actions">
        <button type="button" class="icon-btn wf-close-btn" data-wf-action="close" aria-label="Close workflows">×</button>
      </div>
    </div>
    <div class="wf-body">
      <div class="wf-card wf-help-card">
        <div class="wf-card-name">Overview</div>
        <p class="wf-card-desc">A workflow is a reusable sequence of steps that runs top-to-bottom on your active browser tab. Combine deterministic browser actions — opening URLs, reading pages, clicking, and filling forms — with AI agent prompts to build repeatable research, extraction, and form-filling flows.</p>
      </div>
      <div class="wf-card wf-help-card">
        <div class="wf-card-name">Step Types</div>
        <p class="wf-card-desc">Workflows can use these ${STEP_TYPES.length} step types. Add them in the editor, then drag-free reorder with the step controls.</p>
        <div class="wf-help-steps">${stepItems}</div>
      </div>
      <div class="wf-card wf-help-card">
        <div class="wf-card-name">Passing Data &amp; Variables</div>
        <p class="wf-card-desc">Reference values in step fields with double-brace tokens:</p>
        <ul class="wf-help-tokens">
          <li><code class="wf-var-token">{{prev}}</code><span>Output of the immediately preceding step.</span></li>
          <li><code class="wf-var-token">{{myVar}}</code><span>Either a custom input variable — you'll be prompted for its value before running — or a named output saved via <em>Save output as</em> in an earlier <strong>Read Page</strong> or <strong>AI Prompt</strong> step.</span></li>
          <li><code class="wf-var-token">{{steps.1}}</code>, <code class="wf-var-token">{{steps.2}}</code><span>Output from a specific step number.</span></li>
          <li><code class="wf-var-token">{{tab.url}}</code>, <code class="wf-var-token">{{tab.title}}</code><span>Current active tab's URL and title.</span></li>
        </ul>
        <p class="wf-card-desc">Page snapshots captured by <strong>Read Page</strong> are automatically sandboxed before being passed into AI prompts.</p>
      </div>
      <div class="wf-card wf-help-card">
        <div class="wf-card-name">Safety, Checkpoints &amp; Errors</div>
        <ul class="wf-help-list">
          <li><strong>Browser confirmations:</strong> enabled by default in Workflow Settings, so clicks, fills, and navigation ask for your approval before acting.</li>
          <li><strong>Sensitive field protection:</strong> passwords, one-time codes (OTPs), and payment inputs are blocked from automated filling.</li>
          <li><strong>Pause for Review checkpoints:</strong> pause before irreversible actions until you click Continue.</li>
          <li><strong>Error handling:</strong> choose <em>Stop workflow</em> or <em>Continue next step</em>, configurable per workflow in Workflow Settings or per step under <em>On error</em>.</li>
        </ul>
      </div>
      <div class="wf-card wf-help-card">
        <div class="wf-card-name">Example Workflow &amp; Quick Start</div>
        <div class="wf-dot-chain">
          <span class="wf-dot-node"><span class="wf-cat-dot wf-dot-browser"></span>Read Page</span>
          <span class="wf-dot-line" aria-hidden="true"></span>
          <span class="wf-dot-node"><span class="wf-cat-dot wf-dot-ai"></span>AI Prompt</span>
          <span class="wf-dot-line" aria-hidden="true"></span>
          <span class="wf-dot-node"><span class="wf-cat-dot wf-dot-control"></span>Pause for Review</span>
        </div>
        <p class="wf-card-desc">Step 1 reads the active tab and saves the snapshot as <code class="wf-var-token">{{pageContent}}</code>. Step 2 sends the prompt with <code class="wf-var-token">{{pageContent}}</code> (or <code class="wf-var-token">{{prev}}</code>) to the AI agent. Step 3 pauses so you can review the result before continuing.</p>
        <div class="wf-help-actions">
          <button type="button" class="btn btn-primary btn-sm" data-wf-action="new">+ New Workflow</button>
          <button type="button" class="btn btn-tonal btn-sm" data-wf-action="back-list">Browse Templates</button>
        </div>
      </div>
    </div>`;
  }

  function renderPanel() {
    if (!panelEl) return;
    if (currentView === "editor") {
      if (!editorDraft) createNewEditorDraft();
      panelEl.innerHTML = renderEditorView();
    } else if (currentView === "run-inputs") {
      panelEl.innerHTML = renderRunInputsView();
    } else if (currentView === "run") {
      panelEl.innerHTML = renderRunMonitorView();
    } else if (currentView === "help") {
      panelEl.innerHTML = renderHelpView();
    } else {
      currentView = "list";
      panelEl.innerHTML = renderListView();
    }
  }

  function renderBanner() {
    if (!bannerEl) return;
    const status = normalizeRunStatus(runState?.status);
    if (status === WORKFLOW_RUN_STATUS.IDLE || bannerDismissed) {
      bannerEl.hidden = true;
      bannerEl.innerHTML = "";
      return;
    }

    bannerEl.hidden = false;
    const completed = Number(runState.completedSteps) || 0;
    const total = Number(runState.totalEnabledSteps) || 0;
    const percent = computeProgress(runState);
    const workflowName =
      runState.workflowName ||
      lookupWorkflowName(runState.workflowId) ||
      "Workflow";

    let detail = "";
    if (status === WORKFLOW_RUN_STATUS.PAUSED) {
      detail = `Paused: ${runState.pauseInfo?.message || "Waiting for review"}`;
    } else if (status === WORKFLOW_RUN_STATUS.RUNNING) {
      const info = getCurrentStepInfo(runState);
      if (info) {
        detail = `Step ${info.number}/${total || info.number} · ${info.title}`;
      } else {
        detail = "Running...";
      }
    } else if (status === WORKFLOW_RUN_STATUS.COMPLETED) {
      detail = `Completed · ${completed}/${total} steps`;
    } else if (status === WORKFLOW_RUN_STATUS.FAILED) {
      detail = `Failed: ${runState.error || "Workflow failed."}`;
    } else if (status === WORKFLOW_RUN_STATUS.ABORTED) {
      detail = `Aborted: ${runState.error || "Workflow stopped."}`;
    }

    const buttons = [];
    if (status === WORKFLOW_RUN_STATUS.PAUSED) {
      buttons.push(
        `<button type="button" class="btn btn-primary btn-sm" data-wf-action="resume-run">Continue</button>`,
      );
    }
    buttons.push(
      `<button type="button" class="btn btn-tonal btn-sm" data-wf-action="view-run">Steps</button>`,
    );
    if (
      status === WORKFLOW_RUN_STATUS.RUNNING ||
      status === WORKFLOW_RUN_STATUS.PAUSED
    ) {
      buttons.push(
        `<button type="button" class="btn btn-ghost btn-sm wf-btn-danger" data-wf-action="abort-run">Stop</button>`,
      );
    } else {
      buttons.push(
        `<button type="button" class="btn btn-ghost btn-sm wf-banner-dismiss" data-wf-action="dismiss-banner" aria-label="Dismiss run banner" title="Dismiss">×</button>`,
      );
    }

    bannerEl.innerHTML = `<div class="wf-banner">
      <span class="wf-banner-dot is-${esc(status)}" aria-hidden="true"></span>
      <div class="wf-banner-main">
        <div class="wf-banner-text">
          <span class="wf-banner-name">${esc(workflowName)}</span>
          <span class="wf-banner-detail">${esc(detail)}</span>
        </div>
        <div class="wf-progress-track wf-banner-progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}">
          <div class="wf-progress-fill is-${esc(status)}" style="width:${percent}%"></div>
        </div>
      </div>
      <div class="wf-banner-actions">${buttons.join("")}</div>
    </div>`;
  }

  /* --------------------------- Editor operations ----------------------- */

  function createNewEditorDraft() {
    const draft = createWorkflow({
      name: "",
      description: "",
      steps: [createStep("agent_prompt")],
    });
    editorDraft = cloneWorkflow(draft) || {
      id: generateId("wf"),
      name: "",
      description: "",
      variables: [],
      steps: [sanitizeStep({ type: "agent_prompt" })].filter(Boolean),
      settings: {
        onStepError: "stop",
        attachTab: true,
        includeProfile: false,
        agentId: "",
        confirmBrowserSteps: true,
      },
      createdAt: Date.now(),
      updatedAt: Date.now(),
      lastRunAt: 0,
      runCount: 0,
    };
    if (!Array.isArray(editorDraft.steps)) editorDraft.steps = [];
    if (!Array.isArray(editorDraft.variables)) editorDraft.variables = [];
    return editorDraft;
  }

  function openNewWorkflow() {
    createNewEditorDraft();
    editorIsNew = true;
    editorErrors = [];
    editorStepErrors = {};
    expandedStepId =
      (editorDraft.steps || []).find((step) => step && step.id)?.id || "";
    addStepMenuOpen = false;
    confirmDeleteId = "";
    open("editor");
  }

  function openEditorForWorkflow(workflow) {
    if (!workflow) return;
    const sanitized = sanitizeWorkflow(workflow);
    if (!sanitized) return;
    editorDraft = cloneWorkflow(sanitized);
    editorIsNew = false;
    editorErrors = [];
    editorStepErrors = {};
    expandedStepId = "";
    addStepMenuOpen = false;
    confirmDeleteId = "";
    open("editor");
  }

  function findDraftStep(stepId) {
    if (!editorDraft || !Array.isArray(editorDraft.steps) || !stepId) return null;
    return editorDraft.steps.find((step) => step && step.id === stepId) || null;
  }

  function findDraftStepIndex(stepId) {
    if (!editorDraft || !Array.isArray(editorDraft.steps) || !stepId) return -1;
    return editorDraft.steps.findIndex((step) => step && step.id === stepId);
  }

  function findExplicitVariable(key) {
    if (!editorDraft) return null;
    if (!Array.isArray(editorDraft.variables)) editorDraft.variables = [];
    return (
      editorDraft.variables.find((variable) => variable && variable.key === key) ||
      null
    );
  }

  function ensureVariableDefinition(key) {
    if (!editorDraft) return null;
    const existing = findExplicitVariable(key);
    if (existing) return existing;
    const meta = extractTemplateVariables(editorDraft).find(
      (variable) => variable.key === key,
    ) || {
      key,
      label: key,
      defaultValue: "",
      required: false,
    };
    const definition = {
      key,
      label: meta.label || key,
      defaultValue: meta.defaultValue ?? "",
      required: meta.required === true,
    };
    editorDraft.variables.push(definition);
    return definition;
  }

  function updateVariableField(key, field, value) {
    if (!editorDraft || !key) return;
    const definition = ensureVariableDefinition(key);
    if (!definition) return;
    if (field === "label" || field === "defaultValue") {
      definition[field] = String(value ?? "");
    } else if (field === "required") {
      definition.required = Boolean(value);
    }
  }

  function renameVariableKey(oldKey, rawNewKey) {
    if (!editorDraft || !oldKey) return;
    const newKey = sanitizeVariableKey(rawNewKey);
    if (!newKey) {
      toast(
        "Variable key must start with a letter or underscore and contain only letters, numbers, or underscores.",
        true,
      );
      renderPanel();
      return;
    }
    if (newKey === oldKey) {
      renderPanel();
      return;
    }
    const existing = extractTemplateVariables(editorDraft);
    if (existing.some((variable) => variable.key === newKey)) {
      toast(`Variable "{{${newKey}}}" already exists.`, true);
      renderPanel();
      return;
    }

    const definition = ensureVariableDefinition(oldKey);
    if (definition) definition.key = newKey;

    const tokenPattern = new RegExp(
      `\\{\\{\\s*${escapeRegExp(oldKey)}\\s*\\}\\}`,
      "g",
    );
    for (const step of editorDraft.steps || []) {
      if (!step || !step.config || typeof step.config !== "object") continue;
      for (const [field, value] of Object.entries(step.config)) {
        if (typeof value !== "string") continue;
        if (field === "outputVar" && value === oldKey) {
          step.config[field] = newKey;
        } else if (value.includes("{{")) {
          step.config[field] = value.replace(tokenPattern, `{{${newKey}}}`);
        }
      }
    }
    renderPanel();
  }

  function syncVariables() {
    if (!editorDraft) return;
    const extracted = extractTemplateVariables(editorDraft);
    editorDraft.variables = extracted.map((variable) => ({
      key: variable.key,
      label: variable.label || variable.key,
      defaultValue: variable.defaultValue ?? "",
      required: variable.required === true,
    }));
    editorErrors = [];
    editorStepErrors = {};
    renderPanel();
    toast("Variables synced from workflow steps.");
  }

  function addVariable() {
    if (!editorDraft) return;
    if (!Array.isArray(editorDraft.variables)) editorDraft.variables = [];
    const used = new Set(
      extractTemplateVariables(editorDraft).map((variable) => variable.key),
    );
    let suffix = 1;
    let key = `variable${suffix}`;
    while (used.has(key)) {
      suffix += 1;
      key = `variable${suffix}`;
    }
    editorDraft.variables.push({
      key,
      label: "",
      defaultValue: "",
      required: false,
    });
    renderPanel();
  }

  function removeVariableDefinition(key) {
    if (!editorDraft) return;
    if (!Array.isArray(editorDraft.variables)) editorDraft.variables = [];
    editorDraft.variables = editorDraft.variables.filter(
      (variable) => variable && variable.key !== key,
    );
    renderPanel();
  }

  function saveEditor() {
    if (!editorDraft) return null;
    const validation = validateWorkflow(editorDraft);
    editorErrors = Array.isArray(validation.errors) ? validation.errors : [];
    editorStepErrors =
      validation.stepErrors && typeof validation.stepErrors === "object"
        ? validation.stepErrors
        : {};

    if (!validation.valid) {
      const firstErrorStep = Array.isArray(editorDraft.steps)
        ? editorDraft.steps.find((step) => {
            if (!step || !step.id) return false;
            const errors = editorStepErrors[step.id];
            return Array.isArray(errors) && errors.length > 0;
          })
        : null;
      if (firstErrorStep) expandedStepId = firstErrorStep.id;
      addStepMenuOpen = false;
      renderPanel();
      toast(editorErrors[0] || "Fix the highlighted workflow errors before saving.", true);
      return null;
    }

    if (editorIsNew && workflows.length >= MAX_WORKFLOWS) {
      toast(`You can save up to ${MAX_WORKFLOWS} workflows. Delete one first.`, true);
      return null;
    }

    const timestamp = Date.now();
    const saved = sanitizeWorkflow({
      ...editorDraft,
      updatedAt: timestamp,
    });
    if (!saved) {
      toast("Workflow could not be saved.", true);
      return null;
    }

    if (editorIsNew) {
      workflows.push(saved);
      editorIsNew = false;
    } else {
      const index = workflows.findIndex((workflow) => workflow.id === saved.id);
      if (index >= 0) {
        workflows[index] = saved;
      } else {
        workflows.push(saved);
        editorIsNew = false;
      }
    }

    editorDraft = cloneWorkflow(saved);
    editorErrors = [];
    editorStepErrors = {};
    persistWorkflows();
    renderPanel();
    toast("Workflow saved.");
    return saved;
  }

  function duplicateWorkflow(workflowId) {
    const source = getWorkflowById(workflowId);
    if (!source) return;
    if (workflows.length >= MAX_WORKFLOWS) {
      toast(`You can save up to ${MAX_WORKFLOWS} workflows. Delete one first.`, true);
      return;
    }
    const now = Date.now();
    const baseName = (source.name || "Untitled workflow").trim() || "Untitled workflow";
    const clone = sanitizeWorkflow({
      ...cloneWorkflow(source),
      id: generateId("wf"),
      name: `${baseName} (copy)`.slice(0, 120),
      createdAt: now,
      updatedAt: now,
      lastRunAt: 0,
      runCount: 0,
      steps: (Array.isArray(source.steps) ? source.steps : []).map((step) => ({
        ...cloneWorkflow(step),
        id: generateId("step"),
      })),
    });
    if (!clone) return;
    workflows.push(clone);
    persistWorkflows();
    renderPanel();
    toast("Workflow duplicated.");
  }

  function deleteWorkflow(workflowId) {
    const index = workflows.findIndex((workflow) => workflow.id === workflowId);
    if (index < 0) return;
    workflows.splice(index, 1);
    confirmDeleteId = "";
    persistWorkflows();
    renderPanel();
    toast("Workflow deleted.");
  }

  function useTemplate(templateId) {
    if (workflows.length >= MAX_WORKFLOWS) {
      toast(`You can save up to ${MAX_WORKFLOWS} workflows. Delete one first.`, true);
      return;
    }
    const clone = cloneStarterWorkflow(templateId);
    if (!clone) {
      toast("Starter template not found.", true);
      return;
    }
    workflows.push(clone);
    persistWorkflows();
    editorDraft = cloneWorkflow(clone);
    editorIsNew = false;
    editorErrors = [];
    editorStepErrors = {};
    expandedStepId = "";
    addStepMenuOpen = false;
    confirmDeleteId = "";
    open("editor");
    toast(`Added "${clone.name}" from template.`);
  }

  /* ----------------------------- Run control --------------------------- */

  function requestRun(workflow) {
    if (!workflow) return null;
    if (runner.isRunning()) {
      toast("A workflow is already running. Stop it before starting another.", true);
      return null;
    }
    if (safeIsChatBusy()) {
      toast(BUSY_TOAST_MESSAGE, true);
      return null;
    }

    const variables = extractTemplateVariables(workflow);
    if (variables.length > 0) {
      runInputsWorkflow = cloneWorkflow(workflow);
      runVariables = variables;
      runInputValues = {};
      for (const variable of variables) {
        runInputValues[variable.key] = variable.defaultValue ?? "";
      }
      runInputErrors = [];
      confirmDeleteId = "";
      open("run-inputs");
      return null;
    }

    return executeWorkflowRun(workflow, {});
  }

  async function executeWorkflowRun(workflow, values = {}) {
    if (!workflow) return null;
    if (runner.isRunning()) {
      toast("A workflow is already running. Stop it before starting another.", true);
      return null;
    }
    if (safeIsChatBusy()) {
      toast(BUSY_TOAST_MESSAGE, true);
      return null;
    }

    bannerDismissed = false;
    runInputsWorkflow = null;
    runVariables = [];
    runInputValues = {};
    runInputErrors = [];
    confirmDeleteId = "";
    currentView = "run";

    try {
      // runner.start() emits the initial running snapshot synchronously, which
      // updates state, the banner, the run dot, and (if open) the panel.
      const resultPromise = runner.start(workflow, { variables: values });
      const finalState = await resultPromise;
      runState = finalState;
      updateRunDot();
      renderBanner();
      if (panelOpen && currentView === "run") renderPanel();
      return finalState;
    } catch (error) {
      toast(error?.message || "Failed to start workflow.", true);
      renderBanner();
      updateRunDot();
      if (panelOpen && currentView === "run") renderPanel();
      return null;
    }
  }

  function handleStartRun() {
    if (!runInputsWorkflow) return;
    // Prefer live DOM values (covers autofill / direct value assignment).
    if (panelEl && typeof panelEl.querySelectorAll === "function") {
      const inputs = panelEl.querySelectorAll("[data-run-var]");
      for (const input of inputs) {
        const key = input?.dataset?.runVar;
        if (key) runInputValues[key] = input.value;
      }
    }
    const errors = [];
    const values = {};
    for (const variable of runVariables) {
      const value = String(
        Object.prototype.hasOwnProperty.call(runInputValues, variable.key)
          ? runInputValues[variable.key]
          : variable.defaultValue ?? "",
      );
      if (variable.required && value.trim() === "") {
        errors.push(`${variable.label || variable.key} is required.`);
      }
      values[variable.key] = value;
    }
    if (errors.length > 0) {
      runInputErrors = errors;
      renderPanel();
      return;
    }
    runInputErrors = [];
    void executeWorkflowRun(runInputsWorkflow, values);
  }

  function abortRun(reason) {
    runner.abort(reason);
  }

  function resumeRun() {
    return runner.resume();
  }

  /* ------------------------------ Import/export ------------------------ */

  function triggerImportPicker() {
    if (!panelEl || typeof panelEl.querySelector !== "function") return;
    const input = panelEl.querySelector(".wf-import-input");
    if (!input) return;
    try {
      input.value = "";
    } catch {
      // Some DOM implementations have a read-only value for file inputs.
    }
    if (typeof input.click === "function") input.click();
  }

  function readFileText(file) {
    if (file && typeof file.text === "function") {
      return file.text();
    }
    return new Promise((resolve, reject) => {
      if (typeof FileReader === "undefined") {
        reject(new Error("File reading is not available."));
        return;
      }
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result ?? ""));
      reader.onerror = () => reject(reader.error || new Error("Could not read file."));
      reader.readAsText(file);
    });
  }

  async function handleImportFile(input) {
    const file = input && input.files ? input.files[0] : null;
    try {
      if (input) input.value = "";
    } catch {
      // Ignore read-only file input value implementations.
    }
    if (!file) return;
    if (workflows.length >= MAX_WORKFLOWS) {
      toast(`You can save up to ${MAX_WORKFLOWS} workflows. Delete one first.`, true);
      return;
    }

    try {
      const text = await readFileText(file);
      const existingIds = workflows.map((workflow) => workflow.id);
      const imported = parseImportedWorkflows(text, existingIds);
      let added = 0;
      for (const workflow of imported) {
        if (workflows.length >= MAX_WORKFLOWS) break;
        workflows.push(workflow);
        added += 1;
      }
      if (added === 0) {
        toast("No workflows imported.", true);
        return;
      }
      persistWorkflows();
      renderPanel();
      toast(`Imported ${added} workflow${added === 1 ? "" : "s"}.`);
    } catch (error) {
      toast(error?.message || "Could not import workflows.", true);
    }
  }

  function exportWorkflows() {
    if (workflows.length === 0) {
      toast("No workflows to export.", true);
      return;
    }
    const json = serializeWorkflowsForExport(workflows);
    try {
      if (
        typeof Blob === "undefined" ||
        typeof URL === "undefined" ||
        typeof URL.createObjectURL !== "function" ||
        typeof document === "undefined"
      ) {
        toast("Workflow export is not supported in this environment.", true);
        return;
      }
      const blob = new Blob([json], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "browse-plus-workflows.json";
      if (document.body && typeof document.body.appendChild === "function") {
        document.body.appendChild(anchor);
      }
      anchor.click();
      if (typeof anchor.remove === "function") {
        anchor.remove();
      } else if (document.body && typeof document.body.removeChild === "function") {
        document.body.removeChild(anchor);
      }
      setTimeout(() => {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // Best-effort cleanup.
        }
      }, 0);
      toast("Workflows exported.");
    } catch (error) {
      toast(error?.message || "Could not export workflows.", true);
    }
  }

  /* ----------------------------- View control -------------------------- */

  function openHelp() {
    if (currentView !== "help") {
      helpReturnView = currentView || "list";
    }
    currentView = "help";
    panelOpen = true;
    syncPanelVisibility();
    renderPanel();
    if (panelEl && typeof panelEl.querySelector === "function") {
      const body = panelEl.querySelector(".wf-body");
      if (body) body.scrollTop = 0;
    }
  }

  function open(viewName) {
    if (typeof viewName === "string" && PANEL_VIEWS.includes(viewName)) {
      if (viewName === "list") {
        editorDraft = null;
        editorIsNew = false;
        editorErrors = [];
        editorStepErrors = {};
        expandedStepId = "";
        addStepMenuOpen = false;
        confirmDeleteId = "";
        runInputsWorkflow = null;
        runVariables = [];
        runInputValues = {};
        runInputErrors = [];
      }
      if (viewName === "editor" && !editorDraft) {
        createNewEditorDraft();
        editorIsNew = true;
        expandedStepId =
          (editorDraft.steps || []).find((step) => step && step.id)?.id || "";
        addStepMenuOpen = false;
      }
      currentView = viewName;
    } else if (!PANEL_VIEWS.includes(currentView)) {
      currentView = "list";
    }

    panelOpen = true;
    syncPanelVisibility();
    renderPanel();
  }

  function close() {
    panelOpen = false;
    confirmDeleteId = "";
    syncPanelVisibility();
  }

  function toggle() {
    if (panelOpen) close();
    else open();
  }

  function isOpen() {
    return panelOpen;
  }

  function isRunning() {
    return runner.isRunning();
  }

  function getWorkflows() {
    return workflows.slice();
  }

  function reloadWorkflows(rawList) {
    workflows = sanitizeWorkflowList(rawList);
    if (currentView === "list") {
      renderPanel();
    }
  }

  async function init() {
    try {
      const loaded =
        typeof opts.loadWorkflows === "function"
          ? await opts.loadWorkflows()
          : [];
      workflows = sanitizeWorkflowList(loaded);
    } catch (error) {
      workflows = [];
      toast(error?.message || "Could not load workflows.", true);
    }
    syncPanelVisibility();
    renderPanel();
    renderBanner();
    updateRunDot();
    return getWorkflows();
  }

  function startWorkflowById(workflowId) {
    const workflow = getWorkflowById(workflowId);
    if (!workflow) {
      toast("Workflow not found.", true);
      return null;
    }
    return requestRun(workflow);
  }

  /* ----------------------------- Events -------------------------------- */

  function handlePanelClick(event) {
    const target = event.target;
    if (!target || typeof target.closest !== "function") return;
    const actionEl = target.closest("[data-wf-action]");
    const action = actionEl?.dataset?.wfAction || "";
    const wfId =
      actionEl?.dataset?.wfId ||
      actionEl?.closest?.("[data-wf-id]")?.dataset?.wfId ||
      "";
    const templateId =
      actionEl?.dataset?.templateId ||
      actionEl?.closest?.("[data-template-id]")?.dataset?.templateId ||
      "";
    const stepId =
      actionEl?.dataset?.stepId ||
      actionEl?.closest?.("[data-step-id]")?.dataset?.stepId ||
      "";
    const varKey =
      actionEl?.dataset?.varKey ||
      actionEl?.closest?.("[data-var-key]")?.dataset?.varKey ||
      "";

    if (confirmDeleteId && action !== "del-wf") {
      confirmDeleteId = "";
      if (currentView === "list") renderPanel();
    }

    switch (action) {
      case "close":
        close();
        return;
      case "import":
        triggerImportPicker();
        return;
      case "export":
        exportWorkflows();
        return;
      case "new":
        openNewWorkflow();
        return;
      case "open-help":
        openHelp();
        return;
      case "help-back": {
        let target = helpReturnView || "list";
        if (target === "editor" && !editorDraft) target = "list";
        if (target === "run-inputs" && !runInputsWorkflow) target = "list";
        if (!PANEL_VIEWS.includes(target) || target === "help") target = "list";
        open(target);
        return;
      }
      case "view-run":
        open("run");
        return;
      case "run-wf":
      case "run-again": {
        const id = wfId || runState?.workflowId || "";
        void startWorkflowById(id);
        return;
      }
      case "edit-wf": {
        const id = wfId || runState?.workflowId || "";
        const workflow = getWorkflowById(id);
        if (!workflow) {
          toast("Workflow not found.", true);
          return;
        }
        openEditorForWorkflow(workflow);
        return;
      }
      case "dup-wf":
        duplicateWorkflow(wfId);
        return;
      case "del-wf":
        if (confirmDeleteId !== wfId) {
          confirmDeleteId = wfId;
          renderPanel();
          return;
        }
        deleteWorkflow(wfId);
        return;
      case "use-template":
        useTemplate(templateId);
        return;
      case "back-list":
        if (currentView === "editor") {
          editorDraft = null;
          editorIsNew = false;
          editorErrors = [];
          editorStepErrors = {};
          expandedStepId = "";
          addStepMenuOpen = false;
        } else if (currentView === "run-inputs") {
          runInputsWorkflow = null;
          runVariables = [];
          runInputValues = {};
          runInputErrors = [];
        }
        confirmDeleteId = "";
        open("list");
        return;
      case "toggle-step":
        if (stepId) {
          expandedStepId = expandedStepId === stepId ? "" : stepId;
          addStepMenuOpen = false;
          renderPanel();
        }
        return;
      case "toggle-add-step":
        addStepMenuOpen = !addStepMenuOpen;
        renderPanel();
        return;
      case "step-up":
      case "step-down":
      case "step-dup":
      case "step-del":
        handleStepAction(action, stepId);
        return;
      case "add-step":
        handleAddStep(actionEl?.dataset?.stepType || "");
        return;
      case "sync-vars":
        syncVariables();
        return;
      case "add-var":
        addVariable();
        return;
      case "del-var":
        removeVariableDefinition(varKey);
        return;
      case "save-wf":
        saveEditor();
        return;
      case "save-run-wf": {
        const saved = saveEditor();
        if (saved) requestRun(saved);
        return;
      }
      case "start-run":
        handleStartRun();
        return;
      case "resume-run":
        resumeRun();
        return;
      case "abort-run":
        abortRun();
        return;
      default:
        return;
    }
  }

  function handleStepAction(action, stepId) {
    if (!editorDraft || !Array.isArray(editorDraft.steps)) return;
    const index = findDraftStepIndex(stepId);
    if (index < 0) return;
    const steps = editorDraft.steps;

    if (action === "step-up") {
      if (index === 0) return;
      editorDraft.steps = reorderSteps(steps, index, index - 1);
    } else if (action === "step-down") {
      if (index >= steps.length - 1) return;
      editorDraft.steps = reorderSteps(steps, index, index + 1);
    } else if (action === "step-dup") {
      if (steps.length >= MAX_STEPS_PER_WORKFLOW) {
        toast(`A workflow can have at most ${MAX_STEPS_PER_WORKFLOW} steps.`, true);
        return;
      }
      const oldIds = new Set(steps.map((step) => step?.id).filter(Boolean));
      const next = duplicateStep(steps, index);
      if (next.length === steps.length) return;
      editorDraft.steps = next;
      const duplicated = next.find((step) => step && !oldIds.has(step.id));
      if (duplicated) expandedStepId = duplicated.id;
      addStepMenuOpen = false;
    } else if (action === "step-del") {
      editorDraft.steps = steps.filter((_step, stepIndex) => stepIndex !== index);
      if (
        expandedStepId &&
        !editorDraft.steps.some((step) => step && step.id === expandedStepId)
      ) {
        expandedStepId = "";
      }
    }

    editorErrors = [];
    editorStepErrors = {};
    renderPanel();
  }

  function handleAddStep(stepType) {
    if (!editorDraft) return;
    if (!Array.isArray(editorDraft.steps)) editorDraft.steps = [];
    if (editorDraft.steps.length >= MAX_STEPS_PER_WORKFLOW) {
      toast(`A workflow can have at most ${MAX_STEPS_PER_WORKFLOW} steps.`, true);
      return;
    }
    if (!STEP_TYPE_MAP[stepType]) return;
    const step = createStep(stepType);
    if (!step) return;
    editorDraft.steps.push(step);
    expandedStepId = step.id;
    addStepMenuOpen = false;
    editorErrors = [];
    editorStepErrors = {};
    renderPanel();
  }

  function handlePanelFieldChange(event) {
    const target = event.target;
    if (!target || typeof target.matches !== "function") return;

    if (target.matches(".wf-import-input")) {
      void handleImportFile(target);
      return;
    }

    if (target.matches("[data-run-var]")) {
      const key = target.dataset.runVar;
      if (key) {
        runInputValues[key] = target.value;
      }
      return;
    }

    if (!editorDraft) return;

    if (target.matches("[data-wf-field]")) {
      const field = target.dataset.wfField;
      if (field === "name" || field === "description") {
        editorDraft[field] = target.value;
      }
      return;
    }

    if (target.matches("[data-wf-setting]")) {
      const key = target.dataset.wfSetting;
      if (!key) return;
      if (!editorDraft.settings || typeof editorDraft.settings !== "object") {
        editorDraft.settings = {};
      }
      editorDraft.settings[key] =
        target.type === "checkbox" ? Boolean(target.checked) : target.value;
      return;
    }

    if (target.matches("[data-step-prop]")) {
      const prop = target.dataset.stepProp;
      const stepId =
        target.dataset.stepId ||
        target.closest?.(".wf-node")?.dataset?.stepId ||
        "";
      const step = findDraftStep(stepId);
      if (!step) return;

      if (prop === "enabled") {
        step.enabled = Boolean(target.checked);
        const card = target.closest?.(".wf-node");
        if (card && card.classList) {
          card.classList.toggle("is-disabled", !step.enabled);
        }
      } else if (prop === "title" || prop === "onError") {
        step[prop] = target.value;
      }
      return;
    }

    if (target.matches("[data-step-cfg]")) {
      const field = target.dataset.stepCfg;
      const stepId =
        target.dataset.stepId ||
        target.closest?.(".wf-node")?.dataset?.stepId ||
        "";
      const step = findDraftStep(stepId);
      if (!step || !field) return;
      if (!step.config || typeof step.config !== "object") step.config = {};
      if (target.type === "checkbox") {
        step.config[field] = Boolean(target.checked);
      } else if (
        target.type === "number" ||
        field === "index" ||
        field === "durationMs"
      ) {
        const value = Number(target.value);
        step.config[field] = Number.isFinite(value) ? value : 0;
      } else {
        step.config[field] = target.value;
      }
      return;
    }

    if (target.matches("[data-var-field]")) {
      const field = target.dataset.varField;
      const key = target.dataset.varKey;
      if (!field || !key) return;
      if (field === "key") {
        if (event.type !== "change") return;
        renameVariableKey(key, target.value);
        return;
      }
      const value =
        target.type === "checkbox" ? Boolean(target.checked) : target.value;
      updateVariableField(key, field, value);
    }
  }

  function handlePanelSubmit(event) {
    const form = event.target;
    if (
      form &&
      typeof form.matches === "function" &&
      form.matches('[data-wf-form="run-inputs"]')
    ) {
      event.preventDefault();
      handleStartRun();
    }
  }

  function handleBannerClick(event) {
    const target = event.target;
    if (!target || typeof target.closest !== "function") return;
    const actionEl = target.closest("[data-wf-action]");
    const action = actionEl?.dataset?.wfAction || "";
    switch (action) {
      case "resume-run":
        resumeRun();
        return;
      case "abort-run":
        abortRun();
        return;
      case "view-run":
        open("run");
        return;
      case "dismiss-banner":
        bannerDismissed = true;
        renderBanner();
        return;
      default:
        return;
    }
  }

  function bindEvents() {
    if (panelEl && typeof panelEl.addEventListener === "function") {
      panelEl.addEventListener("click", handlePanelClick);
      panelEl.addEventListener("input", handlePanelFieldChange);
      panelEl.addEventListener("change", handlePanelFieldChange);
      panelEl.addEventListener("submit", handlePanelSubmit);
    }
    if (bannerEl && typeof bannerEl.addEventListener === "function") {
      bannerEl.addEventListener("click", handleBannerClick);
    }
    if (toggleBtnEl && typeof toggleBtnEl.addEventListener === "function") {
      toggleBtnEl.addEventListener("click", () => {
        toggle();
      });
    }
  }

  bindEvents();

  return {
    init,
    open,
    close,
    toggle,
    isOpen,
    isRunning,
    abortRun,
    resumeRun,
    getWorkflows,
    reloadWorkflows,
    openNewWorkflow,
    openHelp,
    startWorkflowById,
  };
}
