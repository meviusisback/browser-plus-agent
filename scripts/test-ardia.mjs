/**
 * Native Ardia CLI provider regression tests (zero dependencies, node:test).
 *
 * Uses fake CLI scripts/fixtures only — never a live Ardia instance or host binary.
 *
 * Usage: node --test scripts/test-ardia.mjs
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  ARDIA_BROWSER_PROBE_NONCE_RE,
  ARDIA_CLI_CONTROL_TOGGLE,
  ARDIA_SETUP_HINT,
  boundedExecAsync,
  createArdiaDiscoverer,
  findArdiaBinary,
  getTrackedBoundedChildCount,
  parseArdiaTabs,
  probeArdiaProfileStorageForNonce,
  resolveArdiaChromiumRoots,
  terminateBoundedExecChildren,
} from "../bridge/discovery-helpers.mjs";
import { ARDIA_PROBE_NONCE_PATTERN } from "../lib/ardia.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Resolve symlinked temp ancestors (e.g. macOS /var -> private/var) so positive
// profile-scan fixtures are built under a canonical path; the scanner rejects
// symlinked ancestors by design.
const tmpRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), "bpa-ardia-unit-")));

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

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

describe("findArdiaBinary discovery", () => {
  it("checks PATH, ~/.local/bin, XDG_BIN_HOME, and XDG_DATA_HOME installed paths", () => {
    const home = "/home/ardia-test";
    const envBase = { PATH: "", HOME: home };

    assert.equal(
      findArdiaBinary({
        env: { ...envBase, PATH: "/custom/bin:/usr/bin" },
        home,
        isExecutableFile: (p) => p === "/custom/bin/ardia",
      }),
      "/custom/bin/ardia",
    );
    assert.equal(
      findArdiaBinary({
        env: { ...envBase, XDG_BIN_HOME: "/xdg/bin" },
        home,
        isExecutableFile: (p) => p === "/xdg/bin/ardia",
      }),
      "/xdg/bin/ardia",
    );
    assert.equal(
      findArdiaBinary({
        env: envBase,
        home,
        isExecutableFile: (p) => p === path.join(home, ".local", "bin", "ardia"),
      }),
      path.join(home, ".local", "bin", "ardia"),
    );
    const cliLauncher = "/xdg-data/ardia-gpui/ProgramsV3/cli/.browser-launcher";
    assert.equal(
      findArdiaBinary({
        env: { ...envBase, XDG_DATA_HOME: "/xdg-data" },
        home,
        isExecutableFile: (p) => p === cliLauncher,
      }),
      cliLauncher,
    );
  });

  it("returns null when ardia is not installed anywhere", () => {
    assert.equal(
      findArdiaBinary({ env: { PATH: "" }, home: "/home/none", isExecutableFile: () => false }),
      null,
    );
  });

  it("C3: skips directories, non-executable files, and broken symlinks, then accepts a valid executable", () => {
    const root = mkdtempSync(path.join(tmpRoot, "find-c3-"));
    const dirBin = path.join(root, "a");
    mkdirSync(path.join(dirBin, "ardia"), { recursive: true });
    const modeBin = path.join(root, "b");
    mkdirSync(modeBin, { recursive: true });
    const nonExec = path.join(modeBin, "ardia");
    writeFileSync(nonExec, "#!/bin/sh\nexit 0\n");
    chmodSync(nonExec, 0o644);
    const linkBin = path.join(root, "c");
    mkdirSync(linkBin, { recursive: true });
    symlinkSync(path.join(root, "missing-target"), path.join(linkBin, "ardia"));
    const goodBin = path.join(root, "d");
    mkdirSync(goodBin, { recursive: true });
    const good = path.join(goodBin, "ardia");
    writeFileSync(good, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    chmodSync(good, 0o755);
    const home = path.join(root, "home");
    const env = {
      PATH: [dirBin, modeBin, linkBin, goodBin].join(path.delimiter),
      HOME: home,
      XDG_BIN_HOME: path.join(root, "xdg-bin"),
      XDG_DATA_HOME: path.join(root, "xdg-data"),
    };
    assert.equal(findArdiaBinary({ env, home }), good);
  });

  it("C3: accepts a symlink that points to a valid executable", () => {
    const root = mkdtempSync(path.join(tmpRoot, "find-c3-link-"));
    const target = path.join(root, "real-ardia");
    writeFileSync(target, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    chmodSync(target, 0o755);
    const binDir = path.join(root, "bin");
    mkdirSync(binDir, { recursive: true });
    const link = path.join(binDir, "ardia");
    symlinkSync(target, link);
    const home = path.join(root, "home");
    const env = {
      PATH: binDir,
      HOME: home,
      XDG_BIN_HOME: path.join(root, "xdg-bin"),
      XDG_DATA_HOME: path.join(root, "xdg-data"),
    };
    assert.equal(findArdiaBinary({ env, home }), link);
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

  it("C2: drops tab ids that the activate boundary rejects while keeping valid ids and active tab", () => {
    const parsed = parseArdiaTabs(
      JSON.stringify([
        { type: "tab", id: "tab-good-1", url: "https://one.test/", title: "One" },
        { type: "tab", id: "tab-bad id", url: "https://bad.test/", title: "Bad space" },
        { type: "tab", id: "../x", url: "https://bad.test/traversal", title: "Bad traversal", active: true },
        { type: "tab", id: "", url: "https://bad.test/empty", title: "Bad empty" },
        { type: "tab", id: "tab-good-2", url: "https://two.test/", title: "Two", active: true },
      ]),
    );
    assert.equal(parsed.ok, true);
    assert.deepEqual(
      parsed.tabs.map((t) => t.id),
      ["tab-good-1", "tab-good-2"],
    );
    assert.equal(parsed.activeTabId, "tab-good-2");
  });
});

describe("Ardia profile storage nonce probe", () => {
  const EXT_ID = "a".repeat(32);
  const OTHER_EXT_ID = "b".repeat(32);
  const uniqueNonce = (fill = "a") => fill.repeat(48);

  function makeRoot(label) {
    return mkdtempSync(path.join(tmpRoot, `ardia-probe-${label}-`));
  }

  function writeStorage(root, profile, extensionId, filename, content) {
    const dir = path.join(root, "Chromium", profile, "Local Extension Settings", extensionId);
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, filename);
    writeFileSync(file, content);
    return file;
  }

  it("resolves ARDIA_DATA_DIR, XDG_DATA_HOME, default home, and prefers the macOS Application Support candidate", () => {
    assert.deepEqual(resolveArdiaChromiumRoots({ env: { ARDIA_DATA_DIR: "/tmp/ardia-data" }, home: "/home/x", platform: "linux" }), [
      "/tmp/ardia-data/Chromium",
    ]);
    assert.deepEqual(
      resolveArdiaChromiumRoots({ env: { XDG_DATA_HOME: "/xdg/data" }, home: "/home/x", platform: "linux" }),
      ["/xdg/data/ardia-gpui/Chromium"],
    );
    assert.deepEqual(
      resolveArdiaChromiumRoots({ env: { XDG_DATA_HOME: "" }, home: "/home/x", platform: "linux" }),
      ["/home/x/.local/share/ardia-gpui/Chromium"],
    );
    assert.deepEqual(
      resolveArdiaChromiumRoots({ env: { XDG_DATA_HOME: "" }, home: "/Users/x", platform: "darwin" }),
      [
        "/Users/x/Library/Application Support/ardia-gpui/Chromium",
        "/Users/x/.local/share/ardia-gpui/Chromium",
      ],
    );
    assert.equal(ARDIA_BROWSER_PROBE_NONCE_RE, ARDIA_PROBE_NONCE_PATTERN);
    assert.match(uniqueNonce("x"), ARDIA_BROWSER_PROBE_NONCE_RE);
  });

  it("finds a nonce across Default and Profile 1 but only for the validated extension id", () => {
    const root = makeRoot("profiles");
    const defaultNonce = uniqueNonce("d");
    const profileOneNonce = uniqueNonce("e");
    const otherExtensionNonce = uniqueNonce("f");
    const otherProfileNonce = uniqueNonce("g");

    writeStorage(root, "Default", EXT_ID, "000003.log", `prefix ${defaultNonce} suffix`);
    writeStorage(root, "Profile 1", EXT_ID, "000005.ldb", `data ${profileOneNonce} end`);
    writeStorage(root, "Default", OTHER_EXT_ID, "000003.log", `other ${otherExtensionNonce}`);
    writeStorage(root, "NotAProfile", EXT_ID, "000003.log", `ignored ${otherProfileNonce}`);

    const env = { ARDIA_DATA_DIR: root };
    const home = path.join(root, "home");
    const probe = (nonce, extensionId = EXT_ID) =>
      probeArdiaProfileStorageForNonce({ extensionId, nonce, env, home, platform: "linux" });

    assert.equal(probe(defaultNonce), true);
    assert.equal(probe(profileOneNonce), true);
    assert.equal(probe(otherExtensionNonce), false, "another extension id must not match");
    assert.equal(probe(otherProfileNonce), false, "non-profile directories are not scanned");
    assert.equal(probe(uniqueNonce("z")), false);
    assert.equal(probe(uniqueNonce("a"), OTHER_EXT_ID), false);
    assert.equal(probe("short"), false);
    assert.equal(probe(defaultNonce, "not-an-extension-id"), false);
  });

  it("skips symlinked profiles, extension dirs, and files", () => {
    const root = makeRoot("symlinks");
    const outside = path.join(root, "outside");
    mkdirSync(outside, { recursive: true });
    const nonce = uniqueNonce("s");
    const outsideFile = path.join(outside, "secret.log");
    writeFileSync(outsideFile, `outside ${nonce}`);

    // Symlinked profile directory.
    const chromium = path.join(root, "Chromium");
    mkdirSync(chromium, { recursive: true });
    symlinkSync(outside, path.join(chromium, "Default"));
    const env = { ARDIA_DATA_DIR: root };
    assert.equal(
      probeArdiaProfileStorageForNonce({ extensionId: EXT_ID, nonce, env, home: root, platform: "linux" }),
      false,
      "a symlinked profile dir must not be followed",
    );

    // Symlinked extension directory inside a real profile.
    const profileDir = path.join(chromium, "Profile 1");
    const storageRoot = path.join(profileDir, "Local Extension Settings");
    mkdirSync(storageRoot, { recursive: true });
    symlinkSync(outside, path.join(storageRoot, EXT_ID));
    assert.equal(
      probeArdiaProfileStorageForNonce({ extensionId: EXT_ID, nonce, env, home: root, platform: "linux" }),
      false,
      "a symlinked extension storage dir must not be followed",
    );

    // Symlinked file inside a real extension storage dir.
    rmSync(path.join(storageRoot, EXT_ID), { force: true });
    const extDir = path.join(storageRoot, EXT_ID);
    mkdirSync(extDir, { recursive: true });
    symlinkSync(outsideFile, path.join(extDir, "000003.log"));
    assert.equal(
      probeArdiaProfileStorageForNonce({ extensionId: EXT_ID, nonce, env, home: root, platform: "linux" }),
      false,
      "a symlinked storage file must not be read",
    );
  });

  it("bounds reads to the newest files and the tail of oversized files", () => {
    const root = makeRoot("bounds");
    const nonce = uniqueNonce("b");
    writeStorage(
      root,
      "Default",
      EXT_ID,
      "000003.log",
      `${nonce}${"x".repeat(100)}`,
    );
    const env = { ARDIA_DATA_DIR: root };
    const probe = (options = {}) =>
      probeArdiaProfileStorageForNonce({
        extensionId: EXT_ID,
        nonce,
        env,
        home: root,
        platform: "linux",
        ...options,
      });

    assert.equal(probe({ maxBytesPerFile: 1024 }), true);
    assert.equal(
      probe({ maxBytesPerFile: 32 }),
      false,
      "an oversized file is read from the bounded tail, not from the start",
    );
    assert.equal(
      probe({ maxFilesPerDir: 1, roots: [path.join(root, "Chromium")] }),
      true,
    );

    const otherRoot = makeRoot("newest");
    const newer = writeStorage(otherRoot, "Default", EXT_ID, "new.log", "no probe here");
    const older = writeStorage(otherRoot, "Default", EXT_ID, "old.log", nonce);
    const olderTime = new Date(Date.now() - 60_000);
    utimesSync(older, olderTime, olderTime);
    const newerTime = new Date();
    utimesSync(newer, newerTime, newerTime);
    assert.equal(
      probeArdiaProfileStorageForNonce({
        extensionId: EXT_ID,
        nonce,
        env: { ARDIA_DATA_DIR: otherRoot },
        home: otherRoot,
        platform: "linux",
        maxFilesPerDir: 1,
      }),
      false,
      "only the newest file is scanned when maxFilesPerDir is 1",
    );
    assert.equal(
      probeArdiaProfileStorageForNonce({
        extensionId: EXT_ID,
        nonce,
        env: { ARDIA_DATA_DIR: otherRoot },
        home: otherRoot,
        platform: "linux",
        maxFilesPerDir: 2,
      }),
      true,
    );
  });

  it("gives every profile and root its own byte budget so Default cannot starve Profile 1", () => {
    const root = makeRoot("profile-budget");
    const nonce = uniqueNonce("p");
    writeStorage(root, "Default", EXT_ID, "000003.log", "x".repeat(240));
    writeStorage(root, "Profile 1", EXT_ID, "000003.log", `nonce ${nonce}`);
    assert.equal(
      probeArdiaProfileStorageForNonce({
        extensionId: EXT_ID,
        nonce,
        env: { ARDIA_DATA_DIR: root },
        home: root,
        platform: "linux",
        maxBytesPerFile: 64,
        maxTotalBytes: 64,
      }),
      true,
      "Profile 1 must get its own budget after Default exhausts its budget",
    );

    const rootA = makeRoot("root-budget-a");
    const rootB = makeRoot("root-budget-b");
    const rootNonce = uniqueNonce("q");
    writeStorage(rootA, "Default", EXT_ID, "000003.log", "y".repeat(240));
    writeStorage(rootB, "Default", EXT_ID, "000003.log", `root ${rootNonce}`);
    assert.equal(
      probeArdiaProfileStorageForNonce({
        extensionId: EXT_ID,
        nonce: rootNonce,
        roots: [path.join(rootA, "Chromium"), path.join(rootB, "Chromium")],
        env: { ARDIA_DATA_DIR: rootA },
        home: rootA,
        platform: "linux",
        maxBytesPerFile: 64,
        maxTotalBytes: 64,
      }),
      true,
      "a later root must get its own budget after the first root is exhausted",
    );
  });

  it("rejects ancestor symlinks in the Ardia profile path", () => {
    const realBase = makeRoot("ancestor-real");
    const nonce = uniqueNonce("a");
    writeStorage(realBase, "Default", EXT_ID, "000003.log", `secret ${nonce}`);
    const linkBase = path.join(tmpRoot, `ardia-ancestor-link-${Date.now()}`);
    symlinkSync(realBase, linkBase);
    assert.equal(
      probeArdiaProfileStorageForNonce({
        extensionId: EXT_ID,
        nonce,
        env: { ARDIA_DATA_DIR: linkBase },
        home: linkBase,
        platform: "linux",
      }),
      false,
      "a symlinked ARDIA_DATA_DIR ancestor must not redirect the scan",
    );

    const realParent = makeRoot("ancestor-xdg-real");
    writeStorage(realParent, "Default", EXT_ID, "000003.log", `xdg ${nonce}`);
    const fakeHome = path.join(tmpRoot, `ardia-ancestor-home-${Date.now()}`);
    mkdirSync(path.join(fakeHome, ".local"), { recursive: true });
    symlinkSync(realParent, path.join(fakeHome, ".local", "share"));
    assert.equal(
      probeArdiaProfileStorageForNonce({
        extensionId: EXT_ID,
        nonce,
        env: { XDG_DATA_HOME: "" },
        home: fakeHome,
        platform: "linux",
      }),
      false,
      "a symlinked ~/.local/share ancestor must not redirect the scan",
    );
  });

  it("uses O_NONBLOCK and O_NOFOLLOW when available and handles the O_NOFOLLOW ELOOP path", () => {
    const root = makeRoot("eloop");
    const nonce = uniqueNonce("e");
    const outside = path.join(root, "outside.log");
    writeFileSync(outside, `outside ${nonce}`);
    const dir = path.join(root, "Chromium", "Default", "Local Extension Settings", EXT_ID);
    mkdirSync(dir, { recursive: true });
    const symlinkFile = path.join(dir, "000003.log");
    symlinkSync(outside, symlinkFile);

    const flagsSeen = [];
    const lyingFs = {
      lstatSync(target) {
        // Simulate the file being swapped to a symlink after the pre-open lstat.
        if (target === symlinkFile) {
          return {
            isFile: () => true,
            isDirectory: () => false,
            isSymbolicLink: () => false,
            mtimeMs: Date.now(),
            size: 64,
          };
        }
        return lstatSync(target);
      },
      readdirSync: (...args) => readdirSync(...args),
      openSync(target, flags, ...rest) {
        flagsSeen.push(flags);
        return openSync(target, flags, ...rest);
      },
      fstatSync: (fd) => fstatSync(fd),
      readSync: (...args) => readSync(...args),
      closeSync: (...args) => closeSync(...args),
    };

    const env = { ARDIA_DATA_DIR: root };
    // Windows has no O_NOFOLLOW/O_NONBLOCK (0); the pre-open lstat still skips
    // real symlinks on every platform (verified below). The ELOOP race-path
    // test only applies when the POSIX flags exist.
    if ((fsConstants.O_NOFOLLOW ?? 0) !== 0) {
      assert.equal(
        probeArdiaProfileStorageForNonce({
          extensionId: EXT_ID,
          nonce,
          env,
          home: root,
          platform: "linux",
          fsImpl: lyingFs,
        }),
        false,
        "O_NOFOLLOW ELOOP must return no match instead of crashing or following the link",
      );
      const expectedFlags =
        fsConstants.O_RDONLY |
        (fsConstants.O_NOFOLLOW ?? 0) |
        (fsConstants.O_NONBLOCK ?? 0);
      assert.ok(flagsSeen.length >= 1, "open must have been attempted");
      assert.ok(
        flagsSeen.every((flags) => (flags & expectedFlags) === expectedFlags),
        `expected O_NOFOLLOW/O_NONBLOCK flags (${expectedFlags}), saw ${flagsSeen.join(",")}`,
      );
    }
    assert.equal(
      probeArdiaProfileStorageForNonce({
        extensionId: EXT_ID,
        nonce,
        env,
        home: root,
        platform: "linux",
      }),
      false,
      "the pre-open lstat still rejects the real symlink on every platform",
    );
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
    assert.equal(discoverer.peek().tabs[0].title, "Round 1");

    clock.advance(10_001);
    assert.equal(discoverer.peek(), null, "expired Ardia status is not exposed as fresh");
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
    assert.equal(calls.length, 2, "refresh inside the 2s force window reuses cached status");
    clock.advance(2_001);
    const forced = await discoverer.refresh();
    assert.equal(calls.length, 3, "refresh after the force window spawns once");
    assert.equal(forced.tabs[0].title, "Round 3");
  });

  it("S1: concurrent forced refreshes are single-flight and bounded by the force window", async () => {
    const clock = makeClock(10_000);
    const calls = [];
    let resolveExec = null;
    const execAsync = (bin, args, options) => {
      calls.push({ bin, args, options });
      return new Promise((resolve) => {
        resolveExec = () => resolve({ ok: true, code: 0, stdout: "[]", stderr: "" });
      });
    };
    const discoverer = createArdiaDiscoverer({
      findBinary: () => "/opt/ardia",
      execAsync,
      ttlMs: 10_000,
      minForceIntervalMs: 2_000,
      now: clock.now,
    });

    const first = discoverer.status();
    assert.ok(await waitFor(() => typeof resolveExec === "function"));
    resolveExec();
    await first;
    assert.equal(calls.length, 1);

    clock.advance(2_001);
    const p1 = discoverer.refresh();
    const p2 = discoverer.refresh();
    assert.ok(await waitFor(() => calls.length === 2), "forced refresh should spawn once");
    await tick();
    assert.equal(calls.length, 2, "concurrent forced refreshes share one spawn");
    resolveExec();
    await Promise.all([p1, p2]);

    await discoverer.refresh();
    assert.equal(calls.length, 2, "refresh inside the force window must not spawn again");
  });

  it("Q3: spawn errors with non-numeric codes include a bounded error message", async () => {
    const execAsync = async () => ({
      ok: false,
      code: "EACCES",
      stdout: "",
      stderr: "",
      error: "spawn /opt/ardia EACCES",
    });
    const discoverer = createArdiaDiscoverer({
      findBinary: () => "/opt/ardia",
      execAsync,
    });
    const status = await discoverer.status();
    assert.equal(status.status, "error");
    assert.match(status.message, /EACCES/);
    assert.match(status.message, /spawn \/opt\/ardia EACCES/);
    assert.ok(status.message.length <= 200, `status message too long: ${status.message.length}`);

    const activated = await discoverer.activateTab("tab-abc-1");
    assert.equal(activated.ok, false);
    assert.match(activated.error, /EACCES/);
    assert.match(activated.error, /spawn \/opt\/ardia EACCES/);
    assert.ok(activated.error.length <= 200, `activate error too long: ${activated.error.length}`);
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

  it("C1: boundedExecAsync resolves timedOut and kills a SIGTERM-trapping child and grandchild", async () => {
    const pidFile = path.join(tmpRoot, "trap-pids.json");
    const scriptFile = path.join(tmpRoot, "ardia-trap-script.mjs");
    writeFileSync(
      scriptFile,
      `import fs from "node:fs";
import { spawn } from "node:child_process";
process.on("SIGTERM", () => {});
const child = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{}); setInterval(()=>{},1000);"], { stdio: "ignore" });
fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ pid: process.pid, child: child.pid }));
setInterval(() => {}, 1000);
`,
    );
    // T1: ignore SIGTERM in the shell wrapper before Node cold-starts so the
    // deadline cannot race process.on("SIGTERM") installation.
    const fake = writeFakeCli(
      "ardia-trap",
      "ardia",
      `#!/bin/sh
trap '' TERM
exec ${shellQuote(process.execPath)} ${shellQuote(scriptFile)}
`,
    );
    const started = Date.now();
    const res = await boundedExecAsync(fake, [], {
      timeout: 800,
      graceMs: 200,
      cwd: tmpRoot,
      env: { ...process.env },
      maxBuffer: 1024 * 1024,
    });
    const elapsed = Date.now() - started;
    assert.equal(res.ok, false);
    assert.equal(res.timedOut, true);
    assert.equal(res.signal, "SIGKILL");
    assert.ok(elapsed >= 950 && elapsed < 5000, `hard deadline should settle near timeout+grace; took ${elapsed}ms`);

    const pids = JSON.parse(readFileSync(pidFile, "utf8"));
    const alive = (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    assert.equal(
      await waitFor(() => !alive(pids.pid) && !alive(pids.child), { timeoutMs: 1500 }),
      true,
      "SIGTERM-trapping child and grandchild must be killed",
    );
  });

  it("S4/C7: keeps the SIGKILL grace timer armed when a timed-out child closes early and reports its real signal", async () => {
    const pidFile = path.join(tmpRoot, "early-close-pids.json");
    const fake = writeFakeCli(
      "ardia-early-close",
      "ardia",
      `#!/usr/bin/env node
import fs from "node:fs";
import { spawn } from "node:child_process";
process.on("SIGTERM", () => { setTimeout(() => process.exit(0), 30); });
const child = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{}); setInterval(()=>{},1000);"], { stdio: "ignore" });
fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ pid: process.pid, child: child.pid }));
setInterval(() => {}, 1000);
`,
    );
    const started = Date.now();
    const res = await boundedExecAsync(fake, [], {
      timeout: 800,
      graceMs: 500,
      cwd: tmpRoot,
      env: { ...process.env },
    });
    const elapsed = Date.now() - started;
    assert.equal(res.ok, false);
    assert.equal(res.timedOut, true);
    assert.equal(res.code, 0, "C7: preserve the real normal close code");
    assert.equal(res.signal, null, "C7: never synthesize SIGTERM on a normal close");
    assert.ok(elapsed >= 1250 && elapsed < 5000, `should settle near timeout+grace; took ${elapsed}ms`);
    assert.equal(getTrackedBoundedChildCount(), 0, "registry entry must be removed after group SIGKILL");

    const pids = JSON.parse(readFileSync(pidFile, "utf8"));
    const alive = (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    assert.equal(
      await waitFor(() => !alive(pids.pid) && !alive(pids.child), { timeoutMs: 1500 }),
      true,
      "early-closing child and its SIGTERM-trapping grandchild must be dead after grace",
    );
  });

  it("S1: terminateBoundedExecChildren kills tracked detached groups and clears the registry", async () => {
    const pidFile = path.join(tmpRoot, "cleanup-pid.txt");
    const fake = writeFakeCli(
      "ardia-cleanup",
      "ardia",
      `#!/usr/bin/env node
import fs from "node:fs";
process.on("SIGTERM", () => {});
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setInterval(() => {}, 1000);
`,
    );
    const pending = boundedExecAsync(fake, [], {
      timeout: 2000,
      graceMs: 200,
      cwd: tmpRoot,
      env: { ...process.env },
    });
    assert.ok(await waitFor(() => {
      try {
        return Boolean(readFileSync(pidFile, "utf8").trim());
      } catch {
        return false;
      }
    }));
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    assert.ok(pid > 0);
    assert.ok(getTrackedBoundedChildCount() >= 1, "in-flight child must be tracked");
    const killed = terminateBoundedExecChildren("SIGKILL");
    assert.ok(killed >= 1);
    assert.equal(getTrackedBoundedChildCount(), 0, "registry must be cleared synchronously");
    assert.equal(terminateBoundedExecChildren("SIGKILL"), 0, "cleanup must be idempotent");

    const res = await pending;
    assert.equal(res.ok, false);
    assert.equal(res.timedOut, false);
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    assert.equal(await waitFor(() => !alive(), { timeoutMs: 1500 }), true, "tracked child must be dead");
  });

  it("S5: terminateBoundedExecChildren keeps entries when kill delivery fails and clears them after success", async () => {
    const pidFile = path.join(tmpRoot, "s5-pid.txt");
    const fake = writeFakeCli(
      "ardia-s5",
      "ardia",
      `#!/usr/bin/env node
import fs from "node:fs";
process.on("SIGTERM", () => {});
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setInterval(() => {}, 1000);
`,
    );
    const pending = boundedExecAsync(fake, [], {
      timeout: 5000,
      graceMs: 200,
      cwd: tmpRoot,
      env: { ...process.env },
    });
    assert.ok(
      await waitFor(() => {
        try {
          return Boolean(readFileSync(pidFile, "utf8").trim());
        } catch {
          return false;
        }
      }),
    );
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    assert.equal(alive(), true);
    assert.ok(getTrackedBoundedChildCount() >= 1);

    const failedDelivery = terminateBoundedExecChildren("SIGKILL", () => false);
    assert.equal(failedDelivery, 0, "failed kill delivery must not count as killed");
    assert.ok(getTrackedBoundedChildCount() >= 1, "failed kill delivery must keep the entry tracked");
    assert.equal(alive(), true, "child must still be alive after failed delivery");

    const cleared = terminateBoundedExecChildren("SIGKILL");
    assert.ok(cleared >= 1, "successful delivery clears the tracked entry");
    assert.equal(getTrackedBoundedChildCount(), 0);
    const res = await pending;
    assert.equal(res.ok, false);
    assert.equal(await waitFor(() => !alive(), { timeoutMs: 1500 }), true, "child must die after successful delivery");
  });

  it("S1: a parent signal handler using terminateBoundedExecChildren kills its detached child on SIGTERM", async () => {
    const childPidFile = path.join(tmpRoot, "orphan-child-pid.txt");
    const parentFile = path.join(tmpRoot, "parent-cleanup.mjs");
    const fake = writeFakeCli(
      "ardia-orphan",
      "ardia",
      `#!/usr/bin/env node
import fs from "node:fs";
process.on("SIGTERM", () => {});
fs.writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid));
setInterval(() => {}, 1000);
`,
    );
    const helperUrl = pathToFileURL(path.join(REPO_ROOT, "bridge", "discovery-helpers.mjs")).href;
    writeFileSync(
      parentFile,
      `import { boundedExecAsync, terminateBoundedExecChildren } from ${JSON.stringify(helperUrl)};
process.on("SIGTERM", () => {
  terminateBoundedExecChildren("SIGKILL");
  process.exit(0);
});
boundedExecAsync(${JSON.stringify(fake)}, [], {
  timeout: 60000,
  graceMs: 1000,
  cwd: ${JSON.stringify(tmpRoot)},
  env: process.env,
}).catch(() => {});
`,
    );
    const parent = spawn(process.execPath, [parentFile], { stdio: ["ignore", "pipe", "pipe"] });
    try {
      assert.ok(
        await waitFor(() => {
          try {
            return Boolean(readFileSync(childPidFile, "utf8").trim());
          } catch {
            return false;
          }
        }),
        "hung child should start before parent SIGTERM",
      );
      const childPid = Number(readFileSync(childPidFile, "utf8").trim());
      const parentExited = new Promise((resolve) => parent.once("exit", (code, signal) => resolve({ code, signal })));
      parent.kill("SIGTERM");
      const exit = await Promise.race([
        parentExited,
        new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 3000)),
      ]);
      assert.equal(exit.timeout, undefined, "parent should exit after SIGTERM handler");
      const alive = () => {
        try {
          process.kill(childPid, 0);
          return true;
        } catch {
          return false;
        }
      };
      assert.equal(await waitFor(() => !alive(), { timeoutMs: 1500 }), true, "detached child must die with parent");
    } finally {
      if (parent.exitCode === null) parent.kill("SIGKILL");
    }
  });

  it("Q3: boundedExecAsync reports EACCES with a bounded error message", async () => {
    const fake = path.join(tmpRoot, "noexec-ardia");
    writeFileSync(fake, "#!/bin/sh\nexit 0\n");
    chmodSync(fake, 0o644);
    const res = await boundedExecAsync(fake, [], { timeout: 1000, cwd: tmpRoot, env: { ...process.env } });
    assert.equal(res.ok, false);
    assert.equal(res.code, "EACCES");
    assert.match(String(res.error || ""), /EACCES/);
    assert.ok(String(res.error || "").length <= 200);
  });

  it("C8: bounds rejected execAsync error messages in status and activate catch branches", async () => {
    const longMessage = `boom ${'x'.repeat(400)}`;
    const discoverer = createArdiaDiscoverer({
      findBinary: () => "/opt/ardia",
      execAsync: async () => {
        throw new Error(longMessage);
      },
    });
    const status = await discoverer.status();
    assert.equal(status.status, "error");
    assert.match(status.message, /^Could not run ardia: boom/);
    assert.ok(status.message.length <= 200, `status message too long: ${status.message.length}`);

    const activated = await discoverer.activateTab("tab-abc-1");
    assert.equal(activated.ok, false);
    assert.match(activated.error, /^Could not run ardia: boom/);
    assert.ok(activated.error.length <= 200, `activate error too long: ${activated.error.length}`);
  });

  it("pins shell:false in the shared bounded exec wrapper used by both bridge paths", () => {
    const helperSource = readFileSync(path.join(REPO_ROOT, "bridge/discovery-helpers.mjs"), "utf8");
    assert.match(helperSource, /spawnImpl\(/, "discovery-helpers must use spawn");
    assert.match(helperSource, /shell:\s*false/, "shared wrapper must explicitly disable the shell");
    assert.match(helperSource, /detached:\s*process\.platform !== "win32"/, "shared wrapper must use a detached process group on POSIX");
    const serverSource = readFileSync(path.join(REPO_ROOT, "bridge/server.mjs"), "utf8");
    assert.match(serverSource, /boundedExecAsync/, "bridge server must use the shared bounded wrapper");
    assert.match(serverSource, /env:\s*RUNTIME_ENV/, "bridge server must keep scrubbed RUNTIME_ENV");
    assert.match(serverSource, /terminateBoundedExecChildren\(/, "bridge server must import/use bounded child cleanup");
    assert.match(
      serverSource,
      /for \(const sig of \["SIGINT", "SIGTERM"\]\)[\s\S]*?terminateBoundedExecChildren\("SIGKILL"\)[\s\S]*?process\.exit\(0\)/,
      "bridge SIGINT/SIGTERM handlers must clean up detached bounded children before exiting",
    );
    assert.match(
      serverSource,
      /process\.on\("exit"[\s\S]*?terminateBoundedExecChildren\("SIGKILL"\)/,
      "bridge must also clean up bounded children on process exit",
    );
  });
});
