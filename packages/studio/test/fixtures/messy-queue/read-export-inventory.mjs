// TEST ONLY. Build a finite capture request inventory from captured root responses. This module makes NO network calls.
// It selects targets to ask Core for; it never manufactures Core answers or implements its filters.
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readExport } from "./read-export.mjs";

const ID = /^[A-Za-z0-9][\w.:-]{2,160}$/;
const NAME = /^[A-Za-z0-9][\w.@:-]{0,160}$/;
const tagsOf = (row) => Array.isArray(row?.tags) ? row.tags : [];
export const CAPS = Object.freeze({ rigs: 200, tagsPerDimension: 2, agents: 4, workItems: 24, attentionOnly: 40, blockers: 24 });
const queue = (extra) => `/api/queue/list?${new URLSearchParams({ sort: "updated", compact: "1", limit: "2000", ...extra })}`;
export function initialTargets(person) {
  if (typeof person !== "string" || !/^[A-Za-z0-9][\w.-]{0,120}$/.test(person)) throw Error("An existing selected person's entityId is required.");
  const who = `${person}@external`;
  return ["/api/rigs", "/api/gateway/connections", "/api/team-operations/capabilities", `/api/attention?view=${encodeURIComponent(person)}`,
    `/api/queue/list?${new URLSearchParams({ destinationSession: who, activeOnly: "1", limit: "1000", sort: "updated" })}`,
    ...["canceled", "done"].map((state) => `/api/queue/list?${new URLSearchParams({ destinationSession: who, state, sort: "updated", limit: "50" })}`),
    queue({ activeOnly: "1" }), queue({ state: "done" }), queue({ activeOnly: "1", destinationSession: who }),
    `/api/queue/list?${new URLSearchParams({ destinationSession: who, limit: "1", compact: "1" })}`];
}

export function inventory(person, responses = new Map()) {
  const targets = new Set(initialTargets(person)), unavailable = [];
  const take = (target, shape) => {
    const r = responses.get(target);
    if (!r || r.status !== 200 || !shape(r.body)) { unavailable.push(target); return null; }
    return r.body;
  };
  const rigs = take("/api/rigs", Array.isArray) ?? [];
  for (const rig of rigs.slice(0, CAPS.rigs)) if (typeof rig?.id === "string") targets.add(`/api/rigs/${encodeURIComponent(rig.id)}/nodes`);
  const active = take(queue({ activeOnly: "1" }), Array.isArray) ?? [];
  const done = take(queue({ state: "done" }), Array.isArray) ?? [];
  for (const kind of ["workstream", "project", "mission", "slice"]) {
    const values = [...new Set(active.flatMap(tagsOf).filter((t) => typeof t === "string" && t.startsWith(`${kind}:`))
      .map((t) => t.slice(kind.length + 1)).filter((v) => NAME.test(v)))].slice(0, CAPS.tagsPerDimension);
    for (const value of values) targets.add(queue({ tag: `${kind}:${value}` }));
  }
  const agents = [...new Set(active.map((r) => r?.destinationSession).filter((d) => typeof d === "string" && !d.endsWith("@external") && NAME.test(d)))].slice(0, CAPS.agents);
  for (const agent of agents) targets.add(queue({ destinationSession: agent }));
  const candidates = [...active, ...done].filter((r) => typeof r?.qitemId === "string" && ID.test(r.qitemId));
  const selected = new Map();
  const add = (r) => { if (r && selected.size < CAPS.workItems) selected.set(r.qitemId, r); };
  // Representatives of observed states and hierarchy gaps first, then fill from the captured order. No rows are changed.
  for (const state of new Set(candidates.map((r) => r.state))) add(candidates.find((r) => r.state === state));
  for (const kind of ["slice", "mission"]) add(candidates.find((r) => tagsOf(r).some((t) => typeof t === "string" && t.startsWith(`${kind}:`))
    && !tagsOf(r).some((t) => typeof t === "string" && t.startsWith(kind === "slice" ? "mission:" : "project:"))));
  for (const r of candidates) add(r);
  for (const r of selected.values()) {
    const item = `/api/queue/${encodeURIComponent(r.qitemId)}`;
    targets.add(item); targets.add(item + "/transitions");
  }
  const personList = initialTargets(person)[4], own = take(personList, (x) => Array.isArray(x) || Array.isArray(x?.items));
  const ownIds = new Set((Array.isArray(own) ? own : own?.items ?? []).map((r) => r?.qitemId));
  const attention = take(`/api/attention?view=${encodeURIComponent(person)}`, (x) => Array.isArray(x?.items));
  const parked = [...new Set((attention?.items ?? []).filter((a) => a?.kind === "action" && typeof a.id === "string" && a.id.startsWith("queue:"))
    .map((a) => a.id.slice(6)).filter((id) => ID.test(id) && !ownIds.has(id)))].slice(0, CAPS.attentionOnly);
  for (const id of parked) targets.add(`/api/queue/${encodeURIComponent(id)}`);
  // The page reads the full item before its blocker. Prefer that captured version over its earlier compact list row.
  const full = [...selected.values()].map((row) => {
    const detail = responses.get(`/api/queue/${encodeURIComponent(row.qitemId)}`);
    return detail?.status === 200 && detail.body?.qitemId === row.qitemId ? detail.body : row;
  }).concat(parked.map((id) => responses.get(`/api/queue/${encodeURIComponent(id)}`)?.body)).filter(Boolean);
  const blockers = [...new Set(full.map((r) => r.blockedOn).filter((id) => typeof id === "string" && ID.test(id) && !id.startsWith("gate:") && !id.includes("@")))].slice(0, CAPS.blockers);
  for (const id of blockers) targets.add(`/api/queue/${encodeURIComponent(id)}`);
  return { schema: "studio.read-inventory/v1", queries: [...targets].map((requestTarget) => ({ method: "GET", requestTarget })),
    selectionCaps: CAPS, selected: { rigs: Math.min(rigs.length, CAPS.rigs), agents: agents.length, workItems: selected.size, attentionOnly: parked.length, blockers: blockers.length },
    unavailableSources: unavailable, limits: "Selected browse sample and one-hop blockedOn closure only; not an all-history crawl or a transaction-consistent snapshot." };
}

export async function inventoryFromExport(person, manifestFile) {
  await readExport(manifestFile); // Integrity-check the captured bodies before selecting targets.
  const manifest = JSON.parse(await fs.readFile(manifestFile, "utf8")), responses = new Map(), root = path.dirname(manifestFile);
  for (const c of manifest.captures) {
    let body = null;
    try { body = JSON.parse(await fs.readFile(path.resolve(root, c.bodyFile), "utf8")); } catch { /* An unreadable captured body remains unavailable. */ }
    responses.set(c.requestTarget, { status: c.status, body });
  }
  return inventory(person, responses);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [planFile, outFile, manifestFile] = process.argv.slice(2);
  if (!planFile || !outFile) throw Error("Usage: node read-export-inventory.mjs <private plan.json> <private inventory.json> [private manifest.json]");
  const plan = JSON.parse(await fs.readFile(planFile, "utf8"));
  const out = manifestFile ? await inventoryFromExport(plan.person, manifestFile) : inventory(plan.person);
  await fs.writeFile(outFile, JSON.stringify(out, null, 2) + "\n", { mode: 0o600 });
  console.log(JSON.stringify({ queries: out.queries.length, selected: out.selected })); // Only aggregates in stdout.
}
