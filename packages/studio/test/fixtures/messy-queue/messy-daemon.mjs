// A synthetic, messy OpenRig daemon at a large queue's scale (31,578 items, 348 destinations, 25 rigs by default). Everything is invented and deterministic (a seeded generator): no real data, no real
// daemon. It answers the read routes these tests use, plus mission-control/action for controlled writes.
//
// The mess it carries on purpose:
// - missing summaries, Markdown-only bodies, emoji, and very long lines;
// - unknown states;
// - malformed questions;
// - two workstream tags, unregistered or badly cased workstreams;
// - slice without mission, and orphan tags;
// - items parked on the person, gates as blockers;
// - several humans, and destinations that are no rig's node;
// - thousands of done items.
//
// Use in-process: messyDaemon(opts) → daemon(p) with daemon.post (the place servers' shape).
// Or serve it: node messy-daemon.mjs <port> [items]
import http from "node:http";

const STATES = [["done", 0.727], ["handed-off", 0.251], ["blocked", 0.0157], ["canceled", 0.0058], ["pending", 0.0006], ["in-progress", 0.0004], ["failed", 0.00016], ["denied", 0.00003]];

function rng(seed) { let s = seed >>> 0 || 1; return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; }; }

export function makeQueue({ seed = 20261115, items = 31578, destinations = 348, rigs = 25, person = "maya", humans = ["maya", "sam"] } = {}) {
  const r = rng(seed), pick = (a) => a[Math.floor(r() * a.length)];
  const rigNames = Array.from({ length: rigs }, (_, i) => `rig${String(i + 1).padStart(2, "0")}`);
  const seats = Array.from({ length: destinations - humans.length - 6 }, (_, i) => `${pick(["impl", "qa", "orch", "sme", "r1", "r2", "sre", "docs", "lead"])}${i}@${rigNames[i % rigs]}`);
  const ghosts = Array.from({ length: 6 }, (_, i) => `retired${i}@gone-rig`);                     // destinations no rig lists
  const people = humans.map((h) => `${h}@external`);
  const streams = ["launch", "reliability", "admin", "growth", "Bad Case", "launch-2", "x".repeat(50)];
  const missions = ["billing", "onboarding", "studio-ui", "mission-x", "ops"];
  const slices = ["checkout-stripe", "pro-card-copy", "welcome-emails", "01-agents-and-files", "02-attention-and-work", "safari-upload"];
  const stateOf = () => { let x = r(); for (const [s, p] of STATES) { if ((x -= p) <= 0) return s; } return "done"; };
  const base = Date.parse("2026-10-01T00:00:00Z");
  const rows = [];
  for (let i = 0; i < items; i++) {
    const id = `qitem-2026${String(1001 + (i % 9000)).padStart(4, "0")}${String(i).padStart(6, "0")}-${Math.floor(r() * 0xffffffff).toString(16).padStart(8, "0")}`;
    let state = stateOf();
    const toPerson = r() < 0.03;
    if (toPerson && r() < 0.5) state = pick(["pending", "blocked", "in-progress"]);
    const dest = toPerson ? (r() < 0.8 ? `${person}@external` : pick(people)) : r() < 0.01 ? pick(ghosts) : pick(seats);
    const tags = [];
    if (r() < 0.6) tags.push(`project:team-x`);
    if (r() < 0.45) tags.push(`mission:${pick(missions)}`);
    if (r() < 0.4) tags.push(`slice:${pick(slices)}`);
    if (r() < 0.35) tags.push(`workstream:${pick(streams)}`);
    if (r() < 0.03) tags.push(`workstream:${pick(streams)}`);
    if (r() < 0.02) tags.push(`ref:${pick(["NWX", "REL", "GEN"])}-${String(1 + Math.floor(r() * 400)).padStart(4, "0")}`);
    if (r() < 0.05) tags.push("visibility:private", "workflow", `step:${pick(["api-build", "qa", "review"])}`);
    const summary = r() < 0.12 ? "" : pick(["Approve the checkout flow", "Fix image upload on Safari", "Ship it?", "Review 🚀 the launch post", "A".repeat(400), "Merge part 4 onto main", "Line coherence"]);
    const body = r() < 0.2 ? `# ${pick(["Plan", "Context", ""])}\n\n${"text ".repeat(Math.floor(r() * 400))}` : `${summary || "Untitled"}\n\nBody text.`;
    const t = new Date(base + Math.floor(r() * 45 * 86400e3)).toISOString();
    const row = { qitemId: id, summary, body, state: r() < 0.0005 ? "frozen" : state, destinationSession: dest, sourceSession: pick(seats), tags, tsCreated: t, tsUpdated: t, priority: r() < 0.05 ? "urgent" : "routine" };
    if (toPerson) {
      row.humanIntent = r() < 0.85 ? "decision" : "update";
      row.decisionRevision = `dr1-${i.toString(36)}`;
      if (r() < 0.7) row.humanQuestions = r() < 0.03 ? [{ id: "q1", question: "Broken?" }] : [{ id: "q1", question: "Approve?", options: [{ id: "yes", label: "Yes", recommended: r() < 0.5 }, { id: "no", label: "No" }] }];
    }
    rows.push(row);
  }
  // Agent rows blocked on the person's open asks (a 'holds up' fan-out), and rows parked on the person.
  const asks = rows.filter((x) => x.destinationSession === `${person}@external` && ["pending", "blocked", "in-progress"].includes(x.state));
  for (const x of rows) if (x.state === "blocked" && !x.destinationSession.endsWith("@external")) x.blockedOn = r() < 0.4 && asks.length ? pick(asks).qitemId : r() < 0.1 ? `${person}@external` : r() < 0.5 ? `gate:core-labels-${Math.floor(r() * 99)}` : pick(rows).qitemId;
  return { rows, seats, rigNames, people, person };
}

