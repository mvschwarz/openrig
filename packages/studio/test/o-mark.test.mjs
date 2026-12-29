// The OpenRig O mark is the icon of every OpenRig surface: the tab (favicon.svg, favicon.ico), the phone's home screen
// (apple-touch-icon.png, the manifest's 192 and 512) and the manifest named "OpenRig". One source, the kit's mark.mjs (openrig.ai's own
// favicon set); Studio serves it and its page links it.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHost, indexHtml } from "../server/host.mjs";
import { MARK_FILES, MARK_HEAD, MARK_SVG, markBytes, markManifest, FAVICON_ICO_B64, APPLE_TOUCH_PNG_B64, ICON_192_PNG_B64, ICON_512_PNG_B64 } from "../web/kit/mark.mjs";

/** A PNG's width and height from its IHDR. */
const pngSize = (b) => { assert.deepEqual([...b.slice(1, 4)], [0x50, 0x4e, 0x47], "a PNG"); const v = new DataView(b.buffer, b.byteOffset); return [v.getUint32(16), v.getUint32(20)]; };

test("the kit's mark: a real ICO (32 and 16), PNGs at 180, 192 and 512, the SVG mark, and a manifest named OpenRig", () => {
  const ico = markBytes(FAVICON_ICO_B64), v = new DataView(ico.buffer);
  assert.deepEqual([v.getUint16(0, true), v.getUint16(2, true), v.getUint16(4, true)], [0, 1, 2], "an icon file with two images");
  assert.deepEqual([ico[6], ico[22]], [32, 16]);
  assert.deepEqual(pngSize(markBytes(APPLE_TOUCH_PNG_B64)), [180, 180]);
  assert.deepEqual(pngSize(markBytes(ICON_192_PNG_B64)), [192, 192]);
  assert.deepEqual(pngSize(markBytes(ICON_512_PNG_B64)), [512, 512]);
  assert.match(MARK_SVG, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="12" fill="#111210"\/>/);
  assert.match(MARK_SVG, /fill="#ffb84d"/, "the amber O");
  const m = JSON.parse(markManifest());
  assert.equal(m.name, "OpenRig"); assert.equal(m.short_name, "OpenRig"); assert.equal(m.start_url, "/");
  assert.deepEqual(m.display_override, ["minimal-ui", "standalone"], "falls back through minimal-ui before standalone");
  assert.equal(m.display, "standalone", "the fallback for a browser that honors neither override entry");
  assert.deepEqual(m.icons.map((i) => [i.src, i.sizes]), [["/icon-192.png", "192x192"], ["/icon-512.png", "512x512"]]);
  for (const i of m.icons) assert.ok(MARK_FILES[i.src], `${i.src} is served`);
  for (const href of [...MARK_HEAD.matchAll(/href="([^"]+)"/g)].map((x) => x[1])) assert.ok(MARK_FILES[href] || href === "/manifest.webmanifest", href);
});

test("Studio's page links the mark, and the host serves every file of it with its type, the manifest too", async (t) => {
  assert.ok(indexHtml().includes(MARK_HEAD), "the page's head links the mark");
  const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "b", terminalBearer: "tb", workspace: "Northwind", lead: "lead@team", customer: "maya@team", owner: { name: "Maya" }, writes: true, appsRoot: null, roots: {}, origins: [], dataDir: null };
  const h = await createHost(cfg, { boxChat: { handle: async () => null }, fetchImpl: async () => new Response("[]") });
  const s = http.createServer(h); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  const base = `http://127.0.0.1:${s.address().port}`;
  for (const [p, f] of Object.entries(MARK_FILES)) {
    const r = await fetch(base + p), body = new Uint8Array(await r.arrayBuffer());
    assert.equal(r.status, 200, p); assert.equal(r.headers.get("content-type"), f.type, p);
    assert.deepEqual(body, f.b64 ? markBytes(f.b64) : new TextEncoder().encode(f.text), `${p}: the kit's bytes`);
  }
  const mf = await fetch(base + "/manifest.webmanifest");
  assert.equal(mf.status, 200); assert.equal(mf.headers.get("content-type"), "application/manifest+json");
  assert.equal((await mf.json()).name, "OpenRig");
});
