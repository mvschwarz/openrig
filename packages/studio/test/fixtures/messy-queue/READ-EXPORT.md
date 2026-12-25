# Private read-export fixture

This test adapter serves audited captured GET responses to an isolated Studio candidate. It does not contact a daemon or forward any
write. A new query is an omission, even when it looks equivalent to a captured one. It never derives a response by filtering another
list. Action tests use separate invented fixtures.

The private manifest uses this envelope:

```json
{
  "schema": "studio.read-capture/v1",
  "captureId": "the-private-capture-id",
  "startedAt": "capture clock",
  "finishedAt": "capture clock",
  "host": "capture host",
  "daemonRevision": "actual revision read at capture",
  "captures": [{
    "method": "GET",
    "requestTarget": "/api/queue/list?sort=updated&compact=1&limit=2000&activeOnly=1",
    "issuedAt": "request clock",
    "receivedAt": "response clock",
    "status": 200,
    "contentType": "application/json",
    "bodyFile": "bodies/0001.raw",
    "sha256": "64 lowercase hex characters",
    "bytes": 2
  }],
  "omissions": []
}
```

Each bodyFile is relative to the manifest directory. Keep its raw bytes, including errors, malformed JSON, unknown values and repeated
tags. One response per exact requestTarget; preserve parameter order and percent encoding. The adapter verifies hashes and lengths,
then returns the captured status, content type and body. It recreates transport length and uses no-store; transport headers/timing are
not replayed. Duplicate targets and corrupt bodies are refused. Missing targets answer 501/query_not_captured, never Core's 404.

The capture is frozen after a live capture window. It is not a transaction-consistent backup. Replay timings measure Studio and this
local fixture, not live Core latency. Read errors with no response belong in omissions. A captured HTTP error is still a captured
response and is replayed as such.

The finite inventory helper makes no requests. Its private plan.json names an existing selected person's entityId:

```json
{"person":"the-selected-entity-id"}
```

On the machine that holds the capture, use these commands to write the initial inventory and then expand it from captured root
responses. A separate capture tool performs the reads; this helper never does.

```sh
node test/fixtures/messy-queue/read-export-inventory.mjs /private/plan.json /private/inventory.json
node test/fixtures/messy-queue/read-export-inventory.mjs /private/plan.json /private/inventory.json /private/manifest.json
```

The bounds are 200 rig node reads, two observed tags per hierarchy dimension, four observed assignees, 24 selected Work items and their
histories, 40 attention items absent from the person's list, and 24 blockedOn rows (one hop). Re-run after full rows arrive to include
their one-hop blockers. Do not expand into an all-history crawl. Unselected UI filters/items remain omissions; record them as limits.

Start the fixture on a test machine:

```sh
node test/fixtures/messy-queue/read-export.mjs /private/manifest.json 7497
```

It binds only 127.0.0.1. Point the Studio test host's daemon origin at it. Its stats contain counts only; onOmission, when used by a run
harness, goes to the private request log. Console output contains no body or item id.

Raw bodies, the manifest with private targets, screenshots, detailed request logs, and Studio's derived local metadata stay in the
test machine's private temporary folders, and every payload copy is deleted once the check is done. Only aggregate counts, findings,
timings, hashes and the verdict are kept.

Run the invented-fixture tests on a test machine:

```sh
node --test test/read-export.test.mjs test/read-export-inventory.test.mjs
```
