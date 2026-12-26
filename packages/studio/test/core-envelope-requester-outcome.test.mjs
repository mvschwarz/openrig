// Studio against Core pack 0.7.58: two shapes Core now writes that Studio must keep reading.
// 3c: an incoming network request's envelope has a "Requester: <hub seat> (via network hub)" line after To: (pane-envelope.ts:137-138).
// 3d: a closed outbound request's summary starts with its outcome, "Answered: ", "Failed: ", "Canceled: " or "Refused: " (network-requests.ts).
import test from "node:test";
import assert from "node:assert/strict";
import { deliveredBlocks } from "../server/host.mjs";
import { networkToTitle, displaySummary } from "../server/places/lib/items.mjs";

test("an envelope with Core's Requester line folds as a delivery, never the person's own words", () => {
  const text = "From: daemon@kernel\nTo: lead@team\nRequester: nadia-webdesk@chats@claude (via network hub)\nSent: 12-13 14:00Z\n---\nPlease draft the deck.\n---\n↩ Reply: rig send daemon@kernel \"...\"";
  const b = deliveredBlocks(text);
  assert.ok(Array.isArray(b) && b.length === 1, JSON.stringify(b));
  assert.equal(b[0].sender, "OpenRig"); assert.equal(b[0].summary, "Please draft the deck.", "the request, never the raw envelope");
  // Without it, unchanged.
  assert.equal(deliveredBlocks(text.replace("Requester: nadia-webdesk@chats@claude (via network hub)\n", ""))?.length, 1);
});

test("a closed outbound request keeps its network handling with Core's outcome prefix", () => {
  for (const pre of ["", "Answered: ", "Failed: ", "Canceled: ", "Refused: "]) {
    const t = networkToTitle(`${pre}To writer-a@desk@host-1a2b3c4d via network hub: the deck for Friday`);
    assert.deepEqual({ title: t?.title, to: t?.to }, { title: "the deck for Friday", to: "writer-a" }, pre || "(open)");
    const row = { summary: `${pre}To writer-a@desk@host-1a2b3c4d via network hub: the deck for Friday`, destinationSession: "daemon@kernel", tags: ["network-direction:outbound"] };
    assert.doesNotMatch(displaySummary(row), /via network hub|@desk@host-1a2b3c4d/, `${pre}: the network address never shows`);
  }
});
