// Progress tracks: a Work row in a workflow says where it
// is in THAT workflow, from Core's own record; never a fixed set of steps. Work's server calls
// stepsFor() once per list read, beside closersFor, in closersFor's shape.
// Core's rules:
//   - The row's own tags: instance:<id>, and step:<id> where Core stamped one. A serial packet may take the instance's currentStepId only
//     when it is that instance's single current frontier. A step tag that disagrees with Core's frontier record, or a row Core doesn't
//     link, stays unmarked. Ended rows show no step.
//   - The steps: the instance's own started spec (GET /api/workflow/<id> startedSpec.spec.steps: depends_on and next_hop.on), else the
//     spec's review (GET /api/specs/library/workflow:<name>:<version>/review: its topology edges come from authored routing,
//     never from the order steps are written in).
//   - "Step k of N" only where that graph is one simple chain; otherwise the step alone ("In QA"). A position never says a step is
//     complete. The name is the step's authored label when it has one (being added in Core), else its id made readable.
// Bounded like closersFor: at most INSTANCE_MAX instance reads per list, STEP_BUDGET_MS for the whole list, one shared read per instance
// in flight; each row's answer is cached by id + update time, so a row already known costs nothing, past the cap too. A Core without
// /api/workflow (404) is remembered for NO_WORKFLOW_MS and not asked again meanwhile.
const ID = /^[A-Za-z0-9][\w.:-]{0,160}$/;
const INSTANCE_MAX = 12, STEP_BUDGET_MS = 2500, INSTANCE_TTL = 60_000, SPEC_TTL = 3_600_000, KEEP = 2000, NO_WORKFLOW_MS = 600_000;
const OPEN = new Set(["pending", "in-progress", "blocked"]);
const ACRONYMS = new Set(["qa", "ui", "ux", "api", "pr", "sre", "orch", "r1", "r2", "cli", "sdk", "db", "d1", "ci", "url", "id"]);
const instances = new Map(), specs = new Map(), rowSteps = new Map(), inflight = new Map(), noWorkflow = new Map();   // see above
export function _resetWfStep() { instances.clear(); specs.clear(); rowSteps.clear(); inflight.clear(); noWorkflow.clear(); }
const keep = (m, k, v) => { if (m.size >= KEEP) m.delete(m.keys().next().value); m.set(k, { at: Date.now(), v }); return v; };
const fresh = (m, k, ttl) => { const e = m.get(k); return e && Date.now() - e.at < ttl ? e : null; };

/** A step id made readable: "qa-pass" -> "QA pass", "plan-build" -> "Plan build", "review_plan" -> "Review plan". */
export function readableStep(id) {
  const words = String(id ?? "").split(/[-_\s]+/).filter(Boolean).map((w) => (ACRONYMS.has(w.toLowerCase()) ? w.toUpperCase() : w.toLowerCase()));
  if (!words.length) return "";
  if (!ACRONYMS.has(words[0].toLowerCase())) words[0] = words[0][0].toUpperCase() + words[0].slice(1);
  return words.join(" ");
}
/** "In QA pass" / "In plan build": the readable step after "In", with an ordinary first word in lower case. */
export const inStep = (label) => `In ${/^[A-Z0-9]{2,}\b/.test(label) ? label : label[0].toLowerCase() + label.slice(1)}`;

/** The graph of a spec's steps: ids in authored order and edges [from, to], from depends_on, next_hop.on, or a review's topology. */
export function graphOf({ steps, edges = null }) {
  const ids = steps.map((s) => s.id ?? s.stepId).filter((x) => typeof x === "string");
  const labels = new Map(steps.filter((s) => typeof s.label === "string" && s.label.trim()).map((s) => [s.id ?? s.stepId, s.label.trim().slice(0, 60)]));
  let branches = false, unordered = false;
  const out = [];
  if (Array.isArray(edges)) for (const e of edges) { if (e?.fromStepId && e?.toStepId) out.push([e.fromStepId, e.toStepId]); }
  else for (const s of steps) {
    for (const d of Array.isArray(s.depends_on) ? s.depends_on : []) out.push([d, s.id]);
    const on = s.next_hop?.on && typeof s.next_hop.on === "object" ? [...new Set(Object.values(s.next_hop.on))] : [];
    for (const t of on) out.push([s.id, t]);
    if (on.length > 1) branches = true;
    // Routing by role alone (suggested_roles) names no step here: its order isn't something this read can number.
    if (!on.length && s.next_hop?.suggested_roles?.length) unordered = true;
  }
  return { ids, edges: out, branches: branches || unordered, labels };
}
/** The chain order when the graph is one simple chain covering every step; null otherwise. */
export function chainOf({ ids, edges, branches }) {
  if (branches || !ids.length) return null;
  if (!edges.length) return ids.length === 1 ? ids : null;   // no recorded order: not a chain we can number
  const outs = new Map(), ins = new Map();
  for (const [a, b] of edges) {
    if (!ids.includes(a) || !ids.includes(b) || a === b) return null;
    if (outs.has(a) && outs.get(a) !== b) return null;
    if (ins.has(b) && ins.get(b) !== a) return null;
    outs.set(a, b); ins.set(b, a);
  }
  const starts = ids.filter((x) => !ins.has(x));
  if (starts.length !== 1) return null;
  const order = [];
  for (let cur = starts[0]; cur && order.length <= ids.length; cur = outs.get(cur)) { if (order.includes(cur)) return null; order.push(cur); }
  return order.length === ids.length ? order : null;
}

