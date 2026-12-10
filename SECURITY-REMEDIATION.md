# Security Remediation Brief

**Repository:** `browse-plus-agent` (Chrome MV3 extension + zero-dependency Node bridge)
**Baseline:** HEAD `0806ba3`
**Source of findings:** four-way security review (access control, taint analysis, logic/crypto/concurrency, supply chain), cross-validated against source.

Line numbers are from the baseline commit and **will shift** as you edit. Always locate code by the cited symbol/function first, line number second.

---

## Ground rules for the implementing agent

1. Read the relevant files fully before editing. Do not guess at surrounding behavior.
2. Keep the project **zero-dependency**. Do not add npm packages.
3. Do not weaken any existing check (Origin/Host/Bearer validation, argument allowlists, origin scoping, confirmation gates). Fixes must be strictly hardening.
4. Preserve user-facing behavior unless the item explicitly says otherwise. If a change alters behavior, update `README.md`.
5. Run `npm test` and `npm run check` after every batch. Add regression tests to `scripts/test.mjs` where the item gives a testable acceptance criterion.
6. Do not edit files in `dist/`; the only action there is deleting the stale archive (P1-5).
7. Work in priority order. Commit one logical fix per commit with a message like `fix(security): <ID> <short description>`.

**Definition of done:** every item below is either implemented with its acceptance criterion met, or explicitly deferred with a written reason in this file. `npm test` and `npm run check` pass.

---

## Priority overview

| Priority | ID | Item |
|---|---|---|
| P0 | M1 | T3 session cookie forced to `SameSite=None` for the whole embed session |
| P0 | M2 | Tool confirmation hides the real target when the model passes `index` |
| P1 | L1 | `--rotate-token` does not revoke the live token |
| P1 | L5 | API keys / bridge token readable by content scripts via `chrome.storage.local` |
| P1 | L6 | Bridge token attached to an unvalidated `bridgeUrl` (plaintext allowed) |
| P1 | L7 | Privileged message gate checks `sender.tab` instead of sender origin |
| P1 | L2 | Stale release ZIP ships the pre-hardening build |
| P2 | L3 | Embed DNR rule removes the whole CSP header |
| P2 | L4 | Over-broad host permissions |
| P2 | L8 | Any Chrome extension accepted by the bridge origin check by default |
| P2 | L9 | Sensitive-field redaction misses `pin`, `otp`, etc. |
| P2 | L10 | Prompt-injection delimiters are spoofable |
| P2 | L11 | Session ID not bound to the agent on automatic fallback |
| P2 | L12 | Stale agent-run lease (180 s) hijacks tab focus |
| P2 | L13 | Bridge token inherited by spawned agent processes |
| P2 | L14 | No rate/concurrency limits on the bridge |
| P2 | L15 | Non-atomic token-file creation |
| P2 | L16 | Duplicate `requestId` aborts the wrong run |
| P2 | L17 | Warmup/cooldown interleaving |
| P3 | I1–I4 | Informational items and the `fs` bug |

---

## P0

### M1. Stop leaving the T3 session cookie at `SameSite=None`

**Where:** `background.js` — `upgradeCookieForIframe` (`details` at the `chrome.cookies.set` call, `sameSite: "no_restriction"`), `restoreT3Cookies`, `syncT3Cookies`, the `chrome.cookies.onChanged` listener, and the `embed-panel` `onConnect`/`onDisconnect` pair. `sidepanel.js` — the embed port lifecycle.

**Problem:** while Embedded Web UI mode is open, the real `t3_session*` cookie is rewritten to `SameSite=None; Secure`. Any site the user visits can then make cross-site requests to the T3 origin carrying that session. The cookie is restored only when the port disconnects or on next startup, so hiding the panel or a crash leaves the downgrade in place.

**Required change (minimum acceptable):**
1. Add a `visibilitychange` handler in `sidepanel.js`: when the document becomes hidden and embed mode is active, ask the background to restore the T3 cookies immediately.
2. Add a `chrome.alarms` fallback in `background.js` that restores cookies if the embed port stays disconnected for more than a short grace period, and clear the alarm on restore.
3. Only upgrade cookies for a **loopback** T3 origin by default. If a remote origin must be supported, require an explicit setting (default off) and document it in `README.md`.
4. Keep the existing exact-host / `t3_session*` name filtering and the originals map; do not remove the restore path.

**Preferred (if feasible without new deps):** set `partitionKey` on the cookie (CHIPS) instead of changing the global cookie, when the Chrome version supports it.