export function messyDaemon(opts = {}) {
  const q = makeQueue(opts);
  const byId = new Map(q.rows.map((x) => [x.qitemId, x]));
  const nodes = new Map(q.rigNames.map((n) => [n, []]));
  for (const s of q.seats) nodes.get(s.split("@")[1]).push({ canonicalSessionName: s });
  const open = (x) => ["pending", "in-progress", "blocked"].includes(x.state);
  const posts = [];
  const daemon = async (p) => {
    const u = new URL(p, "http://d");
    if (u.pathname === "/api/rigs") return { status: 200, body: q.rigNames.map((n) => ({ id: n, name: n })) };
    const rn = u.pathname.match(/^\/api\/rigs\/([^/]+)\/nodes$/); if (rn) return { status: 200, body: nodes.get(decodeURIComponent(rn[1])) ?? [] };
    if (u.pathname === "/api/team-operations/capabilities") return { status: 200, body: { capabilities: { "needs-me.read": "supported" } } };
    if (u.pathname === "/api/gateway/connections") return { status: 200, body: { humans: q.people.map((a) => ({ entityId: a.split("@")[0], address: a })) } };
    if (u.pathname === "/api/attention") {
      const who = `${u.searchParams.get("view")}@external`;
      if (!q.people.includes(who)) return { status: 200, body: { perspective: { basis: "unknown" }, items: [], sources: [{ source: "queue", state: "available" }] } };
      // Asks to the person, and agent rows parked on the person (blocked on them), as Core's needs-me lists them.
      const mine = q.rows.filter((x) => open(x) && (x.destinationSession === who || x.blockedOn === who));
      const items = mine.slice(0, 1000).map((x) => ({ id: `queue:${x.qitemId}`, kind: "action", revision: x.decisionRevision, asker: x.sourceSession, about: q.rows.filter((y) => y.blockedOn === x.qitemId && open(y)).slice(0, 100).map((y) => y.qitemId) }));
      return { status: 200, body: { readAt: new Date().toISOString(), perspective: { basis: "chosen-here" }, items, sources: [{ source: "queue", state: mine.length > 1000 ? "partial" : "available" }] } };
    }
    if (u.pathname === "/api/queue/list") {
      let out = q.rows;
      const d = u.searchParams.get("destinationSession"); if (d) out = out.filter((x) => x.destinationSession === d);
      const st = u.searchParams.get("state"); if (st) out = out.filter((x) => x.state === st);
      if (u.searchParams.get("activeOnly") === "1") out = out.filter(open);
      for (const t of u.searchParams.getAll("tag")) out = out.filter((x) => x.tags.includes(t));
      if (u.searchParams.get("sort") === "updated") out = [...out].sort((a, b) => (a.tsUpdated < b.tsUpdated ? 1 : -1));
      const lim = Number(u.searchParams.get("limit") ?? 0) || out.length;
      const compact = u.searchParams.get("compact") === "1";
      return { status: 200, body: out.slice(0, lim).map((x) => (compact ? { ...x, body: undefined } : x)) };
    }
    const m = u.pathname.match(/^\/api\/queue\/([^/]+)(\/transitions)?$/);
    if (m) { const x = byId.get(decodeURIComponent(m[1])); if (!x) return { status: 404, body: null }; return m[2] ? { status: 200, body: [{ ts: x.tsCreated, state: "pending" }, { ts: x.tsUpdated, state: x.state, actorSession: x.sourceSession }] } : { status: 200, body: x }; }
    return { status: 404, body: null };
  };
  daemon.post = async (p, body) => {
    posts.push({ p, body });
    const x = byId.get(body?.qitemId);
    if (!x) return { status: 404, body: { message: "no such item" } };
    if (body.verb === "annotate") return { status: 200, body: { ok: true } };
    if (x.decisionRevision !== body.expectedRevision) return { status: 409, body: { message: "stale revision" } };
    x.state = "done"; x.decisionRevision = `${x.decisionRevision}-a`; x.tsUpdated = new Date().toISOString();
    return { status: 200, body: { ok: true } };
  };
  return Object.assign(daemon, { queue: q, posts });
}

// Serve it over HTTP for a real host on a test machine: node messy-daemon.mjs <port> [items]
if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.argv[2] ?? 7498), d = messyDaemon({ items: Number(process.argv[3] ?? 31578) });
  http.createServer(async (req, res) => {
    let body = ""; for await (const c of req) body += c;
    const r = req.method === "POST" ? await d.post(new URL(req.url, "http://x").pathname, JSON.parse(body || "{}")) : await d(req.url);
    res.writeHead(r.status, { "content-type": "application/json" }); res.end(JSON.stringify(r.body));
  }).listen(port, "127.0.0.1", () => console.log(`messy-daemon: ${d.queue.rows.length} items on ${port}`));
}
