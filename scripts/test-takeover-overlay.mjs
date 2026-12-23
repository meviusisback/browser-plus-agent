/**
 * Tests for the on-page takeover highlight (lib/takeover-overlay.js) and its
 * service-worker wiring in background.js.
 *
 * Usage: node --test scripts/test-takeover-overlay.mjs
 */

import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runTakeoverOverlay } from "../lib/takeover-overlay.js";
import {
  DEFAULT_TAKEOVER_ACTIVITY,
  activityForBackgroundTool,
  activityForTool,
  activityFromPrompt,
  activityFromStatus,
  sanitizeTakeoverActivity,
} from "../lib/takeover-activity.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function createFakeDom() {
  const root = makeElement("html");
  const body = makeElement("body");
  root.appendChild(body);

  function singleMatches(el, selector) {
    const attr = /^\[data-([a-z0-9-]+)\]$/.exec(selector);
    if (attr) {
      const key = attr[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      return Object.prototype.hasOwnProperty.call(el.dataset, key);
    }
    if (selector.startsWith(".")) {
      return String(el.className || "")
        .split(/\s+/)
        .includes(selector.slice(1));
    }
    return String(el.tagName || "").toLowerCase() === selector.toLowerCase();
  }

  function selectorMatches(el, selector) {
    const parts = selector.trim().split(/\s+/);
    if (!singleMatches(el, parts[parts.length - 1])) return false;
    let ancestor = el.parentNode;
    for (let i = parts.length - 2; i >= 0; i -= 1) {
      while (ancestor && !singleMatches(ancestor, parts[i])) ancestor = ancestor.parentNode;
      if (!ancestor) return false;
      ancestor = ancestor.parentNode;
    }
    return true;
  }

  function find(rootEl, predicate) {
    if (predicate(rootEl)) return rootEl;
    for (const child of rootEl.children) {
      const hit = find(child, predicate);
      if (hit) return hit;
    }
    return null;
  }

  function makeElement(tag) {
    const el = {
      tagName: String(tag).toUpperCase(),
      id: "",
      className: "",
      style: { cssText: "" },
      dataset: {},
      attributes: new Map(),
      children: [],
      parentNode: null,
      shadowRoot: null,
      textContent: "",
      width: 0,
      height: 0,
      setAttribute(key, value) {
        this.attributes.set(key, String(value));
        if (key === "id") this.id = String(value);
        if (key === "class") this.className = String(value);
      },
      getAttribute(key) {
        return this.attributes.has(key) ? this.attributes.get(key) : null;
      },
      appendChild(child) {
        if (child.parentNode) child.remove();
        child.parentNode = this;
        this.children.push(child);
        return child;
      },
      append(...nodes) {
        for (const node of nodes) this.appendChild(node);
      },
      remove() {
        if (!this.parentNode) return;
        const index = this.parentNode.children.indexOf(this);
        if (index >= 0) this.parentNode.children.splice(index, 1);
        this.parentNode = null;
      },
      addEventListener() {},
      removeEventListener() {},
      attachShadow() {
        const shadow = makeElement("#shadow");
        this.shadowRoot = shadow;
        return shadow;
      },
      querySelector(selector) {
        const scope = this.shadowRoot || this;
        return find(scope, (node) => selectorMatches(node, selector));
      },
      getBoundingClientRect() {
        if (this.className === "bpa-takeover-chip") {
          return { width: 214, height: 34, top: 6, left: 0, right: 214, bottom: 40 };
        }
        return { width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 };
      },
      get isConnected() {
        let node = this;
        while (node.parentNode) node = node.parentNode;
        return node === root;
      },
    };
    return el;
  }

  const document = {
    documentElement: root,
    body,
    createElement(tag) {
      return makeElement(tag);
    },
    createElementNS(_ns, tag) {
      return makeElement(tag);
    },
    getElementById(id) {
      return find(root, (node) => node.id === id);
    },
  };

  const listeners = new Map();
  const window = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
  };

  return { document, window, root, listeners };
}

