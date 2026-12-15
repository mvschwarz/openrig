import { expect, it } from "vitest";
import type { AttentionItem, AttentionRead } from "@openrig/daemon/attention";
import { composeHumanUpdates, attentionLines, type DeliveredHumanUpdates } from "../src/attention/attention-model.js";
import { retainAttentionSources } from "../src/attention/source-continuity.js";
import { createViewState, emptySnapshot } from "../src/state.js";

const current = (id = "fyi"): AttentionItem => ({ id: "queue-update:" + id, kind: "update", summary: "Current urgent FYI",
  recipient: "human@kernel", urgency: "urgent", unblocks: null, at: "2026-10-01T12:00:00Z", scope: "instance", project: null, source: "/api/queue/" + id });
const read = (items: AttentionItem[]): AttentionRead => ({ scope: "instance", readAt: "2026-10-09T12:00:00Z", items,
  sources: [{ source: "queue", state: "available", detail: "actions" }, { source: "queue updates", state: "available", detail: "open FYIs" }],
  detail: null, detailError: null });
const delivered = (id = "fyi"): DeliveredHumanUpdates => ({ limit: 20, truncated: false, items: [{
  qitemId: id, summary: "Historical delivery", body: "Delivered body", humanDetail: null, destinationSession: "human@kernel",
  sourceSession: "author@fixture", tags: null, evidenceRef: null, deliveredAt: "2026-10-08T12:00:00Z", deliveryReceipt: "1000.0001",
}] });

it("joins receipt history without duplicating an open update or replacing its current detail and priority", () => {
  const item = current(), attention = read([item]);
  attention.detail = { item, lines: ["Current queue body", "State: pending"], files: [] };
  const merged = composeHumanUpdates(attention, delivered(), item.id)!;
  expect(merged.items).toEqual([item]);
  expect(merged.detail).toEqual(attention.detail);
  expect(merged.sources.find(s => s.source === "delivered updates")?.state).toBe("available");
});

it("sorts equally urgent updates across UTC offsets and fractional-second formats", () => {
  const rows = [
    { ...current("offset"), at: "2026-10-01T14:00:00+02:00" },
    { ...current("newest"), at: "2026-10-01T12:00:00.001Z" },
    { ...current("unknown"), at: null },
  ];
  expect(composeHumanUpdates(read(rows), null)!.items.map(i => i.id)).toEqual([
    "queue-update:newest", "queue-update:offset", "queue-update:unknown",
  ]);
});

it("keeps older urgent current updates ahead of newer routine delivered history", () => {
  const merged = composeHumanUpdates(read([current()]), delivered("other"))!;
  expect(merged.items.map(i => i.id)).toEqual(["queue-update:fyi", "human-update:other"]);
  expect(merged.items[1]?.at).toBe("2026-10-08T12:00:00Z");
});

it("retains unavailable current-update coverage and drops it after a successful empty or partial answer", () => {
  const prior = read([current()]), failed = read([]);
  failed.sources[1] = { source: "queue updates", state: "unavailable", detail: "owned reader failed" };
  const retained = retainAttentionSources(failed, prior);
  expect(retained.retained).toBe(true); expect(retained.read.items).toEqual(prior.items);
  expect(retainAttentionSources(read([]), retained.read).read.items).toEqual([]);
  const partial = read([]); partial.sources[1] = { source: "queue updates", state: "partial", detail: "bounded answer" };
  expect(retainAttentionSources(partial, prior).read.items).toEqual([]);
});

it("renders an unsent local FYI without inventing an approval or a delivery receipt", () => {
  const item = current(), attention = read([item]);
  attention.detail = { item, lines: ["Current queue body", "State: pending"], files: [] };
  const merged = composeHumanUpdates(attention, { limit: 20, truncated: false, items: [] }, item.id)!;
  expect(merged.detail).toEqual(attention.detail);
  const state = createViewState({ instanceId: "owned-fixture" }).get();
  const text = attentionLines(state, { ...emptySnapshot(), attentionRead: merged }, 120).map(l => l.text).join("\n");
  expect(text).toContain("Updates"); expect(text).toContain("No action needed"); expect(text).toContain("Viewing is not approval");
  expect(text).not.toContain("Delivery receipt:");
});

