/**
 * Browse Plus Agent - content script injected into T3 Code frames.
 *
 * It listens for active-tab updates published by the service worker and
 * writes a context tag at the top of the T3 Code prompt, preserving whatever
 * the user already typed below it.
 *
 * Supported composers:
 *  - <textarea> (React controlled inputs need the native value setter)
 *  - [contenteditable="true"] / Lexical / ProseMirror (via execCommand + events)
 *
 * No imports: MV3 content scripts are classic scripts. Keep DEFAULTS and the
 * tag helpers in sync with lib/config.js.
 */
(() => {
  "use strict";

  const DEFAULTS = {
    mode: "native",
    t3Url: "http://127.0.0.1:3773",
    autoSync: true,
    tagTemplate: '[Active Tab: "{title}" ({url})]',
  };

  /** Generic fallback when the user changed the template after injecting an old tag. */
  const GENERIC_TAG_PATTERN = /^\[Active Tab:[^\n]*?\][ \t]*\n?/;

  const PROMPT_SELECTORS = [
    "textarea",
    '[contenteditable="true"]',
    '[role="textbox"]',
    ".ProseMirror",
    ".ContentEditable__root",
  ];

  const MAX_RETRIES = 20;
  const RETRY_BASE_MS = 250;
  const RETRY_MAX_MS = 3000;
  const TYPING_GRACE_MS = 700;
  const MAX_TITLE_LENGTH = 200;

  const state = {
    settings: { ...DEFAULTS },
    /** Stamp of the last active-tab payload handled (dedupe). */
    lastStamp: 0,
    /** { tab, reason } waiting to be injected. */
    pending: null,
    retries: 0,
    retryTimer: 0,
    observer: null,
    /** Timestamp of the last real user input, to avoid fighting the typist. */
    lastUserInput: 0,
    /** True while we dispatch synthetic events, so they are not mistaken for user input. */
    selfDispatch: false,
    /** Port to background service worker for active-tab push updates. */
    bgPort: null,
  };

  init();

  // -------------------------------------------------------------------------
  // Bootstrap
  // -------------------------------------------------------------------------

  function isTrustedSidePanelEmbed(configuredT3Url) {
    // Only run inside a direct iframe hosted by THIS extension's side panel.
    if (window.top === window.self) return false;
    const extOrigin = chrome.runtime.getURL("").replace(/\/$/, "");
    const ancestors = window.location.ancestorOrigins;
    if (!ancestors || ancestors.length !== 1 || ancestors[0] !== extOrigin) {
      return false;
    }
    try {
      const targetOrigin = new URL(configuredT3Url || DEFAULTS.t3Url).origin;
      return window.location.origin === targetOrigin;
    } catch {
      return false;
    }
  }

  async function init() {
    try {
      const stored = await chrome.storage.sync.get(DEFAULTS);
      state.settings = { ...DEFAULTS, ...stored };
    } catch (error) {
      console.warn("[Browse Plus Agent] Could not read settings:", error);
      return;
    }

    if (state.settings.mode !== "embed" || !isTrustedSidePanelEmbed(state.settings.t3Url)) {
      return;
    }

    // Track human input (capture phase sees events from every composer).
    document.addEventListener("input", markUserInput, true);
    document.addEventListener("keydown", markUserInput, true);
    document.addEventListener("compositionstart", markUserInput, true);

    chrome.storage.onChanged.addListener(onStorageChanged);
    chrome.runtime.onMessage.addListener(onRuntimeMessage);
    connectBackgroundPort();

    // Start on a fresh projectless thread once inside the side panel iframe.
    maybeStartNewThread();

    // Catch up when T3 Code loads after the tab event already happened.
    await requestCurrentActiveTab();
  }

  function connectBackgroundPort() {
    if (state.bgPort) return;
    try {
      const port = chrome.runtime.connect({ name: "embed-content" });
      state.bgPort = port;
      port.onMessage.addListener((message) => {
        if (message?.type === "INJECT_ACTIVE_TAB" && message.tab) {
          handleIncomingTab(message.tab, Boolean(message.force));
        }
      });
      port.onDisconnect.addListener(() => {
        if (state.bgPort === port) state.bgPort = null;
        if (state.settings.mode === "embed") {
          setTimeout(connectBackgroundPort, 1000);
        }
      });
    } catch {
      state.bgPort = null;
    }
  }

  async function requestCurrentActiveTab() {
    try {
      const res = await chrome.runtime.sendMessage({ type: "GET_ACTIVE_TAB" });
      const tab = res?.tab;
      if (tab?.url) {
        handleIncomingTab(tab, Boolean(tab.force));
      }
    } catch (error) {
      console.warn("[Browse Plus Agent] Could not request active tab:", error);
    }
  }

  function handleIncomingTab(tab, force = false) {
    if (!tab?.url) return;
    if (tab.stamp && tab.stamp === state.lastStamp) return;
    if (tab.stamp) state.lastStamp = tab.stamp;
    if (force || tab.force || state.settings.autoSync) {
      queueInjection(tab, force || tab.force ? "manual" : tab.reason || "auto");
    }
  }

  // -------------------------------------------------------------------------
  // Event sources
  // -------------------------------------------------------------------------

  function markUserInput() {
    if (state.selfDispatch) return;
    state.lastUserInput = Date.now();
  }

  /**
   * Check whether a DOM element is actually rendered and visible on screen.
   */
  function isElementVisible(element) {
    if (!element || !element.isConnected) return false;
    const rect = element.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return false;
    const style = getComputedStyle(element);
    return (
      style.visibility !== "hidden" &&
      style.display !== "none" &&
      Number(style.opacity) !== 0
    );
  }

  /**
   * When T3 Code opens inside the side panel iframe on the "What should we build?"
   * screen, click "or start without a project" once so the panel starts on a
   * fresh projectless thread.
   */
  function maybeStartNewThread() {
    const WITHOUT_PROJECT_RE = /\bstart\s+without\s+a\s+project\b/i;
    const TIMEOUT_MS = 12000;
    let done = false;
    let observer = null;
    let stopTimer = 0;

    const finish = () => {
      done = true;
      observer?.disconnect();
      observer = null;
      clearTimeout(stopTimer);
    };

    const tryClick = () => {
      if (done) return true;
      const candidates = document.querySelectorAll('button, [role="button"], a');
      for (const el of candidates) {
        if (el.disabled || !isElementVisible(el)) continue;
        const label = [
          el.getAttribute("aria-label"),
          el.getAttribute("title"),
          el.textContent,
        ]
          .filter(Boolean)
          .join(" ")
          .trim();
        if (WITHOUT_PROJECT_RE.test(label)) {
          finish();
          el.click();
          // Re-inject the active tab once the projectless composer settles.
          setTimeout(async () => {
            if (!state.settings.autoSync) return;
            try {
              const res = await chrome.runtime.sendMessage({ type: "GET_ACTIVE_TAB" });
              const tab = res?.tab;
              if (tab?.url) queueInjection(tab, "auto");
            } catch {
              /* ignore */
            }
          }, 300);
          return true;
        }
      }
      return false;
    };

    if (tryClick()) return;

    if (document.documentElement) {
      observer = new MutationObserver(() => {
        tryClick();
      });
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["class", "style", "hidden", "disabled"],
      });
    }

    stopTimer = setTimeout(finish, TIMEOUT_MS);
  }

  function onStorageChanged(changes, area) {
    if (area !== "sync") return;
    for (const [key, { newValue }] of Object.entries(changes)) {
      if (key in DEFAULTS) state.settings[key] = newValue;
    }
  }

  function onRuntimeMessage(message) {
    if (message?.type === "INJECT_ACTIVE_TAB" && message.tab) {
      handleIncomingTab(message.tab, Boolean(message.force));
    }
  }

  // -------------------------------------------------------------------------
  // Scheduling & retry
  // -------------------------------------------------------------------------

  function queueInjection(tab, reason) {
    state.pending = { tab, reason };
    state.retries = 0;
    attemptInjection();
  }

  function attemptInjection() {
    clearTimeout(state.retryTimer);
    const pending = state.pending;
    if (!pending) return;

    // Never overwrite mid-keystroke; retry once the user pauses. Manual wins.
    if (pending.reason !== "manual" && Date.now() - state.lastUserInput < TYPING_GRACE_MS) {
      state.retryTimer = setTimeout(attemptInjection, TYPING_GRACE_MS);
      return;
    }

    const prompt = findPrompt();
    if (!prompt) {
      scheduleRetry();
      return;
    }

    const ok = inject(prompt, pending.tab);
    if (!ok) {
      scheduleRetry();
      return;
    }

    state.pending = null;
    state.retries = 0;
    stopObserver();
    notifySidePanel({ ok: true, reason: pending.reason, tab: pending.tab });
  }

  function scheduleRetry() {
    if (state.retries >= MAX_RETRIES) {
      state.pending = null;
      stopObserver();
      notifySidePanel({ ok: false, reason: "prompt-not-found" });
      return;
    }

    // Exponential backoff capped at 3s: 250, 500, 1000, 2000, 3000, 3000...
    const delay = Math.min(RETRY_BASE_MS * 2 ** Math.min(state.retries, 5), RETRY_MAX_MS);
    state.retries += 1;
    watchForPrompt();
    state.retryTimer = setTimeout(attemptInjection, delay);
  }

  /** Re-check as soon as T3 Code mounts the composer in the DOM. */
  function watchForPrompt() {
    if (state.observer || !document.documentElement) return;
    state.observer = new MutationObserver(() => {
      if (!state.pending) return;
      clearTimeout(state.retryTimer);
      state.retryTimer = setTimeout(attemptInjection, 150);
    });
    state.observer.observe(document.documentElement, { childList: true, subtree: true });
  }

  function stopObserver() {
    state.observer?.disconnect();
    state.observer = null;
  }

  function notifySidePanel(payload) {
    chrome.runtime
      .sendMessage({ type: "CONTENT_INJECT_STATUS", ...payload })
      .catch(() => {
        /* Panel closed: nobody is listening. */
      });
  }

  // -------------------------------------------------------------------------
  // Finding the prompt field
  // -------------------------------------------------------------------------

  function findPrompt() {
    const seen = new Set();
    const candidates = [];

    for (const selector of PROMPT_SELECTORS) {
      for (const element of document.querySelectorAll(selector)) {
        if (seen.has(element)) continue;
        seen.add(element);
        if (isUsablePrompt(element)) candidates.push(element);
      }
    }

    candidates.sort((a, b) => scorePrompt(b) - scorePrompt(a));
    return candidates[0] ?? null;
  }

  function isUsablePrompt(element) {
    if (element instanceof HTMLTextAreaElement) {
      if (element.disabled || element.readOnly) return false;
    } else if (element instanceof HTMLInputElement) {
      return false; // An input is almost never the chat prompt.
    } else if (!(element.isContentEditable || element.getAttribute("role") === "textbox")) {
      return false;
    }

    const rect = element.getBoundingClientRect();
    if (rect.width < 60 || rect.height < 16) return false;

    const style = getComputedStyle(element);
    if (style.visibility === "hidden" || style.display === "none" || Number(style.opacity) === 0) {
      return false;
    }
    return true;
  }

  /**
   * Chat composers live at the bottom of the viewport. Prefer large editable
   * fields near the bottom, and de-prioritize search boxes.
   */
  function scorePrompt(element) {
    const rect = element.getBoundingClientRect();
    let score = rect.top + rect.width * 0.1;

    if (element instanceof HTMLTextAreaElement) score += 500;
    if (element.matches('.ProseMirror, .ContentEditable__root, [contenteditable="true"]')) score += 400;
    if (rect.bottom > window.innerHeight * 0.6) score += 600;

    const label = `${element.getAttribute("aria-label") || ""} ${element.getAttribute("placeholder") || ""}`;
    if (/prompt|message|ask|type|scrivi|messaggio/i.test(label)) score += 300;
    if (/search|cerca/i.test(label)) score -= 800;

    return score;
  }

  // -------------------------------------------------------------------------
  // Injection
  // -------------------------------------------------------------------------

  /**
   * Neutralize control characters, quotes, brackets, and parentheses so a
   * page title cannot inject a fake "(...)" URL group or break out of the tag.
   */
  function sanitizeTabTitle(rawTitle) {
    return String(rawTitle ?? "")
      .replace(/[\u0000-\u001F\u007F]/g, " ")
      .replace(/["()[\]\\]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, MAX_TITLE_LENGTH);
  }

  function sanitizeTabUrl(rawUrl) {
    const raw = String(rawUrl ?? "").replace(/[\u0000-\u0020\u007F]+/g, "").trim();
    if (!raw) return "";
    let normalized;
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
      normalized = parsed.href;
    } catch {
      return "";
    }
    return normalized
      .replaceAll('"', "%22")
      .replaceAll("(", "%28")
      .replaceAll(")", "%29")
      .replaceAll("[", "%5B")
      .replaceAll("]", "%5D");
  }

  function formatTag(tab) {
    const title = sanitizeTabTitle(tab.title);
    const url = sanitizeTabUrl(tab.url);
    const template = String(state.settings.tagTemplate || DEFAULTS.tagTemplate).replace(/[\r\n]+/g, " ");
    return template
      .replaceAll("{title}", title)
      .replaceAll("{url}", url);
  }

  function tagPattern() {
    const template = String(state.settings.tagTemplate || DEFAULTS.tagTemplate).replace(/[\r\n]+/g, " ");
    const escaped = escapeRegExp(template)
      .replace(/\\\{title\\\}/g, "[^\\n]*?")
      .replace(/\\\{url\\\}/g, "[^\\n]*?");
    return new RegExp(`^${escaped}[ \\t]*\\n?`);
  }

  function inject(prompt, tab) {
    const tag = formatTag(tab);
    const pattern = tagPattern();

    try {
      if (prompt instanceof HTMLTextAreaElement) {
        return injectIntoTextarea(prompt, tag, pattern);
      }
      if (prompt.isContentEditable || prompt.getAttribute("role") === "textbox") {
        return injectIntoEditable(prompt, tag, pattern);
      }
    } catch (error) {
      console.warn("[Browse Plus Agent] Injection failed:", error);
    }
    return false;
  }

  /**
   * Replace the leading tag (if any) and keep the rest of the user's text.
   * Returns the remaining text, untouched when no tag is present.
   */
  function stripExistingTag(text, pattern) {
    const match = pattern.exec(text) ?? GENERIC_TAG_PATTERN.exec(text);
    if (!match || match.index !== 0) return text;
    return text.slice(match[0].length).replace(/^\n/, "");
  }

  // --- textarea -------------------------------------------------------------

  function injectIntoTextarea(element, tag, pattern) {
    const current = element.value;
    const rest = stripExistingTag(current, pattern);
    const next = `${tag}\n${rest}`;
    if (next === current) return true;

    const focused = document.activeElement === element;
    const start = element.selectionStart ?? 0;
    const end = element.selectionEnd ?? 0;

    const removed = current.length - rest.length;
    const inserted = tag.length + 1;

    setNativeValue(element, next);
    dispatchInput(element, tag);

    if (focused) {
      // Keep the caret relative to the user's text after the prefix changed.
      const adjust = (position) =>
        position <= removed ? inserted : position - removed + inserted;
      element.setSelectionRange(adjust(start), adjust(end));
    }
    return true;
  }

  /**
   * React (and similar frameworks) track the value on the DOM node: assigning
   * `element.value` directly is ignored. Call the prototype setter instead,
   * then fire a bubbling `input` event.
   */
  function setNativeValue(element, value) {
    const prototype =
      element instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
    if (setter) setter.call(element, value);
    else element.value = value;
  }

  function dispatchInput(element, data) {
    state.selfDispatch = true;
    try {
      element.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          composed: true,
          inputType: "insertText",
          data,
        }),
      );
    } finally {
      state.selfDispatch = false;
    }
  }

  // --- contenteditable / Lexical / ProseMirror -------------------------------

  function injectIntoEditable(element, tag, pattern) {
    const current = element.innerText ?? element.textContent ?? "";
    const rest = stripExistingTag(current, pattern);
    const next = `${tag}\n${rest}`;
    if (next === current) return true;

    // execCommand fires real input events; mark them as ours so they do not
    // count as user typing (which would postpone the next auto-sync update).
    state.selfDispatch = true;
    try {
      element.focus({ preventScroll: true });

      const selection = window.getSelection();
      if (!selection) return false;

      // Select everything, then let the editor itself replace the selection.
      // execCommand goes through the browser editing pipeline, so Lexical and
      // ProseMirror receive proper beforeinput/input events.
      const range = document.createRange();
      range.selectNodeContents(element);
      selection.removeAllRanges();
      selection.addRange(range);

      let handled = false;
      try {
        handled = document.execCommand("insertText", false, next);
      } catch {
        handled = false;
      }

      if (!handled) {
        // Last-resort fallback for plain contenteditable elements.
        element.textContent = next;
        element.dispatchEvent(
          new InputEvent("beforeinput", {
            bubbles: true,
            composed: true,
            inputType: "insertText",
            data: next,
          }),
        );
        element.dispatchEvent(
          new InputEvent("input", {
            bubbles: true,
            composed: true,
            inputType: "insertText",
            data: next,
          }),
        );
      }
    } finally {
      state.selfDispatch = false;
    }
    return true;
  }

  function escapeRegExp(value) {
    // Braces are escaped too, so {title}/{url} can be replaced with \{[^]*\}
    // style patterns after escaping the template.
    return String(value).replace(/[.*+?^${}()|[\]\\{}]/g, "\\$&");
  }
})();
