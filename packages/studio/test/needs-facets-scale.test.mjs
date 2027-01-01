// Single-pass facets, pre-tokenized search, and precomputed-key sortItems parity and edge cases.
import test from "node:test";
import assert from "node:assert/strict";
import { KINDS, NWORDS, facets, inStreamKey, kindKey, passes, searchHit, sortItems, sourceOf, streamKey } from "../web/places/needs/filters.mjs";

const NOW = Date.parse("2026-12-21T06:00:00Z");

/** Reference cross-filter facet calculation derived directly from passes() for parity checks. */
function referenceFacets(items, f, { streams = [] } = {}, now = NOW) {
  const count = (row, testFn) => items.filter((i) => passes(i, f, row, now) && testFn(i)).length;
  const kind = KINDS.map(([k, w]) => ({ key: k, label: w, count: count("kind", (i) => kindKey(i) === k) }));
  const sids = [...new Set(items.flatMap((i) => [streamKey(i), ...(Array.isArray(i.alsoIn) ? i.alsoIn : [])]))];
  if (f.stream && f.stream !== "all" && !sids.includes(f.stream)) sids.push(f.stream);
  const order = (s) => (s === "none" ? 1e6 : (() => { const n = streams.findIndex((x) => x.id === s); return n < 0 ? 1e5 : n; })());
  const streamAll = sids.sort((a, b) => order(a) - order(b) || a.localeCompare(b))
    .map((s) => ({ key: s, label: s === "none" ? NWORDS.notLinked : streams.find((x) => x.id === s)?.name ?? s, count: count("stream", (i) => inStreamKey(i, s)) }));
  const named = streamAll.some((s) => s.key !== "none");
  const stream = streamAll.filter((s) => s.key !== "none" || named || f.stream === "none");
  const srcs = new Map();
  for (const i of items) { const s = sourceOf(i); if (s && !srcs.has(s.key)) srcs.set(s.key, s.label); }
  if (f.from && !srcs.has(f.from)) srcs.set(f.from, f.from.replace(/^(rig|loc):/, ""));
  const rank = (k) => (k.startsWith("rig:") ? 0 : k.startsWith("loc:") ? 1 : 2);
  const from = [...srcs].sort(([a, x], [b, y]) => rank(a) - rank(b) || x.localeCompare(y))
    .map(([key, label]) => ({ key, label, count: count("from", (i) => sourceOf(i)?.key === key) }));
  return { kind, stream, from, all: { kind: count("kind", () => true), stream: count("stream", () => true), from: count("from", () => true) } };
}

test("facets matches cross-filter semantics with duplicate alsoIn, duplicate streams, person sources, and active filters", () => {
  const streams = [
    { id: "pay", name: "Payments" },
    { id: "ops", name: "Ops" },
    { id: "pay", name: "Payments Duplicate" },
  ];
  const items = [
    {
      id: "a",
      title: "Approve refund batch",
      workstream: "pay",
      alsoIn: ["pay", "ops", "ops", "unreg"],
      createdAt: new Date(NOW - 3600_000).toISOString(),
      from: { kind: "agent", name: "lead", address: "lead@harbor", rig: "harbor" },
      ask: { intent: "decision", questions: [{ id: "q1", question: "Ship?", options: [{ id: "y", label: "Canary" }] }] },
    },
    {
      id: "b",
      title: "Manual check",
      workstream: "ops",
      createdAt: new Date(NOW - 36 * 3600_000).toISOString(),
      from: { kind: "person", name: "Kai", address: "kai@external" },
      ask: { intent: null, questions: [] },
    },
    {
      id: "c",
      title: "Canary status",
      createdAt: new Date(NOW - 2 * 3600_000).toISOString(),
      machine: "m-1",
      machineName: "",
      ask: { intent: "update", detail: "Refund queued" },
    },
    {
      id: "d",
      title: "Network ping",
      workstream: "unreg",
      createdAt: new Date(NOW - 5 * 3600_000).toISOString(),
      network: { from: "Slack", fromAddress: "advisor-lead@kernel@cloud1" },
      ask: { intent: "decision", questions: [] },
    },
  ];

  const cases = [
    {},
    { kind: "decide" },
    { kind: "bogus" },
    { stream: "pay" },
    { stream: "ops", fresh: true },
    { stream: "gone", from: "rig:missing" },
    { from: "loc:unnamed" },
    { q: "refund canary" },
    { q: "   " },
    { kind: "decide", stream: "ops", from: "rig:harbor", fresh: true, q: "approve canary" },
  ];

  for (const f of cases) {
    assert.deepEqual(facets(items, f, { streams }, NOW), referenceFacets(items, f, { streams }, NOW), JSON.stringify(f));
  }

  const addressMatches = facets(items, { q: "ping advisor-lead@kernel@cloud1" }, { streams }, NOW);
  assert.deepEqual(addressMatches.all, { kind: 1, stream: 1, from: 1 });
});

