// What this browser keeps per workspace (Agents' pins and drafts, Files' pins, Work's open rows) is keyed by the workspace as configured,
// never by its shown name: a folder workspace ("/home/hosted/work") reads as "Work", and its saved drafts stay where they were.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { kept } from "../web/places/agents/index.mjs";

const read = (f) => fs.readFileSync(new URL(`../web/${f}`, import.meta.url), "utf8");

test("the shell gives places the configured workspace as a key beside the shown name", () => {
  const app = read("shell/app.mjs");
  assert.ok(app.includes("get workspace() { return workspaceName(); },"), "the shown name");
  // The page's first configured name, kept through a rename in the open page (frame.mjs workspaceKeyOf).
  assert.ok(app.includes("get workspaceKey() { return workspaceKeyOf(S.keptWorkspace, S.info); },"), "the key, as configured");
});

test("Agents, Files and Work key what they keep by the configured workspace", () => {
  const prior = Object.getOwnPropertyDescriptor(globalThis, "localStorage"), saved = new Map();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem() { throw new Error("storage unavailable"); }, setItem() { throw new Error("storage unavailable"); }, removeItem() { throw new Error("storage unavailable"); },
  } });
  try {
    const context = (workspaceKey) => ({ workspaceKey, workspace: "Work", store: { get: (key, d) => saved.has(key) ? saved.get(key) : d, set: (key, value) => saved.set(key, value) } });
    const a = kept(context("/workspace/a")), b = kept(context("/workspace/b"));
    a.set("draft:agent", "Workspace A words"); b.set("draft:agent", "Workspace B words");
    assert.equal(a.get("draft:agent", ""), "Workspace A words");
    assert.equal(b.get("draft:agent", ""), "Workspace B words");
  } finally { if (prior) Object.defineProperty(globalThis, "localStorage", prior); else delete globalThis.localStorage; }
  assert.ok(read("places/files/index.mjs").includes("`studio:${(ctx?.workspaceKey ?? ctx?.workspace) || \"-\"}:files:pins`"));
  assert.ok(read("places/work/index.mjs").includes("`studio:${(ctx?.workspaceKey ?? ctx?.workspace) || \"-\"}:work:tree.open`"));
  for (const f of ["places/agents/index.mjs", "places/files/index.mjs", "places/work/index.mjs"]) assert.doesNotMatch(read(f), /`studio:\$\{ctx\??\.workspace \|\|/, f);
});
