// Apps opened on a broken preview. The Studio answers at two
// addresses (an internal one and a public one); project.json's preview named the other one, so the browser framed it
// cross-origin and the apps runtime's frame-ancestors 'self' blocked it (ERR_BLOCKED_BY_RESPONSE). A preview at one of THIS Studio's own
// addresses is framed by its path, and offers no sign-in round trip. Invented records.
import test from "node:test";
import assert from "node:assert/strict";
import { registeredApps, projectAppOrigin } from "../server/host.mjs";
import { authReturnHref } from "../web/places/apps/index.mjs";

const files = { "/s/studio.json": JSON.stringify({ apps: [] }) };
const read = (f) => { if (!(f in files)) throw new Error("no"); return files[f]; };
const ORIGINS = ["https://studio-a.fixture.test", "https://studio-b.fixture.test"];
const cfg = { studioDir: "/s", sdkRuntime: "http://127.0.0.1:9", origins: ORIGINS };
const at = (local, c = cfg) => { files["/s/data/project.json"] = JSON.stringify({ name: "Zine", environments: { local } }); return registeredApps(c, read)[0]; };

test("a preview at one of this Studio's own addresses is framed by its path; its address stays for the card and the new tab", () => {
  const a = at({ url: "https://studio-b.fixture.test/zine-preview-assets/local-zine?x=1", surface: "zine-preview" });
  assert.equal(a.frame, "/zine-preview-assets/local-zine?x=1", "same-origin under whichever address the page was opened at");
  assert.equal(a.url, "https://studio-b.fixture.test/zine-preview-assets/local-zine?x=1");
  assert.equal(a.sub, "Local preview"); assert.equal(a.own, true); assert.equal(a.surface, "zine-preview");
  assert.equal(projectAppOrigin(cfg, read), null, "nothing widens the page's frame-src: the path is 'self'");
});

test("the path keeps the query AND the fragment of the preview's address", () => {
  const a = at({ url: "https://studio-a.fixture.test/zine-preview-assets/local-zine?x=1#/page/2", surface: "zine-preview" });
  assert.equal(a.frame, "/zine-preview-assets/local-zine?x=1#/page/2");
});

test("a preview at its own separate address is still framed there (Harbor's Signoff), and widens frame-src to exactly that origin", () => {
  const a = at({ url: "https://zine-app.fixture.test/", surface: "zine" });
  assert.equal(a.frame, "https://zine-app.fixture.test/"); assert.equal(a.sub, "Your product");
  assert.equal(projectAppOrigin(cfg, read), "https://zine-app.fixture.test");
});

test("no sign-in round trip for a preview framed by path, even when the page is open at the Studio's other address", () => {
  const a = at({ url: "https://studio-b.fixture.test/zine-preview-assets/local-zine", surface: "zine-preview" });
  assert.equal(authReturnHref(a, "https://studio-a.fixture.test"), null);
  assert.ok(authReturnHref({ ...a, frame: a.url }, "https://studio-a.fixture.test"), "control: the old absolute frame offered a round trip the Studio doesn't serve");
});

// The Apps place draws through the template layer, so this check runs in a browser: test/browser/apps.html (harness.run()).

test("an own-address preview whose path starts with '//' stays this Studio's own path, never a protocol-relative other host", () => {
  for (const url of ["https://studio-a.fixture.test//evil.example/x", "https://studio-a.fixture.test/\\evil.example/x"]) {
    const a = at({ url, surface: "zine-preview" });
    assert.equal(a.frame, "/.//evil.example/x", url);
    assert.equal(new URL(a.frame, "https://studio-b.fixture.test/").origin, "https://studio-b.fixture.test", "it resolves on this Studio");
  }
});
