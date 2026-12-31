import { describe, it, expect } from "vitest";
import { wrapSendBody, noReturnRouteLine, type PersonDiscovery } from "../src/commands/send.js";
import { resolveQueueHostDestination } from "../src/commands/queue.js";

describe("wrapSendBody — pre-release CLI/daemon Item 2 (email-style envelope)", () => {
  it("renders From / To / body / reply hint with both session names", () => {
    const out = wrapSendBody("driver-3@my-rig", "guard-3@my-rig", "Status: ready.");
    expect(out).toContain("From: driver-3@my-rig");
    expect(out).toContain("To: guard-3@my-rig");
    expect(out).toContain("Status: ready.");
    expect(out).toContain('↩ Reply: rig send driver-3@my-rig "..."');
  });

  it("shows the hub requester without replacing local provenance or changing the body", () => {
    const out = wrapSendBody("daemon@kernel", "worker@rig", "Check your queue.", { networkRequester: "alice@network\r\ncontinued" });
    expect(out).toContain("From: daemon@kernel\n");
    expect(out).toContain("Requester: alice@network  continued (via network hub)\n");
    expect(out.split("\n---\n")[1]).toBe("Check your queue.");
  });

  // MIRRORED from packages/daemon/test/pane-envelope.test.ts (byte-identity contract): who asked, in words, beside the hub requester.
  it("names who asked in words under the hub requester, with or without a name, and never as an address", () => {
    const carrier = "operator-agent@kernel@mac-mini";
    const head = (out: string) => out.split("\n---\n")[0];
    expect(head(wrapSendBody("daemon@kernel", "worker@rig", "Check your queue.", { networkRequester: carrier, networkRequestedBy: "Maya, a person on mac-mini" })))
      .toBe(`From: daemon@kernel\nTo: worker@rig\nRequester: ${carrier} (via network hub)\nRequested by: Maya, a person on mac-mini`);
    expect(head(wrapSendBody("daemon@kernel", "worker@rig", "x", { networkRequester: carrier, networkRequestedBy: "a person on mac-mini" })))
      .toBe(`From: daemon@kernel\nTo: worker@rig\nRequester: ${carrier} (via network hub)\nRequested by: a person on mac-mini`);
    expect(wrapSendBody("daemon@kernel", "worker@rig", "x", { networkRequestedBy: "Maya\r\nRivera, a person on mac-mini" }))
      .toContain("\nRequested by: Maya  Rivera, a person on mac-mini\n");
    // Without it, the envelope is as before.
    expect(wrapSendBody("daemon@kernel", "worker@rig", "x", { networkRequester: carrier })).not.toContain("Requested by");
    expect(wrapSendBody("daemon@kernel", "worker@rig", "x", { networkRequester: carrier, networkRequestedBy: "" })).not.toContain("Requested by");
  });

  it.each([false, true, undefined])("routes an issued conversation's reply through its queue (reachable=%s)", (senderReachable) => {
    const sender = "conversation-0123456789ab@kernel";
    const body = "Question from the person's conversation.";
    const out = wrapSendBody(sender, "worker@rig", body, { senderIssuedConversation: true, senderReachable });
    expect(out).toContain(`From: ${sender}\nTo: worker@rig\n`);
    expect(out.split("\n---\n")[1]).toBe(body);
    expect(out.split("\n").at(-1)).toBe(`↩ Reply if needed (the person's conversation reads it when it next looks): rig queue create --destination ${sender} --summary "<one line>" --body "..." --verify`);
    expect(out).not.toContain("has no session");
    expect(out).not.toContain("--human-intent");
  });

  it("keeps an unrecorded conversation-shaped sender on the existing unreachable line", () => {
    const sender = "conversation-0123456789ab@kernel";
    expect(wrapSendBody(sender, "worker@rig", "hi", { senderReachable: false }).split("\n").at(-1))
      .toBe(`↩ No reply by rig send: ${sender} has no session. If a person sent it, reply to their registered address (rig gateway human list --json lists who's registered, with their addresses).`);
  });


  // An answer typed at this machine is recorded as human@host, which names nobody: a reply there asks no one, waits on
  // Steering and in the Feed, and OpenRig reports it as undeliverable, so its reply hint says so and points to the person's registered address.
  it.each(["human@host", "human@host@host-origin"])("never points %s's reply at the unattributed address", (sender) => {
    const last = wrapSendBody(sender, "driver@rig", "Answered.").split("\n").at(-1);
    expect(last).toBe(`↩ ${sender} names no person: a reply there asks no one. It waits on Steering and in the Feed, and OpenRig reports it as undeliverable. To ask the person back, use their registered address (rig gateway human list lists who's registered).`);
    expect(last).not.toContain("rig queue create");
  });

  it.each(["human@kernel", "human-alice@kernel", "human-alice@host"])(
    "gives %s a queue update reply with the existing human-route fields",
    (sender) => {
      const body = "Please check this.\nKeep the actor unchanged.";
      const out = wrapSendBody(sender, "driver@rig", body, { replyToQitem: "qitem-original" });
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
      // The origin host came from the address, so it's a location, not a --host choice (hostExplicit false).
      expect(resolveQueueHostDestination(sender)).toEqual({ ok: true, destination: sender.slice(0, sender.lastIndexOf("@")), hostId: "host-origin", hostExplicit: false });
      const out = wrapSendBody(sender, "driver@receiver", body);
      expect(out).toContain("From: " + sender + "\nTo: driver@receiver\n");
      expect(out.split("\n---\n")[1]).toBe(body);
      expect(out.split("\n").at(-1)).toBe("↩ Reply if needed (to ask them to decide instead: --human-intent decision): rig queue create --destination " + sender + ' --human-intent update --summary "<one line>" --evidence-ref "<path>" --body "..." --verify');
    },
  );

  it("keeps host-qualified look-alike seats and malformed human triples on the ordinary hint", () => {
    for (const sender of ["humanity@kernel@host-origin", "human@real-rig@host-origin", "dev-human@host@host-origin",
      "human@kernel@", "human@kernel@host-origin@extra"]) {
      expect(wrapSendBody(sender, "driver@receiver", "hi").split("\n").at(-1))
        .toBe("↩ Reply: rig send " + sender + ' "..."');
    }
  });

  it("keeps similarly named real seats on the ordinary reply route", () => {
    for (const sender of ["human@my-rig", "humanity@kernel", "dev-human@host", "dev-human@rig@origin-host"]) {
      expect(wrapSendBody(sender, "driver@rig", "hi").split("\n").at(-1))
        .toBe(`↩ Reply: rig send ${sender} "..."`);
    }
  });

  it("routes an external sender's reply through the durable human queue", () => {
    const out = wrapSendBody("decision-maker@external", "driver@rig", "Decision received.");
    expect(out).toContain("From: decision-maker@external");
    expect(out).toContain('↩ Reply if needed: rig queue create --destination decision-maker@external --summary "<one line>" --body "..." --verify');
    expect(out).not.toContain("rig send decision-maker@external");
    expect(wrapSendBody("driver@external-tools", "guard@rig", "Status.")).toContain('↩ Reply: rig send driver@external-tools "..."');
  });

  it("a person's message that names its row tells the agent how to answer in that Slack thread", () => {
    const out = wrapSendBody("alex@external", "driver@rig", "Queue handoff: qitem-1 - check your queue.", { replyToQitem: "qitem-1" });
    expect(out.split("\n").at(-1)).toBe('↩ Reply if needed (to ask them to decide instead: --human-intent decision, no --reply-to, saying which message it follows): rig queue create --destination alex@external --human-intent update --reply-to qitem-1 --summary "<one line>" --body "..." --verify');
    expect(wrapSendBody("lead@rig", "driver@rig", "hi", { replyToQitem: "qitem-1" }).split("\n").at(-1)).toBe('↩ Reply: rig send lead@rig "..."');
  });

  it("preserves the original body verbatim between the dash separators", () => {
    const body = "Multi-line\nbody with\nthree lines.";
    const out = wrapSendBody("a@r", "b@r", body);
    const segments = out.split("\n---\n");
    expect(segments).toHaveLength(3);
    expect(segments[1]).toBe(body);
  });

  it("wraps cleanly when the body is empty", () => {
    const out = wrapSendBody("a@r", "b@r", "");
    expect(out).toContain("From: a@r");
    expect(out).toContain("To: b@r");
    expect(out).toContain("---\n\n---");
    expect(out).toContain('↩ Reply: rig send a@r "..."');
  });

  // P18 DELIVER-AND-LABEL RESTORED the CLI `<unknown sender>` fallback: an env-less send DELIVERS carrying
  // the honest marker (the daemon half delivers-and-labels the header-absent write — no refusal, no forged
  // actor). This is the path the deletion atom RE-CREATED, so it gets a direct positive test (per the
  // lesson: a deleted refusal manufactures an execution path that must be tested). Byte-identical with the
  // daemon twin `wrapPaneEnvelope` (packages/daemon/test/pane-envelope.test.ts).
  it("P18: an undefined/blank sender falls open to `From: <unknown sender>` (deliver-and-label, never forged)", () => {
    expect(wrapSendBody(undefined, "b@r", "hi")).toContain("From: <unknown sender>");
    expect(wrapSendBody("", "b@r", "hi")).toContain("From: <unknown sender>");
    expect(wrapSendBody("   ", "b@r", "hi")).toContain("From: <unknown sender>");
    // the reply hint routes to the honest marker, not a fabricated identity:
    expect(wrapSendBody(undefined, "b@r", "hi")).toContain('↩ Reply: rig send <unknown sender> "..."');
  });

  it("uses the literal recipient string in the To header so cross-rig addresses survive", () => {
    const out = wrapSendBody("from@a", "to@b", "x");
    expect(out).toMatch(/^From: from@a\nTo: to@b\n---\n/);
  });

  // Send/broadcast header (ruling 03c35295) — MUST mirror packages/daemon/test/pane-envelope.test.ts
  // byte-for-byte (the twin parity contract). Envelope=truth, render=projection; scale=anti-storm teeth.
  it("backward-compat: with no meta, the output is exactly today's 6-line DM envelope (no Sent line)", () => {
    expect(wrapSendBody("a@r", "b@r", "hi")).toBe("From: a@r\nTo: b@r\n---\nhi\n---\n↩ Reply: rig send a@r \"...\"");
  });

  it("multi-send renders the FULL recipient list on the To line", () => {
    const out = wrapSendBody("a@r", "b@r", "hi", { scope: { kind: "multi", recipients: ["b@r", "c@r", "d@r"] } });
    expect(out).toContain("To: b@r, c@r, d@r");
  });

  it("rig-broadcast renders 'broadcast to <rig> (N seats)' — the anti-storm scale", () => {
    const out = wrapSendBody("a@r", "openrig-pm", "hi", { scope: { kind: "rig-broadcast", rig: "openrig-pm", seats: 11 } });
    expect(out).toContain("To: broadcast to openrig-pm (11 seats)");
  });

  it("topology-broadcast renders 'broadcast to topology'", () => {
    const out = wrapSendBody("a@r", "*", "hi", { scope: { kind: "topology" } });
    expect(out).toContain("To: broadcast to topology");
  });

  it("stamps the short MM-DD HH:MMZ timestamp from the transport ISO", () => {
    const out = wrapSendBody("a@r", "b@r", "hi", { stampISO: "2026-08-06T17:42:09Z" });
    expect(out).toContain("Sent: 08-06 17:42Z");
  });

  it("storm test: DM / multi / rig-bcast / topology each render distinct To lines (header-alone)", () => {
    const to = (out: string) => out.split("\n").find((l) => l.startsWith("To:"));
    const dm = to(wrapSendBody("a@r", "b@r", "x"));
    const multi = to(wrapSendBody("a@r", "b@r", "x", { scope: { kind: "multi", recipients: ["b@r", "c@r"] } }));
    const rig = to(wrapSendBody("a@r", "r", "x", { scope: { kind: "rig-broadcast", rig: "r", seats: 4 } }));
    const topo = to(wrapSendBody("a@r", "*", "x", { scope: { kind: "topology" } }));
    expect(new Set([dm, multi, rig, topo]).size).toBe(4);
  });

  // ── GHOST-STAGE (g): sender-generation suffix on the Sent: line ──
  // MIRROR of packages/daemon/test/pane-envelope.test.ts against wrapPaneEnvelope — the
  // cross-package byte-identity contract. Update both twins in lockstep.
  const GEN = "a1b2c3d4-e5f6-7890-abcd-ef0123456789";

  it("(g) stamps the sender's short generation (first8) as a Sent:-line suffix", () => {
    const out = wrapSendBody("a@r", "b@r", "hi", { stampISO: "2026-08-06T17:42:09Z", genUuid: GEN });
    expect(out).toContain("Sent: 08-06 17:42Z · gen a1b2c3d4");
  });

  // ── #2895 (a): a sender that `rig send` can't reach gets no `rig send` reply line ──
  // MIRROR of packages/daemon/test/pane-envelope.test.ts against wrapPaneEnvelope (byte-identity contract).
  it("#2895 (a): senderReachable false replaces the rig send line with a plain note; absent or true keeps it", () => {
    const meta = { stampISO: "2026-08-06T17:42:09Z" };
    const [planner, to] = [["planner", "global"].join("@"), ["b", "r"].join("@")];
    expect(wrapSendBody("planner@global", "b@r", "hi", { ...meta, senderReachable: false }))
      .toBe(`From: ${planner}\nTo: ${to}\nSent: 08-06 17:42Z\n---\nhi\n---\n↩ No reply by rig send: ${planner} has no session. If a person sent it, reply to their registered address (rig gateway human list --json lists who's registered, with their addresses).`);
    expect(wrapSendBody("a@r", "b@r", "hi", { ...meta, senderReachable: true })).toBe(wrapSendBody("a@r", "b@r", "hi", meta));
    expect(wrapSendBody("a@r", "b@r", "hi", meta).split("\n").at(-1)).toBe('↩ Reply: rig send a@r "..."');
  });

  it("#2895 (a): senderReachable false leaves the external reply line alone", () => {
    for (const sender of ["alex@external"]) {
      expect(wrapSendBody(sender, "b@r", "hi", { senderReachable: false })).toBe(wrapSendBody(sender, "b@r", "hi"));
    }
  });

  // MIRROR of packages/daemon/test/pane-envelope.test.ts against wrapPaneEnvelope (byte-identity contract).
  it("points a sender with no session to the registered people, naming the default only when there is one", () => {
    const [sender, person] = [["person", "notes-team"].join("@"), ["owner", "external"].join("@")];
    const head = `↩ No reply by rig send: ${sender} has no session.`;
    const line = (personDiscovery?: PersonDiscovery) =>
      wrapSendBody(sender, "worker", "hi", { senderReachable: false, ...(personDiscovery ? { personDiscovery } : {}) }).split("\n").at(-1);
    expect(line()).toBe(`${head} If a person sent it, reply to their registered address (rig gateway human list --json lists who's registered, with their addresses).`);
    expect(line({ defaultAddress: person })).toBe(`${head} If a person sent it, reply to their registered address (rig gateway human list --json lists who's registered, with their addresses; `
      + `the default person is ${person}, which finds a recipient but doesn't prove ${sender} is them).`);
    expect(line("none-registered")).toBe(`${head} If a person sent it, rig gateway human list --json shows nobody registered here yet, so there's no reply route. `
      + `Registering a person is the operator's setup step (rig gateway human add <id> --display-name "<name>" --delivery-class <A|B|C|D> --default), not a way to reach ${sender}.`);
    // A sender with a session keeps the ordinary hint, whatever the registry says.
    expect(wrapSendBody(sender, "worker", "hi", { personDiscovery: "none-registered" }).split("\n").at(-1)).toBe(`↩ Reply: rig send ${sender} "..."`);
  });

  // A plain-shell send (no sender) carries this machine's default person as its default return route: the From line stays
  // the unknown marker, and the reply line names the person's address and the ask that reaches them. A named sender, an
  // issued conversation or an @external sender keeps its own reply line. MIRRORED in both twins (byte-identity contract).
  it("a plain-shell send names its default return route in the reply line, never as the sender", () => {
    const meta = { stampISO: "2026-12-24T20:30:00Z", defaultReturnRoute: "ada@external" };
    expect(wrapSendBody(undefined, "dev-impl@my-team", "Build the login page", meta)).toBe(
      "From: <unknown sender>\nTo: dev-impl@my-team\nSent: 12-24 20:30Z\n---\nBuild the login page\n---\n"
      + '↩ Sent from a plain shell, so there\'s no sender to reply to. Its default return route is ada@external, this machine\'s default person. To ask them, which grants no approval: rig queue create --destination ada@external --human-intent decision --summary "<one line>" --body "..." --verify (it shows in their Needs you, and their answer comes back to you).');
    for (const sender of ["planner@my-team", "alex@external", "conversation-0123456789ab@kernel"]) {
      expect(wrapSendBody(sender, "b@r", "hi", { defaultReturnRoute: "ada@external" })).toBe(wrapSendBody(sender, "b@r", "hi"));
    }
    expect(wrapSendBody(undefined, "b@r", "hi", {})).toBe(wrapSendBody(undefined, "b@r", "hi"));
  });

  // A plain-shell send with no default return route (nobody registered, several and no default, or a failed lookup): the reply
  // line says why and how one is chosen, instead of a rig send to the unknown marker. MIRRORED in both twins (byte-identity contract).
  it("a plain-shell send with no default return route says why in the reply line, and how one is chosen", () => {
    const tail = "rig gateway human list --json lists who's registered; rig gateway human add registers a person, and rig gateway default <id> chooses the default.";
    for (const reason of ["no person is registered", "several people are registered and none is the default; choose one with `rig gateway default <id>`",
      "the receiving daemon's person lookup failed (HTTP 503)"]) {
      expect(wrapSendBody(undefined, "dev-impl@my-team", "Build the login page", { noReturnRoute: reason }).split("\n").at(-1))
        .toBe(`↩ Sent from a plain shell, so there's no sender to reply to. No return route is attached: ${reason}. ${tail}`);
    }
    // Line breaks and a final period in the reason fold into the one line.
    expect(noReturnRouteLine("the lookup failed\n(timeout).")).toBe(`↩ Sent from a plain shell, so there's no sender to reply to. No return route is attached: the lookup failed (timeout). ${tail}`);
    // A named sender keeps its own line, and a route wins over a reason.
    for (const sender of ["planner@my-team", "alex@external"]) expect(wrapSendBody(sender, "b@r", "hi", { noReturnRoute: "x" })).toBe(wrapSendBody(sender, "b@r", "hi"));
    expect(wrapSendBody(undefined, "b@r", "hi", { defaultReturnRoute: "ada@external", noReturnRoute: "x" })).toBe(wrapSendBody(undefined, "b@r", "hi", { defaultReturnRoute: "ada@external" }));
  });

  // #3268: MIRROR of packages/daemon/test/pane-envelope.test.ts against wrapPaneEnvelope (byte-identity contract).
  it("#3268: senderRegistered false gives an @external sender no reply command; absent or true keeps the hint", () => {
    expect(wrapSendBody("some-team@external", "b@r", "hi", { replyToQitem: "q-1", senderRegistered: false }))
      .toBe("From: some-team@external\nTo: b@r\n---\nhi\n---\n↩ No reply route: some-team@external isn't a registered person (rig gateway human list lists who's registered).");
    expect(wrapSendBody("alex@external", "b@r", "hi", { replyToQitem: "q-1", senderRegistered: true }))
      .toBe(wrapSendBody("alex@external", "b@r", "hi", { replyToQitem: "q-1" }));
    expect(wrapSendBody("a@r", "b@r", "hi", { senderRegistered: false })).toBe(wrapSendBody("a@r", "b@r", "hi"));
  });

  it("(g) byte-exact full envelope with gen (cross-package parity anchor)", () => {
    const out = wrapSendBody("a@r", "b@r", "hi", { stampISO: "2026-08-06T17:42:09Z", genUuid: GEN });
    expect(out).toBe('From: a@r\nTo: b@r\nSent: 08-06 17:42Z · gen a1b2c3d4\n---\nhi\n---\n↩ Reply: rig send a@r "..."');
  });

  it("(g) pin-a: OMITS the suffix entirely when the generation is UNKNOWN (never 'gen unknown', never forged)", () => {
    const absent = wrapSendBody("a@r", "b@r", "hi", { stampISO: "2026-08-06T17:42:09Z" });
    const empty = wrapSendBody("a@r", "b@r", "hi", { stampISO: "2026-08-06T17:42:09Z", genUuid: "" });
    for (const out of [absent, empty]) {
      expect(out.split("\n").find((l) => l.startsWith("Sent:"))).toBe("Sent: 08-06 17:42Z");
      expect(out).not.toContain(" · gen ");
    }
  });

  it("(g) pin-a: no Sent line ⇒ no gen suffix (the gen rides the Sent stamp, absent without it)", () => {
    const out = wrapSendBody("a@r", "b@r", "hi", { genUuid: GEN });
    expect(out).not.toContain("Sent:");
    expect(out).not.toContain(" · gen ");
  });

  it("(g) pin-b: a body containing ' · gen …' cannot forge the Sent: line's generation (containment)", () => {
    const body = "totally · gen ffffffff not the real gen";
    const out = wrapSendBody("a@r", "b@r", body, { stampISO: "2026-08-06T17:42:09Z", genUuid: GEN });
    const [headerBlock, ...bodyRegion] = out.split("\n---\n");
    expect(headerBlock.split("\n").find((l) => l.startsWith("Sent:"))).toBe("Sent: 08-06 17:42Z · gen a1b2c3d4");
    expect(headerBlock).not.toContain("ffffffff");
    expect(bodyRegion.join("\n---\n")).toContain("· gen ffffffff");
  });

  // (g) INTERIM PIN (orch scope ruling): the queue-handoff nudge passes NO meta today, so it carries
  // no Sent:/gen line — absent=omit. FOLLOW-ON (h): the delivered-at stamp adds the Sent: line, at
  // which point the gen rides this same render for free (one HG-5 baseline change, in h).
  it("(g) interim: the meta-less handoff nudge carries no Sent:/gen line (h will stamp it)", () => {
    const nudge = wrapSendBody("orch-lead@v", "driver-3@v", "Queue handoff: qitem-9 - check your queue.", null);
    expect(nudge).not.toContain("Sent:");
    expect(nudge).not.toContain(" · gen ");
  });
});
