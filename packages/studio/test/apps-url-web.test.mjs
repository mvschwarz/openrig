// A registered app's url is the "Open in a new tab" href, so the host passes only an absolute http(s) URL;
// anything else (javascript:, data:, a relative or unparsable string) goes out as null, like an app with no url.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHost, webUrl } from "../server/host.mjs";

test("webUrl keeps http(s) addresses and drops every other kind", () => {
  for (const u of ["https://notes.example.test/", "http://127.0.0.1:9440/apps/notes", "https://a.example.test:8443/x?y=1#z"]) assert.equal(webUrl(u), u);
  for (const u of ["javascript:alert(1)", "JAVASCRIPT:alert(1)", " javascript:alert(1)", "data:text/html,<b>x</b>", "vbscript:x", "file:///etc/passwd", "/apps/notes", "notes.example.test", "", "https//x", null, 42, {}]) assert.equal(webUrl(u), null, JSON.stringify(u));
});

test("served: GET /api/studio/apps sends only an http(s) url", async (t) => {
  const apps = [{ id: "notes", name: "Notes", url: "https://notes.example.test/" }, { id: "bad", name: "Bad", url: "javascript:alert(document.cookie)" },
    { id: "data", name: "Data", url: "data:text/html,<script>1</script>" }, { id: "none", name: "None" }];
  const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "harbor", lead: null, customer: null, owner: { name: "Owner" }, writes: false, appsRoot: null, roots: {}, origins: [], dataDir: null, studioDir: null, apps };
  const h = await createHost(cfg, {}); const s = http.createServer(h);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  const j = await (await fetch(`http://127.0.0.1:${s.address().port}/api/studio/apps`)).json();
  assert.deepEqual(Object.fromEntries(j.apps.map((a) => [a.id, a.url])), { notes: "https://notes.example.test/", bad: null, data: null, none: null });
});
