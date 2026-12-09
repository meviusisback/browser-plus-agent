/**
 * Build the Chrome Web Store / GitHub release ZIP with no dependencies.
 *
 * Runtime files only (no scripts, docs or opencode skill). The ZIP is written
 * by hand using zlib deflate + CRC32.
 *
 * Usage: node scripts/package.mjs
 */

import { deflateRawSync } from "node:zlib";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32 } from "./lib/crc32.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DIST_DIR = join(ROOT, "dist");

/** Everything Chrome needs at runtime. */
const INCLUDE = [
  "manifest.json",
  "rules.json",
  "background.js",
  "content.js",
  "sidepanel.html",
  "sidepanel.js",
  "sidepanel.css",
  "options.html",
  "options.js",
  "options.css",
  "lib",
  "styles",
  "icons",
];

const manifest = JSON.parse(readFileSync(join(ROOT, "manifest.json"), "utf8"));

const files = [];
for (const entry of INCLUDE) {
  const absolute = join(ROOT, entry);
  if (!existsSync(absolute)) {
    throw new Error(
      `Missing ${entry}. Run "npm run icons" first if the icons were not generated.`,
    );
  }
  collect(absolute);
}

function collect(absolute) {
  if (statSync(absolute).isDirectory()) {
    for (const child of readdirSync(absolute).sort()) {
      collect(join(absolute, child));
    }
    return;
  }
  // Skip OS junk if it ever sneaks into an included folder.
  if (extname(absolute) === ".DS_Store") return;
  files.push(absolute);
}

const entries = files.map((absolute) => ({
  name: relative(ROOT, absolute).split(sep).join("/"),
  data: readFileSync(absolute),
}));

const zip = buildZip(entries);
mkdirSync(DIST_DIR, { recursive: true });

const output = join(DIST_DIR, `browse-plus-agent-${manifest.version}.zip`);
writeFileSync(output, zip);
console.log(`wrote dist/browse-plus-agent-${manifest.version}.zip (${zip.length} bytes, ${entries.length} files)`);

// ---------------------------------------------------------------------------
// Minimal ZIP writer (deflate, UTF-8 names, no ZIP64)
// ---------------------------------------------------------------------------

function buildZip(items) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  const now = new Date();
  const dosTime = ((now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)) & 0xffff;
  const dosDate =
    (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xffff;

  for (const { name, data } of items) {
    const nameBytes = Buffer.from(name, "utf8");
    const crc = crc32(data);
    const compressed = deflateRawSync(data, { level: 9 });
    const useDeflate = compressed.length < data.length;
    const payload = useDeflate ? compressed : data;
    const method = useDeflate ? 8 : 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); // local file header signature
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28); // extra length

    localParts.push(local, nameBytes, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); // central directory signature
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30); // extra
    central.writeUInt16LE(0, 32); // comment
    central.writeUInt16LE(0, 34); // disk number
    central.writeUInt16LE(0, 36); // internal attributes
    central.writeUInt32LE(0, 38); // external attributes
    central.writeUInt32LE(offset, 42); // offset of local header

    centralParts.push(central, nameBytes);

    offset += local.length + nameBytes.length + payload.length;
  }

  const centralDirectory = Buffer.concat(centralParts);

  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); // end of central directory signature
  end.writeUInt16LE(0, 4); // disk
  end.writeUInt16LE(0, 6); // central directory disk
  end.writeUInt16LE(items.length, 8);
  end.writeUInt16LE(items.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, centralDirectory, end]);
}
