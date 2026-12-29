// The host's /api/studio/people boundEmails (the e-mails already set up as a person here, from Core's own people) go to whoever opens
// this Studio. A hidden (routing-only) person's e-mail stays out with them; the list is sorted, so its order says nothing about which person
// is which.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHost, attachHost } from "../server/host.mjs";

const HUMANS = [{ entityId: "p-zed", displayName: "Zed", email: "Zed@Harbor.invalid" }, { entityId: "p-rosa", displayName: "Rosa", email: "rosa@harbor.invalid" },
  { entityId: "p-hid", displayName: "Hidden", email: "hidden@harbor.invalid" }];
const fetchImpl = async (u) => String(u).endsWith("/api/gateway/connections") ? new Response(JSON.stringify({ humans: HUMANS }), { headers: { "content-type": "application/json" } })
  : new Response("{}", { status: 404 });

async function host(t, extra = {}) {
  const cfg = { port: 0, frontDoor: "desk", daemon: "http://daemon.invalid", owner: { name: "Rosa" }, roots: {}, apps: [], origins: [], hiddenPeople: ["p-hid"], ...extra };
  const h = await createHost(cfg, { fetchImpl });
  const s = attachHost(http.createServer(), h); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close());
  cfg.port = s.address().port; return `http://127.0.0.1:${cfg.port}`;
}
const read = async (origin) => (await fetch(origin + "/api/studio/people")).json();

test("the bound e-mails come from Core's people, lower-cased and sorted, hidden people left out", async (t) => {
  const r = await read(await host(t));
  assert.deepEqual(r.boundEmails, ["rosa@harbor.invalid", "zed@harbor.invalid"]);
});

test("each person's address under their name, lower-cased", async (t) => {
  const r = await read(await host(t));
  assert.deepEqual(r.people.map((p) => [p.name, p.email]), [["Zed", "zed@harbor.invalid"], ["Rosa", "rosa@harbor.invalid"]]);
});