function installDom() {
  const dom = createFakeDom();
  const previous = {
    document: globalThis.document,
    window: globalThis.window,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  };
  const timers = new Map();
  let nextId = 0;
  globalThis.document = dom.document;
  globalThis.window = dom.window;
  globalThis.setTimeout = (fn, ms) => {
    nextId += 1;
    timers.set(nextId, { fn, ms });
    return nextId;
  };
  globalThis.clearTimeout = (id) => {
    timers.delete(id);
  };
  return {
    ...dom,
    timers,
    restore() {
      globalThis.document = previous.document;
      globalThis.window = previous.window;
      globalThis.setTimeout = previous.setTimeout;
      globalThis.clearTimeout = previous.clearTimeout;
    },
  };
}

let activeDom = null;

afterEach(() => {
  activeDom?.restore();
  activeDom = null;
});

describe("takeover overlay (lib/takeover-overlay.js)", () => {
  it("renders a non-interactive glowing frame with the working chip", () => {
    activeDom = installDom();
    const result = runTakeoverOverlay({
      action: "show",
      brand: "Browser plus",
      activity: "is working",
      iconUrl: "chrome-extension://abc/icons/icon48.png",
      ttlMs: 45000,
    });

    assert.equal(result.visible, true);
    const host = activeDom.document.getElementById("bpa-takeover-overlay-host");
    assert.ok(host, "overlay host exists");
    assert.match(host.style.cssText, /position:\s*fixed/);
    assert.match(host.style.cssText, /pointer-events:\s*none/);
    assert.match(host.style.cssText, /z-index:\s*2147483647/);
    assert.equal(activeDom.root.children.includes(host), true);

    const shadow = host.shadowRoot;
    const chip = shadow.querySelector(".bpa-takeover-chip");
    assert.ok(chip, "chip exists");
    assert.equal(chip.getAttribute("role"), "status");
    assert.equal(chip.getAttribute("aria-live"), "polite");
    assert.equal(chip.getAttribute("aria-label"), "Browser plus is working");

    const brandEl = shadow.querySelector("[data-bpa-takeover-brand]");
    const activityEl = shadow.querySelector("[data-bpa-takeover-activity]");
    assert.equal(brandEl.textContent, "Browser plus");
    assert.equal(activityEl.textContent, "is working");

    const img = shadow.querySelector(".bpa-takeover-icon img");
    assert.ok(img);
    assert.equal(img.getAttribute("src"), "chrome-extension://abc/icons/icon48.png");

    const outline = shadow.querySelector(".bpa-takeover-outline");
    assert.ok(outline);
    const d = outline.getAttribute("d");
    assert.match(d, /^M /);
    assert.match(d, /Q /);
    assert.match(shadow.children[0].textContent, /drop-shadow/);
    assert.match(shadow.children[0].textContent, /prefers-reduced-motion/);
    assert.equal(activeDom.timers.size, 1);
  });

  it("refreshes the existing overlay without duplicating it", () => {
    activeDom = installDom();
    runTakeoverOverlay({ brand: "Browser plus", activity: "is working", ttlMs: 45000 });
    const firstHost = activeDom.document.getElementById("bpa-takeover-overlay-host");
    const firstTimer = [...activeDom.timers.keys()][0];

    const second = runTakeoverOverlay({
      brand: "Browser plus",
      activity: "is scrolling the page…",
      ttlMs: 45000,
    });
    assert.equal(second.reused, true);
    assert.equal(activeDom.document.getElementById("bpa-takeover-overlay-host"), firstHost);
    assert.equal(activeDom.root.children.filter((el) => el.id === "bpa-takeover-overlay-host").length, 1);
    assert.equal(activeDom.timers.has(firstTimer), false, "previous expiry timer was replaced");
    assert.equal(activeDom.timers.size, 1);
    const shadow = firstHost.shadowRoot;
    assert.equal(shadow.querySelector("[data-bpa-takeover-activity]").textContent, "is scrolling the page…");
    assert.equal(shadow.querySelector(".bpa-takeover-chip").getAttribute("aria-label"), "Browser plus is scrolling the page…");
  });

  it("removes the overlay on hide and clears its timer", () => {
    activeDom = installDom();
    runTakeoverOverlay({ ttlMs: 45000 });
    assert.equal(activeDom.timers.size, 1);

    const hidden = runTakeoverOverlay({ action: "hide" });
    assert.equal(hidden.visible, false);
    assert.equal(activeDom.document.getElementById("bpa-takeover-overlay-host"), null);
    assert.equal(activeDom.timers.size, 0);

    // Hiding when nothing is shown is a harmless no-op.
    assert.equal(runTakeoverOverlay({ action: "hide" }).visible, false);
  });

  it("self-expires after the TTL when the service worker stops refreshing it", () => {
    activeDom = installDom();
    runTakeoverOverlay({ ttlMs: 1200 });
    const [entry] = activeDom.timers.values();
    assert.equal(entry.ms, 1200);
    entry.fn();
    assert.equal(activeDom.document.getElementById("bpa-takeover-overlay-host"), null);
  });

  it("clamps unsafe TTL values and strips control characters from chip text", () => {
    activeDom = installDom();
    runTakeoverOverlay({
      brand: "Browser\nplus",
      activity: "is\tworking",
      ttlMs: 999999999,
    });
    const host = activeDom.document.getElementById("bpa-takeover-overlay-host");
    assert.equal(host.shadowRoot.querySelector("[data-bpa-takeover-brand]").textContent, "Browser plus");
    assert.equal(host.shadowRoot.querySelector("[data-bpa-takeover-activity]").textContent, "is working");
    const [[, timer]] = [...activeDom.timers.entries()];
    assert.equal(timer.ms, 300000);
  });
});

