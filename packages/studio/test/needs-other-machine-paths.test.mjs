// Another machine's card names files on THAT machine: a path in its body is looked up in the folders that machine shares (its
// machinefiles resolve), never this Studio's own, so it opens that machine's file. With the machine unknown, nothing resolves.
import test from "node:test";
import assert from "node:assert/strict";
import { remoteBodyHtml } from "../web/places/needs/index.mjs";

test("another machine's card body: a path it names opens that machine's file, looked up there, never here", async () => {
  const asked = [];
  const ctx = {
    href: (/** @type {any} */ r) => `#/files/${r.file.root}/${r.file.path}`,
    api: async (/** @type {string} */ u) => { asked.push(u); return u.startsWith("/api/places/machinefiles/vps/resolve?") ? { ok: true, file: { root: "m:vps:work", path: "notes/plan.md" } } : { ok: false }; },
  };
  const out = await remoteBodyHtml("Read /home/team/work/notes/plan.md first.", ctx, new AbortController().signal, "vps");
  assert.match(out, /href="#\/files\/m:vps:work\/notes\/plan\.md"/, out);
  assert.ok(asked.length > 0 && asked.every((u) => u.startsWith("/api/places/machinefiles/vps/resolve?target=%2Fhome%2Fteam%2Fwork%2Fnotes%2Fplan.md")), asked.join(" "));
  asked.length = 0;
  const unknown = await remoteBodyHtml("Read /home/team/work/notes/plan.md first.", ctx, new AbortController().signal);
  assert.doesNotMatch(unknown, /href="#\/files/, "the machine not known: nothing resolves");
  assert.deepEqual(asked, [], "and nothing is asked of this Studio's own Files");
});

// A card opened while that machine can't be reached: its lookups weren't answered, so the body isn't kept and the card's next drawing
// looks again (the caller keeps a body only when every lookup had a real answer).
test("another machine's card body: lookups that weren't answered are counted, so the body is looked up again next time", async () => {
  const down = { href: (/** @type {any} */ r) => `#/files/${r.file.root}/${r.file.path}`, api: async () => ({ ok: false, status: 503, why: "Rosa's laptop couldn't be reached just now." }) };
  const seen = { asked: 0, sure: 0 };
  await remoteBodyHtml("Read /home/team/work/notes/plan.md first.", down, new AbortController().signal, "vps", seen);
  assert.deepEqual(seen, { asked: 1, sure: 0 });
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../web/places/needs/index.mjs", import.meta.url), "utf8");
  assert.match(src, /if \(seen\.sure === seen\.asked\) md\.set\(k, out\);/, "a body is kept only when every lookup was answered");
});
