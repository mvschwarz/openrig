// V0.3.1 slice 23 founder-walk-queue-handoff-envelope.
//
// Daemon-side parity test for wrapPaneEnvelope. The contract:
// byte-identical output with CLI's wrapSendBody for the same inputs.
// The two functions live in separate packages because cli + daemon
// don't cross-import today; this test mirrors the assertions in
// packages/cli/test/send-header.test.ts so if either implementation
// drifts, this test (or its CLI counterpart) fails.
//
// HG-2 from IMPL-PRD §5: "Envelope format byte-identical to rig send
// envelope".

import { describe, it, expect } from "vitest";
import { wrapPaneEnvelope, appendDeliveredSegment, DELIVERED_LATENCY_FLAG_MS, noReturnRouteLine, type PersonDiscovery } from "../src/lib/pane-envelope.js";

describe("wrapPaneEnvelope — slice 23 envelope renderer (daemon-side)", () => {
  it("renders From / To / body / reply hint with both session names", () => {
    const out = wrapPaneEnvelope("driver-3@my-rig", "guard-3@my-rig", "Status: ready.");
    expect(out).toContain("From: driver-3@my-rig");
    expect(out).toContain("To: guard-3@my-rig");
    expect(out).toContain("Status: ready.");
    expect(out).toContain('↩ Reply: rig send driver-3@my-rig "..."');
  });

  it("shows the hub requester without replacing local provenance or changing the body", () => {
    const out = wrapPaneEnvelope("daemon@kernel", "worker@rig", "Check your queue.", { networkRequester: "alice@network\r\ncontinued" });
    expect(out).toContain("From: daemon@kernel\n");
    expect(out).toContain("Requester: alice@network  continued (via network hub)\n");
    expect(out.split("\n---\n")[1]).toBe("Check your queue.");
  });

  // T8: who asked, in words, beside the hub requester that carried it. MIRRORED in packages/cli/test/send-header.test.ts
  // against wrapSendBody (byte-identity contract).
  it("names who asked in words under the hub requester, with or without a name, and never as an address", () => {
    const carrier = "operator-agent@kernel@mac-mini";
    const head = (out: string) => out.split("\n---\n")[0];
    expect(head(wrapPaneEnvelope("daemon@kernel", "worker@rig", "Check your queue.", { networkRequester: carrier, networkRequestedBy: "Maya, a person on mac-mini" })))
      .toBe(`From: daemon@kernel\nTo: worker@rig\nRequester: ${carrier} (via network hub)\nRequested by: Maya, a person on mac-mini`);
    expect(head(wrapPaneEnvelope("daemon@kernel", "worker@rig", "x", { networkRequester: carrier, networkRequestedBy: "a person on mac-mini" })))
      .toBe(`From: daemon@kernel\nTo: worker@rig\nRequester: ${carrier} (via network hub)\nRequested by: a person on mac-mini`);
    expect(wrapPaneEnvelope("daemon@kernel", "worker@rig", "x", { networkRequestedBy: "Maya\r\nRivera, a person on mac-mini" }))
      .toContain("\nRequested by: Maya  Rivera, a person on mac-mini\n");
    // Without it, the envelope is as before.
    expect(wrapPaneEnvelope("daemon@kernel", "worker@rig", "x", { networkRequester: carrier })).not.toContain("Requested by");
    expect(wrapPaneEnvelope("daemon@kernel", "worker@rig", "x", { networkRequester: carrier, networkRequestedBy: "" })).not.toContain("Requested by");
  });

  it.each([false, true, undefined])("routes an issued conversation's reply through its queue (reachable=%s)", (senderReachable) => {
    const sender = "conversation-0123456789ab@kernel";
    const body = "Question from the person's conversation.";
    const out = wrapPaneEnvelope(sender, "worker@rig", body, { senderIssuedConversation: true, senderReachable });
    expect(out).toContain(`From: ${sender}\nTo: worker@rig\n`);
    expect(out.split("\n---\n")[1]).toBe(body);
    expect(out.split("\n").at(-1)).toBe(`↩ Reply if needed (the person's conversation reads it when it next looks): rig queue create --destination ${sender} --summary "<one line>" --body "..." --verify`);
    expect(out).not.toContain("has no session");
    expect(out).not.toContain("--human-intent");
  });

  it("keeps an unrecorded conversation-shaped sender on the existing unreachable line", () => {
    const sender = "conversation-0123456789ab@kernel";
    expect(wrapPaneEnvelope(sender, "worker@rig", "hi", { senderReachable: false }).split("\n").at(-1))
      .toBe(`↩ No reply by rig send: ${sender} has no session. If a person sent it, reply to their registered address (rig gateway human list --json lists who's registered, with their addresses).`);
  });


  // An answer typed at this machine is recorded as human@host, which names nobody: a reply there asks no one, waits on
  // Steering and in the Feed, and OpenRig reports it as undeliverable, so its reply hint says so and points to the person's registered address.
  it.each(["human@host", "human@host@host-origin"])("never points %s's reply at the unattributed address", (sender) => {
    const last = wrapPaneEnvelope(sender, "driver@rig", "Answered.").split("\n").at(-1);
    expect(last).toBe(`↩ ${sender} names no person: a reply there asks no one. It waits on Steering and in the Feed, and OpenRig reports it as undeliverable. To ask the person back, use their registered address (rig gateway human list lists who's registered).`);
    expect(last).not.toContain("rig queue create");
  });

  it.each(["human@kernel", "human-alice@kernel", "human-alice@host"])(
    "gives %s a queue update reply with the existing human-route fields",
    (sender) => {
      const body = "Please check this.\nKeep the actor unchanged.";
      const out = wrapPaneEnvelope(sender, "driver@rig", body, { replyToQitem: "qitem-original" });
      expect(out).toContain(`From: ${sender}\nTo: driver@rig\n`);
      expect(out.split("\n---\n")[1]).toBe(body);
      expect(out.split("\n").at(-1)).toBe(`↩ Reply if needed (to ask them to decide instead: --human-intent decision): rig queue create --destination ${sender} --human-intent update --summary "<one line>" --evidence-ref "<path>" --body "..." --verify`);
      expect(out).not.toContain(`rig send ${sender}`);
      expect(out).not.toContain("--reply-to"); // Slack-thread guidance belongs to registered external addresses.
    },
  );

  it.each(["human@kernel@host-origin", "human-reviewer@host@host-origin", "alex@external@host-origin"])(
    "a forwarded person %s gets a queue hint retaining the origin host",
    (sender) => {
      const body = "Original body\nkept verbatim.";
      const out = wrapPaneEnvelope(sender, "driver@receiver", body);
      expect(out).toContain("From: " + sender + "\nTo: driver@receiver\n");
      expect(out.split("\n---\n")[1]).toBe(body);
      expect(out.split("\n").at(-1)).toBe("↩ Reply if needed (to ask them to decide instead: --human-intent decision): rig queue create --destination " + sender + ' --human-intent update --summary "<one line>" --evidence-ref "<path>" --body "..." --verify');
    },
  );

  it("keeps host-qualified look-alike seats and malformed human triples on the ordinary hint", () => {
    for (const sender of ["humanity@kernel@host-origin", "human@real-rig@host-origin", "dev-human@host@host-origin",
      "human@kernel@", "human@kernel@host-origin@extra"]) {
      expect(wrapPaneEnvelope(sender, "driver@receiver", "hi").split("\n").at(-1))
        .toBe("↩ Reply: rig send " + sender + ' "..."');
    }
  });

  it("keeps similarly named real seats on the ordinary reply route", () => {
    for (const sender of ["human@my-rig", "humanity@kernel", "dev-human@host", "dev-human@rig@origin-host"]) {
      expect(wrapPaneEnvelope(sender, "driver@rig", "hi").split("\n").at(-1))
        .toBe(`↩ Reply: rig send ${sender} "..."`);
    }
  });

  it("routes an external sender's reply through the durable human queue", () => {
    const out = wrapPaneEnvelope("decision-maker@external", "driver@rig", "Decision received.");
    expect(out).toContain("From: decision-maker@external");
    expect(out).toContain('↩ Reply if needed: rig queue create --destination decision-maker@external --summary "<one line>" --body "..." --verify');
    expect(out).not.toContain("rig send decision-maker@external");
    expect(wrapPaneEnvelope("driver@external-tools", "guard@rig", "Status.")).toContain('↩ Reply: rig send driver@external-tools "..."');
  });

  // Daemon-only: OpenRig's own senders never send through the CLI twin. A seat's name is `{pod}-{member}@{rig}`, so it can't be
  // `daemon@kernel` or a `system:` actor.
  it("a person's message that names its row tells the agent how to answer in that Slack thread", () => {
    const out = wrapPaneEnvelope("alex@external", "driver@rig", "Queue handoff: qitem-1 - check your queue.", { replyToQitem: "qitem-1" });
    expect(out.split("\n").at(-1)).toBe('↩ Reply if needed (to ask them to decide instead: --human-intent decision, no --reply-to, saying which message it follows): rig queue create --destination alex@external --human-intent update --reply-to qitem-1 --summary "<one line>" --body "..." --verify');
    expect(wrapPaneEnvelope("lead@rig", "driver@rig", "hi", { replyToQitem: "qitem-1" }).split("\n").at(-1)).toBe('↩ Reply: rig send lead@rig "..."');
  });

  it("offers no reply when OpenRig itself sent it (daemon@kernel, a system: actor); a seat on a rig named system still gets one", () => {
    for (const sender of ["daemon@kernel", "system:health"]) {
      const out = wrapPaneEnvelope(sender, "driver@rig", "Queue handoff: qitem-X - check your queue.");
      expect(out).toContain(`From: ${sender}`);
      expect(out.split("\n").at(-1)).toBe("↩ Sent by OpenRig itself, not by a seat. Act on the row it names.");
      expect(out).not.toContain("rig send");
    }
    expect(wrapPaneEnvelope("ops-lead@system", "driver@rig", "Status.")).toContain('↩ Reply: rig send ops-lead@system "..."');
  });

  it("preserves the original body verbatim between the dash separators", () => {
    const body = "Multi-line\nbody with\nthree lines.";
    const out = wrapPaneEnvelope("a@r", "b@r", body);
    const segments = out.split("\n---\n");
    expect(segments).toHaveLength(3);
    expect(segments[1]).toBe(body);
  });

  it("wraps cleanly when the body is empty", () => {
    const out = wrapPaneEnvelope("a@r", "b@r", "");
    expect(out).toContain("From: a@r");
    expect(out).toContain("To: b@r");
    expect(out).toContain("---\n\n---");
    expect(out).toContain('↩ Reply: rig send a@r "..."');
  });

  it("falls back to a marker when the sender is undefined or empty", () => {
    const undef = wrapPaneEnvelope(undefined, "b@r", "hi");
    expect(undef).toContain("From: <unknown sender>");
    expect(undef).toContain('↩ Reply: rig send <unknown sender> "..."');
    const blank = wrapPaneEnvelope("   ", "b@r", "hi");
    expect(blank).toContain("From: <unknown sender>");
  });

  it("uses the literal recipient string in the To header so cross-rig addresses survive", () => {
    const out = wrapPaneEnvelope("from@a", "to@b", "x");
    expect(out).toMatch(/^From: from@a\nTo: to@b\n---\n/);
  });

  // A4 PIN 2 — the preserve branch, now REACHABLE. A4 makes the CLI stamp a 3-part origin triple on
  // X-OpenRig-Session; the remote daemon derives that 3-part actor and renders it HERE. This asserts the
  // daemon renders an already-3-part sender VERBATIM — never re-stamped with THIS (destination) host's
  // selfHostId, which would forge the origin as the destination (the receipt's exact bug). Previously
  // this branch never fired (nothing 3-part arrived); A4 relies on it, so it is covered explicitly.
  it("A4 pin 2 — an arriving 3-part origin sender is rendered VERBATIM, never re-stamped with this host", () => {
    // Root invariant 2026-08-27: the wrapper no longer takes (or appends) a self-host id at
    // all — verbatim rendering of an arriving origin triple is now guaranteed by deletion.
    const out = wrapPaneEnvelope("dev50@v-rig@origin-host", "guard@my-rig", "hi");
    expect(out).toContain("From: dev50@v-rig@origin-host"); // the ORIGIN host, preserved
    expect(out).not.toContain("@destination-host"); // NOT re-stamped with the destination's id (no forgery)
    expect(out).toContain('↩ Reply: rig send dev50@v-rig@origin-host "..."'); // reply hint round-trips the origin
  });

  // V0.3.1 slice 23 — the queue-handoff nudge body MUST remain a
  // grep-able substring (banked compat note in IMPL-PRD §2 BC). This
  // test asserts the canonical bare-line is preserved inside the
  // envelope so parsers that match on it via substring still work.
  it("wraps the canonical 'Queue handoff: qitem-X - check your queue.' bare-body without altering it", () => {
    const bare = "Queue handoff: qitem-20260511200000-abc123 - check your queue.";
    const out = wrapPaneEnvelope("orch-lead@v", "driver-3@v", bare);
    expect(out).toContain(bare);
    // The bare line must appear EXACTLY once, anchored inside the
    // envelope (between the `---` separators), so substring grep on
    // the recipient pane still finds it.
    const matches = out.split(bare).length - 1;
    expect(matches).toBe(1);
  });

  // ── Send/broadcast header (ruling 03c35295) — recipient-visibility projection + timestamp ──
  // Envelope = truth; render = projection. The To-line + scale is the anti-storm teeth (a recipient
  // tells DM vs multi vs rig-broadcast vs topology from the header alone). Stamp is stamped ONCE at
  // transport send-time (an INPUT — render reads it, never re-derives).

  it("backward-compat: with no meta, the output is exactly today's 6-line DM envelope (no Sent line)", () => {
    const out = wrapPaneEnvelope("a@r", "b@r", "hi");
    expect(out).toBe("From: a@r\nTo: b@r\n---\nhi\n---\n↩ Reply: rig send a@r \"...\"");
  });

  it("multi-send renders the FULL recipient list on the To line (WHO got it)", () => {
    const out = wrapPaneEnvelope("a@r", "b@r", "hi", { scope: { kind: "multi", recipients: ["b@r", "c@r", "d@r"] } });
    expect(out).toContain("To: b@r, c@r, d@r");
  });

  it("rig-broadcast renders 'broadcast to <rig> (N seats)' — the anti-storm scale", () => {
    const out = wrapPaneEnvelope("a@r", "openrig-pm", "hi", { scope: { kind: "rig-broadcast", rig: "openrig-pm", seats: 11 } });
    expect(out).toContain("To: broadcast to openrig-pm (11 seats)");
  });

  it("topology-broadcast renders 'broadcast to topology'", () => {
    const out = wrapPaneEnvelope("a@r", "*", "hi", { scope: { kind: "topology" } });
    expect(out).toContain("To: broadcast to topology");
  });

  it("stamps the short MM-DD HH:MMZ timestamp from the transport ISO (read, never re-derived)", () => {
    const out = wrapPaneEnvelope("a@r", "b@r", "hi", { stampISO: "2026-08-06T17:42:09Z" });
    expect(out).toContain("Sent: 08-06 17:42Z");
  });

  it("header-alone distinguishability (storm test): DM / multi / rig-bcast / topology each render distinct To lines", () => {
    const to = (out: string) => out.split("\n").find((l) => l.startsWith("To:"));
    const dm = to(wrapPaneEnvelope("a@r", "b@r", "x"));
    const multi = to(wrapPaneEnvelope("a@r", "b@r", "x", { scope: { kind: "multi", recipients: ["b@r", "c@r"] } }));
    const rig = to(wrapPaneEnvelope("a@r", "r", "x", { scope: { kind: "rig-broadcast", rig: "r", seats: 4 } }));
    const topo = to(wrapPaneEnvelope("a@r", "*", "x", { scope: { kind: "topology" } }));
    expect(new Set([dm, multi, rig, topo]).size).toBe(4); // all four visually distinct, zero context
  });

  // ── GHOST-STAGE (g): sender-generation suffix on the Sent: line ──
  // These assertions are MIRRORED byte-for-byte in packages/cli/test/send-header.test.ts against
  // wrapSendBody — the cross-package byte-identity contract. Update both twins in lockstep.
  const GEN = "a1b2c3d4-e5f6-7890-abcd-ef0123456789";

  it("(g) stamps the sender's short generation (first8) as a Sent:-line suffix", () => {
    const out = wrapPaneEnvelope("a@r", "b@r", "hi", { stampISO: "2026-08-06T17:42:09Z", genUuid: GEN });
    expect(out).toContain("Sent: 08-06 17:42Z · gen a1b2c3d4");
  });

  // ── #2895 (a): a sender that `rig send` can't reach gets no `rig send` reply line ──
  // These assertions are MIRRORED in packages/cli/test/send-header.test.ts against wrapSendBody (byte-identity contract).
  it("#2895 (a): senderReachable false replaces the rig send line with a plain note; absent or true keeps it", () => {
    const meta = { stampISO: "2026-08-06T17:42:09Z" };
    const [planner, to] = [["planner", "global"].join("@"), ["b", "r"].join("@")];
    expect(wrapPaneEnvelope("planner@global", "b@r", "hi", { ...meta, senderReachable: false }))
      .toBe(`From: ${planner}\nTo: ${to}\nSent: 08-06 17:42Z\n---\nhi\n---\n↩ No reply by rig send: ${planner} has no session. If a person sent it, reply to their registered address (rig gateway human list --json lists who's registered, with their addresses).`);
    expect(wrapPaneEnvelope("a@r", "b@r", "hi", { ...meta, senderReachable: true })).toBe(wrapPaneEnvelope("a@r", "b@r", "hi", meta));
    expect(wrapPaneEnvelope("a@r", "b@r", "hi", meta).split("\n").at(-1)).toBe('↩ Reply: rig send a@r "..."');
  });

  it("#2895 (a): senderReachable false leaves the external and OpenRig reply lines alone", () => {
    for (const sender of ["alex@external", "daemon@kernel", "system:health"]) {
      expect(wrapPaneEnvelope(sender, "b@r", "hi", { senderReachable: false })).toBe(wrapPaneEnvelope(sender, "b@r", "hi"));
    }
  });

  // A person-looking sender with no session: the line points to the registered people first,
  // names the default only when there is one, as a way to find a recipient and not as proof the sender is them, and never
  // suggests making up a person. MIRRORED in packages/cli/test/send-header.test.ts against wrapSendBody.
  it("points a sender with no session to the registered people, naming the default only when there is one", () => {
    const [sender, person] = [["person", "notes-team"].join("@"), ["owner", "external"].join("@")];
    const head = `↩ No reply by rig send: ${sender} has no session.`;
    const line = (personDiscovery?: PersonDiscovery) =>
      wrapPaneEnvelope(sender, "worker", "hi", { senderReachable: false, ...(personDiscovery ? { personDiscovery } : {}) }).split("\n").at(-1);
    expect(line()).toBe(`${head} If a person sent it, reply to their registered address (rig gateway human list --json lists who's registered, with their addresses).`);
    expect(line({ defaultAddress: person })).toBe(`${head} If a person sent it, reply to their registered address (rig gateway human list --json lists who's registered, with their addresses; `
      + `the default person is ${person}, which finds a recipient but doesn't prove ${sender} is them).`);
    expect(line("none-registered")).toBe(`${head} If a person sent it, rig gateway human list --json shows nobody registered here yet, so there's no reply route. `
      + `Registering a person is the operator's setup step (rig gateway human add <id> --display-name "<name>" --delivery-class <A|B|C|D> --default), not a way to reach ${sender}.`);
    // A sender with a session keeps the ordinary hint, whatever the registry says.
    expect(wrapPaneEnvelope(sender, "worker", "hi", { personDiscovery: "none-registered" }).split("\n").at(-1)).toBe(`↩ Reply: rig send ${sender} "..."`);
  });

  // #3268: MIRRORED in packages/cli/test/send-header.test.ts against wrapSendBody (byte-identity contract).
  // A plain-shell send (no sender) carries this machine's default person as its default return route: the From line stays
  // the unknown marker, and the reply line names the person's address and the ask that reaches them. A named sender, an
  // issued conversation or an @external sender keeps its own reply line. MIRRORED in both twins (byte-identity contract).
  it("a plain-shell send names its default return route in the reply line, never as the sender", () => {
    const meta = { stampISO: "2026-12-24T20:30:00Z", defaultReturnRoute: "ada@external" };
    expect(wrapPaneEnvelope(undefined, "dev-impl@my-team", "Build the login page", meta)).toBe(
      "From: <unknown sender>\nTo: dev-impl@my-team\nSent: 12-24 20:30Z\n---\nBuild the login page\n---\n"
      + '↩ Sent from a plain shell, so there\'s no sender to reply to. Its default return route is ada@external, this machine\'s default person. To ask them, which grants no approval: rig queue create --destination ada@external --human-intent decision --summary "<one line>" --body "..." --verify (it shows in their Needs you, and their answer comes back to you).');
    for (const sender of ["planner@my-team", "alex@external", "conversation-0123456789ab@kernel"]) {
      expect(wrapPaneEnvelope(sender, "b@r", "hi", { defaultReturnRoute: "ada@external" })).toBe(wrapPaneEnvelope(sender, "b@r", "hi"));
    }
    expect(wrapPaneEnvelope(undefined, "b@r", "hi", {})).toBe(wrapPaneEnvelope(undefined, "b@r", "hi"));
  });

  // A plain-shell send with no default return route (nobody registered, several and no default, or a failed lookup): the reply
  // line says why and how one is chosen, instead of a rig send to the unknown marker. MIRRORED in both twins (byte-identity contract).
  it("a plain-shell send with no default return route says why in the reply line, and how one is chosen", () => {
    const tail = "rig gateway human list --json lists who's registered; rig gateway human add registers a person, and rig gateway default <id> chooses the default.";
    for (const reason of ["no person is registered", "several people are registered and none is the default; choose one with `rig gateway default <id>`",
      "the receiving daemon's person lookup failed (HTTP 503)"]) {
      expect(wrapPaneEnvelope(undefined, "dev-impl@my-team", "Build the login page", { noReturnRoute: reason }).split("\n").at(-1))
        .toBe(`↩ Sent from a plain shell, so there's no sender to reply to. No return route is attached: ${reason}. ${tail}`);
    }
    // Line breaks and a final period in the reason fold into the one line.
    expect(noReturnRouteLine("the lookup failed\n(timeout).")).toBe(`↩ Sent from a plain shell, so there's no sender to reply to. No return route is attached: the lookup failed (timeout). ${tail}`);
    // A named sender keeps its own line, and a route wins over a reason.
    for (const sender of ["planner@my-team", "alex@external"]) expect(wrapPaneEnvelope(sender, "b@r", "hi", { noReturnRoute: "x" })).toBe(wrapPaneEnvelope(sender, "b@r", "hi"));
    expect(wrapPaneEnvelope(undefined, "b@r", "hi", { defaultReturnRoute: "ada@external", noReturnRoute: "x" })).toBe(wrapPaneEnvelope(undefined, "b@r", "hi", { defaultReturnRoute: "ada@external" }));
  });

  it("#3268: senderRegistered false gives an @external sender no reply command; absent or true keeps the hint", () => {
    expect(wrapPaneEnvelope("some-team@external", "b@r", "hi", { replyToQitem: "q-1", senderRegistered: false }))
      .toBe("From: some-team@external\nTo: b@r\n---\nhi\n---\n↩ No reply route: some-team@external isn't a registered person (rig gateway human list lists who's registered).");
    expect(wrapPaneEnvelope("alex@external", "b@r", "hi", { replyToQitem: "q-1", senderRegistered: true }))
      .toBe(wrapPaneEnvelope("alex@external", "b@r", "hi", { replyToQitem: "q-1" }));
    expect(wrapPaneEnvelope("a@r", "b@r", "hi", { senderRegistered: false })).toBe(wrapPaneEnvelope("a@r", "b@r", "hi"));
  });

  it("(g) byte-exact full envelope with gen (cross-package parity anchor)", () => {
    const out = wrapPaneEnvelope("a@r", "b@r", "hi", { stampISO: "2026-08-06T17:42:09Z", genUuid: GEN });
    expect(out).toBe('From: a@r\nTo: b@r\nSent: 08-06 17:42Z · gen a1b2c3d4\n---\nhi\n---\n↩ Reply: rig send a@r "..."');
  });

  it("(g) pin-a: OMITS the suffix entirely when the generation is UNKNOWN (never 'gen unknown', never forged)", () => {
    const absent = wrapPaneEnvelope("a@r", "b@r", "hi", { stampISO: "2026-08-06T17:42:09Z" });
    const empty = wrapPaneEnvelope("a@r", "b@r", "hi", { stampISO: "2026-08-06T17:42:09Z", genUuid: "" });
    for (const out of [absent, empty]) {
      expect(out.split("\n").find((l) => l.startsWith("Sent:"))).toBe("Sent: 08-06 17:42Z");
      expect(out).not.toContain(" · gen ");
    }
  });

  it("(g) pin-a: no Sent line ⇒ no gen suffix (the gen rides the Sent stamp, absent without it)", () => {
    const out = wrapPaneEnvelope("a@r", "b@r", "hi", { genUuid: GEN });
    expect(out).not.toContain("Sent:");
    expect(out).not.toContain(" · gen ");
  });

  it("(g) pin-b: a body containing ' · gen …' cannot forge the Sent: line's generation (containment)", () => {
    const body = "totally · gen ffffffff not the real gen";
    const out = wrapPaneEnvelope("a@r", "b@r", body, { stampISO: "2026-08-06T17:42:09Z", genUuid: GEN });
    // The Sent: line lives in the header block (before the first "\n---\n"); the body is after it.
    const [headerBlock, ...bodyRegion] = out.split("\n---\n");
    expect(headerBlock.split("\n").find((l) => l.startsWith("Sent:"))).toBe("Sent: 08-06 17:42Z · gen a1b2c3d4");
    expect(headerBlock).not.toContain("ffffffff"); // the forged token never reaches the header
    expect(bodyRegion.join("\n---\n")).toContain("· gen ffffffff"); // it stays verbatim in the body
  });

  // (g) INTERIM PIN (orch scope ruling): g renders the gen ONLY where a Sent: line already exists
  // (the rig-send seam). The queue-handoff nudge (queue-repository:537) passes NO meta today, so it
  // carries no Sent:/gen line — absent=omit, honestly. FOLLOW-ON (h): the delivered-at stamp adds a
  // Sent: line to the nudge, at which point the gen rides this same render for free (one HG-5
  // baseline change, in h, not two). This pin documents the interim gap and its closer.
  it("(g) interim: the meta-less handoff nudge carries no Sent:/gen line (h will stamp it)", () => {
    const nudge = wrapPaneEnvelope("orch-lead@v", "driver-3@v", "Queue handoff: qitem-9 - check your queue.", null);
    expect(nudge).not.toContain("Sent:");
    expect(nudge).not.toContain(" · gen ");
  });

  // ── GHOST-STAGE (h): delivered-at latency segment on the Sent: line ──
  // Daemon-write-moment only (the CLI never delivers), so there is NO cross-package twin — but the
  // ' · delivered ' containment discipline mirrors g's ' · gen '. THRESHOLD is a RULED value → the
  // boundary twins (just-inside shows nothing / just-outside shows the flag) + a value pin are required.
  const ENV = (extra?: { genUuid?: string }) =>
    wrapPaneEnvelope("a@r", "b@r", "hi", { stampISO: "2026-08-06T17:42:09Z", ...extra });

  it("(h) value pin: the delayed-delivery threshold is 10 seconds", () => {
    expect(DELIVERED_LATENCY_FLAG_MS).toBe(10_000);
  });

  it("(h) boundary twin — just INSIDE (9.x s) renders no delivered segment", () => {
    expect(appendDeliveredSegment(ENV(), 9_999)).toBe(ENV()); // unchanged
    expect(appendDeliveredSegment(ENV(), 9_999)).not.toContain(" · delivered ");
  });

  it("(h) boundary twin — just OUTSIDE (10.x s) flags the delivery, whole seconds", () => {
    expect(appendDeliveredSegment(ENV(), 10_000)).toContain("Sent: 08-06 17:42Z · delivered +10s");
    expect(appendDeliveredSegment(ENV(), 10_999)).toContain(" · delivered +10s"); // floors, not rounds
    expect(appendDeliveredSegment(ENV(), 12_000)).toContain(" · delivered +12s");
  });

  it("(h) composes with the g gen suffix on the same Sent: line", () => {
    const out = appendDeliveredSegment(ENV({ genUuid: "a1b2c3d4-e5f6-7890-abcd-ef0123456789" }), 42_000);
    expect(out).toContain("Sent: 08-06 17:42Z · gen a1b2c3d4 · delivered +42s");
  });

  it("(h) no-op when there is no Sent: line (unenveloped / meta-less send)", () => {
    const bare = wrapPaneEnvelope("a@r", "b@r", "hi", null); // no meta ⇒ no Sent: line
    expect(appendDeliveredSegment(bare, 60_000)).toBe(bare);
  });

  it("(h) containment: a body carrying ' · delivered …' cannot forge the Sent: line's segment", () => {
    const out0 = wrapPaneEnvelope("a@r", "b@r", "sneaky · delivered +999s tail", { stampISO: "2026-08-06T17:42:09Z" });
    const out = appendDeliveredSegment(out0, 15_000);
    const [headerBlock, ...bodyRegion] = out.split("\n---\n");
    expect(headerBlock.split("\n").find((l) => l.startsWith("Sent:"))).toBe("Sent: 08-06 17:42Z · delivered +15s");
    expect(headerBlock).not.toContain("999s"); // the forged token never reaches the header
    expect(bodyRegion.join("\n---\n")).toContain("· delivered +999s"); // stays verbatim in the body
  });

  it("(h) a malformed / unparseable delta is a no-op (never a NaN segment)", () => {
    expect(appendDeliveredSegment(ENV(), Number.NaN)).toBe(ENV());
  });
});
