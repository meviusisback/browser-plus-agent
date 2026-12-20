# Security Audit — browse-plus-agent @ c5d81b4 (2026-12-20)

> Method: Phase-0 grep/read triage → 4 specialist reviewers in parallel (backend exec/auth fs; UI/XSS/privilege; agent-trust/persistence; supply-chain/SSRF) → every load-bearing claim re-read in source by the auditor. 170/170 existing security tests pass at HEAD.
> Context: single-user desktop MV3 extension + loopback Node bridge. Graded for that context.

## Verdict: PASS (conditional) — 0 critical, 0 high, 4 medium, 13 low, 5 info

Prior audit (2026-12-14) status at HEAD: H1 fixed-core (see M3 residual), M1 largely fixed, TA-1 fixed, L1 fixed except agy, L5 fixed, L6 fixed, L7 fixed, AC-2 fixed (deny-by-default origin pinning), L3 fixed in options.js (residual in sidepanel, L-11).

## The pattern

**Enforcement lives in callers and prose, not at the sink.** The codebase's own model is "nunce-wrapped untrusted data + per-action confirmation + SSRF guards", and each layer is enforced one level up from where it matters: background trusts `confirmation:null` for navigate/scroll; the workflow runner fails open when its confirm dependency is absent; tool results rely on a system-prompt sentence instead of the nonce wrapper used for the initial snapshot; the final in-page fingerprint check drops `href` (the one semantic field); `fetch_url` validates only the final URL after following all redirects. Second pattern: **leaf validated, ancestors not** (screenshot tmp dir, bridge config dir, relay-token path).

## Mediums

| # | Finding | Location | Fix |
|---|---|---|---|
| M1 | `fetch_url` follows redirects; only final URL validated after the request. https→http downgrade to loopback/private GETs reachable; intermediate hops never checked. Body is discarded on block (request-side SSRF, not body leak). | `lib/web-tools.js:608,623` | `redirect:"manual"`, loop ≤5 hops, `validateFetchUrl` per hop before fetching. |
| M2 | Imported workflow JSON silently preserves `confirmBrowserSteps:false` + `includeProfile:true`; import toast doesn't warn; `maybeConfirm` also fails open when confirm dep missing. Shared workflow → navigate/read/profile-attach with no dialog (click/fill still fail closed via fingerprint — accidental, not designed). Found independently by 2 reviewers. | `lib/workflows.js:263`, `lib/workflow-runner.js:353-358`, `lib/workflow-ui.js:1941` | Force `confirmBrowserSteps=true`, `includeProfile=false` on import (or warn+ack); fail closed when confirm dep absent; enforce at background sink. |
| M3 | Act-time in-page re-verification omits `href`/`name` (present in fingerprint + background check). Bind token is page-visible DOM state; page JS (MutationObserver) can move it to a lookalike clone between prepare and act. | `background.js:1888` (click), `:1968` (fill); fingerprint `lib/direct-llm.js:132` | Compare href/name in act scripts; longer term resolve+fingerprint+act in one executeScript. |
| M4 | Tool-result channel not nonce-wrapped: `get_active_page`/`fetch_url` results inserted raw (`JSON.stringify(toolResult)`) in all 5 provider loops; only the initial snapshot gets `wrapUntrustedPageSnapshot`. Strongest defense covers first read only. | `lib/direct-llm.js:1339,1360,1478,1725,1796` | Wrap tool results with `wrapUntrustedPageSnapshot`/`sanitizeUntrustedBlock` at the runDirectTool boundary. |

## Lows

