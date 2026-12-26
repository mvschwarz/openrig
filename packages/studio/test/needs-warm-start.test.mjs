// Warm Needs you when the host starts (the first Needs read after a restart once took 8.4 s).
// See server/host.mjs warmNeeds.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { warmNeeds, warmAgents } from "../server/host.mjs";

test("warmNeeds reads the badge once through the host's own route: the team's one read, posing as nobody (no pick cookie)", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => { assert.equal(init.headers["x-studio-warm"], "1"); calls.push([url, init.headers.cookie ?? null]); return { ok: true }; };
  assert.equal(await warmNeeds({ port: 9440, dataDir: "/d" }, { fetchImpl }), 1);
  assert.deepEqual(calls, [["http://127.0.0.1:9440/api/places/needs/badge", null]]);
});

test("warmNeeds is best effort: a failed read never throws", async () => {
  const seen = [];
  const fetchImpl = async (url) => { seen.push(url); throw new Error("down"); };
  assert.equal(await warmNeeds({ port: 1 }, { fetchImpl }), 1);
  assert.equal(seen.length, 1);
});

test("the host warms Needs after it starts listening, never before and never blocking", () => {
  const src = fs.readFileSync(new URL("../server/host.mjs", import.meta.url), "utf8");
  assert.match(src, /server\.listen\(cfg\.port, "127\.0\.0\.1", \(\) => \{ console\.log\([\s\S]*?\); warmNeeds\(cfg\)\.catch\(\(\) => \{\}\); warmAgents\(cfg\)\.catch\(\(\) => \{\}\);( handler\.reach\.start\(\);)?( handler\.pressDuties\.start\(\);)?( handler\.needsNotify\.start\(\);)?( handler\.notesReminder\.start\(\);)?( publishStreams\(cfg, storeFor\(cfg\)\);)? \}\);/, "the own-computer reporter, the Press duties' check, Needs you's mail pass, the daily notes reminder and the workstreams' copy in the Press may start after them");
});

test("warmAgents reads the Agents roster once through the host's own route, marked as a warm read, and never throws", async () => {
  const calls = [];
  assert.equal(await warmAgents({ port: 9440 }, { fetchImpl: async (url, init) => { calls.push([url, init.headers["x-studio-warm"]]); return { status: 200 }; } }), 200);
  assert.deepEqual(calls, [["http://127.0.0.1:9440/api/studio/agents", "1"]]);
  assert.equal(await warmAgents({ port: 1 }, { fetchImpl: async () => { throw new Error("down"); } }), 0, "best effort");
});
