/**
 * Pure, dependency-free screenshot validation, crop-math, and sanitization helpers.
 * Safe to import from extension pages, MV3 service workers, and Node tests.
 */

export const PENDING_SCREENSHOT_KEY = "pendingScreenshotContext";
export const OVERLAY_AGENTS_KEY = "overlayAgentList";
export const MAX_SCREENSHOT_ATTACHMENTS = 4;
export const MAX_SCREENSHOT_BYTES = 4 * 1024 * 1024;
export const MAX_SCREENSHOT_DIMENSION = 1920;
export const ALLOWED_IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

const DATA_URL_RE = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/;
const ALLOWED_MODES = new Set(["region", "full", "paste", "drop"]);

/**
 * Compute accurate decoded byte length of a base64 string (accounting for `=` padding).
 */
export function estimateBase64Bytes(base64) {
  if (typeof base64 !== "string") return 0;
  const clean = base64.replace(/\s+/g, "");
  if (!clean) return 0;
  let padding = 0;
  if (clean.endsWith("==")) padding = 2;
  else if (clean.endsWith("=")) padding = 1;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

/**
 * Validate an image data URL against allowed MIME types, strict base64 syntax,
 * non-empty decoded payload, and MAX_SCREENSHOT_BYTES.
 */
export function parseImageDataUrl(dataUrl) {
  if (typeof dataUrl !== "string") return null;
  const match = DATA_URL_RE.exec(dataUrl);
  if (!match) return null;

  const mimeType = match[1];
  const base64 = match[2];
  if (!ALLOWED_IMAGE_MIME_TYPES.has(mimeType) || !base64) return null;
  // Require at least one non-padding base64 char and at most two trailing '=' padding chars.
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return null;

  const approxBytes = estimateBase64Bytes(base64);
  if (approxBytes <= 0 || approxBytes > MAX_SCREENSHOT_BYTES) return null;

  return { mimeType, base64, approxBytes };
}

/**
 * Map a viewport CSS-pixel selection rect onto captured image pixels, clamp to image
 * bounds, and proportionally downscale if the longest side exceeds maxDim.
 * Passing null/undefined for `rect` treats the source as the full image.
 */
export function computeCropRegion(rect, imageWidth, imageHeight, maxDim = MAX_SCREENSHOT_DIMENSION) {
  const imgW = Number(imageWidth);
  const imgH = Number(imageHeight);
  const limit = Number(maxDim);
  if (
    !Number.isFinite(imgW) ||
    !Number.isFinite(imgH) ||
    !Number.isFinite(limit) ||
    imgW <= 0 ||
    imgH <= 0 ||
    limit <= 0
  ) {
    return null;
  }

  let sx = 0;
  let sy = 0;
  let sw = Math.round(imgW);
  let sh = Math.round(imgH);

  if (rect !== null && rect !== undefined) {
    if (typeof rect !== "object") return null;
    const x = Number(rect.x);
    const y = Number(rect.y);
    const width = Number(rect.width);
    const height = Number(rect.height);
    const viewportWidth = Number(rect.viewportWidth);
    const viewportHeight = Number(rect.viewportHeight);

    if (
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      !Number.isFinite(width) ||
      !Number.isFinite(height) ||
      !Number.isFinite(viewportWidth) ||
      !Number.isFinite(viewportHeight) ||
      viewportWidth <= 0 ||
      viewportHeight <= 0 ||
      width < 4 ||
      height < 4
    ) {
      return null;
    }

    const scaleX = imgW / viewportWidth;
    const scaleY = imgH / viewportHeight;

    const ex = Math.max(0, Math.min(imgW, Math.round((x + width) * scaleX)));
    const ey = Math.max(0, Math.min(imgH, Math.round((y + height) * scaleY)));
    sx = Math.max(0, Math.min(imgW, Math.round(x * scaleX)));
    sy = Math.max(0, Math.min(imgH, Math.round(y * scaleY)));
    sw = ex - sx;
    sh = ey - sy;
  }

  if (sw <= 0 || sh <= 0) return null;

  let outWidth = sw;
  let outHeight = sh;
  const maxSide = Math.max(sw, sh);
  if (maxSide > limit) {
    const downscale = limit / maxSide;
    outWidth = Math.max(1, Math.round(sw * downscale));
    outHeight = Math.max(1, Math.round(sh * downscale));
  }

  return { sx, sy, sw, sh, outWidth, outHeight };
}

/**
 * Validate and normalize a screenshot attachment payload.
 */
export function sanitizeScreenshotAttachment(raw) {
  if (!raw || typeof raw !== "object") return null;
  const parsed = parseImageDataUrl(raw.dataUrl);
  if (!parsed) return null;

  const id =
    typeof raw.id === "string" && raw.id.trim()
      ? raw.id.trim().slice(0, 128)
      : typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `shot-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  let sourceUrl = "";
  if (typeof raw.sourceUrl === "string" && raw.sourceUrl.trim()) {
    try {
      const parsedUrl = new URL(raw.sourceUrl.trim());
      if (parsedUrl.protocol === "http:" || parsedUrl.protocol === "https:") {
        sourceUrl = parsedUrl.href;
      }
    } catch {
      sourceUrl = "";
    }
  }

  const sourceTitle = String(raw.sourceTitle ?? "")
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);

  const widthNum = Number(raw.width);
  const heightNum = Number(raw.height);
  const width = Number.isFinite(widthNum) && widthNum > 0 ? Math.round(widthNum) : 0;
  const height = Number.isFinite(heightNum) && heightNum > 0 ? Math.round(heightNum) : 0;

  const capturedAtNum = Number(raw.capturedAt);
  const capturedAt =
    Number.isFinite(capturedAtNum) && capturedAtNum > 0 ? Math.round(capturedAtNum) : Date.now();

  const rawMode = typeof raw.mode === "string" ? raw.mode.trim() : "";
  const mode = ALLOWED_MODES.has(rawMode) ? rawMode : "region";

  return {
    id,
    dataUrl: `data:${parsed.mimeType};base64,${parsed.base64}`,
    mimeType: parsed.mimeType,
    base64: parsed.base64,
    width,
    height,
    sourceUrl,
    sourceTitle,
    capturedAt,
    mode,
  };
}

/**
 * Format errors thrown by chrome.tabs.captureVisibleTab into user-friendly text.
 */
export function formatCaptureVisibleTabError(error) {
  const message =
    typeof error === "string" ? error : error?.message || "Could not capture visible tab.";
  if (/<all_urls>|activeTab/i.test(message)) {
    return "Allow screenshot access in the permission prompt, or use Alt+Shift+S.";
  }
  return message;
}