it("draws Feed times in the person's zone, as the header does, and redraws them when the zone changes", () => {
  const item = current(), attention = read([item]);
  attention.detail = { item, lines: ["Current queue body"], files: [] };
  const merged = composeHumanUpdates(attention, delivered("other"), item.id)!;
  const draw = (timeZone: string, attentionOpen: string | null) => attentionLines(
    { ...createViewState({ instanceId: "owned-fixture", timeZone }).get(), section: "needs" as const, attentionOpen },
    { ...emptySnapshot(), attentionRead: merged }, 140).map(l => l.text).join("\n");
  const london = draw("Europe/London", null);
  expect(london).toContain("instance · 2026-10-01 13:00:00 GMT+1");
  expect(london).toContain("instance · project unknown · 2026-10-08 13:00:00 GMT+1");
  expect(london).toContain("Read at 2026-10-09 13:00:00 GMT+1");
  expect(london).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:/);
  // The same read, drawn after the zone setting arrives: nothing is re-read, and nothing keeps the earlier zone.
  const angeles = draw("America/Los_Angeles", item.id);
  expect(angeles).toContain("Observed: 2026-10-01 05:00:00 PDT");
  expect(angeles).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:|GMT\+1/);
});

it("does not retain delivered history beyond a successful empty receipt window when only current updates fail", () => {
  const prior = composeHumanUpdates(read([]), delivered())!;
  const failed = read([]);
  failed.sources[1] = { source: "queue updates", state: "unavailable", detail: "owned reader failed" };
  const emptyHistory = composeHumanUpdates(failed, { limit: 20, truncated: false, items: [] })!;
  expect(retainAttentionSources(emptyHistory, prior).read.items).toEqual([]);
});


import { PageRead } from "../src/page-read.js";
import { createServer } from "node:http";
import { once } from "node:events";

it("keeps critical current updates ahead of urgent, routine and newer delivered history", () => {
  const rows = [
    { ...current("routine"), urgency: "routine", at: "2026-10-07T12:00:00Z" },
    { ...current("urgent"), at: "2026-10-06T12:00:00Z" },
    { ...current("critical"), urgency: "critical" },
  ];
  expect(composeHumanUpdates(read(rows), delivered("other"))!.items.map(i => i.id))
    .toEqual(["queue-update:critical", "queue-update:urgent", "human-update:other", "queue-update:routine"]);
});

