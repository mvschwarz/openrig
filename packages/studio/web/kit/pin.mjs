// The one re-pin script for every consumer of the kit. It copies a released kit into a consumer's folder and writes the release's
// manifest beside the copy, so the consumer's test can check "the copy equals the declared release" without reaching this repo.
//
//   node <kit>/pin.mjs --version 1.0.0 --to <consumer's kit folder> [--files tokens.css,components.css,icons/ | --all]
//
// --version must equal the kit's VERSION (it refuses otherwise: you pin a release, never whatever is checked out). --files picks what to
// copy (a name ending in / takes that folder), --all takes the whole release; without either, the files the folder already holds, or every
// release file for a new folder.
// release.json is always written; the consumer's README.md, if any, is left alone. The folder must be new, empty or a kit copy (it holds a
// release.json); a file is removed only when the copy's old release listed it and the new release doesn't.
import fs from "node:fs";
import path from "node:path";
import { KIT, manifest } from "./release.mjs";

const args = process.argv.slice(2), arg = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const want = arg("--version"), to = arg("--to"), only = arg("--files");
if (!want || !to) { console.error("usage: node pin.mjs --version x.y.z --to <dir> [--files a,b,dir/]"); process.exit(2); }
const m = manifest(KIT);
const committed = JSON.parse(fs.readFileSync(path.join(KIT, "release.json"), "utf8"));
if (JSON.stringify(committed) !== JSON.stringify(m)) { console.error("refused: the kit's release.json is stale (run node release.mjs)"); process.exit(1); }
if (m.version !== want) { console.error(`refused: the kit here is ${m.version}, not ${want}`); process.exit(1); }
const walk = (dir, at = "") => fs.readdirSync(path.join(dir, at), { withFileTypes: true })
  .flatMap((e) => e.isDirectory() ? walk(dir, path.posix.join(at, e.name)) : [path.posix.join(at, e.name)]);
// A re-pin only ever replaces a kit copy. The folder must be new, empty, or already a kit copy (it holds a release.json);
// anything else is refused before a byte is written, so a wrong --to can never wipe a folder.
const exists = fs.existsSync(to), held = exists ? walk(to).filter((f) => f !== "release.json" && f !== "README.md") : [];
const oldRelease = exists && fs.existsSync(path.join(to, "release.json")) ? JSON.parse(fs.readFileSync(path.join(to, "release.json"), "utf8")) : null;
if (held.length && !oldRelease) { console.error(`refused: ${to} isn't empty and holds no release.json, so it isn't a kit copy`); process.exit(1); }
// Without --files: what the copy already holds that the release still has, or the whole release for a new folder.
const pick = args.includes("--all") ? Object.keys(m.files) : only ? only.split(",").map((s) => s.trim()).filter(Boolean) : held.length ? held.filter((f) => m.files[f]) : Object.keys(m.files);
const files = Object.keys(m.files).filter((f) => pick.some((p) => (p.endsWith("/") ? f.startsWith(p) : f === p)));
const missing = pick.filter((p) => !p.endsWith("/") && !m.files[p]);
if (missing.length) { console.error(`refused: not in release ${m.version}: ${missing.join(", ")}`); process.exit(1); }
// Removed only: a file the OLD release listed, the new release no longer has, and this copy held. A --files subset never deletes, and
// nothing the old release didn't list is ever touched.
if (!only) for (const f of held) if (oldRelease?.files?.[f] && !m.files[f]) fs.rmSync(path.join(to, f));
for (const f of files) { fs.mkdirSync(path.dirname(path.join(to, f)), { recursive: true }); fs.copyFileSync(path.join(KIT, f), path.join(to, f)); }
fs.writeFileSync(path.join(to, "release.json"), JSON.stringify(committed, null, 2) + "\n");
console.log(`pinned kit ${m.version} into ${to}: ${files.length} files + release.json`);
