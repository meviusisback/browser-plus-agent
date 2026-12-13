/**
 * Browse Plus Agent - Bridge screenshot validation, materialization, and
 * per-agent attachment helpers.
 *
 * Zero-dependency Node ESM module.
 */

import crypto from "node:crypto";
import {
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

export const MAX_BRIDGE_IMAGES = 4;
export const MAX_BRIDGE_IMAGE_BYTES = 4 * 1024 * 1024;
export const SCREENSHOT_TMP_DIR = path.join(os.tmpdir(), "browse-plus-agent-screenshots");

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

function sweepStaleScreenshots(tmpDir) {
  try {
    const cutoff = Date.now() - STALE_SCREENSHOT_AGE_MS;
    for (const entry of readdirSync(tmpDir)) {
      if (!entry.startsWith("bpa-shot-")) continue;
      const target = path.join(tmpDir, entry);
      try {
        const st = statSync(target);
        if (st.isFile() && st.mtimeMs < cutoff) {
          unlinkSync(target);
        }
      } catch {
        /* best-effort cleanup */
      }
    }
  } catch {
    /* ignore */
  }
}

function writePrivateFileSync(filePath, buf) {
  const fd = openSync(filePath, "wx", 0o600);
  try {
    let offset = 0;
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset);
    }
  } finally {
    closeSync(fd);
  }
  try {
    chmodSync(filePath, 0o600);
  } catch {
    /* ignore on platforms without POSIX chmod */
  }
}

/**
 * Validate and write image attachments to private temporary files for CLI agents.
 */
export function materializeBridgeImages(rawImages, { tmpDir = SCREENSHOT_TMP_DIR } = {}) {
  const validated = validateBridgeImages(rawImages);
  if (validated.length === 0) {
    return { files: [], tmpDir, cleanup: () => {} };
  }

  mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(tmpDir, 0o700);
  } catch {
    /* ignore on platforms without POSIX chmod */
  }
  sweepStaleScreenshots(tmpDir);

  const files = [];
  const unlinkAll = () => {
    for (const f of files) {
      try {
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
      writePrivateFileSync(filePath, img.buffer);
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