**Acceptance:**
- Hiding/closing the side panel restores the cookie attributes within a few seconds.
- With a remote (non-loopback) `t3Url`, no cookie is rewritten unless the opt-in setting is enabled.
- Existing originals are still restored on browser startup.
- Manual test: open embed mode with a local T3, check DevTools → Application → Cookies, hide the panel, confirm `SameSite` returns to its original value.

---

### M2. Confirmation dialog must show what will actually be clicked/filled

**Where:** `sidepanel.js` — `formatToolActionSummary` (the `click_element` and `fill_field` branches). Executor: `background.js` — `click_element` and `fill_field` inside `runBrowserTool`.

**Problem:** the executor resolves `args.index` first (`[data-bpa-idx="N"]`), but the summary ignores `index`, so a prompt-injected model call `click_element {index: 7}` is shown as “Click element (unspecified)”. The human confirmation is the last defense against prompt injection.

**Required change:**
1. Never render “(unspecified)” / “form field” for a mutating call. Always include `index` when present: e.g. `Click element #7` / `Fill field #7`.
2. Preferred: before showing the dialog, ask the background for a read-only description of the target element (`tagName`, visible text, `aria-label`, input type) and display it. Add a message type such as `DESCRIBE_ELEMENT` handled in `background.js` using `chrome.scripting.executeScript` with a read-only function.
3. If the description cannot be resolved, show the full arguments JSON in the detail line instead of an empty string.

**Acceptance:**
- A `click_element {index: 7}` confirmation shows the index and, when available, the element label.
- A `fill_field {index: 3, value: "x"}` confirmation shows the index, the field description, and the value.
- No mutating confirmation renders an empty/unspecified target.

---

## P1

### L1. Make token rotation actually revoke the old token

**Where:** `bridge/server.mjs` — `loadOrCreateBridgeToken` (`--rotate-token`), `BRIDGE_AUTH` / `BRIDGE_TOKEN_BUF`, `server.listen`.

**Problem:** `--rotate-token` writes a new token file, then the new process fails to bind the already-used port; the running bridge keeps accepting the old token.

**Required change (choose one):**
- **Option A (simplest):** before rotating, probe whether `PORT` is already in use. If it is, print a clear error and exit **without modifying the token file**.
- **Option B:** support `SIGHUP`: re-read the token file, update the in-memory token buffer (make it `let`), and log that rotation is live.

Either way, document in `README.md` that rotation requires restarting the bridge unless SIGHUP is used.

**Acceptance:**
- Running `node bridge/server.mjs --rotate-token` while a bridge is live does not leave the on-disk token different from the token the live process accepts.
- After a restart the new token is required (old token gets 401).

---

### L5. Move secrets out of content-script reach

**Where:** `lib/config.js` (`API_KEYS_KEY`, `BRIDGE_TOKEN_KEY`, `USER_PROFILE_KEY`), `background.js` service-worker startup, `content.js` (`chrome.storage.local.get(ACTIVE_TAB_KEY)` and the ACTIVE_TAB publish path).

**Problem:** `chrome.storage.local` defaults to `TRUSTED_AND_UNTRUSTED_CONTEXTS`, so the content script injected into the T3 iframe shares the same storage area as the API keys, bridge token, and user profile.

**Required change:**
1. At service-worker startup: `chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" })`.
2. `content.js` must no longer read `chrome.storage.local` for the active tab. Deliver the active tab via `chrome.tabs.sendMessage` from the background whenever it changes, and let the content script request the current value on init (`{ type: "GET_ACTIVE_TAB" }`).
3. Do not move the secrets into `storage.session` blindly; verify each consumer still works after the access-level change.

**Acceptance:**
- In the T3 iframe content script, `chrome.storage.local.get("apiKeys")` resolves to `{}` (or throws), not the key material.
- Active-tab context still updates in the side panel / content script flow.
- `npm test` passes.

---

### L6. Never send the bridge token to a non-loopback / plaintext origin

**Where:** `sidepanel.js` (`bridgeHeaders` and its callers), `options.js` (`confirmOriginChange`, save/scan paths), `lib/config.js` (URL normalization).

**Problem:** the bearer token is attached to whatever `bridgeUrl` holds. A synced/typo'd `http://` value sends the token in cleartext, and automatic scans do not go through the origin-change confirmation.

**Required change:**
1. Add an `isLoopbackBridge(url)` helper (allow only `http:` on `127.0.0.1`, `localhost`, `::1`, `[::1]`, or `https:`).
2. Attach `Authorization` only when `isLoopbackBridge(bridgeUrl)` is true.
3. Require `https:` for non-loopback `openaiBaseUrl` / `bridgeUrl`, or add a second explicit “send secrets over plaintext” confirmation.
4. Apply the confirmation to automatic scan paths as well as Save.

