import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const [group, home, sourceRoot] = process.argv.slice(2);
const moduleRoot = sourceRoot ? join(sourceRoot, "packages/daemon/src") : fileURLToPath(new URL("../../dist/", import.meta.url));
const load = <Module,>(path: string): Promise<Module> => import(pathToFileURL(join(moduleRoot, path + (sourceRoot ? ".ts" : ".js"))).href);
const { subsystemSlackDeliver } = await load<typeof import("../../src/domain/gateway/slack/slack-delivery.js")>("domain/gateway/slack/slack-delivery");
const { SeenStore } = await load<typeof import("../../src/domain/gateway/slack/state-store.js")>("domain/gateway/slack/state-store");
const { fetchRecentMessageTexts } = await load<typeof import("../../src/domain/gateway/slack/slack-api.js")>("domain/gateway/slack/slack-api");
const { reconcileToken } = await load<typeof import("../../src/domain/gateway/slack/message.js")>("domain/gateway/slack/message");
const scenarios = group === "recovery" ? ["root", "thread", "found-first", "absent", "deep-absent-root", "deep-absent-thread", "receipt-retry", "pending-receipt"] : ["api-error", "initial-api-error", "cursor-loop", "missing-cursor", "page-bound", "deadline"];
const results = [];
for (const scenario of scenarios) {
  const posted: Array<{ text: string; ts: string }> = [];
  let postRequests = 0;
  let reads = 0;
  let deadlineProbed = false;
  const logs: string[] = [];
  const receipts: Array<{ ts: string; threadTs?: string }> = [];
  let receiptMaySucceed = false;
  let failedReceiptMaySucceed = false;
  const isAbsent = scenario === "absent" || scenario.startsWith("deep-absent");
  const isThread = scenario === "thread" || scenario === "deep-absent-thread";
  const queried: Array<{ method: string; cursor: string | null }> = [];
  const timers = new Set<NodeJS.Timeout>();
  const server = createServer((request, response) => {
    const url = new URL(request.url!, "http://fixture");
    if (url.pathname === "/api/chat.postMessage") {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        postRequests++;
        if (postRequests !== 1 || !isAbsent) posted.push({ text: JSON.parse(body).text, ts: postRequests === 1 ? "1000.1" : "1000.2" });
        if (postRequests === 1) { response.destroy(); return; }
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ ok: true, ts: "1000.2" }));
      });
      return;
    }
    reads++;
    const cursor = url.searchParams.get("cursor");
    queried.push({ method: url.pathname, cursor });
    let json: { ok: boolean; messages?: typeof posted; has_more?: boolean; response_metadata?: { next_cursor: string }; error?: string } = { ok: true, messages: [{ text: "newer unrelated coordination", ts: "1001.1" }], has_more: true, response_metadata: { next_cursor: "older" } };
    if (scenario === "found-first") json = { ok: true, messages: posted, has_more: true, response_metadata: { next_cursor: "unread" } };
    else if (scenario === "absent") json = { ok: true, messages: [], has_more: false, response_metadata: { next_cursor: "" } };
    else if ((scenario === "root" || scenario === "thread" || scenario === "receipt-retry" || scenario === "pending-receipt") && cursor === "older") json = { ok: true, messages: posted, has_more: true, response_metadata: { next_cursor: "unread" } };
    else if (scenario === "initial-api-error" || (scenario === "api-error" && cursor)) json = { ok: false, error: "synthetic unreadable history" };
    else if (scenario.startsWith("deep-absent")) json = { ok: true, messages: [{ text: "history predating the attempt", ts: "1.1" }], has_more: reads < 4, response_metadata: { next_cursor: reads < 4 ? `page-${reads}` : "" } };
    else if (scenario === "deadline") json = cursor ? { ok: true, messages: posted, has_more: false, response_metadata: { next_cursor: "" } } : json;
    else if (scenario === "missing-cursor") json.response_metadata!.next_cursor = "";
    else if (scenario === "page-bound") json.response_metadata!.next_cursor = `page-${reads}`;
    const send = () => { response.setHeader("content-type", "application/json"); response.end(JSON.stringify(json)); };
    if (scenario === "deadline" && (!deadlineProbed || cursor)) {
      const timer = setTimeout(() => { timers.delete(timer); send(); }, deadlineProbed ? 16_000 : 700);
      timers.add(timer);
    } else send();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const attempted = new SeenStore(join(home, scenario, "attempted.jsonl"));
    const delivered = new SeenStore(join(home, scenario, "delivered.jsonl"));
    const seen = new SeenStore(join(home, scenario, "seen.jsonl"));
    const fetchImpl: typeof fetch = (url, init) => fetch(`http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}${new URL(String(url)).pathname}${new URL(String(url)).search}`, init);
    const opts: Parameters<typeof subsystemSlackDeliver>[0] = { botToken: "synthetic-bot-token", channel: "C-FIXTURE", sourceLabel: "fixture", fetchImpl, attempted, delivered, outboundSeen: seen,
      log: (message) => logs.push(message), onPosted: (_payload, ts, threadTs) => {
        assert.equal(delivered.load().has(decision.decisionId), false, "receipt precedes delivered");
        assert.equal(seen.load().has(decision.payload.qitemId), false, "receipt precedes seen");
        if (scenario === "receipt-retry" && !receiptMaySucceed) throw new Error("synthetic receipt unavailable");
        receipts.push({ ts, threadTs });
      }, ...(scenario === "pending-receipt" ? { onTransportFailed: () => { if (!failedReceiptMaySucceed) throw new Error("synthetic failure receipt unavailable"); } } : {}), ...(isThread ? { resolveThreadTs: () => "900.1" } : {}) };
    const decision = { kind: "outbound_decision", decisionId: `d-pagination-${scenario}`, op: "queue-notification", entityBindingRef: "human#slack",
      payload: { qitemId: `q-pagination-${scenario}`, summary: "Decide X", body: "native recovery", destinationSession: "human@external", sourceSession: "fixture@kernel" } } satisfies Parameters<ReturnType<typeof subsystemSlackDeliver>>[0];
    assert.equal((await subsystemSlackDeliver(opts)(decision)).ok, false);
    assert.ok(attempted.load().has(decision.decisionId));
    if (scenario === "deadline") {
      // Two real delayed responses (700ms each) would each fit 1000ms independently,
      // but not the scan's single total 1000ms budget. Probe the actual production
      // helper. The first page keeps 300ms of slack, because the server and the scan
      // share this process's event loop and a loaded runner can delay either one; a
      // first page that misses the budget ends the scan without `incomplete`.
      const scan = await fetchRecentMessageTexts(opts.botToken, opts.channel, undefined, fetchImpl, 100, 1000, reconcileToken(decision.decisionId));
      assert.ok(scan.incomplete?.includes("timeout"));
      assert.equal(scan.messages.some((message) => message.text.includes(reconcileToken(decision.decisionId))), false);
      assert.equal(queried.length, 2);
      assert.notEqual(queried[0].cursor, queried[1].cursor);
      assert.equal(postRequests, 1);
      assert.equal(delivered.load().has(decision.decisionId), false);
      deadlineProbed = true;
    }
    let retry = await subsystemSlackDeliver({ ...opts, attempted: new SeenStore(join(home, scenario, "attempted.jsonl")) })(decision);
    if (scenario === "receipt-retry" || scenario === "pending-receipt") {
      assert.equal(retry.ok, false);
      assert.equal(retry.class, "receipt-failed");
      assert.equal(postRequests, 1, "receipt failure must not repost");
      assert.equal(reads, scenario === "pending-receipt" ? 0 : 2);
      assert.equal(delivered.load().has(decision.decisionId), false);
      assert.equal(seen.load().has(decision.payload.qitemId), false);
      receiptMaySucceed = true;
      failedReceiptMaySucceed = true;
      retry = await subsystemSlackDeliver({ ...opts, attempted: new SeenStore(join(home, scenario, "attempted.jsonl")) })(decision);
    }
    if (group === "recovery") {
      assert.equal(retry.ok, true);
      assert.equal(posted.length, 1, "a landed first post is not duplicated");
      assert.equal(postRequests, isAbsent ? 2 : 1);
      assert.deepEqual(receipts, [{ ts: isAbsent ? "1000.2" : "1000.1", threadTs: isThread ? "900.1" : undefined }]);
      assert.equal(logs.some((line) => line.includes("WARNING: incomplete")), false);
      assert.equal(delivered.load().has(decision.decisionId), true);
      assert.equal(seen.load().has(decision.payload.qitemId), true);
      if (["root", "thread", "receipt-retry", "pending-receipt"].includes(scenario)) { assert.equal(reads, scenario === "receipt-retry" ? 4 : 2); assert.equal(queried[1].cursor, "older"); }
      else assert.equal(reads, scenario.startsWith("deep-absent") ? 4 : 1);
      if (isThread) assert.ok(queried.every((query) => query.method === "/api/conversations.replies"));
    } else {
      assert.equal(retry.ok, true, "an unreadable or partial scan warns and permits exactly one post");
      assert.equal(postRequests, 2);
      assert.equal(posted.length, 2, "the accepted trade-off can duplicate an out-of-bound marker");
      assert.deepEqual(receipts, [{ ts: "1000.2", threadTs: undefined }]);
      assert.equal(delivered.load().has(decision.decisionId), true);
      assert.equal(seen.load().has(decision.payload.qitemId), true);
      assert.equal(logs.filter((line) => line.includes("WARNING: incomplete")).length, 1);
      assert.ok(!logs.some((line) => line.includes("absent — safe")), "partial is not proof of absence");
      assert.ok(reads <= 10, "unbounded/repeated cursors cannot loop forever");
    }
    const postsBeforeAck = postRequests;
    if (retry.ok) assert.equal((await subsystemSlackDeliver(opts)(decision)).ok, true);
    assert.equal(postRequests, postsBeforeAck, "delivered re-ack does not repost");
    results.push({ scenario, posts: posted.length, postRequests, reads, outcome: retry.ok, attempted: true });
  } finally {
    for (const timer of timers) clearTimeout(timer);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}
console.log(JSON.stringify(results));
