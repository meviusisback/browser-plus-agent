/**
 * Page-level Alt+I forwarder.
 *
 * Ardia's shell does not dispatch extension command shortcuts, so a command
 * can't reach the Side Panel while a page has focus there. This content script
 * listens for Alt+I and asks the background worker to focus the Side Panel
 * composer. It never reads or sends page content - only the fixed message.
 *
 * The key is intentionally fixed (matching the "focus-sidebar" extension
 * command); the configurably bound in-panel shortcut lives in sidepanel.js.
 */
(() => {
  const SEND_COOLDOWN_MS = 300;
  let lastSentAt = 0;

  document.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || event.isComposing || event.repeat) return;
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const isI = event.code === "KeyI" || String(event.key || "").toLowerCase() === "i";
    if (!isI) return;

    const now = Date.now();
    if (now - lastSentAt < SEND_COOLDOWN_MS) return;
    lastSentAt = now;

    // Let the page keep its own Alt+I if a handler already claimed it; we only
    // checked defaultPrevented above, so stop any default dead-key insertion.
    event.preventDefault();
    try {
      chrome.runtime.sendMessage({ type: "PAGE_FOCUS_COMPOSER" }).catch(() => {});
    } catch {
      /* extension context went away (reload/update) */
    }
  });
})();
