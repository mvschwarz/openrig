import test from "node:test";
import assert from "node:assert/strict";
import { conversation, terminal, networkAgent } from "../web/places/agents/index.mjs";

// A view that keeps itself current declares it with ctx.live(), so the shell's soft redraw (a changed cached read) never rebuilds it
// under the person: a thread read back jumped to its end, and an open terminal reconnected and lost its scrollback (#5340).
const counting = () => {
  const c = { live: 0 };
  const ctx = { live: () => { c.live++; }, api: async () => ({ ok: false, why: "not read in this test" }), href: () => "/", go() {},
    store: { get: (_k, d) => d, set() {} } };
  return { c, ctx };
};
const aborted = () => { const a = new AbortController(); a.abort(); return a.signal; };
const agent = { id: "lead@qa", name: "lead", app: "claude-code", capabilities: { terminal: true, conversation: true } };

test("an agent's Conversation tab owns its refresh: the shell does not redraw it under a person reading back", () => {
  const { c, ctx } = counting();
  conversation(null, agent, { agent: agent.id, tab: "conv" }, ctx, aborted()).catch(() => {});
  assert.equal(c.live, 1);
});

test("an agent's open Terminal owns its refresh: a shell redraw would reconnect it and drop its scrollback", () => {
  const { c, ctx } = counting();
  terminal(null, agent, ctx, aborted()).catch(() => {});
  assert.equal(c.live, 1);
});

test("a network agent's Conversation tab owns its refresh, as a local agent's does", () => {
  const { c, ctx } = counting();
  networkAgent(null, "net:n1", { agent: "net:n1", tab: "conv" }, ctx, aborted()).catch(() => {});
  assert.equal(c.live, 1);
});

test("a live Conversation reads its sessions fresh: no shell redraw brings a newer answer after a cached one", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  const fn = src.slice(src.indexOf("export async function conversation("), src.indexOf("export async function terminal("));
  assert.match(fn, /api\.sessions\(\{ signal, fresh: true \}\)/, "the once-per-open sessions read skips the cache");
});

test("control: a network agent's About tab keeps the shell's redraw", () => {
  const { c, ctx } = counting();
  networkAgent(null, "net:n1", { agent: "net:n1", tab: "about" }, ctx, aborted()).catch(() => {});
  assert.equal(c.live, 0);
});
