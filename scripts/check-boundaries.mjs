#!/usr/bin/env node
/**
 * Enforces strict unidirectional architectural boundaries and prevents circular
 * imports across src/.
 *
 * Layers:
 * - shared:          shared only
 * - acp:             acp, shared
 * - bridge:          bridge, shared
 * - core/<feature>:  core/<same-feature>, shared (zero cross-feature imports)
 * - provider:        provider, core/*, acp, bridge, shared (no tui)
 * - tui:             tui, shared (zero server internals)
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const SRC_DIR = path.resolve("src");
const EXTENSIONS = [".ts", ".tsx", ".mts", ".js", ".mjs"];

function walk(dir, acc = []) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return acc;
  }
  for (const name of entries) {
    const full = path.join(dir, name);
    const info = statSync(full);
    if (info.isDirectory()) walk(full, acc);
    else if (EXTENSIONS.some((ext) => name.endsWith(ext))) acc.push(full);
  }
  return acc;
}

function classify(file) {
  const rel = path.relative(SRC_DIR, file).replaceAll(path.sep, "/");
  const parts = rel.split("/");
  if (parts.length === 1) return { rel, layer: "root", feature: undefined };
  const top = parts[0];
  if (top === "core") return { rel, layer: "core", feature: parts[1] };
  return { rel, layer: top, feature: undefined };
}

function resolveImport(fromFile, specifier) {
  if (!specifier.startsWith(".")) return undefined;
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [
    base,
    base.replace(/\.js$/, ".ts"),
    base.replace(/\.js$/, ".tsx"),
    ...EXTENSIONS.map((ext) => `${base}${ext}`),
    ...EXTENSIONS.map((ext) => path.join(base, `index${ext}`)),
  ];
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // keep trying
    }
  }
  return undefined;
}

function extractRelativeSpecifiers(source) {
  const specs = [];
  const patterns = [
    /\b(?:import|export)\s+(?:type\s+)?(?:[^"'`]*?\s+from\s+)?["'](\.[^"']+)["']/g,
    /\bimport\s*\(\s*["'](\.[^"']+)["']\s*\)/g,
  ];
  for (const re of patterns) {
    for (const match of source.matchAll(re)) {
      if (match[1]) specs.push(match[1]);
    }
  }
  return specs;
}

function isAllowed(from, to) {
  if (from.layer === "shared") return to.layer === "shared";
  if (from.layer === "acp") return to.layer === "acp" || to.layer === "shared";
  if (from.layer === "bridge") return to.layer === "bridge" || to.layer === "shared";
  if (from.layer === "core") {
    if (to.layer === "shared") return true;
    return to.layer === "core" && to.feature === from.feature;
  }
  if (from.layer === "provider") {
    return ["provider", "core", "acp", "bridge", "shared"].includes(to.layer);
  }
  if (from.layer === "tui") return to.layer === "tui" || to.layer === "shared";
  if (from.layer === "root") {
    if (from.rel === "rpc.ts") return to.layer === "shared";
    return to.layer !== "tui";
  }
  return false;
}

const files = walk(SRC_DIR);
const violations = [];
const graph = new Map();

for (const file of files) {
  const from = classify(file);
  const source = readFileSync(file, "utf8");
  const edges = new Set();
  for (const spec of extractRelativeSpecifiers(source)) {
    const resolved = resolveImport(file, spec);
    if (!resolved?.startsWith(SRC_DIR)) continue;
    const to = classify(resolved);
    edges.add(to.rel);
    if (!isAllowed(from, to)) {
      violations.push(
        `Boundary violation: ${from.rel} (${from.layer}${from.feature ? `/${from.feature}` : ""}) -> ${to.rel} (${to.layer}${to.feature ? `/${to.feature}` : ""})`,
      );
    }
  }
  graph.set(from.rel, [...edges]);
}

// Cycle detection via DFS
const state = new Map(); // 0=unvisited, 1=visiting, 2=done
const stack = [];
const cycles = [];

function dfs(node) {
  state.set(node, 1);
  stack.push(node);
  for (const next of graph.get(node) ?? []) {
    const st = state.get(next) ?? 0;
    if (st === 1) {
      const start = stack.indexOf(next);
      cycles.push([...stack.slice(start), next].join(" -> "));
    } else if (st === 0) {
      dfs(next);
    }
  }
  stack.pop();
  state.set(node, 2);
}

for (const node of graph.keys()) {
  if ((state.get(node) ?? 0) === 0) dfs(node);
}

if (violations.length > 0 || cycles.length > 0) {
  for (const v of violations) console.error(v);
  for (const c of cycles) console.error(`Circular dependency: ${c}`);
  process.exit(1);
}

console.log(`Boundary check passed (${files.length} source files, 0 violations, 0 cycles).`);