async function refreshHistoryControl(updates: DeliveredHumanUpdates, expected: string[]) {
  let attention = read([current()]);
  let receipts: DeliveredHumanUpdates = { limit: 20, truncated: false, items: [] };
  const server = createServer((request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(request.url === "/api/attention" ? attention : receipts));
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Owned HTTP fixture did not bind");
  const origin = "http://127.0.0.1:" + address.port;
  const cache = new PageRead(() => 1000), signal = new AbortController().signal;
  async function refresh() {
    cache.begin(); const request = cache.fetch(fetch, signal);
    const [a, h] = await Promise.all([
      request(origin + "/api/attention").then(r => r.json()) as Promise<AttentionRead>,
      request(origin + "/api/queue/human-updates").then(r => r.json()) as Promise<DeliveredHumanUpdates>,
    ]);
    cache.end(); return composeHumanUpdates(a, h)!;
  }
  try {
    expect((await refresh()).items.map(i => i.id)).toEqual(["queue-update:fyi"]);
    attention = read([]); attention.sources[1] = { source: "queue updates", state: "unavailable", detail: "Owned reader unavailable" };
    receipts = updates;
    expect((await refresh()).items.map(i => i.id)).toEqual(expected);
  } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
}

it("applies actual page continuity before composition without duplicating same-qitem history", async () => {
  await refreshHistoryControl(delivered(), ["queue-update:fyi"]);
});

it("retains failed current coverage alongside successful unrelated history", async () => {
  await refreshHistoryControl(delivered("other"), ["queue-update:fyi", "human-update:other"]);
});

it("retains failed current coverage with a successful empty receipt window", async () => {
  await refreshHistoryControl({ limit: 20, truncated: false, items: [] }, ["queue-update:fyi"]);
});

it("preserves action date ordering regardless of critical and routine priorities", () => {
  const rows: AttentionItem[] = [
    { ...current("old"), id: "queue:old", kind: "action", urgency: "critical" },
    { ...current("new"), id: "queue:new", kind: "action", urgency: "routine", at: "2026-10-08T12:00:00Z" },
  ];
  expect(composeHumanUpdates(read(rows), { limit: 20, truncated: false, items: [] })!.items.map(i => i.id)).toEqual(["queue:new", "queue:old"]);
});


it("leaves health episodes ordered by date when hydrating queue updates and delivery history", () => {
  const rows: AttentionItem[] = [
    { ...current("old"), id: "health:old-cleared", urgency: "critical", summary: "Cleared critical episode" },
    { ...current("new"), id: "health:new-active", urgency: "warning", summary: "Active warning", at: "2026-10-08T12:00:00Z" },
    { ...current("critical"), urgency: "critical" },
    current("urgent"),
  ];
  const merged = composeHumanUpdates(read(rows), delivered("other"))!;
  expect(merged.items.filter(i => i.id.startsWith("health:")).map(i => i.id)).toEqual(["health:new-active", "health:old-cleared"]);
  expect(merged.items.filter(i => i.id.startsWith("queue-update:")).map(i => i.id)).toEqual(["queue-update:critical", "queue-update:urgent"]);
});

it("labels relay bridge acceptance as accepted by the bridge rather than Delivered while preserving Slack delivery wording", () => {
  const bridgeUpdates: DeliveredHumanUpdates = {
    limit: 20,
    truncated: false,
    items: [
      {
        qitemId: "bridge-fyi",
        summary: "Bridge FYI ready",
        body: "Bridge accepted this update.",
        humanDetail: "Bridge detail",
        destinationSession: "human@kernel",
        sourceSession: "author@fixture",
        tags: ["project:relay"],
        evidenceRef: "/relay/proof.md",
        deliveredAt: "2026-10-08T14:00:00Z",
        deliveryReceipt: "relay-owner-notification-accepted notification_key=bridge-fyi:1 delivery_id=d-1 connector_ref=wa-main level=NOTICE kind=human-update",
        deliveryOutcome: "accepted",
      },
    ],
  };
  const openedBridge = composeHumanUpdates(read([]), bridgeUpdates, "human-update:bridge-fyi")!;
  const detailState = (id: string) => ({ ...createViewState({ instanceId: "owned-fixture", timeZone: "UTC" }).get(), section: "needs" as const, attentionOpen: id });
  const bridgeDetailLines = attentionLines(detailState("human-update:bridge-fyi"), { ...emptySnapshot(), attentionRead: openedBridge }, 140).map(l => l.text).join("\n");
  expect(bridgeDetailLines).toContain("Accepted by bridge: 2026-10-08 14:00:00 UTC");
  expect(bridgeDetailLines).not.toContain("Delivered:");
  expect(openedBridge.sources.find(s => s.source === "delivered updates")?.detail).toContain("accepted by the bridge");
  expect(openedBridge.sources.find(s => s.source === "delivered updates")?.detail).not.toContain("confirmed delivered updates");

  const listState = { ...createViewState({ instanceId: "owned-fixture" }).get(), section: "needs" as const };
  const groupedText = attentionLines(listState, { ...emptySnapshot(), attentionRead: openedBridge }, 140).map(l => l.text).join("\n");
  expect(groupedText).toContain("accepted by bridge");
  expect(groupedText).not.toContain("confirmed delivered updates");

  // Slack delivered wording remains unchanged
  const openedSlack = composeHumanUpdates(read([]), delivered("slack-fyi"), "human-update:slack-fyi")!;
  const slackDetailLines = attentionLines(detailState("human-update:slack-fyi"), { ...emptySnapshot(), attentionRead: openedSlack }, 140).map(l => l.text).join("\n");
  expect(slackDetailLines).toContain("Delivered: 2026-10-08 12:00:00 UTC");
  expect(slackDetailLines).not.toContain("Accepted by bridge:");
  expect(openedSlack.sources.find(s => s.source === "delivered updates")?.detail).toBe(
    "Latest 20 confirmed delivered updates; retained receipt window.",
  );
});

it("opens a delivered update's evidence served by a daemon on Windows", () => {
  for (const [rootPath, evidenceRef] of [
    ["C:\\Users\\me\\books\\alpha", "C:\\Users\\me\\books\\alpha\\proofs\\proof.md"],
    ["\\\\fileserver\\books\\alpha", "\\\\fileserver\\books\\alpha\\proofs\\proof.md"],
  ]) {
    const updates = delivered("windows-fyi");
    updates.items[0]!.evidenceRef = evidenceRef!;
    const attentionRead = composeHumanUpdates(read([]), updates, "human-update:windows-fyi")!;
    expect(attentionRead.detail?.files).toEqual([{ label: "Update evidence", path: evidenceRef }]);
    const snap = { ...emptySnapshot(), attentionRead, fileRoots: [{ name: "alpha", path: rootPath! }] };
    const view = createViewState({ instanceId: "owned-fixture", getSnapshot: () => snap });
    view.dispatch({ type: "attention-open", id: "human-update:windows-fyi" });
    const evidence = attentionLines(view.get(), snap, 140).find(l => l.action?.type === "attention-source")!;
    view.dispatch(evidence.action!);
    expect(view.get().file).toEqual({ root: "alpha", path: "proofs/proof.md" });
  }
});