describe("takeover activity wording (lib/takeover-activity.js)", () => {
  it("turns agent status updates into plain-English chip activity", () => {
    assert.equal(activityFromStatus("Thinking…"), "is thinking…");
    assert.equal(activityFromStatus("Using tool: browser_navigate"), "is opening a page…");
    assert.equal(activityFromStatus("Using tool: browser_click"), "is clicking on the page…");
    assert.equal(activityFromStatus("Using tool: browser_type"), "is filling a form field…");
    assert.equal(activityFromStatus("Using tool: browse_scroll"), "is scrolling the page…");
    assert.equal(activityFromStatus("Using tool: browser_snapshot"), "is reading the page…");
    assert.equal(activityFromStatus("Using tool: browse"), "is browsing the page…");
    assert.equal(activityFromStatus("Using tool: mcp__browse__click"), "is clicking on the page…");
    assert.equal(activityFromStatus("Running navigate_tab…"), "is opening a page…");
    assert.equal(activityFromStatus("Running fill_field…"), "is filling a form field…");
    assert.equal(activityFromStatus("Searching the web…"), "is searching the web…");
    assert.equal(activityFromStatus("Reading page…"), "is reading the page…");
    assert.equal(activityFromStatus("Switching to structured JSON mode…"), "is preparing a response…");
    assert.equal(activityFromStatus("Working…"), DEFAULT_TAKEOVER_ACTIVITY);
    assert.equal(activityFromStatus(""), DEFAULT_TAKEOVER_ACTIVITY);
  });

  it("turns the user's prompt into an initial task phrase", () => {
    assert.equal(activityFromPrompt("Book a stay at Seaside Inn"), "is working on “Book a stay at Seaside Inn”");
    assert.equal(activityFromPrompt("Please summarize this page"), "is working on “summarize this page”");
    assert.equal(activityFromPrompt(""), "is working on your request…");
    assert.equal(activityFromPrompt("a".repeat(200)).length <= 56 + "is working on “”".length, true);
    assert.match(activityFromPrompt("Book\n\tnow"), /Book now/);
  });

  it("names specific built-in browser tool actions", () => {
    assert.equal(
      activityForBackgroundTool("navigate_tab", { url: "https://www.seaside.example/rooms" }),
      "is opening seaside.example…",
    );
    assert.equal(activityForBackgroundTool("click_element"), "is clicking on the page…");
    assert.equal(activityForBackgroundTool("fill_field"), "is filling a form field…");
    assert.equal(activityForBackgroundTool("scroll_page"), "is scrolling the page…");
    assert.equal(activityForBackgroundTool("unknown_tool"), "is using unknown tool…");
  });

  it("sanitizes control characters and caps activity length", () => {
    assert.equal(sanitizeTakeoverActivity("  Opening\n\tthe   page  "), "Opening the page");
    assert.equal(sanitizeTakeoverActivity(""), "");
    const capped = sanitizeTakeoverActivity("word ".repeat(50), 24);
    assert.equal(capped.length <= 24, true);
    assert.match(capped, /…$/);
  });

  it("keeps tool activity free of surrounding whitespace", () => {
    assert.equal(activityForTool("  browser_click  "), "is clicking on the page…");
    assert.equal(activityForTool(""), "");
  });
});