**Acceptance:**
- With `bridgeUrl = "http://192.168.1.10:4773"`, no Authorization header is sent.
- With `bridgeUrl = "http://127.0.0.1:4773"`, requests still work.
- A plaintext remote URL cannot be saved without an explicit warning/confirmation.

---

### L7. Authorize privileged messages by sender origin, not `sender.tab`

**Where:** `background.js` — `chrome.runtime.onMessage` gate and `chrome.runtime.onConnect` (`embed-panel`) gate.

**Problem:** `sender?.id !== chrome.runtime.id || sender?.tab` is intended to exclude content scripts, but a content script in an iframe hosted by the side panel has no `sender.tab`. Today no page→content-script channel exists, so it is defense-in-depth.

**Required change:** add a single helper and use it in both gates:

```js
function isTrustedExtensionPage(sender) {
  const extOrigin = new URL(chrome.runtime.getURL("")).origin;
  return sender?.id === chrome.runtime.id
    && !sender?.tab
    && sender?.origin === extOrigin
    && typeof sender?.url === "string"
    && sender.url.startsWith(chrome.runtime.getURL(""));
}
```

Verify with a quick manual test that the side panel still connects and sends messages.

**Acceptance:** side panel works unchanged; a message forged from a content-script context is rejected.

---

### L2. Remove the stale release ZIP

**Where:** `dist/browse-plus-agent-1.0.0.zip` (git-ignored).

**Problem:** it predates the hardening: static content scripts without the ancestor-origin gate, a global header-stripping DNR rule, and missing runtime files.

**Required change:** delete the archive. After the other fixes, regenerate with `npm run package` and verify:
- archived `manifest.json` matches the source manifest,
- archived `rules.json` matches the source (`[]`),
- no static `modifyHeaders` rules,
- every file listed by `scripts/package.mjs` is present.

Consider a check in `scripts/check.mjs` that fails if a `dist/*.zip` exists and differs from the current tree.

**Acceptance:** no stale ZIP in the workspace; a freshly built ZIP matches the source.

---

## P2

### L3. Don't persist the CSP-removal rule across restarts
**Where:** `background.js` `syncEmbedDnrRules`.
**Change:** use `chrome.declarativeNetRequest.updateSessionRules` (with `getSessionRules`) instead of `updateDynamicRules` where possible, so the rule dies with the browser session. Keep the exact-origin + `initiatorDomains: [chrome.runtime.id]` + `sub_frame` scoping. Add a comment that the whole CSP header is removed, not just `frame-ancestors`.
**Acceptance:** after a browser restart no rule remains; embed mode still renders.

### L4. Narrow host permissions
**Where:** `manifest.json`.
**Change:** this is a product decision. If approved, remove `http://*/*` and `https://*/*`, keep loopback + `https://app.t3.codes/*`, and add `optional_host_permissions` for custom backends, requested when the user configures them. Keep `activeTab` for page capture where possible.
**Acceptance:** all documented flows still work after granting optional permissions; `chrome.permissions.request` is wired.

### L8. Require the extension ID for bridge browser origins
**Where:** `bridge/server.mjs` `isAllowedOrigin`.
**Change:** when `BPA_ALLOWED_EXTENSION_ID` is unset, log a startup warning and keep the current behavior, or (preferred) require the env var for browser-origin requests. Document pairing in `README.md`.
**Acceptance:** the documented setup still works; the warning/requirement is visible.

### L9. Extend sensitive-field detection
**Where:** `background.js` `SENSITIVE_AUTOCOMPLETE_SOURCE` / `SENSITIVE_FIELD_NAME_SOURCE`.
**Change:** add `pin`, `otp`, `totp`, `mfa`, `security[_ -]?code`, `iban`, `routing`, `account[_ -]?number`, `csc`; honor `inputmode="numeric"` combined with one-time-code-like names. For `fill_field`, refuse non-textual input types unless explicitly a select/textarea/contenteditable.
**Acceptance:** an input named `otp` or `pin` is redacted from page snapshots and refused by `fill_field`.

### L10. Make prompt-injection delimiters unspoofable
**Where:** `sidepanel.js` `sanitizeUntrustedBlock` and the snapshot wrapper.
**Change:** strip zero-width/format characters and collapse whitespace before matching; encode `[`/`]` in page-derived text (or use a random per-message nonce around the block) so no tag-like token can be forged.
**Acceptance (add tests):** `[ /Untrusted Page Snapshot]`, `[\u200B/Untrusted Page Snapshot]`, and `[/Untrusted Page Snapshot]` are all neutralized.

