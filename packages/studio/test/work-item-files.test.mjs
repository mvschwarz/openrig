// An item's files on its Work page: name, kind, size, side and who, each a download through Studio's own route.
// Nothing for an item with none, and never a link from anywhere else.
import test from "node:test";
import assert from "node:assert/strict";
import { toHtml } from "./browser/tpl-string.mjs";
import { filesTpl, sizeWords, fileKindWords } from "../web/places/work/files.mjs";

const A = "att-" + "1".repeat(16), B = "att-" + "2".repeat(16);
const href = (id) => `/api/places/work/item/qitem-f/files/${id}`;
const FILES = [
  { id: A, name: "brief.md", mimeType: "text/markdown", size: 25, side: "request", from: { kind: "you", name: "You" }, href: href(A) },
  { id: B, name: "totals.csv", mimeType: "text/csv", size: 2048, side: "answer", from: { kind: "agent", name: "Trips", address: "trips1@chats@claude" }, href: href(B) },
];

test("each file: a download link by its name, then its kind, size, side and who", () => {
  const h = toHtml(filesTpl(FILES));
  assert.match(h, /<h2>Files<\/h2>/);
  assert.match(h, new RegExp(`<a class="lnk" href="${href(B).replace(/\//g, "\\/")}" download="totals.csv">totals.csv</a>`));
  assert.match(h, /CSV · 2 KB · came with the answer, from Trips/);
  assert.match(h, /Markdown · 25 bytes · came with the request/);
});

test("no files, or files with a link that isn't this server's own route: nothing drawn for them", () => {
  assert.equal(toHtml(filesTpl(undefined)), "");
  assert.equal(toHtml(filesTpl([])), "");
  const odd = [{ ...FILES[0], href: "https://elsewhere.example/f?t=1" }, { ...FILES[1], href: "javascript:alert(1)" }, { ...FILES[1], href: `/api/places/work/item/../files/${B}` }];
  assert.equal(toHtml(filesTpl(odd)), "");
  assert.doesNotMatch(toHtml(filesTpl([...odd, FILES[1]])), /elsewhere|javascript/);
});

test("a name is text, never markup", () => {
  const h = toHtml(filesTpl([{ ...FILES[1], name: '<img src=x onerror=alert(1)>.csv' }]));
  assert.doesNotMatch(h, /<img/);
  assert.match(h, /&lt;img/);
});

test("sizes and kinds in words", () => {
  assert.deepEqual([0, 1, 1023, 1024, 1536, 10 * 1024, 2.5 * 1024 * 1024, 20 * 1024 * 1024].map(sizeWords), ["0 bytes", "1 byte", "1023 bytes", "1 KB", "1.5 KB", "10 KB", "2.5 MB", "20 MB"]);
  // An unknown or bad size says nothing, never "0 bytes".
  assert.deepEqual([undefined, null, NaN, -1, "12", Infinity].map(sizeWords), ["", "", "", "", "", ""]);
  const h = toHtml(filesTpl([{ ...FILES[0], size: undefined }]));
  assert.match(h, /Markdown · came with the request/); assert.doesNotMatch(h, /bytes/);
  assert.deepEqual(["application/pdf", "image/png", "audio/mpeg", "application/zip"].map(fileKindWords), ["PDF", "PNG picture", "MP3 sound", "File"]);
});
