/**
 * Generate the extension icons (16/48/128 px PNG) with no external tools.
 *
 * The artwork is rasterized at 4x and box-downsampled for smooth edges, then
 * encoded as a minimal RGBA PNG (zlib + CRC32).
 *
 * Usage: node scripts/make-icons.mjs
 */

import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32 } from "./lib/crc32.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = join(ROOT, "icons");
const SIZES = [16, 48, 128];
const SUPERSAMPLE = 4;

const WHITE = [255, 255, 255];
const PURPLE = [124, 58, 237];
const GRADIENT_TOP = [139, 92, 246]; // violet-500
const GRADIENT_BOTTOM = [91, 33, 182]; // violet-800

// ---------------------------------------------------------------------------
// Artwork
// ---------------------------------------------------------------------------

/**
 * Render one icon at the requested size.
 * @returns {Uint8Array} RGBA bytes
 */
function renderIcon(size) {
  const n = size * SUPERSAMPLE;
  const out = new Uint8Array(size * size * 4);

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      let coverage = 0;

      // Average SUPERSAMPLE^2 sub-pixels (all shapes are opaque).
      for (let sy = 0; sy < SUPERSAMPLE; sy += 1) {
        for (let sx = 0; sx < SUPERSAMPLE; sx += 1) {
          const u = (x * SUPERSAMPLE + sx + 0.5) / n;
          const v = (y * SUPERSAMPLE + sy + 0.5) / n;
          const color = sample(u, v);
          if (!color) continue;
          r += color[0];
          g += color[1];
          b += color[2];
          coverage += 1;
        }
      }

      const index = (y * size + x) * 4;
      if (coverage > 0) {
        out[index] = Math.round(r / coverage);
        out[index + 1] = Math.round(g / coverage);
        out[index + 2] = Math.round(b / coverage);
        out[index + 3] = Math.round((coverage / (SUPERSAMPLE * SUPERSAMPLE)) * 255);
      }
    }
  }

  return out;
}

/**
 * Color of one sub-pixel in normalized [0,1] coordinates, or null for
 * transparent. Shapes are painted back to front.
 */
function sample(u, v) {
  // Rounded-square background with a subtle vertical gradient.
  if (sdRoundRect(u, v, 0.5, 0.5, 0.5, 0.5, 0.22) > 0) return null;
  let color = mix(GRADIENT_TOP, GRADIENT_BOTTOM, clamp01(v));

  // Browser window outline.
  const windowSd = sdRoundRect(u, v, 0.5, 0.47, 0.29, 0.23, 0.07);
  if (Math.abs(windowSd) <= 0.023) color = WHITE;

  // Window top bar.
  if (insideRect(u, v, 0.5, 0.405, 0.26, 0.015)) color = WHITE;

  // Three traffic-light dots.
  for (const cx of [0.3, 0.375, 0.45]) {
    if (Math.hypot(u - cx, v - 0.335) <= 0.021) color = WHITE;
  }

  // Badge with a plus: "browse plus".
  if (Math.hypot(u - 0.755, v - 0.76) <= 0.195) color = WHITE;
  const plusH = insideRect(u, v, 0.755, 0.76, 0.085, 0.027);
  const plusV = insideRect(u, v, 0.755, 0.76, 0.027, 0.085);
  if (plusH || plusV) color = PURPLE;

  return color;
}

// ---------------------------------------------------------------------------
// Geometry helpers
// ---------------------------------------------------------------------------

/** Signed distance to a rounded rectangle (negative inside). */
function sdRoundRect(px, py, cx, cy, hw, hh, radius) {
  const qx = Math.abs(px - cx) - (hw - radius);
  const qy = Math.abs(py - cy) - (hh - radius);
  return (
    Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) +
    Math.min(Math.max(qx, qy), 0) -
    radius
  );
}

function insideRect(px, py, cx, cy, hw, hh) {
  return Math.abs(px - cx) <= hw && Math.abs(py - cy) <= hh;
}

function mix(a, b, t) {
  return [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t),
  ];
}

function clamp01(value) {
  return Math.min(1, Math.max(0, value));
}

// ---------------------------------------------------------------------------
// Minimal PNG encoder (8-bit RGBA, no filtering)
// ---------------------------------------------------------------------------

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function encodePng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);

  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter type: none
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), rowStart + 1);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);

  const typeBytes = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);

  return Buffer.concat([length, typeBytes, data, crc]);
}

// ---------------------------------------------------------------------------
// Entry point (runs after all constants are initialized)
// ---------------------------------------------------------------------------

mkdirSync(OUT_DIR, { recursive: true });

for (const size of SIZES) {
  const rgba = renderIcon(size);
  const png = encodePng(size, size, rgba);
  const file = join(OUT_DIR, `icon${size}.png`);
  writeFileSync(file, png);
  console.log(`wrote icons/icon${size}.png (${png.length} bytes)`);
}
