// The package's "build": the Studio UI has no build step (the browser loads web/ as it is), so this only checks that every server
// and page module parses, with `node --check`, and exits non-zero naming any file that doesn't.
// Copyright 2026 OpenRig contributors. Licensed under the Apache License, Version 2.0.
import { execFile } from "node:child_process";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const SKIP = new Set(["node_modules", "vendor", "test", "e2e"]);

function modules(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...modules(p));
    else if (e.name.endsWith(".mjs")) out.push(p);
  }
  return out;
}

const files = ["server", "web", "modules"].flatMap((d) => (fs.existsSync(path.join(root, d)) ? modules(path.join(root, d)) : []));
const bad = [];
const check = (f) =>
  new Promise((done) =>
    execFile(process.execPath, ["--check", f], (err, _out, stderr) => {
      if (err) bad.push(`${path.relative(root, f)}: ${String(stderr || err.message).trim().split("\n").slice(0, 4).join(" | ")}`);
      done();
    }),
  );
const queue = [...files];
await Promise.all(Array.from({ length: Math.max(1, os.availableParallelism?.() ?? 4) }, async () => {
  while (queue.length) await check(queue.shift());
}));
bad.sort();
if (bad.length) {
  console.error(`${bad.length} of ${files.length} modules don't parse:\n${bad.join("\n")}`);
  process.exit(1);
}
console.log(`${files.length} modules parse (no build step: web/ is served as it is).`);
