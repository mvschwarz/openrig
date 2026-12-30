// The Places reads at a large queue's scale, on the synthetic messy daemon. Not part of `npm test`: run it on a test lane with
//   node test/scale/places-scale.mjs [items]
// It prints one JSON line per measured read (route, ms, items shown, bounded, unreadable) and a summary. Every answer below is a
// controlled write on the synthetic daemon only. Proof contract: "messy-queue validation records actual size/behavior".
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { messyDaemon } from "../fixtures/messy-queue/messy-daemon.mjs";
import needs from "../../server/places/needs.mjs";
import work from "../../server/places/work.mjs";
import home from "../../server/places/home.mjs";
import { _closeStores } from "../../server/places/lib/context.mjs";

const items = Number(process.argv[2] ?? 31578);
const t0 = Date.now();
const daemon = messyDaemon({ items });
const built = Date.now() - t0;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "places-scale-"));
const cfg = { daemon: "http://messy", dataDir: path.join(dir, "data"), daemonId: "messy-daemon-01", roots: { work: dir }, lead: daemon.queue.seats[0] };
const viewer = { owner: true, name: "Maya", entityId: "maya" };
const out = [];
async function run(h, url, method = "GET", body) {
  const p = url.replace(/^\/api\/places\/[a-z]+/, "").split("?")[0] || "/";
  let code = 0, res = null;
  const s = performance.now();
  await h({ method, url: `http://x${url}`, body }, {}, { path: p, viewer, daemon: { get: daemon, post: daemon.post }, json: (c, o) => { code = c; res = o; }, readBody: async () => JSON.stringify(body ?? {}), cfg });
  const ms = Math.round(performance.now() - s);
  const line = { route: `${method} ${url}`, code, ms, shown: res?.items?.length ?? res?.edition?.sections?.length ?? null, bounded: res?.bounded ?? res?.listBounded ?? null, unreadable: res?.unreadable ?? null, partial: res?.partial ?? null };
  out.push(line); console.log(JSON.stringify(line));
  return res;
}
const w1 = await run(needs, "/api/places/needs/items");
await run(needs, "/api/places/needs/items");                         // second read: references already numbered
await run(needs, "/api/places/needs/items?layer=decided");
await run(needs, "/api/places/needs/badge");
await run(work, "/api/places/work/tree");
await run(work, "/api/places/work/list?view=in-flight");
await run(work, "/api/places/work/list?view=done");
await run(work, "/api/places/work/list?view=not-in-a-slice");
await run(work, "/api/places/work/list?stream=launch");
await run(work, "/api/places/work/list?slice=02-attention-and-work");
await run(work, `/api/places/work/list?agent=${encodeURIComponent(daemon.queue.seats[1])}`);
const first = w1?.items?.find((i) => i.ask?.questions?.length && i.revision);
if (first) {
  await run(work, `/api/places/work/item/${first.id}`);
  await run(work, `/api/places/work/home/${first.id}`);
  await run(needs, "/api/places/needs/answer", "POST", { id: first.id, revision: first.revision, choices: { [first.ask.questions[0].id]: first.ask.questions[0].options[0].id }, operationId: "op-scale-000001" });
}
await run(home, "/api/places/home/press");   // Home is the Press: its day spine
const refs = JSON.parse(fs.readFileSync(path.join(cfg.dataDir, "references.json"), "utf8"));
const summary = {
  items, destinations: new Set(daemon.queue.rows.map((x) => x.destinationSession)).size, rigs: daemon.queue.rigNames.length, builtMs: built,
  waitingOnMaya: w1?.items?.length ?? null, numbered: Object.keys(refs.byItem ?? {}).length, writes: daemon.posts.length,
  slowestMs: Math.max(...out.map((o) => o.ms)), over10s: out.filter((o) => o.ms > 10000).map((o) => o.route), node: process.version,
};
console.log(JSON.stringify({ summary }));
_closeStores();
