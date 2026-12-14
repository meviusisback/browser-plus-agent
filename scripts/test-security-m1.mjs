/**
 * Security regression tests for finding M1 (Medium):
 * screenshot temp directory in world-writable /tmp had no symlink/ownership
 * checks, so another local user could pre-create it as a symlink (or as a
 * directory they own) and have screenshots written where they can be swapped,
 * substituted, or have a victim directory's permissions silently rewritten.
 *
 * Usage: node --test scripts/test-security-m1.mjs
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import {
  constants as FS_CONSTANTS,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";

import {
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  PRIVATE_FILE_OPEN_FLAGS,
  SCREENSHOT_TMP_DIR,
  ScreenshotTmpDirError,
  UNSAFE_SCREENSHOT_DIR_CODE,
  ensureScreenshotTmpDirSync,
  materializeBridgeImages,
  sweepStaleScreenshotsSync,
} from "../bridge/screenshot-utils.mjs";

const POSIX = typeof process.getuid === "function";
const CAN_SYMLINK = process.platform !== "win32";

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const PNG_DATA_URL = `data:image/png;base64,${PNG_BYTES.toString("base64")}`;
const OLD_MTIME = new Date(Date.now() - 60 * 60 * 1000);

function makeRoot() {
  return mkdtempSync(path.join(os.tmpdir(), "bpa-m1-"));
}

function modeOf(target) {
  return statSync(target).mode & 0o777;
}

function sortedEntries(dir) {
  return readdirSync(dir).sort();
}

/** Assert `fn` throws a ScreenshotTmpDirError whose message matches `re`. */
function assertUnsafe(fn, re) {
  assert.throws(fn, (error) => {
    assert.equal(error instanceof ScreenshotTmpDirError, true, `expected ScreenshotTmpDirError, got ${error}`);
    assert.equal(error.code, UNSAFE_SCREENSHOT_DIR_CODE);
    assert.match(error.message, re);
    return true;
  });
}