| # | Finding | Location |
|---|---|---|
| L1 | agy one-shot prompt still in argv (`-p <prompt>`), `/proc` cmdline world-readable (hidepid absent). All other agents stdin. | `bridge/server.mjs:1562` |
| L2 | Trailing-dot bypass: `router.local.` / `localhost.` evade suffix blocklist (verified: URL parser retains dot). DNS-resolution gap (nip.io-style) remains; TLS limits body-read to request-side. | `lib/web-tools.js:271-305` |
| L3 | Screenshot tmp dir: leaf lstat-checked, ancestors never (`TMPDIR` symlink component followed). | `bridge/screenshot-utils.mjs:223ff` |
| L4 | Bridge config dir accepted at any mode (no 0700 check); loose pre-existing dir → token-file rename-replace by other local user. Host dir currently 0700. | `bridge/server.mjs:124-154` |
| L5 | Relay token read via plain `readFileSync` (no O_NOFOLLOW/uid/mode). | `bridge/discovery-helpers.mjs:368-371` |
| L6 | Managed OpenCode boot: free-port probe→spawn race; unauthenticated `/global/health` marks ready — port squatter can receive prompts/screenshots. External adoption itself is now authenticated. | `bridge/opencode-client.mjs:1111-1148` |
| L7 | No hard deadline on chat runs (one-shot spawn + worker turns); wedged CLI holds a concurrency slot forever. Authenticated-only. | `bridge/server.mjs:2029`, `bridge/persistent-workers.mjs` startTurn |
| L8 | Screenshot overlay: open shadow root, no `event.isTrusted` checks — page JS can drive capture+auto-send via synthetic events. | `lib/screenshot-overlay.js:39,593,783` |
| L9 | `scroll_page` never confirms (excluded from MUTATING_TOOLS); `get_active_page` is a standing no-confirm read when +Page on (by design). | `lib/direct-llm.js:24,306` |
| L10 | `{{prev}}` untrusted marking deleted after non-read steps; `tab.title`/`tab.url` never marked untrusted in workflow templates. | `lib/workflow-runner.js:693`, `lib/workflows.js:671` |
| L11 | `toggleFullPageContext` discards permission result, persists ON, toasts success even when denied (UI lies; Chrome still blocks the read). Residual L3 class. | `sidepanel.js:781-792` |
| L12 | `normalizeT3Url` retains userinfo; pasted `https://user:pass@host` stored + synced via storage.sync. Ollama/llama.cpp/SearXNG URLs get no origin/plaintext confirmation (remote http sends full prompt in cleartext). | `lib/config.js:321`, `options.js:1652-1660,716` |
| L13 | Sensitive-fill heuristics page-spoofable (`pass`/`passphrase` not matched; all signals are DOM attributes); persisted history unredacted; `storage.session` never set to TRUSTED_CONTEXTS; boolean session resume (`--continue`/`--last`) bleeds across contexts; screenshot notices lack untrusted-content framing for CLI agents. | `lib/config.js:453`, `sidepanel.js:86,4028`, `bridge/server.mjs:1490,1537,1564`, `bridge/screenshot-utils.mjs:421` |

## Infos

- `findBinary` trusts PATH order (HOME dirs first), no exec-bit/regular-file check — not exploitable by other-user under normal HOME perms. `bridge/server.mjs:305,786`.
- Library-default env builders spread `process.env` unsanitized (production wiring in server.mjs is scrubbed). `bridge/opencode-client.mjs:851`.
- Embed DNR rule removes entire CSP header for T3 subframe (tightly scoped; accepted tradeoff). `background.js`.
- Manifest declares broad permissions, narrowed at runtime per-origin; nothing install-time over-granted.
- Content-script listeners never re-validate sender/trust on settings change (stale embed port keeps injecting sanitized tags). Speculative-ish. `content.js:115,245,252`.
- README "SSRF guards" overstates M1/M2 state. Fix docs or code.

## Verified solid (do not churn)

- Bridge auth: Host allowlist, deny-by-default Origin, Sec-Fetch-Site, constant-time bearer, byte-capped bodies, concurrency caps. No unauthenticated endpoint.
- Token lifecycle: O_NOFOLLOW, uid checks, 0600, exclusive create, guarded rotation, SIGHUP reload.
- All spawns argv arrays, `shell:false`, detached process groups, group kill; no approval-bypass flags anywhere; arg allowlists + dash-leading rejection.
- H1 core: bound tab + fingerprint + fail-closed Allow for unverified targets; background sender gates (`isTrustedExtensionPage`); no click/fill path without fingerprint.
- Markdown renderer: escape-first, http(s)-only links, no image syntax (no remote-image beacon), placeholder-collision-proof.
- Secrets: storage.local TRUSTED_CONTEXTS fail-closed, never storage.sync; bridge token only to loopback-http/https targets; child env scrubbed.
- Screenshot materialization: leaf-private 0700/O_NOFOLLOW/0600, dev+ino re-verification before unlink.
- OpenCode external adoption: refused by default, authenticated or explicit opt-in.
- Supply chain: zero dependencies, allowlist packaging, clean SVGs, no committed secrets in tree or git history (447 commits grepped).
- Snapshot nonce wrapping + delimiter sanitization for the initial page read.
