/**
 * Self-contained on-page takeover highlight for the active browser run.
 *
 * Passed directly to `chrome.scripting.executeScript({ func: runTakeoverOverlay })`.
 *
 * IMPORTANT: Because Chrome serializes `func.toString()`, `runTakeoverOverlay`
 * MUST NOT reference any outer-scope imports, constants, or variables.
 *
 * The overlay is purely presentational (`pointer-events: none`), lives in a
 * closed-off shadow root so page CSS cannot interfere, and self-expires unless
 * periodically refreshed by the service worker while the agent run is active.
 */

export function runTakeoverOverlay(config = {}) {
  const HOST_ID = "bpa-takeover-overlay-host";
  const existing = document.getElementById(HOST_ID);
  const action = config?.action === "hide" ? "hide" : "show";

  function teardown(host) {
    if (!host) return;
    if (typeof host.__bpaTakeoverCleanup === "function") {
      try {
        host.__bpaTakeoverCleanup();
      } catch {
        /* ignore */
      }
      host.__bpaTakeoverCleanup = null;
    }
    if (host.__bpaTakeoverTimer) {
      clearTimeout(host.__bpaTakeoverTimer);
      host.__bpaTakeoverTimer = 0;
    }
    if (typeof host.remove === "function") host.remove();
  }

  if (action === "hide") {
    teardown(existing);
    return { visible: false };
  }

  const brand =
    String(config?.brand ?? "Browser plus")
      .replace(/[\u0000-\u001F\u007F]/g, " ")
      .trim()
      .slice(0, 80) || "Browser plus";
  const activity =
    String(config?.activity ?? "is working")
      .replace(/[\u0000-\u001F\u007F]/g, " ")
      .trim()
      .slice(0, 120) || "is working";
  const iconUrl = typeof config?.iconUrl === "string" ? config.iconUrl : "";
  const rawTtl = Number(config?.ttlMs);
  const ttlMs = Number.isFinite(rawTtl) && rawTtl > 0 ? Math.min(Math.max(rawTtl, 1000), 300000) : 45000;

  if (existing && typeof existing.__bpaTakeoverTouch === "function") {
    const shadow = existing.shadowRoot;
    const brandEl = shadow?.querySelector?.("[data-bpa-takeover-brand]");
    const activityEl = shadow?.querySelector?.("[data-bpa-takeover-activity]");
    const chipEl = shadow?.querySelector?.(".bpa-takeover-chip");
    if (brandEl) brandEl.textContent = brand;
    if (activityEl) activityEl.textContent = activity;
    if (chipEl) chipEl.setAttribute("aria-label", `${brand} ${activity}`);
    existing.__bpaTakeoverTouch(ttlMs);
    return { visible: true, reused: true };
  }
  if (existing) teardown(existing);

  const host = document.createElement("div");
  host.id = HOST_ID;
  host.style.cssText =
    "position:fixed;inset:0;z-index:2147483647;margin:0;padding:0;border:0;pointer-events:none;background:transparent;";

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
    .bpa-takeover-root {
      position: fixed;
      inset: 0;
      pointer-events: none;
      user-select: none;
      -webkit-user-select: none;
      animation: bpa-takeover-in 260ms ease-out both;
    }
    .bpa-takeover-frame {
      position: fixed;
      inset: 0;
      width: 100%;
      height: 100%;
      overflow: visible;
      pointer-events: none;
    }
    .bpa-takeover-outline {
      fill: none;
      stroke: #6cb6ff;
      stroke-width: 2;
      stroke-linecap: round;
      stroke-linejoin: round;
      filter: drop-shadow(0 0 4px rgba(108, 182, 255, 0.95))
        drop-shadow(0 0 14px rgba(59, 130, 246, 0.55));
      animation: bpa-takeover-glow 2.6s ease-in-out infinite;
    }
    .bpa-takeover-chip {
      position: fixed;
      top: 6px;
      left: 50%;
      transform: translateX(-50%);
      display: inline-flex;
      align-items: center;
      gap: 8px;
      height: 34px;
      max-width: calc(100vw - 48px);
      padding: 0 14px 0 6px;
      border-radius: 999px;
      border: 1px solid rgba(108, 182, 255, 0.3);
      background: #141920;
      color: #eef4ff;
      box-shadow: 0 6px 20px rgba(0, 0, 0, 0.38), 0 0 18px rgba(59, 130, 246, 0.18);
      font-family: inherit;
      font-size: 13px;
      font-weight: 500;
      line-height: 1;
      letter-spacing: 0.005em;
      white-space: nowrap;
      pointer-events: none;
    }
    .bpa-takeover-icon {
      flex: 0 0 auto;
      width: 22px;
      height: 22px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      overflow: hidden;
      border-radius: 50%;
      background: linear-gradient(135deg, #7c3aed, #20b8cd);
      color: #ffffff;
      font-size: 15px;
      font-weight: 700;
      box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.22);
    }
    .bpa-takeover-icon img {
      display: block;
      width: 100%;
      height: 100%;
      object-fit: cover;
    }
    .bpa-takeover-label {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .bpa-takeover-label strong {
      flex: 0 0 auto;
      font-weight: 600;
      color: #ffffff;
    }
    .bpa-takeover-label span {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: #cfe2ff;
    }
    @keyframes bpa-takeover-in {
      from {
        opacity: 0;
      }
      to {
        opacity: 1;
      }
    }
    @keyframes bpa-takeover-glow {
      0%,
      100% {
        opacity: 0.88;
      }
      50% {
        opacity: 1;
      }
    }
    @media (prefers-reduced-motion: reduce) {
      .bpa-takeover-root,
      .bpa-takeover-outline {
        animation: none;
      }
    }
  `;

  const root = document.createElement("div");
  root.className = "bpa-takeover-root";

  const svgNS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("class", "bpa-takeover-frame");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("preserveAspectRatio", "none");
  const path = document.createElementNS(svgNS, "path");
  path.setAttribute("class", "bpa-takeover-outline");
  svg.appendChild(path);

  const chip = document.createElement("div");
  chip.className = "bpa-takeover-chip";
  chip.setAttribute("role", "status");
  chip.setAttribute("aria-live", "polite");
  chip.setAttribute("aria-label", `${brand} ${activity}`);

  const icon = document.createElement("span");
  icon.className = "bpa-takeover-icon";
  icon.setAttribute("aria-hidden", "true");
  if (iconUrl) {
    const img = document.createElement("img");
    img.setAttribute("src", iconUrl);
    img.setAttribute("alt", "");
    img.setAttribute("draggable", "false");
    img.width = 22;
    img.height = 22;
    icon.appendChild(img);
  } else {
    icon.textContent = "+";
  }

  const label = document.createElement("span");
  label.className = "bpa-takeover-label";
  const brandEl = document.createElement("strong");
  brandEl.dataset.bpaTakeoverBrand = "";
  brandEl.textContent = brand;
  const activityEl = document.createElement("span");
  activityEl.dataset.bpaTakeoverActivity = "";
  activityEl.textContent = activity;
  label.append(brandEl, activityEl);
  chip.append(icon, label);

  root.append(svg, chip);
  shadow.append(style, root);

  function buildPath(width, height, chipWidth) {
    const margin = 8;
    const radius = Math.min(16, Math.max(0, Math.min(width, height) / 2 - margin));
    const chipHeight = 34;
    const chipTop = 6;
    const notchBottom = Math.min(chipTop + chipHeight + 3, height - margin - 6);
    const notchHalf = Math.max(60, Math.min((width - margin * 2 - 24) / 2, chipWidth / 2 + 12));
    const notchRadius = Math.min(11, Math.max(0, (notchBottom - margin) / 2));

    if (width < margin * 2 + radius * 2 || height < margin * 2 + radius * 2) {
      return "";
    }

    const xL = width / 2 - notchHalf;
    const xR = width / 2 + notchHalf;
    const hasNotch = xL - margin - radius > notchRadius && width - margin - xR - radius > notchRadius;

    if (!hasNotch) {
      return [
        `M ${margin + radius} ${margin}`,
        `H ${width - margin - radius}`,
        `Q ${width - margin} ${margin} ${width - margin} ${margin + radius}`,
        `V ${height - margin - radius}`,
        `Q ${width - margin} ${height - margin} ${width - margin - radius} ${height - margin}`,
        `H ${margin + radius}`,
        `Q ${margin} ${height - margin} ${margin} ${height - margin - radius}`,
        `V ${margin + radius}`,
        `Q ${margin} ${margin} ${margin + radius} ${margin}`,
        "Z",
      ].join(" ");
    }

    return [
      `M ${margin + radius} ${margin}`,
      `H ${xL - notchRadius}`,
      `Q ${xL} ${margin} ${xL} ${margin + notchRadius}`,
      `V ${notchBottom - notchRadius}`,
      `Q ${xL} ${notchBottom} ${xL + notchRadius} ${notchBottom}`,
      `H ${xR - notchRadius}`,
      `Q ${xR} ${notchBottom} ${xR} ${notchBottom - notchRadius}`,
      `V ${margin + notchRadius}`,
      `Q ${xR} ${margin} ${xR + notchRadius} ${margin}`,
      `H ${width - margin - radius}`,
      `Q ${width - margin} ${margin} ${width - margin} ${margin + radius}`,
      `V ${height - margin - radius}`,
      `Q ${width - margin} ${height - margin} ${width - margin - radius} ${height - margin}`,
      `H ${margin + radius}`,
      `Q ${margin} ${height - margin} ${margin} ${height - margin - radius}`,
      `V ${margin + radius}`,
      `Q ${margin} ${margin} ${margin + radius} ${margin}`,
      "Z",
    ].join(" ");
  }

  function layout() {
    const width = Math.max(0, Number(window.innerWidth) || 0);
    const height = Math.max(0, Number(window.innerHeight) || 0);
    if (width <= 0 || height <= 0) return;
    const measured = chip.getBoundingClientRect?.();
    const chipWidth = Math.max(120, Math.min(width - 48, Number(measured?.width) || 210));
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
    svg.setAttribute("width", String(width));
    svg.setAttribute("height", String(height));
    path.setAttribute("d", buildPath(width, height, chipWidth));
  }

  let ttlTimer = 0;
  function cleanup() {
    clearTimeout(ttlTimer);
    ttlTimer = 0;
    window.removeEventListener("resize", layout);
  }
  function touch(nextTtl) {
    clearTimeout(ttlTimer);
    ttlTimer = setTimeout(() => {
      cleanup();
      if (typeof host.remove === "function") host.remove();
    }, nextTtl);
    host.__bpaTakeoverTimer = ttlTimer;
  }

  host.__bpaTakeoverCleanup = cleanup;
  host.__bpaTakeoverTouch = touch;

  const mount = document.documentElement || document.body;
  if (!mount) return { visible: false };
  mount.appendChild(host);
  layout();
  window.addEventListener("resize", layout, { passive: true });
  touch(ttlMs);

  return { visible: true, reused: false };
}