async function instanceOf(daemon, id, core) {
  const hit = fresh(instances, `${core}|${id}`, INSTANCE_TTL); if (hit) return hit.v;
  let p = inflight.get(`${core}|${id}`);
  if (!p) {
    p = (async () => {
      const r = await daemon(`/api/workflow/${encodeURIComponent(id)}`).catch(() => null);
      // A 404 here is either this instance gone or a Core without workflow routes; one look at the specs route tells which.
      if (r?.status === 404) { const sp = await daemon("/api/workflow/specs").catch(() => null); if (sp?.status === 404) noWorkflow.set(core, Date.now()); }
      const body = r?.status === 200 ? (r.body?.instance ?? r.body) : null;
      return keep(instances, `${core}|${id}`, body && body.instanceId === id ? body : null);
    })().finally(() => inflight.delete(`${core}|${id}`));
    inflight.set(`${core}|${id}`, p);
  }
  return p;
}
async function reviewOf(daemon, name, version) {
  const k = `${name}:${version}`, hit = fresh(specs, k, SPEC_TTL); if (hit) return hit.v;
  const r = await daemon(`/api/specs/library/${encodeURIComponent(`workflow:${name}:${version}`)}/review`).catch(() => null);
  return keep(specs, k, r?.status === 200 && Array.isArray(r.body?.steps) ? r.body : null);
}
/** Where one instance's step sits: { label, k?, n? }, or null when its steps can't be read. */
export async function placeOf(daemon, inst, stepId) {
  let label = readableStep(stepId);
  if (!label) return null;
  const own = inst?.startedSpec?.spec?.steps;
  let g = null;
  if (Array.isArray(own) && own.length) g = graphOf({ steps: own });
  else if (inst?.workflowName && inst?.workflowVersion) {
    const rv = await reviewOf(daemon, inst.workflowName, inst.workflowVersion);
    if (rv) g = graphOf({ steps: rv.steps, edges: rv.topology?.edges ?? [] });
  }
  if (!g || !g.ids.includes(stepId)) return { label };
  label = g.labels.get(stepId) ?? label;   // (c): the step's authored short label, once Core has one
  const chain = chainOf(g);
  return chain ? { label, k: chain.indexOf(stepId) + 1, n: chain.length } : { label };
}

/** The step for one open row, or null: its own tags, checked against Core's frontier record (Core's rules above). */
function stepIdOf(row, inst) {
  const tags = Array.isArray(row.tags) ? row.tags.filter((t) => typeof t === "string") : [];
  const tagged = tags.find((t) => t.startsWith("step:"))?.slice(5) || null;
  const packet = Array.isArray(inst.frontierPackets) ? inst.frontierPackets.find((p) => p?.packetId === row.qitemId) : null;
  if (packet?.stepId) return tagged && tagged !== packet.stepId ? null : packet.stepId;   // a disagreeing tag: unmarked
  if (tagged) return tagged;
  const f = Array.isArray(inst.currentFrontier) ? inst.currentFrontier : [];
  return f.length === 1 && f[0] === row.qitemId && inst.currentStepId ? inst.currentStepId : null;
}

/** Work's list: each OPEN item whose row is a workflow step packet gets item.step = { label, k?, n? }. Never throws. */
export async function stepsFor(daemon, items, rows, c = null, { max = INSTANCE_MAX, budgetMs = STEP_BUDGET_MS } = {}) {
  const core = String(c?.daemonId ?? "");
  const byId = new Map((rows ?? []).map((r) => [r?.qitemId, r]));
  const keyOf = (r) => `${core}|${r.qitemId}|${r.tsUpdated ?? ""}`;
  const todo = [];
  for (const it of items ?? []) {
    const row = byId.get(it.id);
    if (!row || !OPEN.has(row.state)) continue;   // an ended row shows no step
    const inst = (Array.isArray(row.tags) ? row.tags : []).find((t) => typeof t === "string" && t.startsWith("instance:"))?.slice(9);
    if (!inst || !ID.test(inst)) continue;
    // Already known: at no cost, past the read cap too.
    if (rowSteps.has(keyOf(row))) { const v = rowSteps.get(keyOf(row)); if (v) it.step = v; continue; }
    todo.push({ it, row, inst });
  }
  if (!todo.length || (noWorkflow.has(core) && Date.now() - noWorkflow.get(core) < NO_WORKFLOW_MS)) return;
  const deadline = Date.now() + budgetMs, wanted = [...new Set(todo.map((x) => x.inst))].slice(0, max), allowed = new Set(wanted);
  // Four at a time, as closersFor's pool, so a cold list fills more of itself inside the budget.
  let next = 0;
  const worker = async () => {
    while (next < todo.length && Date.now() < deadline) {
      const { it, row, inst } = todo[next++];
      if (!allowed.has(inst)) continue;
      try {
        const i = await instanceOf(daemon, inst, core);
        if (!i) continue;   // unreadable: not cached, asked again next time
        const stepId = stepIdOf(row, i);
        const place = stepId && ID.test(stepId) ? await placeOf(daemon, i, stepId) : null;
        if (rowSteps.size >= KEEP) rowSteps.delete(rowSteps.keys().next().value);
        rowSteps.set(keyOf(row), place);
        if (place) it.step = place;
      } catch { /* no line for this row */ }
    }
  };
  const work = Promise.all([worker(), worker(), worker(), worker()]);
  // The list never waits past the budget; a read still running finishes into the caches for the next list.
  await Promise.race([work, new Promise((r) => { const t = setTimeout(r, Math.max(0, deadline - Date.now())); t.unref?.(); })]);
}
