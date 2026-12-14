/**
 * Browse Plus Agent - Bridge screenshot validation, materialization, and
 * per-agent attachment helpers.
 *
 * Zero-dependency Node ESM module.
 */

import crypto from "node:crypto";
import {
  constants as FS_CONSTANTS,
  chmodSync,
  closeSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

export const MAX_BRIDGE_IMAGES = 4;
export const MAX_BRIDGE_IMAGE_BYTES = 4 * 1024 * 1024;
export const SCREENSHOT_TMP_DIR = path.join(os.tmpdir(), "browse-plus-agent-screenshots");

/** Mode a screenshot temp directory must have (owner rwx only). */
export const PRIVATE_DIR_MODE = 0o700;
/** Mode every materialized screenshot file must have (owner rw only). */
export const PRIVATE_FILE_MODE = 0o600;
/** `O_NOFOLLOW` is absent on platforms that cannot create symlinks. */
export const PRIVATE_FILE_OPEN_FLAGS =
  FS_CONSTANTS.O_CREAT |
  FS_CONSTANTS.O_EXCL |
  FS_CONSTANTS.O_WRONLY |
  (FS_CONSTANTS.O_NOFOLLOW || 0);
/** Error code thrown when the screenshot temp directory is not trustworthy. */
export const UNSAFE_SCREENSHOT_DIR_CODE = "ERR_UNSAFE_SCREENSHOT_DIR";

const DIR_PERM_MASK = 0o777;

/**
 * Raised when the screenshot temp directory exists but is not a private,
 * owner-controlled directory (symlink, wrong owner, wrong mode, not a dir).
 */
export class ScreenshotTmpDirError extends Error {
  constructor(message) {
    super(message);
    this.name = "ScreenshotTmpDirError";
    this.code = UNSAFE_SCREENSHOT_DIR_CODE;
  }
}

const IMAGE_DATA_URL_RE = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/;
const MIME_TO_EXT = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
};
const STALE_SCREENSHOT_AGE_MS = 30 * 60 * 1000;

/**
 * Verify that decoded image bytes start with the binary signature matching mimeType.
 */
export function verifyImageMagicBytes(buf, mimeType) {
  if (!buf || typeof buf.length !== "number") return false;
  if (mimeType === "image/png") {
    return (
      buf.length >= 8 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a
    );
  }
  if (mimeType === "image/jpeg") {
    return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (mimeType === "image/webp") {
    return (
      buf.length >= 12 &&
      buf[0] === 0x52 && // R
      buf[1] === 0x49 && // I
      buf[2] === 0x46 && // F
      buf[3] === 0x46 && // F
      buf[8] === 0x57 && // W
      buf[9] === 0x45 && // E
      buf[10] === 0x42 && // B
      buf[11] === 0x50 // P
    );
  }
  return false;
}

/**
 * Strictly validate up to 4 base64 PNG/JPEG/WebP data URLs and decode buffers.
 */
export function validateBridgeImages(rawImages) {
  if (!Array.isArray(rawImages) || rawImages.length === 0) return [];
  if (rawImages.length > MAX_BRIDGE_IMAGES) {
    throw new Error(`Too many images attached (max ${MAX_BRIDGE_IMAGES}).`);
  }

  return rawImages.map((item, idx) => {
    const dataUrl = typeof item?.dataUrl === "string" ? item.dataUrl.trim() : "";
    const match = IMAGE_DATA_URL_RE.exec(dataUrl);
    if (!match) {
      throw new Error(`Invalid image #${idx + 1}: expected PNG, JPEG, or WebP base64 data URL.`);
    }

    const mimeType = match[1];
    const base64 = match[2];
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64) || base64.length % 4 === 1) {
      throw new Error(`Invalid base64 encoding in image #${idx + 1}.`);
    }

    const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
    const approxBytes = Math.floor((base64.length * 3) / 4) - padding;
    if (approxBytes <= 0 || approxBytes > MAX_BRIDGE_IMAGE_BYTES) {
      throw new Error(`Image #${idx + 1} exceeds max size of 4 MB.`);
    }

    const buffer = Buffer.from(base64, "base64");
    if (buffer.length === 0 || buffer.length > MAX_BRIDGE_IMAGE_BYTES) {
      throw new Error(`Image #${idx + 1} exceeds max size of 4 MB.`);
    }
    if (!verifyImageMagicBytes(buffer, mimeType)) {
      throw new Error(`Image #${idx + 1} binary header does not match ${mimeType}.`);
    }

    const ext = MIME_TO_EXT[mimeType] || "png";
    return { mimeType, ext, base64, dataUrl, buffer };
  });
}

