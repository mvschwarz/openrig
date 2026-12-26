// Studio never sits silent on "Loading OpenRig Studio…". The page itself says, 10 s after it opened, that Studio is taking longer and offers
// Reload: plain HTML shown by the page's own inline style, so it appears even when none of Studio's files arrive (right after a sign-in, a
// Core restart can hold them up, and a notice from a script would wait behind the same files).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { indexHtml } from "../server/host.mjs";

const html = fs.readFileSync(new URL("../web/index.html", import.meta.url), "utf8");

test("the slow notice is in the page itself: hidden, then shown 10 s after opening by an inline style, with Reload a plain link", () => {
  const wait = /<div class="boot-wait[^"]*"[^>]*>([\s\S]*?)<\/div><\/div>/.exec(html)?.[1] ?? "";
  assert.match(wait, /<span class="boot-what">Loading OpenRig Studio…<\/span>/);
  assert.match(wait, /<span class="boot-slow">Studio is taking longer than usual to load\. <a href="">Reload<\/a><\/span>/, "Reload reopens this page");
  const style = /<style>([^<]*)<\/style>/.exec(html)?.[1] ?? "";
  assert.match(style, /\.boot-slow\{visibility:hidden;animation:boot-slow 0s linear 10s forwards\}/, "hidden until 10 s after the page opened");
  assert.match(style, /@keyframes boot-slow\{to\{visibility:visible\}\}/);
  assert.ok(html.indexOf("<style>") < html.indexOf("</head>"), "in the head, needing no file");
  assert.ok(indexHtml().includes('<span class="boot-slow">'), "served as written");
});

test("the notice goes with the boot text once Studio draws: the shell replaces #studio's contents", () => {
  const app = fs.readFileSync(new URL("../web/shell/app.mjs", import.meta.url), "utf8");
  assert.match(app, /const app = document\.getElementById\("studio"\);/);
  assert.match(app, /app\.innerHTML = `<openrig-shell /, "the first draw replaces the boot text and notice with it");
});