describe("screenshot temp dir hardening (security finding M1)", () => {
  it("refuses a symlinked temp dir without following it, chmod-ing it, or writing through it", { skip: !CAN_SYMLINK }, () => {
    const root = makeRoot();
    try {
      const victim = path.join(root, "victim");
      // Deliberately loose mode, so any chmod through the symlink is observable.
      mkdirSync(victim, { mode: 0o755 });
      chmodSync(victim, 0o755);

      const link = path.join(root, "browse-plus-agent-screenshots");
      symlinkSync(victim, link);
      assert.equal(lstatSync(link).isSymbolicLink(), true);

      assertUnsafe(() => ensureScreenshotTmpDirSync(link), /symbolic link/);
      assertUnsafe(() => materializeBridgeImages([{ dataUrl: PNG_DATA_URL }], { tmpDir: link }), /symbolic link/);

      // Still a symlink; target untouched and empty.
      assert.equal(lstatSync(link).isSymbolicLink(), true);
      if (POSIX) assert.equal(modeOf(victim), 0o755);
      assert.deepEqual(sortedEntries(victim), []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a temp path that exists but is not a directory", () => {
    const root = makeRoot();
    try {
      const notADir = path.join(root, "screenshots");
      writeFileSync(notADir, "not a directory");

      assertUnsafe(() => ensureScreenshotTmpDirSync(notADir), /not a directory/);
      assertUnsafe(
        () => materializeBridgeImages([{ dataUrl: PNG_DATA_URL }], { tmpDir: notADir }),
        /not a directory/,
      );

      // The file is left exactly as it was.
      assert.equal(readFileSync(notADir, "utf8"), "not a directory");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a temp dir owned by another uid and does not chmod, write, or sweep it", { skip: !POSIX }, () => {
    const root = makeRoot();
    try {
      const dir = path.join(root, "screenshots");
      mkdirSync(dir, { mode: 0o700 });
      chmodSync(dir, 0o700);

      const stalePath = path.join(dir, "bpa-shot-stale.png");
      writeFileSync(stalePath, "stale-screenshot");
      utimesSync(stalePath, OLD_MTIME, OLD_MTIME);

      // Simulate a directory created by another local user.
      const foreignGetuid = () => process.getuid() + 1;

      assertUnsafe(() => ensureScreenshotTmpDirSync(dir, { getuid: foreignGetuid }), /owned by uid/);
      assertUnsafe(
        () => materializeBridgeImages([{ dataUrl: PNG_DATA_URL }], { tmpDir: dir, getuid: foreignGetuid }),
        /owned by uid/,
      );
      assertUnsafe(() => sweepStaleScreenshotsSync(dir, { getuid: foreignGetuid }), /owned by uid/);

      // Not chmod-ed, nothing written, stale file not swept.
      assert.equal(modeOf(dir), 0o700);
      assert.deepEqual(sortedEntries(dir), ["bpa-shot-stale.png"]);
      assert.equal(readFileSync(stalePath, "utf8"), "stale-screenshot");

      // The same directory passes with the real uid, proving getuid was the only blocker.
      assert.doesNotThrow(() => ensureScreenshotTmpDirSync(dir));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a temp dir with loose permissions instead of chmod-ing it", () => {
    const root = makeRoot();
    try {
      for (const looseMode of [0o755, 0o777]) {
        const dir = path.join(root, `screenshots-${looseMode.toString(8)}`);
        mkdirSync(dir, { mode: 0o700 });
        if (POSIX) chmodSync(dir, looseMode);

        assertUnsafe(
          () => materializeBridgeImages([{ dataUrl: PNG_DATA_URL }], { tmpDir: dir }),
          /not private/,
        );

        if (POSIX) assert.equal(modeOf(dir), looseMode);
        assert.deepEqual(sortedEntries(dir), []);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("sweeps stale entries with lstat only, never following symlinks", { skip: !CAN_SYMLINK }, () => {
    const root = makeRoot();
    try {
      const dir = path.join(root, "screenshots");
      mkdirSync(dir, { mode: 0o700 });

      const stalePath = path.join(dir, "bpa-shot-stale.png");
      writeFileSync(stalePath, "stale");
      utimesSync(stalePath, OLD_MTIME, OLD_MTIME);

      const freshPath = path.join(dir, "bpa-shot-fresh.png");
      writeFileSync(freshPath, "fresh");

      const unrelated = path.join(dir, "not-a-screenshot.txt");
      writeFileSync(unrelated, "keep me");
      utimesSync(unrelated, OLD_MTIME, OLD_MTIME);

      // A stale-looking symlink pointing at a file the user owns elsewhere.
      const victimFile = path.join(root, "victim.png");
      writeFileSync(victimFile, "do not delete");
      utimesSync(victimFile, OLD_MTIME, OLD_MTIME);
      const linkEntry = path.join(dir, "bpa-shot-link.png");
      symlinkSync(victimFile, linkEntry);

      assert.equal(sweepStaleScreenshotsSync(dir), 1);
      assert.deepEqual(sortedEntries(dir), [
        "bpa-shot-fresh.png",
        "bpa-shot-link.png",
        "not-a-screenshot.txt",
      ]);
      assert.equal(existsSync(victimFile), true);
      assert.equal(readFileSync(victimFile, "utf8"), "do not delete");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("re-verifies the directory before sweeping and refuses to unlink through a swapped dir", { skip: !CAN_SYMLINK }, () => {
    const root = makeRoot();
    try {
      // 1. Directory swapped for a symlink to a victim directory.
      const victim = path.join(root, "victim");
      mkdirSync(victim, { mode: 0o700 });
      const victimStale = path.join(victim, "bpa-shot-stale.png");
      writeFileSync(victimStale, "victim data");
      utimesSync(victimStale, OLD_MTIME, OLD_MTIME);

      const swapped = path.join(root, "screenshots");
      symlinkSync(victim, swapped);
      assertUnsafe(() => sweepStaleScreenshotsSync(swapped), /symbolic link/);
      assert.equal(existsSync(victimStale), true);

      // 2. Directory made world-writable after the fact.
      const looseDir = path.join(root, "loose");
      mkdirSync(looseDir, { mode: 0o700 });
      const looseStale = path.join(looseDir, "bpa-shot-stale.png");
      writeFileSync(looseStale, "loose data");
      utimesSync(looseStale, OLD_MTIME, OLD_MTIME);
      if (POSIX) chmodSync(looseDir, 0o777);
      if (POSIX) {
        assertUnsafe(() => sweepStaleScreenshotsSync(looseDir), /not private/);
        assert.equal(existsSync(looseStale), true);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("cleanup() refuses to unlink files after the directory is swapped for a symlink", { skip: !CAN_SYMLINK }, () => {
    const root = makeRoot();
    try {
      const dir = path.join(root, "screenshots");
      const mat = materializeBridgeImages([{ dataUrl: PNG_DATA_URL }], { tmpDir: dir });
      assert.equal(mat.files.length, 1);

      const name = path.basename(mat.files[0].path);

      // Attacker replaces the directory with a symlink to a directory holding a
      // file with the same basename.
      const victim = path.join(root, "victim");
      mkdirSync(victim, { mode: 0o700 });
      const victimFile = path.join(victim, name);
      writeFileSync(victimFile, "attacker controlled");
      utimesSync(victimFile, OLD_MTIME, OLD_MTIME);

      rmSync(dir, { recursive: true, force: true });
      symlinkSync(victim, dir);

      assert.doesNotThrow(() => mat.cleanup());
      assert.equal(existsSync(victimFile), true);
      assert.equal(readFileSync(victimFile, "utf8"), "attacker controlled");
      // Idempotent second call is still safe.
      assert.doesNotThrow(() => mat.cleanup());
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("creates a private directory (0700) with 0600 files and cleanup deletes them", () => {
    const root = makeRoot();
    try {
      // Nested path with missing parents: still ends up private.
      const dir = path.join(root, "state", "nested", "browse-plus-agent-screenshots");
      const mat = materializeBridgeImages([{ dataUrl: PNG_DATA_URL }], { tmpDir: dir });

      assert.equal(mat.tmpDir, dir);
      assert.equal(mat.files.length, 1);
      assert.equal(path.dirname(mat.files[0].path), dir);
      assert.match(path.basename(mat.files[0].path), /^bpa-shot-[0-9a-f-]+\.png$/);

      if (POSIX) {
        assert.equal(modeOf(dir), 0o700);
        assert.equal(modeOf(mat.files[0].path), 0o600);
      }
      assert.equal(readFileSync(mat.files[0].path).equals(PNG_BYTES), true);

      mat.cleanup();
      assert.equal(existsSync(mat.files[0].path), false);
      if (POSIX) assert.equal(modeOf(dir), 0o700);
      assert.deepEqual(sortedEntries(dir), []);

      // Idempotent second call should not throw.
      assert.doesNotThrow(() => mat.cleanup());

      // The same directory is accepted again on the next run.
      const again = materializeBridgeImages([{ dataUrl: PNG_DATA_URL }], { tmpDir: dir });
      assert.equal(again.files.length, 1);
      again.cleanup();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps empty-image calls side-effect free and does not create the dir", () => {
    const root = makeRoot();
    try {
      const dir = path.join(root, "screenshots");
      const mat = materializeBridgeImages([], { tmpDir: dir });
      assert.deepEqual(mat.files, []);
      assert.equal(existsSync(dir), false);
      assert.doesNotThrow(() => mat.cleanup());
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("opens private files with O_CREAT|O_EXCL|O_WRONLY plus O_NOFOLLOW", () => {
    assert.equal(PRIVATE_DIR_MODE, 0o700);
    assert.equal(PRIVATE_FILE_MODE, 0o600);
    assert.equal(
      SCREENSHOT_TMP_DIR,
      path.join(os.tmpdir(), "browse-plus-agent-screenshots"),
    );

    assert.equal(PRIVATE_FILE_OPEN_FLAGS & FS_CONSTANTS.O_CREAT, FS_CONSTANTS.O_CREAT);
    assert.equal(PRIVATE_FILE_OPEN_FLAGS & FS_CONSTANTS.O_EXCL, FS_CONSTANTS.O_EXCL);
    assert.equal(PRIVATE_FILE_OPEN_FLAGS & FS_CONSTANTS.O_WRONLY, FS_CONSTANTS.O_WRONLY);
    if (FS_CONSTANTS.O_NOFOLLOW) {
      assert.equal(
        PRIVATE_FILE_OPEN_FLAGS & FS_CONSTANTS.O_NOFOLLOW,
        FS_CONSTANTS.O_NOFOLLOW,
      );
    }
  });
});