/**
 * Resolve the `getuid` implementation to use.
 *
 * Injectable so tests can deterministically simulate a directory owned by
 * another local user. Returns `null` on platforms without POSIX uids (Windows),
 * where owner/mode checks are meaningless and are skipped.
 */
function resolveGetuid(getuid) {
  if (typeof getuid === "function") return getuid;
  if (typeof process.getuid === "function") return () => process.getuid();
  return null;
}

function lstatOrNull(target) {
  try {
    return lstatSync(target);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Reject anything that is not a private directory owned by the current user.
 *
 * Never mutates the path: a pre-existing directory with a foreign owner or a
 * loose mode is refused outright instead of being `chmod`-ed (which would
 * silently re-permission an attacker- or victim-owned directory, and could be
 * redirected through a symlink).
 */
function assertPrivateTmpDir(dirPath, stats, getuid) {
  if (!stats) {
    throw new ScreenshotTmpDirError(
      `Unsafe screenshot temp dir ${dirPath}: path does not exist after creation.`,
    );
  }
  if (stats.isSymbolicLink()) {
    throw new ScreenshotTmpDirError(
      `Unsafe screenshot temp dir ${dirPath}: path is a symbolic link, refusing to follow it.`,
    );
  }
  if (!stats.isDirectory()) {
    throw new ScreenshotTmpDirError(
      `Unsafe screenshot temp dir ${dirPath}: path exists but is not a directory.`,
    );
  }

  const getuidFn = resolveGetuid(getuid);
  if (!getuidFn) return stats;

  let expectedUid;
  try {
    expectedUid = getuidFn();
  } catch {
    expectedUid = undefined;
  }
  if (typeof expectedUid === "number" && stats.uid !== expectedUid) {
    throw new ScreenshotTmpDirError(
      `Unsafe screenshot temp dir ${dirPath}: owned by uid ${stats.uid}, expected uid ${expectedUid}.`,
    );
  }

  const mode = stats.mode & DIR_PERM_MASK;
  if (mode !== PRIVATE_DIR_MODE) {
    throw new ScreenshotTmpDirError(
      `Unsafe screenshot temp dir ${dirPath}: mode 0o${mode.toString(8)} is not private, expected 0o700.`,
    );
  }
  return stats;
}

/**
 * Create (if missing) and validate the screenshot temp directory.
 *
 * Guards against the classic world-writable `/tmp` attack: another local user
 * pre-creating the directory as a symlink (or as a directory they own) so that
 * screenshots are written where they can be swapped/substituted, or so that a
 * victim-owned directory gets its permissions silently rewritten.
 *
 * Returns the validated `lstat` of the directory.
 */
export function ensureScreenshotTmpDirSync(tmpDir = SCREENSHOT_TMP_DIR, { getuid } = {}) {
  const dirPath = String(tmpDir);

  const existing = lstatOrNull(dirPath);
  if (existing) return assertPrivateTmpDir(dirPath, existing, getuid);

  let created = false;
  try {
    mkdirSync(dirPath, { mode: PRIVATE_DIR_MODE });
    created = true;
  } catch (error) {
    if (error?.code === "EEXIST") {
      // Lost an `mkdir` race: treat whatever landed there as pre-existing, so it
      // is validated strictly and never `chmod`-ed.
      return assertPrivateTmpDir(dirPath, lstatSync(dirPath), getuid);
    }
    if (error?.code !== "ENOENT") throw error;

    // Missing parent components: create them, then create the leaf ourselves
    // (non-recursively) so `created` below can only be true for a directory we
    // just made.
    mkdirSync(path.dirname(dirPath), { recursive: true, mode: PRIVATE_DIR_MODE });
    try {
      mkdirSync(dirPath, { mode: PRIVATE_DIR_MODE });
      created = true;
    } catch (nestedError) {
      if (nestedError?.code !== "EEXIST") throw nestedError;
      return assertPrivateTmpDir(dirPath, lstatSync(dirPath), getuid);
    }
  }

  const stats = lstatSync(dirPath);
  if (!created) return assertPrivateTmpDir(dirPath, stats, getuid);
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new ScreenshotTmpDirError(
      `Unsafe screenshot temp dir ${dirPath}: unexpected file type after creation.`,
    );
  }

  // We created this directory ourselves, so tightening it to 0700 can only
  // affect our own fresh directory (umask may have dropped bits).
  if ((stats.mode & DIR_PERM_MASK) !== PRIVATE_DIR_MODE) {
    try {
      chmodSync(dirPath, PRIVATE_DIR_MODE);
    } catch {
      /* ignore on platforms without POSIX chmod */
    }
  }
  return assertPrivateTmpDir(dirPath, lstatSync(dirPath), getuid);
}

function isSamePrivateDir(dirPath, identity, getuid) {
  try {
    const stats = assertPrivateTmpDir(dirPath, lstatSync(dirPath), getuid);
    return stats.dev === identity.dev && stats.ino === identity.ino;
  } catch {
    return false;
  }
}

/**
 * Delete stale `bpa-shot-*` files from the screenshot temp directory.
 *
 * Re-validates the directory first and re-checks its identity before every
 * `unlink`, and uses `lstat` for entries so the sweep can never be redirected
 * through a symlink. Throws `ScreenshotTmpDirError` instead of touching an
 * unsafe directory. Returns the number of removed files.
 */
export function sweepStaleScreenshotsSync(
  tmpDir = SCREENSHOT_TMP_DIR,
  { getuid, now = Date.now(), maxAgeMs = STALE_SCREENSHOT_AGE_MS } = {},
) {
  const dirPath = String(tmpDir);
  const stats = lstatOrNull(dirPath);
  if (!stats) return 0;
  assertPrivateTmpDir(dirPath, stats, getuid);

  const identity = { dev: stats.dev, ino: stats.ino };
  const cutoff = now - maxAgeMs;
  let removed = 0;
  let entries;
  try {
    entries = readdirSync(dirPath);
  } catch {
    return 0;
  }

  for (const entry of entries) {
    if (typeof entry !== "string" || !entry.startsWith("bpa-shot-")) continue;
    const target = path.join(dirPath, entry);
    try {
      const entryStats = lstatSync(target);
      // lstat + isFile(): symlinks and other non-regular entries are skipped.
      if (entryStats.isSymbolicLink() || !entryStats.isFile()) continue;
      if (entryStats.mtimeMs >= cutoff) continue;
      if (!isSamePrivateDir(dirPath, identity, getuid)) break;
      unlinkSync(target);
      removed += 1;
    } catch {
      /* best-effort cleanup */
    }
  }
  return removed;
}

function writePrivateFileSync(filePath, buf) {
  // O_NOFOLLOW: never write through a symlink swapped in between calls.
  const fd = openSync(filePath, PRIVATE_FILE_OPEN_FLAGS, PRIVATE_FILE_MODE);
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) {
      throw new ScreenshotTmpDirError(
        `Refusing to write screenshot to non-regular file: ${filePath}`,
      );
    }
    let offset = 0;
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset);
    }
    // fchmod on our own descriptor: no path re-resolution, no symlink race.
    try {
      fchmodSync(fd, PRIVATE_FILE_MODE);
    } catch {
      /* ignore on platforms without POSIX chmod */
    }
    return fstatSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Validate and write image attachments to private temporary files for CLI agents.
 */
