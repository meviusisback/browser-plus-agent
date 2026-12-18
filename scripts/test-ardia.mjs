/**
 * Native Ardia CLI provider regression tests (zero dependencies, node:test).
 *
 * Uses fake CLI scripts/fixtures only — never a live Ardia instance or host binary.
 *
 * Usage: node --test scripts/test-ardia.mjs
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  ARDIA_CLI_CONTROL_TOGGLE,
  ARDIA_SETUP_HINT,
  createArdiaDiscoverer,
  findArdiaBinary,
  parseArdiaTabs,
} from "../bridge/discovery-helpers.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "bpa-ardia-unit-"));

after(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

const tick = () => new Promise((resolve) => setImmediate(resolve));

async function waitFor(predicate, { timeoutMs = 2000, stepMs = 10 } = {}) {
  const started = Date.now();
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() - started > timeoutMs) return false;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

function makeClock(start = 1_000) {
  let value = start;
  return {
    now: () => value,
    advance(ms) {
      value += ms;
      return value;
    },
  };
}

const ARDIA_TABS = [
  {
    type: "tab",
    id: "tab-abc-1",
    url: "https://example.test/docs",
    title: "Docs",
    customTitle: null,
    icon: null,
    pin: null,
    pinned: false,
    folder: null,
    group: null,
    split: null,
    active: false,
    muted: false,
    asleep: false,
    index: 0,
    window: "w-win-1",
    profile: "default",
    section: "Tabs",
  },
  {
    type: "tab",
    id: "tab-abc-2",
    url: "https://news.test/",
    title: "Original title",
    customTitle: "Custom title",
    icon: null,
    pin: "tile",
    pinned: true,
    folder: null,
    group: "g-1",
    split: null,
    active: true,
    muted: true,
    asleep: true,
    index: 3,
    window: "w-win-1",
    profile: "work",
    section: "Top Apps",
  },
];

function writeFakeCli(dirName, name, source) {
  const dir = path.join(tmpRoot, dirName);
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  writeFileSync(file, source, { mode: 0o755 });
  chmodSync(file, 0o755);
  return file;
}

describe("findArdiaBinary discovery", () => {
  it("checks PATH, ~/.local/bin, XDG_BIN_HOME, and XDG_DATA_HOME installed paths", () => {
    const home = "/home/ardia-test";
    const envBase = { PATH: "", HOME: home };

    assert.equal(
      findArdiaBinary({
        env: { ...envBase, PATH: "/custom/bin:/usr/bin" },
        home,
        exists: (p) => p === "/custom/bin/ardia",
      }),
      "/custom/bin/ardia",
    );
    assert.equal(
      findArdiaBinary({
        env: { ...envBase, XDG_BIN_HOME: "/xdg/bin" },
        home,
        exists: (p) => p === "/xdg/bin/ardia",
      }),
      "/xdg/bin/ardia",
    );
    assert.equal(
      findArdiaBinary({
        env: envBase,
        home,
        exists: (p) => p === path.join(home, ".local", "bin", "ardia"),
      }),
      path.join(home, ".local", "bin", "ardia"),
    );
    const cliLauncher = "/xdg-data/ardia-gpui/ProgramsV3/cli/.browser-launcher";
    assert.equal(
      findArdiaBinary({
        env: { ...envBase, XDG_DATA_HOME: "/xdg-data" },
        home,
        exists: (p) => p === cliLauncher,
      }),
      cliLauncher,
    );
  });

  it("returns null when ardia is not installed anywhere", () => {
    assert.equal(findArdiaBinary({ env: { PATH: "" }, home: "/home/none", exists: () => false }), null);
  });
});

describe("parseArdiaTabs", () => {
  it("maps `ardia tabs --flat --json` into the extension tab model", () => {
    const parsed = parseArdiaTabs(JSON.stringify(ARDIA_TABS));
    assert.equal(parsed.ok, true);
    assert.equal(parsed.tabs.length, 2);
    assert.equal(parsed.activeTabId, "tab-abc-2");
    assert.equal(parsed.windows, 1);
    assert.deepEqual(parsed.profiles, ["default", "work"]);

    assert.deepEqual(parsed.tabs[0], {
      id: "tab-abc-1",
      url: "https://example.test/docs",
      title: "Docs",
      lent: false,
      owner: "ardia",
      lastUsed: "",
      busy: false,
      active: false,
      index: 0,
      window: "w-win-1",
      profile: "default",
      pinned: false,
      muted: false,
      asleep: false,
      section: "Tabs",
      customTitle: "",
    });
    assert.equal(parsed.tabs[1].title, "Custom title", "customTitle wins as display title");
    assert.equal(parsed.tabs[1].customTitle, "Custom title");
    assert.equal(parsed.tabs[1].pinned, true);
    assert.equal(parsed.tabs[1].muted, true);
    assert.equal(parsed.tabs[1].asleep, true);
    assert.equal(parsed.tabs[1].index, 3);
    assert.equal(parsed.tabs[1].window, "w-win-1");
    assert.equal(parsed.tabs[1].profile, "work");
  });

  it("accepts an empty JSON array as zero tabs", () => {
    const parsed = parseArdiaTabs("[]");
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.tabs, []);
    assert.equal(parsed.activeTabId, null);
  });

  it("handles malformed JSON, empty output, and non-array JSON gracefully", () => {
    for (const [stdout, pattern] of [
      ["not json at all", /malformed JSON/i],
      ["   \n", /empty output/i],
      [JSON.stringify({ tabs: [] }), /must be an array/i],
    ]) {
      const parsed = parseArdiaTabs(stdout);
      assert.equal(parsed.ok, false);
      assert.match(parsed.error, pattern);
      assert.deepEqual(parsed.tabs, []);
    }
  });
});

describe("createArdiaDiscoverer status cache", () => {
  function makeExec({ code = 0, stdout = JSON.stringify(ARDIA_TABS), stderr = "" } = {}) {
    const calls = [];
    const execAsync = async (bin, args, options) => {
      calls.push({ bin, args, options });
      return { ok: code === 0, code, stdout, stderr };
    };
    return { calls, execAsync };
  }

  it("serves repeat polls from cache without spawning ardia, then refreshes once after TTL", async () => {
    const clock = makeClock();
    const calls = [];
    const execAsync = async (bin, args, options) => {
      calls.push({ bin, args, options });
      const round = calls.length;
      return {
        ok: true,
        code: 0,
        stdout: JSON.stringify([{ ...ARDIA_TABS[0], title: `Round ${round}` }]),
        stderr: "",
      };
    };
    const discoverer = createArdiaDiscoverer({
      findBinary: () => "/opt/ardia",
      execAsync,
      ttlMs: 10_000,
      minForceIntervalMs: 2_000,
      timeoutMs: 1_500,
      now: clock.now,
    });

    const first = await discoverer.status();
    assert.equal(first.status, "ready");
    assert.equal(first.installed, true);
    assert.equal(first.executable, "/opt/ardia");
    assert.equal(first.connected, true);
    assert.equal(first.cliControl, true);
    assert.equal(first.tabCount, 1);
    assert.equal(first.tabs[0].title, "Round 1");
    assert.equal(first.activeTabId, null);
    assert.deepEqual(calls[0].args, ["tabs", "--flat", "--json"]);
    assert.equal(calls[0].options.timeout, 1_500);

    for (let i = 0; i < 4; i += 1) {
      const polled = await discoverer.status();
      assert.equal(polled.tabs[0].title, "Round 1");
    }
    assert.equal(calls.length, 1, "1-4s status polls must not spawn ardia every poll");

    clock.advance(10_001);
    const stale = await discoverer.status();
    assert.equal(stale.tabs[0].title, "Round 1", "stale read answers immediately from cache");
    assert.ok(
      await waitFor(() => calls.length === 2),
      "stale read should trigger exactly one background refresh",
    );
    await tick();
    const fresh = await discoverer.status();
    assert.equal(fresh.tabs[0].title, "Round 2");
    assert.equal(calls.length, 2);

    await discoverer.refresh();
    assert.equal(calls.length, 3, "explicit refresh bypasses the cache");
  });

  it("reports exit status 2 as CLI control off with the Settings toggle guidance", async () => {
    const exec = makeExec({ code: 2, stdout: "", stderr: "Ardia unreachable" });
    const discoverer = createArdiaDiscoverer({
      findBinary: () => "/opt/ardia",
      execAsync: exec.execAsync,
    });

    const status = await discoverer.status();
    assert.equal(status.installed, true);
    assert.equal(status.connected, false);
    assert.equal(status.cliControl, false);
    assert.equal(status.status, "cli-control-off");
    assert.match(status.message, new RegExp(ARDIA_CLI_CONTROL_TOGGLE));
    assert.match(status.nextStep, /Settings/);
    assert.match(status.nextStep, new RegExp(ARDIA_CLI_CONTROL_TOGGLE));
    assert.equal(ARDIA_SETUP_HINT.includes(ARDIA_CLI_CONTROL_TOGGLE), true);

    const activated = await discoverer.activateTab("tab-abc-1");
    assert.equal(activated.ok, false);
    assert.equal(activated.status, "cli-control-off");
    assert.equal(activated.code, 2);
    assert.match(activated.error, new RegExp(ARDIA_CLI_CONTROL_TOGGLE));
    assert.deepEqual(exec.calls.at(-1).args, ["tabs", "activate", "--json", "tab-abc-1"]);
  });

  it("handles malformed JSON, empty output, non-zero exits, and timeouts gracefully", async () => {
    const cases = [
      [{ code: 0, stdout: "not json", stderr: "" }, "error", /malformed JSON/i],
      [{ code: 0, stdout: "", stderr: "" }, "error", /empty output/i],
      [{ code: 0, stdout: JSON.stringify({ tabs: [] }), stderr: "" }, "error", /must be an array/i],
      [{ code: 1, stdout: "", stderr: "boom line" }, "error", /exit 1.*boom line/i],
    ];
    for (const [result, expectedStatus, pattern] of cases) {
      const discoverer = createArdiaDiscoverer({
        findBinary: () => "/opt/ardia",
        execAsync: async () => ({ ok: result.code === 0, ...result }),
      });
      const status = await discoverer.status();
      assert.equal(status.status, expectedStatus);
      assert.equal(status.installed, true);
      assert.match(status.message, pattern);
      assert.deepEqual(status.tabs, []);
    }

    const timedOut = createArdiaDiscoverer({
      findBinary: () => "/opt/ardia",
      timeoutMs: 1200,
      execAsync: async () => ({ ok: false, code: 0, stdout: "", stderr: "", timedOut: true }),
    });
    const status = await timedOut.status();
    assert.equal(status.status, "unreachable");
    assert.match(status.message, /timed out after 1200ms/i);
    assert.match(status.message, new RegExp(ARDIA_CLI_CONTROL_TOGGLE));
  });

  it("reports a missing CLI without spawning anything", async () => {
    const exec = makeExec();
    const discoverer = createArdiaDiscoverer({
      findBinary: () => null,
      execAsync: exec.execAsync,
    });
    const status = await discoverer.status();
    assert.equal(exec.calls.length, 0);
    assert.equal(status.installed, false);
    assert.equal(status.status, "not-installed");
    assert.equal(status.executable, null);
    assert.match(status.message, /not found/i);
  });

  it("passes activate args as an array and rejects invalid/option-injection tab ids", async () => {
    const exec = makeExec();
    const discoverer = createArdiaDiscoverer({
      findBinary: () => "/opt/ardia",
      execAsync: exec.execAsync,
      activateTimeoutMs: 2345,
    });

    const ok = await discoverer.activateTab("tab-abc-1");
    assert.equal(ok.ok, true);
    assert.equal(ok.status, "ready");
    assert.equal(ok.tabId, "tab-abc-1");
    assert.deepEqual(exec.calls[0].args, ["tabs", "activate", "--json", "tab-abc-1"]);
    assert.equal(exec.calls[0].options.timeout, 2345);
    assert.equal(Array.isArray(exec.calls[0].args), true);

    for (const bad of ["", "--help", "tab-1; touch /tmp/pwned", "w-1", "tab-", "tab-a b"]) {
      const before = exec.calls.length;
      const rejected = await discoverer.activateTab(bad);
      assert.equal(rejected.ok, false);
      assert.match(rejected.error, /invalid Ardia tab id/i);
      assert.equal(exec.calls.length, before, `invalid id ${JSON.stringify(bad)} must not spawn`);
    }
  });
});

describe("Ardia CLI execution boundary", () => {
  it("runs execFile without a shell and passes argv arrays (path with spaces/$HOME works)", async () => {
    const recordFile = path.join(tmpRoot, "argv-record.jsonl");
    const script = `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(recordFile)}, JSON.stringify(args) + "\\n");
if (args[0] === "tabs" && args.includes("--flat")) {
  process.stdout.write(${JSON.stringify(JSON.stringify(ARDIA_TABS))});
  process.exit(0);
}
if (args[0] === "tabs" && args[1] === "activate") {
  process.stdout.write(JSON.stringify({ ok: true, applied: 1 }));
  process.exit(0);
}
process.exit(1);
`;
    const fakePath = writeFakeCli("ardia dir with spaces $HOME", "ardia", script);

    const discoverer = createArdiaDiscoverer({
      findBinary: () => fakePath,
      ttlMs: 60_000,
      timeoutMs: 3000,
      activateTimeoutMs: 3000,
    });

    const status = await discoverer.status();
    assert.equal(status.status, "ready");
    assert.equal(status.tabCount, 2);

    const activated = await discoverer.activateTab("tab-abc-2");
    assert.equal(activated.ok, true);
    assert.equal(activated.applied, 1);

    const recorded = readFileSync(recordFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(recorded, [
      ["tabs", "--flat", "--json"],
      ["tabs", "activate", "--json", "tab-abc-2"],
    ]);
  });

  it("kills a runaway ardia process at the timeout instead of hanging", async () => {
    const fakePath = writeFakeCli(
      "ardia-hang",
      "ardia",
      "#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n",
    );

    const discoverer = createArdiaDiscoverer({
      findBinary: () => fakePath,
      timeoutMs: 150,
    });
    const started = Date.now();
    const status = await discoverer.status();
    const elapsed = Date.now() - started;
    assert.equal(status.status, "unreachable");
    assert.match(status.message, /timed out after 150ms/i);
    assert.ok(elapsed < 3000, `status should not hang; took ${elapsed}ms`);
  });

  it("pins shell:false in both bridge execFile wrappers", () => {
    for (const relativePath of ["bridge/discovery-helpers.mjs", "bridge/server.mjs"]) {
      const source = readFileSync(path.join(REPO_ROOT, relativePath), "utf8");
      assert.match(source, /execFile\(/, `${relativePath} must use execFile`);
      assert.match(source, /shell:\s*false/, `${relativePath} must explicitly disable the shell`);
    }
  });
});
