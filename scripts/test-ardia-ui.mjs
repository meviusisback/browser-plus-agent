/**
 * Native Ardia provider shared-helper and extension-control tests.
 *
 * Pure helpers + static extension HTML/JS assertions only: no live Ardia,
 * no DOM runtime, no host state.
 *
 * Usage: node --test scripts/test-ardia-ui.mjs
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { DEFAULTS } from "../lib/config.js";
import {
  ARDIA_AGENT_SNIPPET,
  ARDIA_CLI_CONTROL_TOGGLE,
  ARDIA_OLD_BRIDGE_MESSAGE,
  ARDIA_OLD_BRIDGE_RESTART_HINT,
  ARDIA_QUICK_COMMANDS,
  ARDIA_QUICK_COMMANDS_TEXT,
  BROWSER_CONTROL_AUTO_DESCRIPTION,
  BROWSER_CONTROL_PROVIDER_LABELS,
  detectInsideArdia,
  formatDetectedEnvironment,
  getArdiaStatusView,
  normalizeBrowserControlProvider,
  resolveEffectiveBrowserControlProvider,
} from "../lib/ardia.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readRepo = (relative) => readFileSync(path.join(REPO_ROOT, relative), "utf8");

const READY_STATUS = {
  status: "ready",
  installed: true,
  tabCount: 2,
  tabs: [
    { id: "tab-1", url: "https://docs.example.test/a", title: "Alpha", active: true },
    { id: "tab-2", url: "https://news.example.test/b", title: "Beta", active: false },
  ],
};

describe("browser control provider preference", () => {
  it("defaults to auto in shared config", () => {
    assert.equal(DEFAULTS.browserControlProvider, "auto");
  });

  it("normalizes unknown/missing values to auto", () => {
    assert.equal(normalizeBrowserControlProvider("auto"), "auto");
    assert.equal(normalizeBrowserControlProvider("ardia"), "ardia");
    assert.equal(normalizeBrowserControlProvider("opencode"), "opencode");
    assert.equal(normalizeBrowserControlProvider(" ARDIA "), "ardia");
    assert.equal(normalizeBrowserControlProvider("mcp"), "auto");
    assert.equal(normalizeBrowserControlProvider(""), "auto");
    assert.equal(normalizeBrowserControlProvider(undefined), "auto");
    assert.equal(normalizeBrowserControlProvider(null), "auto");
  });
});

describe("effective browser control provider", () => {
  const ready = { status: "ready" };
  const notReady = { status: "cli-control-off" };

  it("auto chooses Ardia only inside Ardia and when ready, otherwise OpenCode Browse", () => {
    assert.equal(
      resolveEffectiveBrowserControlProvider({ preference: "auto", insideArdia: true, ardiaStatus: ready }),
      "ardia",
    );
    assert.equal(
      resolveEffectiveBrowserControlProvider({ preference: "auto", insideArdia: false, ardiaStatus: ready }),
      "opencode",
    );
    assert.equal(
      resolveEffectiveBrowserControlProvider({ preference: "auto", insideArdia: true, ardiaStatus: notReady }),
      "opencode",
    );
    assert.equal(
      resolveEffectiveBrowserControlProvider({ preference: "auto", insideArdia: true, ardiaStatus: null }),
      "opencode",
    );
    assert.equal(
      resolveEffectiveBrowserControlProvider({ preference: "unknown", insideArdia: true, ardiaStatus: ready }),
      "ardia",
    );
  });

  it("honours explicit Ardia even when not ready, and explicit OpenCode always", () => {
    assert.equal(
      resolveEffectiveBrowserControlProvider({ preference: "ardia", insideArdia: false, ardiaStatus: notReady }),
      "ardia",
    );
    assert.equal(
      resolveEffectiveBrowserControlProvider({ preference: "ardia", insideArdia: false, ardiaStatus: null }),
      "ardia",
    );
    assert.equal(
      resolveEffectiveBrowserControlProvider({ preference: "opencode", insideArdia: true, ardiaStatus: ready }),
      "opencode",
    );
  });
});

describe("detectInsideArdia", () => {
  it("detects an active browser tab whose URL and title match an Ardia tab", () => {
    assert.equal(
      detectInsideArdia({
        browserTabs: [{ url: "https://docs.example.test/a", title: "Alpha", active: true }],
        ardiaStatus: READY_STATUS,
      }),
      true,
    );
  });

  it("detects at least two distinct overlapping non-internal URLs even if titles differ", () => {
    assert.equal(
      detectInsideArdia({
        browserTabs: [
          { url: "https://docs.example.test/a", title: "Different title", active: false },
          { url: "https://news.example.test/b", title: "Other title", active: false },
        ],
        ardiaStatus: READY_STATUS,
      }),
      true,
    );
  });

  it("does not detect on a single overlapping URL without an active URL+title match", () => {
    assert.equal(
      detectInsideArdia({
        browserTabs: [{ url: "https://docs.example.test/a", title: "Different title", active: true }],
        ardiaStatus: READY_STATUS,
      }),
      false,
    );
  });

  it("returns false with no overlap and ignores internal or empty URLs", () => {
    assert.equal(
      detectInsideArdia({
        browserTabs: [{ url: "https://other.example.test/", title: "Other", active: true }],
        ardiaStatus: READY_STATUS,
      }),
      false,
    );
    const withInternal = {
      ...READY_STATUS,
      tabs: [
        { id: "tab-1", url: "about:blank", title: "New tab", active: true },
        { id: "tab-2", url: "chrome://settings", title: "Settings", active: false },
        { id: "tab-3", url: "chrome-extension://abc/options.html", title: "Extension", active: false },
        { id: "tab-4", url: "edge://flags", title: "Flags", active: false },
        { id: "tab-5", url: "data:text/html,hi", title: "Data", active: false },
        { id: "tab-6", url: "", title: "Empty", active: false },
        { id: "tab-7", url: "https://real.example.test/page", title: "Real", active: false },
      ],
    };
    assert.equal(
      detectInsideArdia({
        browserTabs: [
          { url: "about:blank", title: "New tab", active: true },
          { url: "chrome://settings", title: "Settings", active: false },
          { url: "chrome-extension://abc/options.html", title: "Extension", active: false },
          { url: "edge://flags", title: "Flags", active: false },
          { url: "data:text/html,hi", title: "Data", active: false },
        ],
        ardiaStatus: withInternal,
      }),
      false,
    );
  });

  it("returns false when Ardia status is missing or not ready", () => {
    assert.equal(
      detectInsideArdia({
        browserTabs: [{ url: "https://docs.example.test/a", title: "Alpha", active: true }],
        ardiaStatus: null,
      }),
      false,
    );
    assert.equal(
      detectInsideArdia({
        browserTabs: [{ url: "https://docs.example.test/a", title: "Alpha", active: true }],
        ardiaStatus: { ...READY_STATUS, status: "cli-control-off" },
      }),
      false,
    );
  });
});

describe("Ardia status view states", () => {
  it("reports ready with active provider naming", () => {
    const active = getArdiaStatusView({ ardia: READY_STATUS, effectiveProvider: "ardia" });
    assert.equal(active.state, "ready");
    assert.equal(active.ready, true);
    assert.equal(active.pillText, "Ardia active");
    assert.match(active.message, /active browser-control provider/i);
    assert.equal(active.showSetup, false);

    const inactive = getArdiaStatusView({ ardia: READY_STATUS, effectiveProvider: "opencode" });
    assert.equal(inactive.state, "ready");
    assert.equal(inactive.pillText, "Ardia");
    assert.match(inactive.message, /OpenCode Browse is the effective provider/i);
  });

  it("surfaces distinct old-bridge, offline, CLI-off, not-installed, not-checked, and error states", () => {
    const oldBridge = getArdiaStatusView({ ardia: null, oldBridge: true });
    assert.equal(oldBridge.state, "old-bridge");
    assert.match(oldBridge.message, /Bridge is running an old build/);
    assert.match(oldBridge.nextStep, /restart the bridge service/i);

    const offline = getArdiaStatusView({ ardia: null, bridgeOnline: false });
    assert.equal(offline.state, "offline");

    const cliOff = getArdiaStatusView({
      ardia: {
        installed: true,
        status: "cli-control-off",
        message: `Ardia CLI control is off. ${ARDIA_CLI_CONTROL_TOGGLE}`,
        nextStep: "Open Ardia → Settings",
      },
    });
    assert.equal(cliOff.state, "cli-control-off");
    assert.match(cliOff.message, new RegExp(ARDIA_CLI_CONTROL_TOGGLE));
    assert.equal(cliOff.showSetup, true);

    const notInstalled = getArdiaStatusView({
      ardia: { installed: false, status: "not-installed", message: "Ardia CLI not found." },
    });
    assert.equal(notInstalled.state, "not-installed");

    const notChecked = getArdiaStatusView({
      ardia: { installed: true, status: "unreachable", message: "Checking Ardia CLI…" },
    });
    assert.equal(notChecked.state, "not-checked");

    const error = getArdiaStatusView({
      ardia: { installed: true, status: "error", message: "ardia tabs failed (exit 1): boom" },
    });
    assert.equal(error.state, "error");
    assert.match(error.message, /boom/);
  });
});

describe("Ardia snippet and quick commands", () => {
  it("exposes fixed shared strings for the copy buttons", () => {
    assert.equal(typeof ARDIA_AGENT_SNIPPET, "string");
    assert.match(ARDIA_AGENT_SNIPPET, /ardia browse here/);
    assert.match(ARDIA_AGENT_SNIPPET, /ardia browse read <url>/);
    assert.match(ARDIA_AGENT_SNIPPET, /ardia tabs --flat --json/);
    assert.match(ARDIA_AGENT_SNIPPET, /ardia skills install/);
    assert.match(ARDIA_AGENT_SNIPPET, new RegExp(ARDIA_CLI_CONTROL_TOGGLE));
    assert.deepEqual(ARDIA_QUICK_COMMANDS, [
      "ardia skills install",
      "ardia browse here",
      "ardia tabs --flat --json",
    ]);
    assert.equal(ARDIA_QUICK_COMMANDS_TEXT, ARDIA_QUICK_COMMANDS.join("\n"));
  });

  it("keeps docs wording aligned with the shared snippet commands", () => {
    const readme = readRepo("README.md");
    const skill = readRepo("opencode/SKILL.md");
    const snippet = readRepo("opencode/AGENTS.snippet.md");
    const docs = `${readme}\n${skill}\n${snippet}`;
    for (const command of ARDIA_QUICK_COMMANDS) {
      assert.ok(docs.includes(command), `docs should mention ${command}`);
    }
    assert.match(readme, /Auto/);
    assert.match(skill, /Auto/);
    assert.match(snippet, /Auto/);
    assert.match(readme, /no MCP client/i);
  });
});

describe("extension controls and rendering safety", () => {
  const sidepanelHtml = readRepo("sidepanel.html");
  const sidepanelJs = readRepo("sidepanel.js");
  const optionsHtml = readRepo("options.html");
  const optionsJs = readRepo("options.js");
  const serverJs = readRepo("bridge/server.mjs");

  it("ships the required Side Panel Ardia panel controls and IDs", () => {
    const ids = [
      "ardiaPill",
      "ardiaPanel",
      "ardiaPanelClose",
      "ardiaPanelStatus",
      "ardiaEffectiveProvider",
      "ardiaDetectedEnv",
      "ardiaProviderSelect",
      "ardiaProviderHint",
      "ardiaRefreshBtn",
      "ardiaFocusActiveBtn",
      "ardiaOpenGuideBtn",
      "ardiaOldBridge",
      "ardiaOldBridgeMessage",
      "ardiaOldBridgeHint",
      "ardiaSetup",
      "ardiaSetupMessage",
      "ardiaSetupSteps",
      "ardiaTabsSection",
      "ardiaTabsList",
      "ardiaCopySnippetBtn",
      "ardiaSnippetText",
      "ardiaCopyCommandsBtn",
      "ardiaCommandsText",
      "ardiaCopyFeedback",
    ];
    for (const id of ids) {
      assert.ok(sidepanelHtml.includes(`id="${id}"`), `sidepanel.html missing id=${id}`);
      assert.ok(sidepanelJs.includes(`getElementById("${id}")`), `sidepanel.js missing ref to ${id}`);
    }
    assert.ok(sidepanelHtml.includes('value="auto"'));
    assert.ok(sidepanelHtml.includes(BROWSER_CONTROL_AUTO_DESCRIPTION));
    assert.match(sidepanelHtml, /Refresh status/);
    assert.match(sidepanelHtml, /Focus active Ardia tab/);
    assert.match(sidepanelHtml, /Copy agent snippet/);
    assert.match(sidepanelHtml, /Copy quick commands/);
    assert.match(sidepanelHtml, /Bridge is running an old build/);
    assert.match(sidepanelHtml, new RegExp(ARDIA_CLI_CONTROL_TOGGLE));
    assert.match(sidepanelJs, /options\.html#ardia-provider/);
    assert.match(sidepanelJs, /\/api\/ardia\/status\?refresh=1/);
    assert.match(sidepanelJs, /\/api\/ardia\/tabs\/activate/);
  });

  it("ships the required Options Ardia/provider controls, anchor, and IDs", () => {
    const ids = [
      "browserControlProvider",
      "browserControlProviderDetail",
      "browserControlProviderStatus",
      "chkArdiaCliBadge",
      "chkArdiaCliDetail",
      "chkArdiaCtlBadge",
      "chkArdiaCtlDetail",
      "refreshArdiaBtn",
      "focusArdiaTabBtn",
      "copyArdiaSnippetBtn",
      "copyArdiaCommandsBtn",
      "copyArdiaSetupBtn",
      "ardiaActionStatus",
      "ardiaSetupBox",
      "ardiaSetupLine",
      "ardiaGuide",
      "ardiaSnippetText",
      "ardiaCommandsText",
      "ardiaCopySnippetInline",
      "ardiaCopyCommandsInline",
    ];
    for (const id of ids) {
      assert.ok(optionsHtml.includes(`id="${id}"`), `options.html missing id=${id}`);
      assert.ok(optionsJs.includes(`getElementById("${id}")`), `options.js missing ref to ${id}`);
    }
    assert.ok(optionsHtml.includes('id="ardia-provider"'));
    assert.ok(optionsHtml.includes('value="auto"'));
    assert.ok(optionsHtml.includes(BROWSER_CONTROL_AUTO_DESCRIPTION));
    assert.match(optionsHtml, /Refresh Ardia status/);
    assert.match(optionsHtml, /Focus active Ardia tab/);
    assert.match(optionsHtml, /Copy agent snippet/);
    assert.match(optionsHtml, /Copy quick commands/);
    assert.match(optionsHtml, /Copy setup steps/);
    assert.match(optionsJs, /\/api\/ardia\/status\?refresh=1/);
    assert.match(optionsJs, /\/api\/ardia\/tabs\/activate/);
    assert.match(optionsJs, /BROWSER_CONTROL_PROVIDER_LABELS/);
  });

  it("renders CLI/tab/status payloads without innerHTML in the new Ardia UI code", () => {
    const sideStart = sidepanelJs.indexOf("function renderArdiaPill");
    const sideEnd = sidepanelJs.indexOf("function buildThinkingHtml");
    assert.ok(sideStart > 0 && sideEnd > sideStart, "renderArdiaPill region not found");
    assert.doesNotMatch(sidepanelJs.slice(sideStart, sideEnd), /innerHTML/);

    const optionsStart = optionsJs.indexOf("function getActiveArdiaTabId");
    const optionsEnd = optionsJs.indexOf("async function onConfigureBrowse");
    assert.ok(optionsStart > 0 && optionsEnd > optionsStart, "renderArdiaHealth region not found");
    assert.doesNotMatch(optionsJs.slice(optionsStart, optionsEnd), /innerHTML/);
  });

  it("does not bypass the Ardia force window from bridge routes", () => {
    assert.doesNotMatch(serverJs, /ardiaDiscoverer\.invalidate\(\)/);
    assert.match(serverJs, /createArdiaDiscoverer\(/);
  });

  it("keeps shared provider labels and detection text clear", () => {
    assert.equal(BROWSER_CONTROL_PROVIDER_LABELS.auto, "Auto");
    assert.equal(BROWSER_CONTROL_PROVIDER_LABELS.ardia, "Ardia CLI");
    assert.equal(BROWSER_CONTROL_PROVIDER_LABELS.opencode, "OpenCode Browse");
    assert.equal(formatDetectedEnvironment(true), "Inside Ardia browser");
    assert.equal(formatDetectedEnvironment(false), "Ardia browser not detected");
    assert.ok(ARDIA_OLD_BRIDGE_MESSAGE.includes("old build"));
    assert.match(ARDIA_OLD_BRIDGE_RESTART_HINT, /restart the bridge service/i);
  });
});