export function materializeBridgeImages(rawImages, { tmpDir = SCREENSHOT_TMP_DIR, getuid } = {}) {
  const validated = validateBridgeImages(rawImages);
  if (validated.length === 0) {
    return { files: [], tmpDir, cleanup: () => {} };
  }

  // Create/validate the directory before anything is written. Refuses symlinks,
  // non-directories, foreign owners, and non-0700 modes without chmod-ing them.
  const dirStats = ensureScreenshotTmpDirSync(tmpDir, { getuid });
  const dirIdentity = { dev: dirStats.dev, ino: dirStats.ino };
  sweepStaleScreenshotsSync(tmpDir, { getuid });

  const files = [];
  /** path -> { dev, ino } captured at write time, so cleanup can detect swaps. */
  const written = new Map();
  const unlinkAll = () => {
    // Refuse to unlink anything if the directory was replaced after we wrote.
    if (!isSamePrivateDir(tmpDir, dirIdentity, getuid)) return;
    for (const f of files) {
      try {
        const known = written.get(f.path);
        const stats = lstatSync(f.path);
        if (stats.isSymbolicLink() || !stats.isFile()) continue;
        if (known && (stats.dev !== known.dev || stats.ino !== known.ino)) continue;
        unlinkSync(f.path);
      } catch (err) {
        if (err?.code !== "ENOENT") {
          /* best-effort cleanup */
        }
      }
    }
  };

  try {
    for (const img of validated) {
      const filePath = path.join(tmpDir, `bpa-shot-${crypto.randomUUID()}.${img.ext}`);
      const fileStats = writePrivateFileSync(filePath, img.buffer);
      written.set(filePath, { dev: fileStats.dev, ino: fileStats.ino });
      files.push({
        path: filePath,
        mimeType: img.mimeType,
        ext: img.ext,
        base64: img.base64,
        dataUrl: img.dataUrl,
      });
    }
  } catch (error) {
    unlinkAll();
    throw error;
  }

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    unlinkAll();
  };

  return { files, tmpDir, cleanup };
}

