/**
 * Workflow runner: pure ES module with zero DOM or Chrome runtime dependencies.
 * Works in both the Chrome extension and Node.js `node:test`.
 *
 * Dependencies are injected via createWorkflowRunner(deps) so the runner can be
 * exercised deterministically without touching browser APIs.
 */

import {
  MAX_STEP_OUTPUT_CHARS,
  MAX_WAIT_MS,
  MIN_WAIT_MS,
  getStepDisplayTitle,
  interpolateTemplate,
  validateResolvedUrl,
  validateWorkflow,
} from "./workflows.js";

export const WORKFLOW_RUN_STATUS = Object.freeze({
  IDLE: "idle",
  RUNNING: "running",
  PAUSED: "paused",
  COMPLETED: "completed",
  FAILED: "failed",
  ABORTED: "aborted",
});

export const STEP_RUN_STATUS = Object.freeze({
  PENDING: "pending",
  RUNNING: "running",
  PAUSED: "paused",
  DONE: "done",
  SKIPPED: "skipped",
  ERROR: "error",
  ABORTED: "aborted",
});

const DEFAULT_ABORT_MESSAGE = "Workflow stopped by user.";
const BROWSER_PROMPT_STEP_TYPES = new Set([
  "agent_prompt",
  "navigate",
  "read_page",
  "click",
  "fill",
  "scroll",
]);

