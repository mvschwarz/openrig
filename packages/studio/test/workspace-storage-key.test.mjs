// What this browser keeps per workspace (Agents' pins and drafts, Files' pins, Work's open rows) is keyed by the workspace as configured,
// never by its shown name: a folder workspace ("/home/hosted/work") reads as "Work", and its saved drafts stay where they were.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const read = (f) => fs.readFileSync(new URL(`../web/${f}`, import.meta.url), "utf8");

test("the shell gives places the configured workspace as a key beside the shown name", () => {
  const app = read("shell/app.mjs");
  assert.ok(app.includes("get workspace() { return workspaceName(); },"), "the shown name");
  assert.ok(app.includes('get workspaceKey() { return String(S.info.workspace || ""); },'), "the key, as configured");
});

test("Agents, Files and Work key what they keep by the configured workspace", () => {
  assert.ok(read("places/agents/index.mjs").includes("const k = (key) => `studio:${(ctx.workspaceKey ?? ctx.workspace) || \"-\"}:agents:${key}`;"));
  assert.ok(read("places/files/index.mjs").includes("`studio:${(ctx?.workspaceKey ?? ctx?.workspace) || \"-\"}:files:pins`"));
  assert.ok(read("places/work/index.mjs").includes("`studio:${(ctx?.workspaceKey ?? ctx?.workspace) || \"-\"}:work:tree.open`"));
  for (const f of ["places/agents/index.mjs", "places/files/index.mjs", "places/work/index.mjs"]) assert.doesNotMatch(read(f), /`studio:\$\{ctx\??\.workspace \|\|/, f);
});
