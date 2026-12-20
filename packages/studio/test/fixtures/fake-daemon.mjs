// An invented OpenRig daemon for smoke runs (no real rig, no model): one rig "team" with a lead and a stopped QA seat.
// Usage: node test/fixtures/fake-daemon.mjs <port>
import http from "node:http";
const port = Number(process.argv[2] ?? 7499);
const rigs = [{ id: "rig-1", name: "team" }];
const nodes = [
  { rigId: "rig-1", nodeId: "node-lead", logicalId: "lead.orch", runtime: "claude-code", canonicalSessionName: "orch-lead@team", resumeToken: "11111111-2222-3333-4444-555555555555", resumeType: "claude", sessionStatus: "running" },
  { rigId: "rig-1", nodeId: "node-qa", logicalId: "build.qa", runtime: "codex", canonicalSessionName: "dev-qa@team", sessionStatus: "stopped" },
];
http.createServer((req, res) => {
  const p = new URL(req.url, "http://x").pathname;
  const send = (c, b) => { res.writeHead(c, { "content-type": "application/json" }); res.end(JSON.stringify(b)); };
  if (p === "/api/rigs") return send(200, rigs);
  if (p === "/api/rigs/rig-1/nodes") return send(200, nodes);
  if (p === "/api/queue/list") return send(200, [{ qitemId: "qitem-20261115000000-aaaaaaaa", summary: "Build checkout", state: "in-progress", tsUpdated: "2026-11-15T00:00:00Z" }]);
  return send(404, { error: "not in this fixture" });
}).listen(port, "127.0.0.1", () => console.log(`fake-daemon on ${port}`));
