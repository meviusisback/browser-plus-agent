/**
 * Self-contained on-page screenshot region selector & quick-prompt overlay.
 * Passed directly to `chrome.scripting.executeScript({ func: runScreenshotOverlay })`.
 *
 * IMPORTANT: Because Chrome serializes `func.toString()`, `runScreenshotOverlay`
 * MUST NOT reference any outer-scope imports, constants, or variables.
 */

export function runScreenshotOverlay(config = {}) {
  return new Promise((resolve) => {
    const HOST_ID = "bpa-screenshot-overlay-host";
    const existing = document.getElementById(HOST_ID);
    if (existing) existing.remove();

    const isDark = config?.theme === "dark";
    const rawAgents = Array.isArray(config?.agents) ? config.agents : [];
    const agents =
      rawAgents.length > 0
        ? rawAgents
            .filter((a) => a && (typeof a.id === "string" || typeof a.label === "string"))
            .map((a) => ({
              id: String(a.id ?? ""),
              label: String(a.label || a.name || a.id || "Agent"),
            }))
        : [{ id: "", label: "Active agent" }];
    if (agents.length === 0) {
      agents.push({ id: "", label: "Active agent" });
    }

    let selectedAgentId = agents.some((a) => a.id === config?.activeAgentId)
      ? String(config.activeAgentId)
      : agents[0].id;

    const host = document.createElement("div");
    host.id = HOST_ID;
    host.style.cssText =
      "position:fixed;inset:0;z-index:2147483647;margin:0;padding:0;border:0;pointer-events:auto;";

    const shadow = host.attachShadow({ mode: "open" });

    const style = document.createElement("style");
    style.textContent = `
      :host {
        all: initial;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
      }
      * {
        box-sizing: border-box;
      }
      .bpa-root {
        position: fixed;
        inset: 0;
        user-select: none;
        -webkit-user-select: none;
        --bar-bg: ${isDark ? "rgba(24, 24, 28, 0.95)" : "rgba(255, 255, 255, 0.97)"};
        --bar-border: ${isDark ? "rgba(255, 255, 255, 0.14)" : "rgba(0, 0, 0, 0.12)"};
        --bar-text: ${isDark ? "#f4f4f5" : "#18181b"};
        --bar-muted: ${isDark ? "#a1a1aa" : "#71717a"};
        --bar-hover: ${isDark ? "rgba(255, 255, 255, 0.1)" : "rgba(0, 0, 0, 0.06)"};
        --pop-bg: ${isDark ? "#1e1e24" : "#ffffff"};
        --accent: #20b8cd;
      }
      .bpa-backdrop {
        position: fixed;
        inset: 0;
        background: rgba(0, 0, 0, 0.45);
        cursor: crosshair;
      }
      .bpa-backdrop.has-selection {
        background: transparent;
      }
      .bpa-hint {
        position: fixed;
        top: 14px;
        left: 50%;
        transform: translateX(-50%);
        display: inline-flex;
        align-items: center;
        gap: 10px;
        padding: 7px 12px 7px 14px;
        border-radius: 999px;
        background: rgba(20, 20, 24, 0.88);
        border: 1px solid rgba(255, 255, 255, 0.16);
        color: #f4f4f5;
        font-size: 12px;
        line-height: 1;
        letter-spacing: 0.01em;
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
        backdrop-filter: blur(10px);
        -webkit-backdrop-filter: blur(10px);
        z-index: 4;
        white-space: nowrap;
      }
      .bpa-hint-btn {
        appearance: none;
        border: 1px solid rgba(32, 184, 205, 0.55);
        background: rgba(32, 184, 205, 0.18);
        color: #7ee8f6;
        font-family: inherit;
        font-size: 11.5px;
        font-weight: 600;
        padding: 4px 10px;
        border-radius: 999px;
        cursor: pointer;
        transition: background 0.12s ease, border-color 0.12s ease;
      }
      .bpa-hint-btn:hover {
        background: rgba(32, 184, 205, 0.3);
        border-color: #20b8cd;
      }
      .bpa-selection {
        position: fixed;
        display: none;
        background: transparent;
        border: 2px solid #20b8cd;
        box-shadow: 0 0 0 99999px rgba(0, 0, 0, 0.48);
        cursor: move;
        z-index: 2;
      }
      .bpa-dims {
        position: absolute;
        left: 0;
        top: -26px;
        padding: 3px 7px;
        border-radius: 6px;
        background: rgba(20, 20, 24, 0.9);
        border: 1px solid rgba(255, 255, 255, 0.14);
        color: #f4f4f5;
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
        font-size: 11px;
        line-height: 1.2;
        white-space: nowrap;
        pointer-events: none;
      }
      .bpa-dims.inside {
        top: 6px;
        left: 6px;
      }
      .bpa-handle {
        position: absolute;
        width: 12px;
        height: 12px;
        background: #ffffff;
        border: 2px solid #20b8cd;
        border-radius: 50%;
        box-shadow: 0 1px 4px rgba(0, 0, 0, 0.4);
      }
      .bpa-handle[data-handle="nw"] {
        top: -6px;
        left: -6px;
        cursor: nwse-resize;
      }
      .bpa-handle[data-handle="ne"] {
        top: -6px;
        right: -6px;
        cursor: nesw-resize;
      }
      .bpa-handle[data-handle="sw"] {
        bottom: -6px;
        left: -6px;
        cursor: nesw-resize;
      }
      .bpa-handle[data-handle="se"] {
        bottom: -6px;
        right: -6px;
        cursor: nwse-resize;
      }
      .bpa-bar {
        position: fixed;
        display: none;
        align-items: center;
        gap: 6px;
        width: min(540px, calc(100vw - 24px));
        height: 46px;
        padding: 5px 6px;
        border-radius: 13px;
        background: var(--bar-bg);
        border: 1px solid var(--bar-border);
        color: var(--bar-text);
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.32), 0 0 0 1px rgba(32, 184, 205, 0.22);
        backdrop-filter: blur(14px);
        -webkit-backdrop-filter: blur(14px);
        z-index: 5;
      }
      .bpa-agent-wrap {
        position: relative;
        flex: 0 0 auto;
      }
      .bpa-agent-btn {
        appearance: none;
        display: inline-flex;
        align-items: center;
        gap: 5px;
        height: 34px;
        max-width: 155px;
        padding: 0 9px;
        border-radius: 9px;
        border: 1px solid var(--bar-border);
        background: var(--bar-hover);
        color: var(--bar-text);
        font-family: inherit;
        font-size: 12px;
        font-weight: 500;
        cursor: pointer;
        white-space: nowrap;
      }
      .bpa-agent-btn:hover {
        border-color: var(--accent);
      }
      .bpa-agent-label {
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .bpa-popover {
        position: absolute;
        left: 0;
        bottom: calc(100% + 6px);
        min-width: 180px;
        max-width: 240px;
        max-height: 220px;
        overflow-y: auto;
        padding: 4px;
        border-radius: 10px;
        background: var(--pop-bg);
        border: 1px solid var(--bar-border);
        box-shadow: 0 12px 28px rgba(0, 0, 0, 0.34);
        display: none;
        z-index: 6;
      }
      .bpa-popover.below {
        bottom: auto;
        top: calc(100% + 6px);
      }
      .bpa-popover.open {
        display: block;
      }
      .bpa-agent-opt {
        appearance: none;
        width: 100%;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 7px 10px;
        border: 0;
        border-radius: 7px;
        background: transparent;
        color: var(--bar-text);
        font-family: inherit;
        font-size: 12.5px;
        text-align: left;
        cursor: pointer;
      }
      .bpa-agent-opt:hover {
        background: var(--bar-hover);
      }
      .bpa-agent-opt.active {
        color: var(--accent);
        font-weight: 600;
      }
      .bpa-input {
        flex: 1 1 auto;
        min-width: 80px;
        height: 34px;
        padding: 0 8px;
        border: 0;
        outline: none;
        background: transparent;
        color: var(--bar-text);
        font-family: inherit;
        font-size: 13px;
        user-select: text;
        -webkit-user-select: text;
      }
      .bpa-input::placeholder {
        color: var(--bar-muted);
      }
      .bpa-icon-btn {
        appearance: none;
        flex: 0 0 auto;
        width: 32px;
        height: 32px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        border: 0;
        border-radius: 8px;
        background: transparent;
        color: var(--bar-muted);
        cursor: pointer;
        transition: background 0.12s ease, color 0.12s ease;
      }
      .bpa-icon-btn:hover {
        background: var(--bar-hover);
        color: var(--bar-text);
      }
      .bpa-send-btn {
        appearance: none;
        flex: 0 0 auto;
        width: 32px;
        height: 32px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        border: 0;
        border-radius: 8px;
        background: #20b8cd;
        color: #091316;
        cursor: pointer;
        transition: filter 0.12s ease;
      }
      .bpa-send-btn:hover {
        filter: brightness(1.08);
      }
    `;

    const root = document.createElement("div");
    root.className = "bpa-root";

    const backdrop = document.createElement("div");
    backdrop.className = "bpa-backdrop";

    const hint = document.createElement("div");
    hint.className = "bpa-hint";
    const hintText = document.createElement("span");
    hintText.textContent = "Drag to select · F for full tab · Esc to cancel";
    const fullBtn = document.createElement("button");
    fullBtn.type = "button";
    fullBtn.className = "bpa-hint-btn";
    fullBtn.textContent = "Full tab";
    hint.append(hintText, fullBtn);

    const selectionBox = document.createElement("div");
    selectionBox.className = "bpa-selection";
    const dimsBadge = document.createElement("div");
    dimsBadge.className = "bpa-dims";
    selectionBox.appendChild(dimsBadge);

    for (const dir of ["nw", "ne", "sw", "se"]) {
      const handle = document.createElement("div");
      handle.className = "bpa-handle";
      handle.dataset.handle = dir;
      selectionBox.appendChild(handle);
    }

    const bar = document.createElement("div");
    bar.className = "bpa-bar";

    const agentWrap = document.createElement("div");
    agentWrap.className = "bpa-agent-wrap";

    const agentBtn = document.createElement("button");
    agentBtn.type = "button";
    agentBtn.className = "bpa-agent-btn";
    agentBtn.title = "Select target agent";
    const agentLabelEl = document.createElement("span");
    agentLabelEl.className = "bpa-agent-label";
    const chevronSvg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    chevronSvg.setAttribute("width", "12");
    chevronSvg.setAttribute("height", "12");
    chevronSvg.setAttribute("viewBox", "0 0 16 16");
    chevronSvg.setAttribute("fill", "none");
    const chevronPath = document.createElementNS("http://www.w3.org/2000/svg", "path");
    chevronPath.setAttribute("d", "M4 6l4 4 4-4");
    chevronPath.setAttribute("stroke", "currentColor");
    chevronPath.setAttribute("stroke-width", "1.7");
    chevronPath.setAttribute("stroke-linecap", "round");
    chevronPath.setAttribute("stroke-linejoin", "round");
    chevronSvg.appendChild(chevronPath);
    agentBtn.append(agentLabelEl, chevronSvg);

    const popover = document.createElement("div");
    popover.className = "bpa-popover";

    function renderAgentList() {
      const current = agents.find((a) => a.id === selectedAgentId) || agents[0];
      agentLabelEl.textContent = current.label;
      popover.textContent = "";
      for (const agent of agents) {
        const opt = document.createElement("button");
        opt.type = "button";
        opt.className = "bpa-agent-opt" + (agent.id === selectedAgentId ? " active" : "");
        const nameSpan = document.createElement("span");
        nameSpan.textContent = agent.label;
        opt.appendChild(nameSpan);
        if (agent.id === selectedAgentId) {
          const check = document.createElement("span");
          check.textContent = "✓";
          opt.appendChild(check);
        }
        opt.addEventListener("click", (e) => {
          e.stopPropagation();
          selectedAgentId = agent.id;
          popover.classList.remove("open");
          renderAgentList();
          input.focus();
        });
        popover.appendChild(opt);
      }
    }
    renderAgentList();

    agentWrap.append(agentBtn, popover);

    const input = document.createElement("input");
    input.type = "text";
    input.className = "bpa-input";
    input.placeholder = "Ask about this selection…";
    input.autocomplete = "off";
    input.spellcheck = true;

    function createSvgIcon(paths, size = 15) {
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("width", String(size));
      svg.setAttribute("height", String(size));
      svg.setAttribute("viewBox", "0 0 16 16");
      svg.setAttribute("fill", "none");
      for (const d of paths) {
        const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
        p.setAttribute("d", d);
        p.setAttribute("stroke", "currentColor");
        p.setAttribute("stroke-width", "1.7");
        p.setAttribute("stroke-linecap", "round");
        p.setAttribute("stroke-linejoin", "round");
        svg.appendChild(p);
      }
      return svg;
    }

    const attachBtn = document.createElement("button");
    attachBtn.type = "button";
    attachBtn.className = "bpa-icon-btn";
    attachBtn.title = "Attach to chat without sending";
    attachBtn.appendChild(
      createSvgIcon([
        "M10.7 4.7L5.8 9.6a1.7 1.7 0 002.4 2.4l5.4-5.4a3.1 3.1 0 00-4.4-4.4L3.8 7.6a4.5 4.5 0 006.4 6.4l4.2-4.2",
      ]),
    );

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "bpa-icon-btn";
    cancelBtn.title = "Cancel (Esc)";
    cancelBtn.appendChild(createSvgIcon(["M4 4l8 8", "M12 4l-8 8"]));

    const sendBtn = document.createElement("button");
    sendBtn.type = "button";
    sendBtn.className = "bpa-send-btn";
    sendBtn.title = "Send to agent (Enter)";
    sendBtn.appendChild(createSvgIcon(["M8 13V3", "M4 7l4-4 4 4"]));

    bar.append(agentWrap, input, attachBtn, cancelBtn, sendBtn);
    root.append(backdrop, hint, selectionBox, bar);
    shadow.append(style, root);
    document.documentElement.appendChild(host);

    let rect = null;
    let isFull = false;
    let settled = false;
    let dragMode = null; // "create" | "move" | "resize" | null
    let resizeHandle = "";
    let startX = 0;
    let startY = 0;
    let startRect = null;

    function clamp(val, min, max) {
      return Math.max(min, Math.min(max, val));
    }

    function updateSelectionVisuals(showBar) {
      hint.style.display = rect ? "none" : "inline-flex";
      if (!rect) {
        selectionBox.style.display = "none";
        backdrop.classList.remove("has-selection");
        bar.style.display = "none";
        return;
      }

      const vw = window.innerWidth;
      const vh = window.innerHeight;
      backdrop.classList.add("has-selection");
      selectionBox.style.display = "block";
      selectionBox.style.left = `${rect.x}px`;
      selectionBox.style.top = `${rect.y}px`;
      selectionBox.style.width = `${rect.width}px`;
      selectionBox.style.height = `${rect.height}px`;

      dimsBadge.textContent = `${Math.round(rect.width)} × ${Math.round(rect.height)}`;
      if (rect.y < 28) {
        dimsBadge.classList.add("inside");
      } else {
        dimsBadge.classList.remove("inside");
      }

      if (!showBar) {
        bar.style.display = "none";
        return;
      }

      bar.style.display = "flex";
      const barWidth = Math.min(540, Math.max(200, vw - 24));
      const barHeight = 46;
      const margin = 12;
      const gap = 10;

      const barLeft = clamp(rect.x, margin, Math.max(margin, vw - barWidth - margin));
      let barTop;
      let placePopoverBelow = false;

      if (rect.y + rect.height + gap + barHeight <= vh - margin) {
        barTop = rect.y + rect.height + gap;
      } else if (rect.y - gap - barHeight >= margin) {
        barTop = rect.y - gap - barHeight;
        if (barTop < 240) placePopoverBelow = true;
      } else {
        barTop = Math.max(margin, vh - barHeight - 16);
      }

      if (barTop < 220) {
        placePopoverBelow = true;
      }
      popover.classList.toggle("below", placePopoverBelow);

      bar.style.left = `${barLeft}px`;
      bar.style.top = `${barTop}px`;
    }

    function selectFullTab() {
      popover.classList.remove("open");
      isFull = true;
      rect = {
        x: 0,
        y: 0,
        width: window.innerWidth,
        height: window.innerHeight,
      };
      updateSelectionVisuals(true);
      input.focus();
    }

    function cleanup() {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUpOrPress, true);
      window.removeEventListener("keypress", onKeyUpOrPress, true);
      window.removeEventListener("mousemove", onMouseMove, true);
      window.removeEventListener("mouseup", onMouseUp, true);
      host.remove();
    }

    function cancelOverlay() {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ canceled: true });
    }

    function confirmOverlay(autoSend) {
      if (settled || !rect) return;
      settled = true;
      const payload = {
        canceled: false,
        mode: isFull ? "full" : "region",
        rect: {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight,
        },
        prompt: input.value.trim(),
        agentId: selectedAgentId,
        autoSend: Boolean(autoSend),
      };
      cleanup();
      // Wait two animation frames so the compositor paints a clean frame without the overlay.
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          resolve(payload);
        });
      });
    }

    function getActiveInnerElement(e) {
      return shadow.activeElement || (typeof e.composedPath === "function" ? e.composedPath()[0] : null);
    }

    function onKeyUpOrPress(e) {
      e.stopPropagation();
      if (typeof e.stopImmediatePropagation === "function") e.stopImmediatePropagation();
    }

    function onKeyDown(e) {
      e.stopPropagation();
      if (typeof e.stopImmediatePropagation === "function") e.stopImmediatePropagation();

      const activeInner = getActiveInnerElement(e);
      const typingInInput = activeInner === input;

      if (e.key === "Escape") {
        e.preventDefault();
        if (popover.classList.contains("open")) {
          popover.classList.remove("open");
          input.focus();
          return;
        }
        cancelOverlay();
        return;
      }

      if (e.key === "Enter" && typingInInput && !e.isComposing) {
        e.preventDefault();
        confirmOverlay(!e.shiftKey);
        return;
      }

      if (
        !typingInInput &&
        (e.key === "f" || e.key === "F") &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey
      ) {
        e.preventDefault();
        selectFullTab();
      }
    }

    function onMouseMove(e) {
      if (!dragMode) return;
      e.preventDefault();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const cx = clamp(e.clientX, 0, vw);
      const cy = clamp(e.clientY, 0, vh);

      if (dragMode === "create") {
        const x = Math.min(startX, cx);
        const y = Math.min(startY, cy);
        const width = Math.abs(cx - startX);
        const height = Math.abs(cy - startY);
        isFull = false;
        rect = { x, y, width, height };
        updateSelectionVisuals(false);
        return;
      }

      if (dragMode === "move" && startRect) {
        const dx = e.clientX - startX;
        const dy = e.clientY - startY;
        const x = clamp(startRect.x + dx, 0, Math.max(0, vw - startRect.width));
        const y = clamp(startRect.y + dy, 0, Math.max(0, vh - startRect.height));
        isFull = false;
        rect = { x, y, width: startRect.width, height: startRect.height };
        updateSelectionVisuals(true);
        return;
      }

      if (dragMode === "resize" && startRect) {
        const minSize = 12;
        let left = startRect.x;
        let top = startRect.y;
        let right = startRect.x + startRect.width;
        let bottom = startRect.y + startRect.height;

        if (resizeHandle.includes("w")) {
          left = clamp(cx, 0, right - minSize);
        }
        if (resizeHandle.includes("e")) {
          right = clamp(cx, left + minSize, vw);
        }
        if (resizeHandle.includes("n")) {
          top = clamp(cy, 0, bottom - minSize);
        }
        if (resizeHandle.includes("s")) {
          bottom = clamp(cy, top + minSize, vh);
        }

        isFull = false;
        rect = {
          x: left,
          y: top,
          width: right - left,
          height: bottom - top,
        };
        updateSelectionVisuals(true);
      }
    }

    function onMouseUp() {
      if (!dragMode) return;
      const finishedMode = dragMode;
      dragMode = null;
      resizeHandle = "";
      startRect = null;

      if (finishedMode === "create") {
        if (!rect || rect.width < 12 || rect.height < 12) {
          rect = null;
          isFull = false;
          updateSelectionVisuals(false);
          return;
        }
        updateSelectionVisuals(true);
        input.focus();
      } else {
        updateSelectionVisuals(true);
      }
    }

    backdrop.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      popover.classList.remove("open");
      dragMode = "create";
      isFull = false;
      startX = clamp(e.clientX, 0, window.innerWidth);
      startY = clamp(e.clientY, 0, window.innerHeight);
      rect = { x: startX, y: startY, width: 0, height: 0 };
      updateSelectionVisuals(false);
    });

    selectionBox.addEventListener("mousedown", (e) => {
      if (e.button !== 0 || !rect) return;
      e.preventDefault();
      e.stopPropagation();
      popover.classList.remove("open");

      const handleEl = e.target.closest?.(".bpa-handle");
      if (!handleEl && isFull) {
        dragMode = "create";
        isFull = false;
        startX = clamp(e.clientX, 0, window.innerWidth);
        startY = clamp(e.clientY, 0, window.innerHeight);
        rect = { x: startX, y: startY, width: 0, height: 0 };
        updateSelectionVisuals(false);
        return;
      }

      startX = e.clientX;
      startY = e.clientY;
      startRect = { ...rect };

      if (handleEl) {
        dragMode = "resize";
        resizeHandle = handleEl.dataset.handle || "";
      } else {
        dragMode = "move";
      }
    });

    hint.addEventListener("mousedown", (e) => {
      e.stopPropagation();
    });
    fullBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      selectFullTab();
    });

    bar.addEventListener("mousedown", (e) => {
      e.stopPropagation();
      if (!agentWrap.contains(e.target)) {
        popover.classList.remove("open");
      }
    });

    agentBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      popover.classList.toggle("open");
    });

    attachBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      confirmOverlay(false);
    });

    cancelBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      cancelOverlay();
    });

    sendBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      confirmOverlay(true);
    });

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUpOrPress, true);
    window.addEventListener("keypress", onKeyUpOrPress, true);
    window.addEventListener("mousemove", onMouseMove, true);
    window.addEventListener("mouseup", onMouseUp, true);
  });
}
