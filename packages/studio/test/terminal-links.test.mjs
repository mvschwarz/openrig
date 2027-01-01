// Links in an agent's terminal (web/places/agents/term-links.mjs): which click opens one, which links can open, and the hover hint.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { LINK_WORDS, LINK_TOUCH_MEDIA, isMacLike, linkOpens, safeLink, wireLinks } from "../web/places/agents/term-links.mjs";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("a mouse click opens a link only with Cmd on a Mac or Ctrl elsewhere; any tap opens it on a touch screen", () => {
  assert.equal(linkOpens({}, { mac: true, touch: false }), false, "a plain click selects or focuses");
  assert.equal(linkOpens({ metaKey: true }, { mac: true, touch: false }), true);
  assert.equal(linkOpens({ ctrlKey: true }, { mac: true, touch: false }), false, "Ctrl-click on a Mac is the context menu");
  assert.equal(linkOpens({ ctrlKey: true }, { mac: false, touch: false }), true);
  assert.equal(linkOpens({ metaKey: true }, { mac: false, touch: false }), false);
  assert.equal(linkOpens({}, { mac: true, touch: true }), true);
  assert.equal(linkOpens({}, { mac: false, touch: true }), true);
});

test("only http and https links open", () => {
  assert.equal(safeLink("https://example.com/a?b=1"), "https://example.com/a?b=1");
  assert.equal(safeLink("http://localhost:7433/"), "http://localhost:7433/");
  for (const bad of ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,x", "not a url", ""]) assert.equal(safeLink(bad), null, bad);
});

test("Cmd is the modifier on a Mac, an iPhone and an iPad", () => {
  assert.equal(isMacLike("Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)", ""), true);
  assert.equal(isMacLike("", "MacIntel"), true);
  assert.equal(isMacLike("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)", "iPhone"), true);
  assert.equal(isMacLike("Mozilla/5.0 (X11; Linux x86_64)", "Linux x86_64"), false);
  assert.equal(isMacLike("Mozilla/5.0 (Windows NT 10.0; Win64; x64)", "Win32"), false);
});

/** A terminal and an addon class that record what the links code does with them. */
function fakes() {
  const loaded = [], opened = [];
  const term = { element: { title: "", attrs: /** @type {Record<string,string>} */ ({}), removeAttribute(n) { if (n === "title") this.title = ""; } },
    options: /** @type {Record<string, any>} */ ({}), loadAddon(a) { loaded.push(a); } };
  class Addon { constructor(handler, options) { this.handler = handler; this.options = options; } }
  return { term, Addon, loaded, opened, open: (u) => opened.push(u) };
}

test("wired with a mouse on a Mac: hover says Cmd-click, a Cmd-click opens it, a plain click doesn't, and a bad link never opens", () => {
  const f = fakes();
  const addon = wireLinks(f.term, f.Addon, { mac: true, touch: false, open: f.open });
  assert.equal(f.loaded[0], addon);
  addon.options.hover({}, "https://example.com", {});
  assert.equal(f.term.element.title, LINK_WORDS.mac);
  addon.options.leave({}, "https://example.com");
  assert.equal(f.term.element.title, "");
  let prevented = 0;
  addon.handler({ preventDefault() { prevented++; } }, "https://example.com/x");
  assert.deepEqual(f.opened, [], "a plain click");
  addon.handler({ metaKey: true, preventDefault() { prevented++; } }, "https://example.com/x");
  assert.deepEqual(f.opened, ["https://example.com/x"]);
  assert.equal(prevented, 1);
  addon.handler({ metaKey: true }, "javascript:alert(1)");
  assert.deepEqual(f.opened, ["https://example.com/x"]);
});

test("the agent's own links (OSC 8) follow the same rules through xterm's linkHandler, even when the addon couldn't load", () => {
  const f = fakes();
  assert.equal(wireLinks(f.term, null, { mac: true, touch: false, open: f.open }), null);
  const h = f.term.options.linkHandler;
  assert.ok(h && typeof h.activate === "function", "xterm's own confirm() is never the handler");
  h.hover({}, "https://example.com/osc", {});
  assert.equal(f.term.element.title, LINK_WORDS.mac);
  h.activate({}, "https://example.com/osc", {});
  assert.deepEqual(f.opened, [], "a plain click");
  h.activate({ metaKey: true }, "https://example.com/osc", {});
  h.activate({ metaKey: true }, "file:///etc/passwd", {});
  assert.deepEqual(f.opened, ["https://example.com/osc"]);
  h.leave({}, "https://example.com/osc", {});
  assert.equal(f.term.element.title, "");
});

test("wired elsewhere the hint says Ctrl-click; on a touch screen there's no hint and a tap opens", () => {
  const f = fakes();
  const pc = wireLinks(f.term, f.Addon, { mac: false, touch: false, open: f.open });
  pc.options.hover({}, "https://example.com", {});
  assert.equal(f.term.element.title, LINK_WORDS.other);
  const g = fakes();
  const phone = wireLinks(g.term, g.Addon, { mac: true, touch: true, open: g.open });
  phone.options.hover({}, "https://example.com", {});
  assert.equal(g.term.element.title, "");
  phone.handler({}, "https://example.com/y");
  assert.deepEqual(g.opened, ["https://example.com/y"]);
});

test("the words, and the Terminal tab loads the vendored addon and wires it", () => {
  assert.equal(LINK_WORDS.mac, "Cmd-click to open");
  assert.equal(LINK_WORDS.other, "Ctrl-click to open");
  assert.equal(LINK_TOUCH_MEDIA, "(pointer: coarse)", "a coarse primary pointer, never just 'no hover' (a headless or remote computer)");
  const page = read("web/places/agents/index.mjs");
  assert.match(page, /\/shell\/vendor\/xterm\/addon-web-links\.js/);
  assert.match(page, /wireLinks\(term, /);
  assert.match(page, /wireLinks\(term, null\);/, "the agent's own links follow the rules before the addon loads");
  assert.match(read("web/shell/vendor/xterm/VERSION"), /@xterm\/addon-web-links 0\.12\.0/);
  assert.match(read("NOTICE"), /@xterm\/addon-web-links/);
});