/**
 * Attach materialized image files to a CLI agent command spec without mutating inputs.
 */
export function applyImagesToAgentSpec(
  agentId,
  spec,
  imageFiles,
  { hasSession = false, tmpDir = SCREENSHOT_TMP_DIR } = {},
) {
  if (!Array.isArray(imageFiles) || imageFiles.length === 0) {
    return spec;
  }

  const args = [...(spec.args || [])];
  let stdin = spec.stdin;
  const paths = imageFiles.map((f) => f.path).join("\n");

  switch (agentId) {
    case "opencode": {
      const fileFlags = imageFiles.flatMap((f) => ["--file", f.path]);
      const sepIdx = args.lastIndexOf("--");
      if (sepIdx !== -1) {
        args.splice(sepIdx, 0, ...fileFlags);
      } else {
        args.push(...fileFlags);
      }
      break;
    }
    case "hermes": {
      const chatIdx = args.indexOf("chat");
      const insertAt = chatIdx !== -1 ? chatIdx + 1 : 0;
      args.splice(insertAt, 0, "--image", imageFiles[0].path);
      if (imageFiles.length > 1) {
        const extraPaths = imageFiles
          .slice(1)
          .map((f) => f.path)
          .join("\n");
        stdin = `[Additional attached screenshot file(s) — inspect these local image files:\n${extraPaths}\n]\n\n${stdin ?? ""}`;
      }
      break;
    }
    case "codex": {
      if (!hasSession) {
        const imageFlags = imageFiles.flatMap((f) => ["-i", f.path]);
        const dashIdx = args.lastIndexOf("-");
        if (dashIdx !== -1) {
          args.splice(dashIdx, 0, ...imageFlags);
        } else {
          args.push(...imageFlags);
        }
      } else {
        stdin = `[Attached screenshot file(s) — inspect these local image files:\n${paths}\n]\n\n${stdin ?? ""}`;
      }
      break;
    }
    case "pi":
    case "omp": {
      const atFiles = imageFiles.map((f) => `@${f.path}`);
      const sepIdx = args.lastIndexOf("--");
      if (sepIdx !== -1) {
        args.splice(sepIdx + 1, 0, ...atFiles);
      } else {
        args.push(...atFiles);
      }
      break;
    }
    case "claude": {
      args.push("--add-dir", tmpDir);
      stdin = `[Attached screenshot file(s) — use the Read tool to inspect these local image files before answering:\n${paths}\n]\n\n${stdin ?? ""}`;
      break;
    }
    case "agy": {
      args.push("--add-dir", tmpDir);
      const pIdx = args.indexOf("-p");
      if (pIdx !== -1 && pIdx + 1 < args.length) {
        args[pIdx + 1] = `[Attached screenshot file(s) — inspect these local image files with read_file before answering:\n${paths}\n]\n\n${args[pIdx + 1]}`;
      }
      break;
    }
    case "gemini": {
      const pIdx = args.indexOf("-p");
      if (pIdx !== -1 && pIdx + 1 < args.length) {
        args[pIdx + 1] = `[Attached screenshot file(s) — inspect these local image files before answering:\n${paths}\n]\n\n${args[pIdx + 1]}`;
      }
      break;
    }
    default:
      break;
  }

  return {
    ...spec,
    args,
    ...(stdin !== undefined ? { stdin } : {}),
  };
}

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function normalizeOllamaImageEntry(entry) {
  if (typeof entry === "string") {
    const trimmed = entry.trim();
    if (!trimmed) return "";
    const dataMatch = IMAGE_DATA_URL_RE.exec(trimmed);
    if (dataMatch) return dataMatch[2];
    return BASE64_RE.test(trimmed) && trimmed.length % 4 !== 1 ? trimmed : "";
  }
  if (entry && typeof entry === "object") {
    if (typeof entry.base64 === "string") {
      const b64 = entry.base64.trim();
      if (b64 && BASE64_RE.test(b64) && b64.length % 4 !== 1) return b64;
    }
    if (typeof entry.dataUrl === "string") {
      const dataMatch = IMAGE_DATA_URL_RE.exec(entry.dataUrl.trim());
      if (dataMatch) return dataMatch[2];
    }
  }
  return "";
}

