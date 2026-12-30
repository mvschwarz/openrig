#!/usr/bin/env node
// One Studio source: two copies of the Studio are kept in step until they converge into one, Core's packages/studio.
// It reads both trees and writes parity/studio-parity.json:
//   equal       a file the two copies share byte for byte: its sha256. test/studio-parity.test.mjs fails when it changes on either side.
//   pending     a file they share by path but not in content, or one only this copy has: the converge layer that brings it across.
//               (The manifest written into Core lists no pending files.)
//   deliberate  a file kept different on purpose: why.
// Where the manifest is blocking, a drift fails the test. In Core's it's a note for a maintainer, unless STUDIO_PARITY_STRICT=1 (a release's check).
// A change to an "equal" file is red until it's ported to the other copy (run this again) or moved to pending or deliberate.
//
//   node scripts/studio-parity.mjs <core>/packages/studio [--write] [--core-write]   (run in the other copy, with Core's checkout as the argument:
//                                                                                     inside Core it would compare Core with itself)
//   node scripts/studio-parity.mjs --pend <path>...   (a change not ported yet: those files move to pending, no Core checkout needed)
//     --write       write parity/studio-parity.json here
//     --core-write  and the same file into <core>/packages/studio/parity/
// With neither, it prints what would change and exits 1 when the manifest here is out of date.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOTS = ["web", "server", "test", "scripts"];
export const MANIFEST = "parity/studio-parity.json";
// What's never compared: generated or vendored output that each repo builds for itself (server/ui-commit.txt is git's export-subst stamp,
// rewritten in every archive copy), and this check's own files (the same in both copies, carried with the check, not the converge).
const SKIP = [/^web\/vendor\//, /(^|\/)node_modules\//, /\.DS_Store$/, /^parity\//, /^test\/browser\/pilot-/, /^server\/ui-commit\.txt$/,
  /^scripts\/studio-parity\.mjs$/, /^test\/studio-parity\.test\.mjs$/];

/** The converge layer that brings a path across: kit, shell, server, the places, tests. @param {string} p */
export function layerOf(p) {
  if (p.startsWith("web/kit/")) return "kit";
  if (p.startsWith("server/")) return "server";
  if (p.startsWith("web/places/agents/")) return "agents";
  if (p.startsWith("web/places/")) return `places:${p.split("/")[2]}`;
  if (p.startsWith("test/")) return "tests";
  return "shell";
}

const sha = (/** @type {string} */ f) => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
/** Every file under ROOTS, relative to root, sorted. @param {string} root */
export function filesOf(root) {
  /** @type {string[]} */ const out = [];
  const walk = (/** @type {string} */ d) => {
    for (const e of fs.readdirSync(path.join(root, d), { withFileTypes: true })) {
      const rel = d ? `${d}/${e.name}` : e.name;
      if (SKIP.some((r) => r.test(rel))) continue;
      if (e.isDirectory()) walk(rel); else if (e.isFile()) out.push(rel);
    }
  };
  for (const r of ROOTS) if (fs.existsSync(path.join(root, r))) walk(r);
  return out.sort();
}

/** The manifest for two trees, keeping the deliberate entries (and their reasons) of the last one. @param {string} ui @param {string} core @param {any} [prev] */
export function manifestOf(ui, core, prev = null) {
  const deliberate = prev?.deliberate && typeof prev.deliberate === "object" ? prev.deliberate : {};
  const a = new Set(filesOf(ui)), b = new Set(filesOf(core));
  /** @type {Record<string, string>} */ const equal = {};
  /** @type {Record<string, string>} */ const pending = {};
  for (const p of [...a].sort()) {
    if (Object.prototype.hasOwnProperty.call(deliberate, p)) continue;
    if (b.has(p)) { const h = sha(path.join(ui, p)); if (h === sha(path.join(core, p))) equal[p] = h; else pending[p] = layerOf(p); }
    else pending[p] = layerOf(p);   // only in this copy: the converge brings it into Core
  }
  // Only in Core: Core's own (it's the long-term source), so not listed; deliberate entries name any that must stay apart.
  // blocking: the test fails on a drift here. The manifest written into Core leaves it out, so there a drift is a note for a maintainer and
  // never fails an outside contributor's change (a release sets STUDIO_PARITY_STRICT=1 to require it).
  return { version: 1, blocking: true, note: "One Studio source: see scripts/studio-parity.mjs and test/studio-parity.test.mjs.",
    counts: { equal: Object.keys(equal).length, pending: Object.keys(pending).length, deliberate: Object.keys(deliberate).length }, equal, pending, deliberate };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  // `--pend <path>...`: a change here that isn't ported yet (no Core checkout needed): move those files from equal to pending, with their
  // layer, so the test is green again and the converge knows to bring the change across.
  if (args[0] === "--pend") {
    const file = path.join(HERE, MANIFEST), m = JSON.parse(fs.readFileSync(file, "utf8"));
    m.pending ??= {};   // Core's manifest starts with no pending list: a change made there is recorded the same way
    for (const p of args.slice(1)) { if (!Object.prototype.hasOwnProperty.call(m.equal, p)) { console.error(`not an equal file: ${p}`); process.exit(2); } delete m.equal[p]; m.pending[p] = layerOf(p); }
    m.pending = Object.fromEntries(Object.entries(m.pending).sort(([a], [b]) => (a < b ? -1 : 1)));
    m.counts = { equal: Object.keys(m.equal).length, pending: Object.keys(m.pending).length, deliberate: Object.keys(m.deliberate).length };
    fs.writeFileSync(file, JSON.stringify(m, null, 1) + "\n"); console.log(`pending now: ${args.slice(1).join(", ")}`); process.exit(0);
  }
  const core = args.find((x) => !x.startsWith("--"));
  if (!core || !fs.existsSync(path.join(core, "web"))) { console.error("usage: node scripts/studio-parity.mjs <core>/packages/studio [--write] [--core-write]"); process.exit(2); }
  const file = path.join(HERE, MANIFEST), prev = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
  const next = manifestOf(HERE, path.resolve(core), prev), text = JSON.stringify(next, null, 1) + "\n";
  const same = prev && JSON.stringify(prev, null, 1) + "\n" === text;
  console.log(`equal ${next.counts.equal} · pending ${next.counts.pending} · deliberate ${next.counts.deliberate}${same ? " · unchanged" : ""}`);
  if (args.includes("--write") || args.includes("--core-write")) {
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text);
    if (args.includes("--core-write")) {
      // Core's copy: the same equal and deliberate lists, without pending (it would name files Core doesn't have).
      const c = { version: next.version, note: next.note, counts: { equal: next.counts.equal, deliberate: next.counts.deliberate }, equal: next.equal, deliberate: next.deliberate };
      const cf = path.join(path.resolve(core), MANIFEST); fs.mkdirSync(path.dirname(cf), { recursive: true }); fs.writeFileSync(cf, JSON.stringify(c, null, 1) + "\n");
    }
  } else if (!same) process.exit(1);
}