describe("background takeover wiring", () => {
  const background = readFileSync(path.join(REPO_ROOT, "background.js"), "utf8");
  const sidepanel = readFileSync(path.join(REPO_ROOT, "sidepanel.js"), "utf8");

  it("injects the shared overlay during agent tab takeovers", () => {
    assert.match(background, /import \{ runTakeoverOverlay \} from "\.\/lib\/takeover-overlay\.js"/);
    assert.match(background, /import \{[\s\S]*?DEFAULT_TAKEOVER_ACTIVITY[\s\S]*?\} from "\.\/lib\/takeover-activity\.js"/);
    assert.match(background, /brand:\s*"Browser plus"/);
    assert.match(background, /activity:\s*takeoverActivity \|\| DEFAULT_TAKEOVER_ACTIVITY/);
    assert.match(background, /func:\s*runTakeoverOverlay/);
    assert.match(background, /showTakeoverOverlay\(tab\)\.catch/);
    assert.match(background, /focusNewAgentTab[\s\S]*?showTakeoverOverlay/);
    assert.match(background, /function focusTab[\s\S]*?showTakeoverOverlay/);
    assert.match(background, /function executeBrowserTool[\s\S]*?showTakeoverOverlay/);
  });

  it("accepts activity updates from the Side Panel and refreshes live overlays", () => {
    assert.match(background, /message\?\.type === "AGENT_ACTIVITY"/);
    assert.match(background, /async function setTakeoverActivity[\s\S]*?refreshTakeoverOverlays\(\)/);
    assert.match(background, /setTakeoverActivity\(activityForBackgroundTool\(toolName, args\)\)/);
    assert.match(background, /if \(!active\) \{[\s\S]*?takeoverActivity = DEFAULT_TAKEOVER_ACTIVITY/);
    assert.match(sidepanel, /type: "AGENT_ACTIVITY"/);
    assert.match(sidepanel, /setAgentActivity\(activityFromPrompt\(displayPrompt \?\? rawPrompt\)\)/);
    assert.match(sidepanel, /setAgentActivity\(activityFromStatus\(payload\.text\)\)/);
    assert.match(sidepanel, /is waiting for your approval…/);
    assert.match(sidepanel, /is writing a response…/);
  });

  it("re-applies on navigation and clears when the agent run ends", () => {
    assert.match(background, /TAKEOVER_TABS_KEY/);
    assert.match(background, /refreshTakeoverOverlayForTab\(tab\)\.catch/);
    assert.match(background, /changeInfo\.url \|\| changeInfo\.status === "complete"/);
    assert.match(background, /if \(!active\) \{[\s\S]*?clearTakeoverOverlays\(\)\.catch/);
    assert.match(background, /refreshTakeoverOverlays\(\)\.catch/);
    assert.match(background, /chrome\.tabs\.onRemoved[\s\S]*?hideTakeoverOverlay/);
  });
});