function normalizeOpenAiImageUrl(entry) {
  if (typeof entry === "string") {
    const trimmed = entry.trim();
    return IMAGE_DATA_URL_RE.test(trimmed) ? trimmed : "";
  }
  if (entry && typeof entry === "object") {
    if (typeof entry.dataUrl === "string") {
      const trimmed = entry.dataUrl.trim();
      if (IMAGE_DATA_URL_RE.test(trimmed)) return trimmed;
    }
    if (
      typeof entry.mimeType === "string" &&
      MIME_TO_EXT[entry.mimeType] &&
      typeof entry.base64 === "string"
    ) {
      const b64 = entry.base64.trim();
      if (b64 && BASE64_RE.test(b64) && b64.length % 4 !== 1) {
        return `data:${entry.mimeType};base64,${b64}`;
      }
    }
  }
  return "";
}

/**
 * Attach base64 images to the last user message in an Ollama chat message list.
 * Normalizes any existing `.images` entries (including objects) to unique base64 strings.
 */
export function attachImagesToOllamaMessages(messages, imageFiles) {
  const list = Array.isArray(messages)
    ? messages.map((m) => {
        const clone = { ...m };
        if ("images" in clone) {
          const normalized = Array.isArray(clone.images)
            ? [...new Set(clone.images.map(normalizeOllamaImageEntry).filter(Boolean))]
            : [];
          if (normalized.length > 0) {
            clone.images = normalized;
          } else {
            delete clone.images;
          }
        }
        return clone;
      })
    : [];

  if (!Array.isArray(imageFiles) || imageFiles.length === 0) return list;
  const extraBase64 = imageFiles.map(normalizeOllamaImageEntry).filter(Boolean);
  if (extraBase64.length === 0) return list;

  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i]?.role === "user") {
      const existing = Array.isArray(list[i].images) ? list[i].images : [];
      const merged = [...new Set([...existing, ...extraBase64])];
      if (merged.length > 0) {
        list[i] = {
          ...list[i],
          images: merged,
        };
      }
      break;
    }
  }
  return list;
}

function appendOpenAiImageUrls(content, urls) {
  const baseContent = Array.isArray(content)
    ? [...content]
    : [{ type: "text", text: String(content ?? "") }];
  const existingUrls = new Set(
    baseContent
      .filter((p) => p?.type === "image_url" && typeof p?.image_url?.url === "string")
      .map((p) => p.image_url.url),
  );
  const imageParts = [];
  for (const url of urls) {
    if (!existingUrls.has(url)) {
      existingUrls.add(url);
      imageParts.push({ type: "image_url", image_url: { url } });
    }
  }
  return imageParts.length > 0 ? [...baseContent, ...imageParts] : baseContent;
}

/**
 * Convert user `.images` and attached imageFiles into OpenAI multimodal `image_url` content parts,
 * stripping any non-standard `.images` property from every cloned message without duplicating URLs.
 */
export function attachImagesToOpenAiMessages(messages, imageFiles) {
  const list = Array.isArray(messages)
    ? messages.map((m) => {
        const clone = { ...m };
        const rawImages = Array.isArray(clone.images) ? clone.images : [];
        delete clone.images;

        if (clone.role === "user" && rawImages.length > 0) {
          const urls = [...new Set(rawImages.map(normalizeOpenAiImageUrl).filter(Boolean))];
          if (urls.length > 0) {
            clone.content = appendOpenAiImageUrls(clone.content, urls);
          }
        }
        return clone;
      })
    : [];

  if (!Array.isArray(imageFiles) || imageFiles.length === 0) return list;

  const extraUrls = imageFiles.map(normalizeOpenAiImageUrl).filter(Boolean);
  if (extraUrls.length === 0) return list;

  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i]?.role === "user") {
      list[i] = {
        ...list[i],
        content: appendOpenAiImageUrls(list[i].content, extraUrls),
      };
      break;
    }
  }
  return list;
}
