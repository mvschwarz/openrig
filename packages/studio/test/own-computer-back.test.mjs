// The own computer's way back: a self-hosted Core's
// Studio has no account link in its config (a hosted box has one), so Account, Help and All networks used to be missing. The openrig.ai it
// is enrolled with is Core's own record (GET /api/network/bindings installations[].site): exactly one https site names it; none, or several
// different ones, name nobody. A hosted box's config link and a machine page's own way home are unchanged.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHost, siteAccountOf } from "../server/host.mjs";
import { siteLinks } from "../web/shell/frame.mjs";

const SITE = "https://cloud.invented.example";
const inst = (site, id = "inst1") => ({ id, site, installationId: "0123456789abcdef0123456789abcdef" });

test("the rule: one https site names the account page; none, several, plain http or a credential in the URL name nobody", () => {
  assert.deepEqual(siteAccountOf({ installations: [inst(`${SITE}/`)] }), { href: `${SITE}/account` });
  assert.deepEqual(siteAccountOf({ installations: [inst(SITE), inst(`${SITE}/x`, "inst2")] }), { href: `${SITE}/account` }, "the same site twice is one site");
  for (const body of [null, {}, { installations: [] }, { installations: [inst(SITE), inst("https://other.invented.example", "inst2")] },
    { installations: [inst("http://cloud.invented.example")] }, { installations: [inst("https://u:p@cloud.invented.example")] }, { installations: [inst("not a url")] }])
    assert.equal(siteAccountOf(body), null, JSON.stringify(body));
});

test("the frame's links from it: Account, Help and All networks on that site", () => {
  const links = siteLinks({ account: { href: `${SITE}/account` } }, null);
  assert.equal(links.account, `${SITE}/account`);
  assert.equal(links.help, `${SITE}/account?view=help`);
  assert.equal(links.networks, `${SITE}/networks`);
  assert.equal(links.plan, `${SITE}/account?view=plan`, "Plan & billing for anyone admitted; openrig.ai picks the network when the link names none");
});

async function serve(t, cfg0, bindings) {
  const reads = [];
  const fetchImpl = async (input) => {
    const p = new URL(String(input)).pathname; reads.push(p);
    if (p === "/api/network/bindings") return bindings === "down" ? Promise.reject(new Error("down")) : new Response(JSON.stringify(bindings), { status: 200 });
    return new Response("{}", { status: 404 });
  };
  const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Home", lead: null, owner: { name: "Maya" }, writes: true, appsRoot: null, roots: {}, origins: [], dataDir: null, ...cfg0 };
  const h = await createHost(cfg, { fetchImpl }); const s = http.createServer(h);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close());
  cfg.port = s.address().port; const base = `http://127.0.0.1:${cfg.port}`;   // the host answers only its own Host (as host.test's serve)
  return { info: async () => (await fetch(`${base}/api/studio/info`)).json(), reads };
}

test("served: an own computer enrolled with one openrig.ai gets its account link from Core's record", async (t) => {
  const { info } = await serve(t, {}, { bindings: [], installations: [inst(SITE)] });
  assert.deepEqual((await info()).account, { href: `${SITE}/account` });
});

test("served: not enrolled, enrolled twice to different sites, or Core unreachable: no link, and the page still answers", async (t) => {
  for (const b of [{ bindings: [], installations: [] }, { installations: [inst(SITE), inst("https://other.invented.example", "inst2")] }, "down"]) {
    const { info } = await serve(t, {}, b);
    const i = await info();
    assert.equal(i.account, undefined, JSON.stringify(b)); assert.equal(i.workspace, "Home");
  }
});

test("served: a hosted box's configured link wins (Core isn't asked for it), and a machine page keeps its own way home", async (t) => {
  const hosted = await serve(t, { account: { href: "https://app.invented.example/account?ws=abcdefghijklmnop" } }, { installations: [inst(SITE)] });
  assert.deepEqual((await hosted.info()).account, { href: "https://app.invented.example/account?ws=abcdefghijklmnop" });
  // Core's bindings are still read on every Studio for the network chooser (the chooser comes from Core's enrollments); the account
  // link above is the configured one even though Core's record names another site.
  const page = await serve(t, { machinePage: { studio: "https://studio.invented.example/" } }, { installations: [inst(SITE)] });
  const i = await page.info();
  assert.equal(i.account, undefined); assert.equal(i.onMachinePage, true);
});
