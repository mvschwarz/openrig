// A never-list in the words a person reads: "ask your lead" anywhere, not only the retired header
// button. Advice names the lead ("ask studio-lead"); with no lead, no hint. Comments may still name the old phrase as history.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const root = new URL("..", import.meta.url).pathname;
const files = (dir) => fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) => e.isDirectory() ? files(path.join(dir, e.name)) : e.name.endsWith(".mjs") ? [path.join(dir, e.name)] : []);
const code = (src) => src.split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).map((l) => l.replace(/\s\/\/ .*$/, "")).join("\n");

test("no 'ask your lead' in any place's words; the lead is named instead", () => {
  for (const f of [...files("web/places"), "web/shell/app.mjs", "web/shell/frame.mjs"]) assert.doesNotMatch(code(fs.readFileSync(path.join(root, f), "utf8")), /ask your lead/i, f);
});