export function createAbortError(message = DEFAULT_ABORT_MESSAGE) {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

export function abortableSleep(ms, signal) {
  let value = Number(ms);
  if (!Number.isFinite(value)) value = MIN_WAIT_MS;
  const delay = Math.min(MAX_WAIT_MS, Math.max(MIN_WAIT_MS, value));

  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal && typeof signal.removeEventListener === "function") {
        signal.removeEventListener("abort", onAbort);
      }
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(createAbortError());
    };

    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    }, delay);

    if (signal && typeof signal.addEventListener === "function") {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

function createInitialState() {
  return {
    runId: "",
    workflowId: "",
    workflowName: "",
    status: WORKFLOW_RUN_STATUS.IDLE,
    currentStepIndex: -1,
    totalEnabledSteps: 0,
    completedSteps: 0,
    startedAt: 0,
    finishedAt: 0,
    error: "",
    pauseInfo: null,
    steps: [],
    outputs: {},
  };
}

function cloneSnapshot(state) {
  return {
    runId: state.runId,
    workflowId: state.workflowId,
    workflowName: state.workflowName,
    status: state.status,
    currentStepIndex: state.currentStepIndex,
    totalEnabledSteps: state.totalEnabledSteps,
    completedSteps: state.completedSteps,
    startedAt: state.startedAt,
    finishedAt: state.finishedAt,
    error: state.error,
    pauseInfo: state.pauseInfo ? { ...state.pauseInfo } : null,
    steps: state.steps.map((step) => ({ ...step })),
    outputs: { ...state.outputs },
  };
}

function createRunId(timestamp) {
  const random = Math.random().toString(36).slice(2, 10) || "0";
  return `wf-${Number(timestamp) || 0}-${random}`;
}

function extractAbortMessage(reason) {
  if (typeof reason === "string" && reason.trim()) return reason;
  if (reason instanceof Error && reason.message) return reason.message;
  return DEFAULT_ABORT_MESSAGE;
}

function resolveVariables(variableDefs, overrides) {
  const defaults = {};

  if (Array.isArray(variableDefs)) {
    for (const def of variableDefs) {
      if (!def) continue;
      const name = def.name || def.key || def.id;
      if (!name) continue;
      const fallback = def.defaultValue ?? def.default ?? "";
      defaults[name] = fallback;
    }
  } else if (variableDefs && typeof variableDefs === "object") {
    for (const [name, def] of Object.entries(variableDefs)) {
      if (def && typeof def === "object") {
        defaults[name] = def.defaultValue ?? def.default ?? "";
      } else {
        defaults[name] = def ?? "";
      }
    }
  }

  const merged = { ...defaults };
  if (overrides && typeof overrides === "object") {
    for (const [name, value] of Object.entries(overrides)) {
      merged[name] = value;
    }
  }

  const resolved = {};
  for (const [name, value] of Object.entries(merged)) {
    resolved[name] = value === null || value === undefined ? "" : String(value);
  }
  return resolved;
}

function resolveStepTitle(step, index) {
  try {
    const title = getStepDisplayTitle(step, index);
    if (typeof title === "string" && title.trim()) return title;
  } catch {
    // Fall through to a defensive title.
  }
  return String(step?.title || step?.name || step?.type || `Step ${index + 1}`);
}

export function createWorkflowRunner(deps = {}) {
  const {
    runAgentStep,
    runBrowserTool,
    getActiveTab,
    confirmBrowserStep,
    onUpdate,
    sleep,
    now = Date.now,
  } = deps;

  const sleepFn = typeof sleep === "function" ? sleep : abortableSleep;
  const nowFn = typeof now === "function" ? now : Date.now;

  let runState = createInitialState();
  let activeController = null;
  let abortReason = "";
  let pendingPause = null;

  // Execution context (reset on each start()).
  let resolvedVars = {};
  let outputs = {};
  let stepsMap = {};
  let prev = "";
  let untrustedKeys = new Set();
  let currentTab = null;

  function emit() {
    if (typeof onUpdate !== "function") return;
    try {
      onUpdate(cloneSnapshot(runState));
    } catch {
      // Callback errors must not corrupt workflow execution.
    }
  }

  function isRunning() {
    return (
      runState.status === WORKFLOW_RUN_STATUS.RUNNING ||
      runState.status === WORKFLOW_RUN_STATUS.PAUSED
    );
  }

  function getState() {
    return cloneSnapshot(runState);
  }

  function checkAborted(signal) {
    if (signal?.aborted) {
      throw createAbortError(abortReason || extractAbortMessage(signal.reason));
    }
  }

  function awaitWithAbort(promise, signal) {
    if (!signal) return Promise.resolve(promise);
    if (signal.aborted) {
      Promise.resolve(promise).catch(() => {});
      return Promise.reject(
        createAbortError(abortReason || extractAbortMessage(signal.reason)),
      );
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        if (typeof signal.removeEventListener === "function") {
          signal.removeEventListener("abort", onAbort);
        }
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        Promise.resolve(promise).catch(() => {});
        reject(
          createAbortError(abortReason || extractAbortMessage(signal.reason)),
        );
      };
      if (typeof signal.addEventListener === "function") {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      Promise.resolve(promise).then(
        (value) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(value);
        },
        (error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        },
      );
    });
  }

  function triggerAbort(message) {
    const reason = message || DEFAULT_ABORT_MESSAGE;
    abortReason = reason;
    if (activeController && !activeController.signal.aborted) {
      activeController.abort(createAbortError(reason));
    }
    if (pendingPause) {
      const gate = pendingPause;
      pendingPause = null;
      gate.reject(createAbortError(reason));
    }
  }

  function resume() {
    if (
      runState.status !== WORKFLOW_RUN_STATUS.PAUSED ||
      !pendingPause
    ) {
      return false;
    }
    const gate = pendingPause;
    pendingPause = null;
    gate.resolve();
    return true;
  }

  function abort(reason = DEFAULT_ABORT_MESSAGE) {
    if (!isRunning()) return;
    triggerAbort(reason);
  }

  function buildInterpolationContext() {
    return {
      prev,
      tab: currentTab || { url: "", title: "" },
      variables: resolvedVars,
      outputs,
      steps: stepsMap,
    };
  }

  function clampOutput(text) {
    const value = typeof text === "string" ? text : text == null ? "" : String(text);
    if (typeof MAX_STEP_OUTPUT_CHARS !== "number" || MAX_STEP_OUTPUT_CHARS < 0) {
      return value;
    }
    if (value.length <= MAX_STEP_OUTPUT_CHARS) return value;
    return value.slice(0, MAX_STEP_OUTPUT_CHARS);
  }

  async function refreshActiveTab() {
    if (typeof getActiveTab !== "function") return;
    try {
      const tab = await getActiveTab();
      if (tab && typeof tab === "object") {
        currentTab = {
          tabId: tab.tabId ?? currentTab?.tabId,
          url: tab.url ?? currentTab?.url ?? "",
          title: tab.title ?? currentTab?.title ?? "",
        };
      }
    } catch {
      // Active tab lookup is best-effort.
    }
  }

  async function maybeConfirm(tool, args, step, workflow) {
    if (workflow?.settings?.confirmBrowserSteps === false) {
      return { allowed: true, confirmation: null };
    }
    if (typeof confirmBrowserStep !== "function") {
      return { allowed: false, reason: "Action blocked: user confirmation is required." };
    }
    const decision = await confirmBrowserStep({
      tool,
      args,
      tabId: currentTab?.tabId,
      step,
      workflow,
    });
    if (!decision) return { allowed: false, reason: "" };
    return decision;
  }

  async function executeStep(step, stepState, index, workflow, controller) {
    const config = step?.config || {};
    const signal = controller.signal;

    if (BROWSER_PROMPT_STEP_TYPES.has(step?.type)) {
      await refreshActiveTab();
      checkAborted(signal);
    }

    switch (step?.type) {
      case "agent_prompt": {
        const ctx = buildInterpolationContext();
        const prompt = interpolateTemplate(config.prompt || "", ctx, {
          wrapUntrustedForPrompt: true,
          untrustedKeys,
        });
        checkAborted(signal);

        const attachTab =
          config.attachTab === "always"
            ? true
            : config.attachTab === "never"
              ? false
              : Boolean(workflow?.settings?.attachTab ?? true);
        const includeProfile = Boolean(
          config.includeProfile || workflow?.settings?.includeProfile,
        );

        if (typeof runAgentStep !== "function") {
          throw new Error("runAgentStep dependency is required.");
        }

        const result = await awaitWithAbort(
          runAgentStep({
            prompt,
            step,
            stepIndex: index,
            totalSteps: Array.isArray(workflow?.steps)
              ? workflow.steps.length
              : 0,
            workflow,
            attachTab,
            includeProfile,
            agentId: workflow?.settings?.agentId || "",
            signal,
          }),
          signal,
        );
        checkAborted(signal);
        return typeof result === "string" ? result : result?.text ?? "";
      }

      case "navigate": {
        const ctx = buildInterpolationContext();
        const resolvedUrl = interpolateTemplate(config.url || "", ctx);
        checkAborted(signal);

        const check = validateResolvedUrl(resolvedUrl);
        if (!check?.ok) {
          throw new Error(check?.error || "Invalid URL.");
        }

        const args = {
          url: check.url,
          newTab: Boolean(config.newTab),
        };
        const decision = await awaitWithAbort(
          maybeConfirm("navigate_tab", args, step, workflow),
          signal,
        );
        checkAborted(signal);
        if (!decision?.allowed) {
          throw new Error(decision?.reason || "Navigation denied by user.");
        }

        if (typeof runBrowserTool !== "function") {
          throw new Error("runBrowserTool dependency is required.");
        }
        const res = await awaitWithAbort(
          runBrowserTool({
            tool: "navigate_tab",
            args,
            tabId: decision?.confirmation?.tabId ?? currentTab?.tabId,
            confirmation: decision?.confirmation ?? null,
            signal,
          }),
          signal,
        );
        checkAborted(signal);
        if (!res?.ok) {
          throw new Error(res?.error || "Failed to navigate tab.");
        }

        currentTab = {
          tabId: res.tabId ?? currentTab?.tabId,
          url: res.url || check.url,
          title: res.title || "",
        };
        return `Navigated to ${currentTab.url}`;
      }

      case "read_page": {
        const args = {};
        const decision = await awaitWithAbort(
          maybeConfirm("get_active_page", args, step, workflow),
          signal,
        );
        checkAborted(signal);
        if (!decision?.allowed) {
          throw new Error(decision?.reason || "Page read denied by user.");
        }

        if (typeof runBrowserTool !== "function") {
          throw new Error("runBrowserTool dependency is required.");
        }
        const res = await awaitWithAbort(
          runBrowserTool({
            tool: "get_active_page",
            args,
            tabId: decision?.confirmation?.tabId ?? currentTab?.tabId,
            confirmation: decision?.confirmation ?? null,
            signal,
          }),
          signal,
        );
        checkAborted(signal);
        if (!res?.ok) {
          throw new Error(res?.error || "Failed to read active page.");
        }

        if (
          res.tabId !== undefined ||
          res.url !== undefined ||
          res.title !== undefined
        ) {
          currentTab = {
            tabId: res.tabId ?? currentTab?.tabId,
            url: res.url ?? currentTab?.url ?? "",
            title: res.title ?? currentTab?.title ?? "",
          };
        }
        return String(res.content || "");
      }

      case "click": {
        const ctx = buildInterpolationContext();
        const args = {
          selector: interpolateTemplate(config.selector || "", ctx),
          text: interpolateTemplate(config.text || "", ctx),
          index: config.index || 0,
        };
        checkAborted(signal);

        const decision = await awaitWithAbort(
          maybeConfirm("click_element", args, step, workflow),
          signal,
        );
        checkAborted(signal);
        if (!decision?.allowed) {
          throw new Error(decision?.reason || "Click action denied by user.");
        }

        if (typeof runBrowserTool !== "function") {
          throw new Error("runBrowserTool dependency is required.");
        }
        const res = await awaitWithAbort(
          runBrowserTool({
            tool: "click_element",
            args,
            tabId: decision?.confirmation?.tabId ?? currentTab?.tabId,
            confirmation: decision?.confirmation ?? null,
            signal,
          }),
          signal,
        );
        checkAborted(signal);
        if (!res?.ok) {
          throw new Error(res?.error || "Failed to click element.");
        }

        return res.clicked ? `Clicked ${res.clicked}` : "Clicked element";
      }

      case "fill": {
        const ctx = buildInterpolationContext();
        const args = {
          selector: interpolateTemplate(config.selector || "", ctx),
          label: interpolateTemplate(config.label || "", ctx),
          index: config.index || 0,
          value: interpolateTemplate(config.value || "", ctx),
        };
        checkAborted(signal);

        const decision = await awaitWithAbort(
          maybeConfirm("fill_field", args, step, workflow),
          signal,
        );
        checkAborted(signal);
        if (!decision?.allowed) {
          throw new Error(decision?.reason || "Fill action denied by user.");
        }

        if (typeof runBrowserTool !== "function") {
          throw new Error("runBrowserTool dependency is required.");
        }
        const res = await awaitWithAbort(
          runBrowserTool({
            tool: "fill_field",
            args,
            tabId: decision?.confirmation?.tabId ?? currentTab?.tabId,
            confirmation: decision?.confirmation ?? null,
            signal,
          }),
          signal,
        );
        checkAborted(signal);
        if (!res?.ok) {
          throw new Error(res?.error || "Failed to fill field.");
        }

        return "Filled field";
      }

      case "scroll": {
        const direction = config.direction || "down";
        const args = { direction };
        if (typeof runBrowserTool !== "function") {
          throw new Error("runBrowserTool dependency is required.");
        }
        const res = await awaitWithAbort(
          runBrowserTool({
            tool: "scroll_page",
            args,
            tabId: currentTab?.tabId,
            confirmation: null,
            signal,
          }),
          signal,
        );
        checkAborted(signal);
        if (!res?.ok) {
          throw new Error(res?.error || "Failed to scroll page.");
        }
        return `Scrolled ${direction}`;
      }

      case "wait": {
        const durationMs = config.durationMs;
        await awaitWithAbort(sleepFn(durationMs, signal), signal);
        checkAborted(signal);
        return `Waited ${durationMs}ms`;
      }

      case "pause": {
        const ctx = buildInterpolationContext();
        const message = interpolateTemplate(
          config.message || "Review before continuing.",
          ctx,
        );

        let resolveGate;
        let rejectGate;
        const gatePromise = new Promise((resolve, reject) => {
          resolveGate = resolve;
          rejectGate = reject;
        });
        pendingPause = { resolve: resolveGate, reject: rejectGate };

        runState.status = WORKFLOW_RUN_STATUS.PAUSED;
        stepState.status = STEP_RUN_STATUS.PAUSED;
        runState.pauseInfo = { stepId: step.id, stepIndex: index, message };
        emit();

        await gatePromise;
        pendingPause = null;

        checkAborted(signal);
        runState.pauseInfo = null;
        runState.status = WORKFLOW_RUN_STATUS.RUNNING;
        stepState.status = STEP_RUN_STATUS.RUNNING;
        emit();
        return "Resumed after review";
      }

      default:
        throw new Error(`Unsupported step type: ${step?.type || "unknown"}`);
    }
  }

  function applyStepSuccess(step, stepState, index, rawOutput) {
    const output = clampOutput(rawOutput);
    const finishedAt = nowFn();
    const durationMs =
      stepState.startedAt > 0 ? Math.max(0, finishedAt - stepState.startedAt) : 0;

    stepState.status = STEP_RUN_STATUS.DONE;
    stepState.output = output;
    stepState.finishedAt = finishedAt;
    stepState.durationMs = durationMs;

    stepsMap[String(index + 1)] = output;
    if (step?.id !== undefined && step?.id !== null && step.id !== "") {
      stepsMap[String(step.id)] = output;
    }
    prev = output;

    const outputVar = step?.config?.outputVar;
    if (typeof outputVar === "string" && outputVar) {
      outputs[outputVar] = output;
      runState.outputs[outputVar] = output;
    }

    if (step?.type === "read_page") {
      untrustedKeys.add("prev");
      untrustedKeys.add(`steps.${index + 1}`);
      if (step?.id !== undefined && step?.id !== null && step.id !== "") {
        untrustedKeys.add(`steps.${step.id}`);
      }
      if (typeof outputVar === "string" && outputVar) {
        untrustedKeys.add(outputVar);
        untrustedKeys.add(`outputs.${outputVar}`);
      }
    } else {
      untrustedKeys.delete("prev");
    }

    runState.completedSteps += 1;
    emit();
  }

  function errorPolicyFor(step, workflow) {
    if (!step?.onError || step.onError === "inherit") {
      return workflow?.settings?.onStepError || "stop";
    }
    return step.onError;
  }

  async function executeLoop(workflow, stepsInput, controller) {
    const signal = controller.signal;

    await refreshActiveTab();
    if (signal.aborted) {
      const message = abortReason || extractAbortMessage(signal.reason);
      runState.status = WORKFLOW_RUN_STATUS.ABORTED;
      runState.error = message;
      runState.pauseInfo = null;
      runState.finishedAt = nowFn();
      emit();
      return getState();
    }

    for (let index = 0; index < stepsInput.length; index += 1) {
      const step = stepsInput[index] || {};
      const stepState = runState.steps[index];

      if (signal.aborted) {
        const message = abortReason || extractAbortMessage(signal.reason);
        runState.status = WORKFLOW_RUN_STATUS.ABORTED;
        runState.error = message;
        runState.pauseInfo = null;
        runState.finishedAt = nowFn();
        emit();
        return getState();
      }

      if (!stepState.enabled) {
        stepState.status = STEP_RUN_STATUS.SKIPPED;
        continue;
      }

      stepState.status = STEP_RUN_STATUS.RUNNING;
      stepState.startedAt = nowFn();
      stepState.finishedAt = 0;
      stepState.durationMs = 0;
      stepState.output = "";
      stepState.error = "";
      runState.currentStepIndex = index;
      emit();

      try {
        const output = await executeStep(
          step,
          stepState,
          index,
          workflow,
          controller,
        );
        checkAborted(signal);
        applyStepSuccess(step, stepState, index, output);
      } catch (error) {
        if (error?.name === "AbortError" || signal.aborted) {
          const message =
            abortReason ||
            error?.message ||
            extractAbortMessage(signal.reason);
          const finishedAt = nowFn();
          stepState.status = STEP_RUN_STATUS.ABORTED;
          stepState.error = message;
          stepState.finishedAt = finishedAt;
          stepState.durationMs = Math.max(
            0,
            finishedAt - stepState.startedAt,
          );
          runState.status = WORKFLOW_RUN_STATUS.ABORTED;
          runState.error = message;
          runState.pauseInfo = null;
          runState.finishedAt = finishedAt;
          pendingPause = null;
          emit();
          return getState();
        }

        const errorMessage = error?.message || "Step failed.";
        const finishedAt = nowFn();
        stepState.status = STEP_RUN_STATUS.ERROR;
        stepState.error = errorMessage;
        stepState.finishedAt = finishedAt;
        stepState.durationMs = Math.max(0, finishedAt - stepState.startedAt);
        emit();

        const policy = errorPolicyFor(step, workflow);
        if (policy === "continue") {
          continue;
        }

        runState.status = WORKFLOW_RUN_STATUS.FAILED;
        runState.error = errorMessage;
        runState.finishedAt = nowFn();
        emit();
        return getState();
      }
    }

    if (signal.aborted) {
      const message = abortReason || extractAbortMessage(signal.reason);
      runState.status = WORKFLOW_RUN_STATUS.ABORTED;
      runState.error = message;
      runState.pauseInfo = null;
      runState.finishedAt = nowFn();
      emit();
      return getState();
    }

    runState.status = WORKFLOW_RUN_STATUS.COMPLETED;
    runState.currentStepIndex = -1;
    runState.finishedAt = nowFn();
    runState.pauseInfo = null;
    emit();
    return getState();
  }

  async function start(workflow, { variables = {}, signal = null } = {}) {
    if (isRunning()) {
      throw new Error("A workflow is already running.");
    }

    const startedAt = nowFn();
    const stepsInput = Array.isArray(workflow?.steps) ? workflow.steps : [];
    const plannedSteps = stepsInput.map((step, index) => {
      const enabled = step?.enabled !== false;
      return {
        stepId: String(step?.id || `step-${index + 1}`),
        index,
        type: String(step?.type || ""),
        title: resolveStepTitle(step, index),
        enabled,
        status: enabled
          ? STEP_RUN_STATUS.PENDING
          : STEP_RUN_STATUS.SKIPPED,
        startedAt: 0,
        finishedAt: 0,
        durationMs: 0,
        output: "",
        error: "",
      };
    });

    runState = {
      ...createInitialState(),
      runId: createRunId(startedAt),
      workflowId: String(workflow?.id ?? workflow?.workflowId ?? ""),
      workflowName: String(workflow?.name ?? workflow?.title ?? ""),
      status: WORKFLOW_RUN_STATUS.IDLE,
      totalEnabledSteps: plannedSteps.filter((step) => step.enabled).length,
      startedAt,
      steps: plannedSteps,
    };

    let validation;
    try {
      validation = validateWorkflow(workflow);
    } catch (error) {
      validation = {
        valid: false,
        errors: [error?.message || "Invalid workflow."],
      };
    }

    if (!validation?.valid) {
      const errors = Array.isArray(validation?.errors)
        ? validation.errors.join(" ")
        : "";
      runState.status = WORKFLOW_RUN_STATUS.FAILED;
      runState.error = errors || "Invalid workflow.";
      runState.currentStepIndex = -1;
      runState.finishedAt = nowFn();
      emit();
      return getState();
    }

    // Reset execution context for the new run.
    resolvedVars = resolveVariables(workflow?.variables, variables);
    outputs = {};
    stepsMap = {};
    prev = "";
    untrustedKeys = new Set();
    currentTab = null;
    pendingPause = null;
    abortReason = "";

    runState.status = WORKFLOW_RUN_STATUS.RUNNING;
    emit();

    const controller = new AbortController();
    activeController = controller;

    let detachExternal = () => {};
    if (signal && typeof signal === "object") {
      const handleExternalAbort = () => {
        triggerAbort(extractAbortMessage(signal.reason));
      };
      if (signal.aborted) {
        handleExternalAbort();
      } else if (typeof signal.addEventListener === "function") {
        signal.addEventListener("abort", handleExternalAbort, { once: true });
        detachExternal = () => {
          if (typeof signal.removeEventListener === "function") {
            signal.removeEventListener("abort", handleExternalAbort);
          }
        };
      }
    }

    try {
      return await executeLoop(workflow, stepsInput, controller);
    } catch (error) {
      if (error?.name === "AbortError" || controller.signal.aborted) {
        const message =
          abortReason ||
          error?.message ||
          extractAbortMessage(controller.signal.reason);
        runState.status = WORKFLOW_RUN_STATUS.ABORTED;
        runState.error = message;
      } else {
        runState.status = WORKFLOW_RUN_STATUS.FAILED;
        runState.error = error?.message || "Workflow failed.";
      }
      runState.pauseInfo = null;
      runState.finishedAt = nowFn();
      pendingPause = null;
      emit();
      return getState();
    } finally {
      detachExternal();
      pendingPause = null;
      if (activeController === controller) {
        activeController = null;
      }
    }
  }

  return {
    getState,
    isRunning,
    resume,
    abort,
    start,
  };
}