test("searchHit matches single-word and multi-word queries across separate fields and short-circuits cleanly", () => {
  const card = {
    reference: { ref: "OPS-0042" },
    title: "Deploy gateway",
    asker: { name: "Nora", address: "nora@reef" },
    from: { name: "Lead", address: "lead@harbor" },
    assignee: { name: "Maya", address: "maya@external" },
    network: { from: "Signal", fromAddress: "advisor-lead@kernel@cloud1" },
    machineName: "mini-west",
    ask: {
      detail: "Rollout window tonight",
      questions: [
        { id: "q1", question: "Keep blue-green?", options: [{ id: "a", label: "Confirm switchover" }] },
      ],
    },
    body: "Cluster metrics nominal.",
  };

  for (const q of [
    "",
    "   ",
    "ops-0042",
    "gateway",
    "nora",
    "maya@external",
    "signal",
    "ADVISOR-LEAD@KERNEL@CLOUD1",
    "mini-west",
    "switchover",
    "ops-0042 nora signal switchover nominal",
    "DEPLOY rollout blue-green",
  ]) {
    assert.equal(searchHit(card, q), true, q);
  }
  assert.equal(searchHit(card, "gateway nonexistent"), false);
  assert.equal(searchHit(card, "missing"), false);
});

test("sortItems preserves relative order on ties and handles missing/invalid timestamps", () => {
  const ts = new Date(NOW - 60_000).toISOString();
  const items = [
    { id: "t1", createdAt: ts, urgency: "urgent" },
    { id: "t2", createdAt: ts, urgency: "urgent" },
    { id: "c1", createdAt: "invalid", urgency: "critical" },
    { id: "n1", updatedAt: new Date(NOW - 10_000).toISOString() },
    { id: "n2" },
  ];
  assert.deepEqual(sortItems(items, "newest").map((i) => i.id), ["n1", "t1", "t2", "c1", "n2"]);
  assert.deepEqual(sortItems(items, "important").map((i) => i.id), ["c1", "t1", "t2", "n1", "n2"]);
  assert.deepEqual(sortItems([{ id: "solo" }]).map((i) => i.id), ["solo"]);
  assert.deepEqual(sortItems([]), []);
});

test("facets matches reference counts across a multi-stream synthetic dataset", () => {
  const streams = Array.from({ length: 30 }, (_, i) => ({ id: `ws-${i}`, name: `Stream ${i}` }));
  const items = Array.from({ length: 600 }, (_, i) => ({
    id: `q-${i}`,
    title: `Task ${i} alpha-${i % 11}`,
    body: `Details for batch ${i % 19}`,
    workstream: i % 31 < 30 ? `ws-${i % 31}` : undefined,
    alsoIn: i % 6 === 0 ? [`ws-${(i + 1) % 30}`, `ws-${(i + 2) % 30}`] : undefined,
    createdAt: new Date(NOW - ((i * 120) % (48 * 3600)) * 1000).toISOString(),
    from: { kind: "agent", name: `seat-${i % 15}`, address: `seat@rig-${i % 15}`, rig: `rig-${i % 15}` },
    ask: { intent: i % 3 === 0 ? "decision" : i % 3 === 1 ? "update" : null, questions: [] },
  }));

  const f = { kind: "decide", q: "alpha-3 batch" };
  assert.deepEqual(facets(items, f, { streams }, NOW), referenceFacets(items, f, { streams }, NOW));
});
