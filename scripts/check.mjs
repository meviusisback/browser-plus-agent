/**
 * Syntax and consistency checks for the repository.
 *
 *  - node --check on every JS file
 *  - JSON.parse on every JSON file
 *  - every local asset referenced by the HTML pages exists
 *  - manifest files referenced by the extension exist
 *
 * Usage: node scripts/check.mjs
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SKIP_DIRS = new Set([".git", "node_modules", "dist"]);
const JS_FILES = [];
const JSON_FILES = [];
const HTML_FILES = [];

walk(ROOT);

let failures = 0;

// --- JS syntax -------------------------------------------------------------
for (const file of JS_FILES) {
  const result = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  if (result.status !== 0) {
    failures += 1;
    console.error(`✗ JS syntax: ${rel(file)}\n${result.stderr}`);
  }
}

// --- JSON syntax -----------------------------------------------------------
for (const file of JSON_FILES) {
  try {
    JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    failures += 1;
    console.error(`✗ JSON: ${rel(file)}: ${error.message}`);
  }
}

// --- HTML local references -------------------------------------------------
for (const file of HTML_FILES) {
  const html = readFileSync(file, "utf8");
  const base = dirname(file);
  for (const match of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
    const ref = match[1];
    if (/^(https?:|data:|#|\/\/)/.test(ref)) continue;
    if (!existsSync(resolve(base, ref))) {
      failures += 1;
      console.error(`✗ HTML reference: ${rel(file)} -> ${ref} (missing)`);
    }
  }
}

// --- Manifest files --------------------------------------------------------
const manifest = JSON.parse(readFileSync(join(ROOT, "manifest.json"), "utf8"));
const manifestRefs = [
  manifest.background?.service_worker,
  manifest.side_panel?.default_path,
  manifest.options_ui?.page,
  ...(manifest.content_scripts ?? []).flatMap((entry) => entry.js ?? []),
  ...(manifest.declarative_net_request?.rule_resources ?? []).map((entry) => entry.path),
  ...Object.values(manifest.icons ?? {}),
  ...Object.values(manifest.action?.default_icon ?? {}),
].filter(Boolean);

for (const ref of manifestRefs) {
  if (!existsSync(join(ROOT, ref))) {
    failures += 1;
    console.error(`✗ manifest reference missing: ${ref}`);
  }
}

// --- Icons present? --------------------------------------------------------
for (const size of [16, 48, 128]) {
  if (!existsSync(join(ROOT, "icons", `icon${size}.png`))) {
    console.warn(`! icons/icon${size}.png missing - run "npm run icons"`);
  }
}

if (failures > 0) {
  console.error(`\n${failures} check(s) failed.`);
  process.exit(1);
}

console.log(
  `All checks passed (${JS_FILES.length} JS, ${JSON_FILES.length} JSON, ${HTML_FILES.length} HTML).`,
);

// ---------------------------------------------------------------------------

function walk(directory) {
  for (const entry of readdirSync(directory)) {
    if (SKIP_DIRS.has(entry)) continue;
    const absolute = join(directory, entry);
    if (statSync(absolute).isDirectory()) {
      walk(absolute);
      continue;
    }
    if (entry.endsWith(".js") || entry.endsWith(".mjs")) JS_FILES.push(absolute);
    else if (entry.endsWith(".json")) JSON_FILES.push(absolute);
    else if (entry.endsWith(".html")) HTML_FILES.push(absolute);
  }
}

function rel(absolute) {
  return relative(ROOT, absolute);
}