### L11. Bind session IDs to their agent
**Where:** `sidepanel.js` `sendMessage` / `getEffectiveActiveAgentId` / session persistence.
**Change:** keep `sessionId` per agent (or store the owning `agentId` and clear the session whenever the effective agent changes, including automatic fallback). Never pass an OpenCode session id to Hermes via `--resume`.
**Acceptance:** switching agents by fallback starts a fresh session; explicit switch behavior is unchanged.

### L12. Clear the agent-run lease when the panel goes away
**Where:** `sidepanel.js` `pagehide`; `background.js` `setAgentRunState` / `isAgentRunActive` / tab focus logic.
**Change:** send `AGENT_RUN_STATE { active: false }` on `pagehide`/`beforeunload`; require a live heartbeat/port (not just a timestamp) or shorten the 180 s lease.
**Acceptance:** after closing the panel mid-run, new tabs are not auto-focused.

### L13. Scrub the bridge token from child environments
**Where:** `bridge/server.mjs` `buildEnv` / `RUNTIME_ENV` / `childEnv`.
**Change:** build a per-child env copy that deletes `BPA_BRIDGE_TOKEN` and `BPA_BRIDGE_TOKEN_FILE`; keep `OPENCODE_PASSWORD` only for the OpenCode server-backed child.
**Acceptance:** `env` of a spawned agent does not contain the bridge token.

### L14. Add concurrency and rate limits
**Where:** `bridge/server.mjs` `/api/chat`, `/api/discover`, SSE writes.
**Change:** cap concurrent chats (e.g. 4, return 429 beyond), rate-limit forced discovery, and honor `res.write()` backpressure (`await drain`).
**Acceptance:** 10 parallel chat requests spawn at most the cap; `?refresh=1` spam does not multiply CLI spawns.

### L15. Atomic token-file creation
**Where:** `bridge/server.mjs` `loadOrCreateBridgeToken`.
**Change:** create with `fs.openSync(path, "wx", 0o600)`; on `EEXIST` re-read the file. For rotation, write a temp file and `rename()`.
**Acceptance:** two concurrent bridge starts converge on one token.

### L16. Reject duplicate `requestId`s
**Where:** `bridge/server.mjs` `/api/chat`, `/api/chat/abort`, `activeRuns` cleanup.
**Change:** return 409 if `activeRuns.has(requestId)`; only delete an entry if it is still the same run object.
**Acceptance:** a second chat with the same id is rejected; abort cannot kill the wrong run.

### L17. Serialize warmup/cooldown
**Where:** `bridge/server.mjs` `warmupAgent` / `cooldownPreviousAgent`.
**Change:** chain warmups through a promise queue (mutex) so `currentWarmed` is assigned in order.
**Acceptance:** two concurrent warmups for different agents leave `currentWarmed` consistent with the last request.

---

## P3 — Informational

- **I1 (fs bug):** `bridge/server.mjs` calls `fs.readFileSync` / `fs.existsSync` / `fs.readdirSync` while importing only named functions from `node:fs`. Add `import * as fs from "node:fs"` (or replace the calls with the imported functions) so Hermes/Codex/OMP discovery actually works.
- **I2 (history TTL):** purge expired persisted chat history on a `chrome.alarms` timer or at write time, not only when the side panel next opens (`sidepanel.js`).
- **I3 (fonts):** add provenance and OFL license text for `styles/fonts/inter-var.woff2` and `plus-jakarta-var.woff2`.
- **I4 (retry no-op, discovery cache clobber):** optional cleanups in `sidepanel.js` retry path and `bridge/server.mjs` discovery cache (generation counter). Not security-critical.

---

## Do not do

- Do not remove the Bearer-token requirement, Host check, Origin check, or `Sec-Fetch-Site` check.
- Do not widen `initiatorDomains` or the DNR rule scope.
- Do not store secrets in `chrome.storage.sync`.
- Do not add `shell: true`, string-built commands, or request-controlled `cwd` in the bridge.
- Do not introduce inline scripts or `eval` (MV3 CSP).
- Do not “fix” findings by disabling the feature; if a trade-off is unavoidable, document it and add the mitigations above.

## Final verification

```bash
npm test
npm run check
npm run package   # only after L2, then verify the archive matches the source
```

Then re-run a grep sanity pass:

```bash
grep -rn "no_restriction" background.js
grep -rn "sender?.tab" background.js
grep -rn "innerHTML" sidepanel.js options.js content.js
grep -rn "shell: true\|exec(" bridge/server.mjs
```
