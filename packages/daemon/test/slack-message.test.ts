import { describe, it, expect } from "vitest";
import { buildOutboundMessage, buildBodyBlocks, buildImageBlocks, containsSecret, redactSecrets, SLACK_SECTION_CAP, SLACK_TEXT_CAP, type QitemLike } from "../src/domain/gateway/slack/message.js";

describe("person-facing question labels", () => {
  it.each(["Ship", "Ship (recommended)", "Ship (Recommended)"])("marks %s as recommended once in the accessible text and option history", (label) => {
    const modes: Partial<QitemLike>[] = [{}, { sharedChannel: true }, { ownerNotificationKind: "human-decision-resolved" }];
    for (const mode of modes) {
      const message = buildOutboundMessage({ qitemId: "q-label", summary: "Choose", body: "Pick one.", ...mode,
        humanQuestions: [{ id: "ship", question: "Ship now?", options: [
          { id: "yes", label, recommended: true }, { id: "hold", label: "Hold" },
        ] }],
      }, { sourceLabel: "test" });
      expect(message.text.match(/\(recommended\)/gi)).toHaveLength(1);
      const sections = message.blocks.filter((b) => (b as { type?: string }).type === "section");
      expect(JSON.stringify(sections).match(/\(recommended\)/gi)?.length ?? 0).toBe(mode.sharedChannel || mode.ownerNotificationKind ? 1 : 0);
      expect(message.text.split("\n")).toContain("• Hold");
    }
  });
});

describe("a question or option marked irreversible", () => {
  it("says 'can't be undone' beside it in the accessible text and the option history, once", () => {
    for (const mode of [{}, { sharedChannel: true }] as Partial<QitemLike>[]) {
      const message = buildOutboundMessage({ qitemId: "q-irr", summary: "Choose", body: "Pick one.", ...mode,
        humanQuestions: [{ id: "lease", question: "Sign the lease?", irreversible: true, options: [
          { id: "sign", label: "Sign it", irreversible: true }, { id: "wait", label: "Not yet" },
        ] }],
      }, { sourceLabel: "test" });
      expect(message.text).toContain("*Sign the lease?* (can't be undone)");
      // In a DM the buttons are live: the marked choice is said in the question's section, where the person clicks.
      const sections = JSON.stringify(message.blocks.filter((b) => (b as { type?: string }).type === "section"));
      if (!mode.sharedChannel) expect(sections).toContain(`\\"Sign it\\" can't be undone.`);
      expect(message.text.split("\n")).toContain("• Sign it (can't be undone)");
      expect(message.text.split("\n")).toContain("• Not yet");
    }
  });
});

describe("Slice-11 outbound message — content hygiene (item 7)", () => {
  const opts = { sourceLabel: "vm-openrig-build" };

  it("shows the brief and sender; internal queue identifiers stay behind the message", () => {
    const m = buildOutboundMessage(
      { qitemId: "qitem-abc", summary: "Founder needs a decision", body: "context", destinationSession: "human-founder@kernel" },
      opts,
    );
    expect(m.text).toContain("Founder needs a decision");
    expect(m.text).not.toContain("qitem-abc");
    expect(m.text).not.toContain("human-founder@kernel");
    expect(m.text).toContain("vm-openrig-build");
  });

  it("NEVER forwards a Slack/bearer secret that leaks through a qitem body (redacted)", () => {
    const leaky =
      "here is the token xoxb-EXAMPLE-000000000000-doNotUseFake and hook https://hooks.slack.com/services/T00/B00/xyz and Authorization Bearer EXAMPLEfakebearer000";
    const m = buildOutboundMessage({ qitemId: "q1", summary: "x", body: leaky, destinationSession: "human@kernel" }, opts);
    expect(containsSecret(m.text)).toBe(false);
    expect(m.text).toContain("[redacted-secret]");
    // also in a summary
    const m2 = buildOutboundMessage({ qitemId: "q2", summary: "tok xapp-EXAMPLE-FAKE-token", body: "", destinationSession: "human@kernel" }, opts);
    expect(containsSecret(m2.text)).toBe(false);
    for (const b of m2.blocks) expect(containsSecret(JSON.stringify(b))).toBe(false);
  });

  it("refuses an oversized body with an actionable author correction", () => {
    expect(() => buildOutboundMessage({ qitemId: "q", body: "x".repeat(9000) }, opts)).toThrow(/Shorten the human brief/);
  });

  it("keeps a complete body beyond the former 800-unit excerpt", () => {
    const body = "y".repeat(1000) + " Approve or hold?";
    const m = buildOutboundMessage({ qitemId: "q", summary: "s", body }, opts);
    expect(m.text).toContain(body);
    expect(m.text.length).toBeLessThanOrEqual(SLACK_TEXT_CAP);
    expect(JSON.stringify(m.blocks)).toContain(body);
  });

  it("refuses extra blocks without a complete accessible projection", () => {
    expect(() => buildOutboundMessage({ qitemId: "q", body: "b" }, { ...opts, extraBlocks: [{ type: "section", text: "unrepresented" }] })).toThrow(/accessible fallback/);
  });

  it("redactSecrets/containsSecret round-trip", () => {
    expect(containsSecret("xoxb-1-2-abc")).toBe(true);
    expect(containsSecret(redactSecrets("xoxb-1-2-abc"))).toBe(false);
    expect(containsSecret("nothing sensitive here")).toBe(false);
  });
});

describe("#47 evidence link boundaries", () => {
  const qitem = { qitemId: "q-evidence", summary: "s", body: "b" };
  const opts = { sourceLabel: "vm" };

  it.each([
    "https://user:password@example.invalid/shot.png",
    "https://user@example.invalid/shot.png",
    "https://:password@example.invalid/shot.png",
    "https://user%3Apassword@example.invalid/shot.png",
    "https://[invalid]/shot.png",
    "https://example.invalid:99999/shot.png",
    "https://hooks.slack.com/services/T00/B00/SECRETPART",
    "https://example.invalid/proof?token=xoxb-EXAMPLE-000000-leak",
  ])("never renders an unsafe URL in evidence or image blocks: %s", (url) => {
    const message = buildOutboundMessage(qitem, { ...opts, evidenceLink: url });
    expect(message.text).not.toContain("Evidence:");
    expect(JSON.stringify(message)).not.toContain(url);
    expect(buildImageBlocks([{ imageUrl: url, altText: "attachment" }])).toEqual([]);
  });

  it("preserves percent-encoded URLs and escapes ampersands in the final context and fallback", () => {
    const url = "https://example.invalid/a%20b/%3Cproof%3E?next=%7Cevidence%7C&view=full";
    const escaped = url.replaceAll("&", "&amp;");
    const message = buildOutboundMessage(qitem, { ...opts, evidenceLink: url });
    expect(message.text).toContain(`Evidence: ${escaped}`);
    expect(message.blocks).toContainEqual({
      type: "context", elements: [{ type: "mrkdwn", text: `Evidence: <${escaped}|evidence>` }],
    });
  });

  it.each([
    { name: "link", character: "a", escaped: "a", prefix: "Evidence: <", suffix: "|evidence>" },
    { name: "plain text", character: "|", escaped: "|", prefix: "Evidence: ", suffix: "" },
    { name: "escaped link", character: "&", escaped: "&amp;", prefix: "Evidence: <", suffix: "|evidence>" },
    { name: "escaped plain text", character: "<", escaped: "&lt;", prefix: "Evidence: ", suffix: "" },
  ])("bounds the final $name context at 3000 units without clipping", ({ character, escaped, prefix, suffix }) => {
    const base = "https://example.invalid/";
    const budget = SLACK_SECTION_CAP - prefix.length - base.length - suffix.length;
    const count = Math.floor(budget / escaped.length);
    const padding = "a".repeat(budget % escaped.length);
    const url = base + character.repeat(count) + padding;
    const context = prefix + base + escaped.repeat(count) + padding + suffix;
    const message = buildOutboundMessage(qitem, { ...opts, evidenceLink: url });
    expect(context.length).toBe(SLACK_SECTION_CAP);
    expect(message.blocks).toContainEqual({ type: "context", elements: [{ type: "mrkdwn", text: context }] });
    const longer = base + escaped.repeat(count) + padding + escaped;
    const compact = buildOutboundMessage(qitem, { ...opts, evidenceLink: url + character });
    expect(compact.blocks).toContainEqual({
      type: "context", elements: [{ type: "mrkdwn", text: suffix ? `<${longer}|evidence>` : longer }],
    });
    const extra = 1 + Math.floor((prefix.length + suffix.length) / escaped.length);
    expect(() => buildOutboundMessage(qitem, { ...opts, evidenceLink: url + character.repeat(extra) }))
      .toThrow(/evidence context.*maximum 3000/);
  });

  it("includes evidence, images, attribution, mentions and the reconcile marker in the complete fallback budget", () => {
    const evidenceLink = "https://example.invalid/proof?view=full&revision=1";
    const fullOpts = {
      ...opts,
      evidenceLink,
      attribution: { seat: "dev@rig", session: "dev@rig@host" },
      mentionUserId: "U-EVIDENCE",
      reconcileMarker: "(or-mark:d-evidence)",
      mediaRefs: [{ imageUrl: "https://example.invalid/shot.png", altText: "Screenshot & evidence" }],
    };
    const brief = { ...qitem, summary: "s".repeat(1000) };
    const baseline = buildOutboundMessage(brief, fullOpts);
    const body = "b".repeat(1 + SLACK_TEXT_CAP - baseline.text.length);
    const message = buildOutboundMessage({ ...brief, body }, fullOpts);
    expect(message.text.length).toBe(SLACK_TEXT_CAP);
    expect(message.text).toContain("Evidence: " + evidenceLink.replaceAll("&", "&amp;"));
    expect(message.text).toContain("Image: Screenshot &amp; evidence");
    expect(message.text).toContain("From dev@rig@host");
    expect(message.text).toContain("<@U-EVIDENCE>");
    expect(message.text.endsWith(fullOpts.reconcileMarker)).toBe(true);
    const compactBody = body + "b".repeat("Evidence: ".length);
    const compact = buildOutboundMessage({ ...brief, body: compactBody }, fullOpts);
    expect(compact.text.length).toBe(SLACK_TEXT_CAP);
    expect(compact.text.split("\n")).toContain(evidenceLink.replaceAll("&", "&amp;"));
    expect(compact.text).toContain(compactBody);
    expect(() => buildOutboundMessage({ ...brief, body: compactBody + "b" }, fullOpts))
      .toThrow(/complete fallback.*maximum 3900/);
  });
});

describe("M1 A5b — outbound image attachments (the wired T1076 seam)", () => {
  const opts = { sourceLabel: "vm-openrig-build" };
  const imageBlocks = (m: { blocks: unknown[] }) => m.blocks.filter((b) => (b as { type?: string }).type === "image") as { type: string; image_url: string; alt_text: string }[];

  it("renders a media ref as a Block Kit image block + carries the image description in the fallback", () => {
    const m = buildOutboundMessage(
      { qitemId: "q1", summary: "chart ready", body: "see attached", destinationSession: "human-founder@kernel" },
      { ...opts, mediaRefs: [{ imageUrl: "https://example.com/shot.png", altText: "the screenshot" }] },
    );
    const imgs = imageBlocks(m);
    expect(imgs).toHaveLength(1);
    expect(imgs[0]).toEqual({ type: "image", image_url: "https://example.com/shot.png", alt_text: "the screenshot" });
    expect(m.text).toContain("Image: the screenshot");
    // text content + hygiene still present
    expect(m.text).toContain("chart ready");
  });

  it("REFUSES a secret-bearing or non-https image_url (item-7 hygiene — never forward a smuggled secret)", () => {
    const blocks = buildImageBlocks([
      { imageUrl: "https://hooks.slack.com/services/T00/B00/SECRETPART", altText: "leak" }, // webhook URL
      { imageUrl: "http://insecure.example.com/x.png", altText: "insecure" },               // non-https
      { imageUrl: "not-a-url", altText: "junk" },
      { imageUrl: "https://ok.example.com/fine.png", altText: "fine" },                      // the only valid one
    ]);
    expect(blocks).toHaveLength(1);
    expect((blocks[0] as { image_url: string }).image_url).toBe("https://ok.example.com/fine.png");
  });

  it("redacts a secret that leaks through alt_text; no media = no image block + no count", () => {
    const blocks = buildImageBlocks([{ imageUrl: "https://ok.example.com/a.png", altText: "tok xoxb-EXAMPLE-000000-leak" }]);
    expect(containsSecret((blocks[0] as { alt_text: string }).alt_text)).toBe(false);
    const plain = buildOutboundMessage({ qitemId: "q2", summary: "x", body: "", destinationSession: "h@kernel" }, opts);
    expect(imageBlocks(plain)).toHaveLength(0);
    expect(plain.text).not.toContain("image attachment");
  });
});

describe("#1013 — a workflow gate parked on a human seat renders the question, not the agent packet", () => {
  // The packet exactly as workflowHandoffBody builds it (projector :1781-1825): agent-facing
  // instance/step lines + Ask/Evidence + the continuation block for the resuming seat.
  const gatePacket = [
    "### Workflow gate: tianqi-mission@1 step plan_signoff",
    "",
    "Workflow instance: 01M4EXAMPLEINSTANCE",
    "Prior step: plan (orchestrator) closed by orch@kernel",
    "This step: plan_signoff (orchestrator)",
    "Gate: human sign-off — the workflow is PARKED (waiting) until this item is resolved/closed; the flow then continues from this step.",
    "Ask: Approve the plan at https://example.invalid/plan.md",
    "Evidence: https://example.invalid/plan.md",
    "Objective: reach plan sign-off",
    "",
    "Continuation: rig workflow project --instance 01M4EXAMPLEINSTANCE",
    "Context: this workflow packet is a shortcut, not the whole story; open the instance for the full plan.",
  ].join("\n");
  const gateRow = {
    qitemId: "q-gate",
    summary: "Approve the plan at https://example.invalid/plan.md",
    body: gatePacket,
    state: "blocked",
    tags: ["workflow", "gate", "workflow:tianqi-mission", "instance:01M4EXAMPLEINSTANCE"],
    destinationSession: "orch@kernel",
  };
  const opts = { sourceLabel: "vm-openrig-build", evidenceLink: "https://example.invalid/plan.md" };

  it("posts the headline (gate.summary) and evidence link, never the agent packet lines", () => {
    const m = buildOutboundMessage(gateRow, opts);
    expect(m.text).toContain("*Approve the plan at https://example.invalid/plan.md*");
    expect(m.text).toContain("Evidence: https://example.invalid/plan.md");
    for (const agentLine of ["### Workflow gate", "Workflow instance:", "Prior step:", "This step:", "Objective:", "Continuation:"]) {
      expect(m.text).not.toContain(agentLine);
      expect(JSON.stringify(m.blocks)).not.toContain(agentLine);
    }
  });

  it("keeps the packet body for a gate row NOT parked on a human (state or gate tag absent)", () => {
    expect(buildOutboundMessage({ ...gateRow, state: "pending" }, opts).text).toContain("Workflow instance:");
    expect(buildOutboundMessage({ ...gateRow, tags: ["workflow", "handoff"] }, opts).text).toContain("Workflow instance:");
  });

  it("falls back to the packet body when the parked gate row carries no plain-language summary", () => {
    expect(buildOutboundMessage({ ...gateRow, summary: null }, opts).text).toContain("Workflow instance:");
  });

  it("keeps the packet body for a hand-tagged [\"gate\"] row that carries no workflow tag", () => {
    expect(buildOutboundMessage({ ...gateRow, tags: ["gate"] }, opts).text).toContain("Workflow instance:");
  });

  it("renders a single Evidence: line when the gate's evidence is a local path (the common case)", () => {
    const m = buildOutboundMessage({ ...gateRow, evidenceRef: "/srv/rig/retained/plan.md" }, { sourceLabel: opts.sourceLabel });
    expect(m.text).toContain("*Approve the plan at https://example.invalid/plan.md*");
    expect((m.text.match(/Evidence:/g) ?? []).length).toBe(1);
    expect(m.text).toContain("Evidence: /srv/rig/retained/plan.md");
    expect(m.text).not.toContain("Workflow instance:");
  });

  it("keeps the Evidence line when the attached media is a different artifact than the evidence", () => {
    const m = buildOutboundMessage(
      { ...gateRow, evidenceRef: "/srv/rig/retained/plan.md" },
      { sourceLabel: opts.sourceLabel, mediaRefs: [{ imageUrl: "https://example.invalid/screenshot.png", altText: "screenshot" }] },
    );
    expect(m.text).toContain("Evidence: /srv/rig/retained/plan.md");
  });

  it("suppresses the Evidence path only when the rendered media carries that same reference", () => {
    const m = buildOutboundMessage(
      { ...gateRow, evidenceRef: "https://example.invalid/plan.md" },
      { sourceLabel: opts.sourceLabel, mediaRefs: [{ imageUrl: "https://example.invalid/plan.md", altText: "the plan" }] },
    );
    expect(m.text).not.toContain("Evidence:");
  });

  it("names the workflow and instance so two instances parked at the same gate are distinguishable", () => {
    const instanceA = buildOutboundMessage(
      { ...gateRow, tags: [...gateRow.tags, "step:plan_signoff"] },
      opts,
    );
    const instanceB = buildOutboundMessage(
      { ...gateRow, tags: ["workflow", "gate", "workflow:tianqi-mission", "instance:01M4OTHERINSTANCE", "step:plan_signoff"] },
      opts,
    );
    expect(instanceA.text).toContain("Workflow tianqi-mission · instance 01M4EXAMPLEINSTANCE · step plan_signoff");
    expect(instanceB.text).toContain("Workflow tianqi-mission · instance 01M4OTHERINSTANCE · step plan_signoff");
    expect(instanceA.text).not.toBe(instanceB.text);
    // The context line rides in a block too, not only the fallback text.
    expect(JSON.stringify(instanceA.blocks)).toContain("instance 01M4EXAMPLEINSTANCE");
    // Still no agent packet — the context line only, not the instance/step packet lines.
    expect(instanceA.text).not.toContain("Workflow instance:");
    expect(instanceA.text).not.toContain("Continuation:");
  });

  it("shortens very long workflow, instance and step tags so the gate still posts", () => {
    const m = buildOutboundMessage({
      ...gateRow,
      tags: ["workflow", "gate", `workflow:${"w".repeat(5000)}`, `instance:${"<".repeat(2000)}`, `step:${"\u{1F600}".repeat(200)}`],
    }, opts);
    // Each value keeps 32 characters, an ellipsis, its last 33 and a 12-hex digest, cut before escaping, so no escape or emoji is split.
    expect(m.text).toMatch(new RegExp(`Workflow w{32}…w{33} #[0-9a-f]{12} · instance (&lt;){32}…(&lt;){33} #[0-9a-f]{12} · step (\u{1F600}){32}…(\u{1F600}){33} #[0-9a-f]{12}`, "u"));
    expect(m.text).not.toContain("w".repeat(34));
    const context = m.blocks[2] as { type: string; elements: Array<{ text: string }> }; // after the sender and the ask
    expect(context.type).toBe("context");
    expect(m.text).toContain(context.elements[0]!.text);
    expect(m.text.length).toBeLessThanOrEqual(SLACK_TEXT_CAP);
  });

  it("keeps two long instance labels that differ only at the end distinct", () => {
    const instance = (suffix: string) => buildOutboundMessage(
      { ...gateRow, tags: ["workflow", "gate", "workflow:tianqi-mission", `instance:${"p".repeat(79)}${suffix}`, "step:plan_signoff"] },
      opts,
    );
    const a = instance("-A");
    const b = instance("-B");
    expect(a.text).toContain(`${"p".repeat(31)}-A #`);
    expect(b.text).toContain(`${"p".repeat(31)}-B #`);
    expect(a.text).not.toBe(b.text);
    expect(JSON.stringify(a.blocks)).not.toBe(JSON.stringify(b.blocks));
    // An instance label of ordinary length (a ULID) is shown whole.
    expect(buildOutboundMessage(gateRow, opts).text).toContain("instance 01M4EXAMPLEINSTANCE");
  });

  it("keeps two long instance labels that differ only in the middle distinct", () => {
    // These two labels share their first 6 digest characters (b20078), so a 6-character digest posted them identically.
    const instance = (middle: string) => buildOutboundMessage(
      { ...gateRow, tags: ["workflow", "gate", "workflow:tianqi-mission", `instance:${"p".repeat(35)}${middle}${"z".repeat(36)}`, "step:plan_signoff"] },
      opts,
    );
    const a = instance("label-00000219");
    const b = instance("label-00004669");
    expect(a.text).toContain(`instance ${"p".repeat(32)}…${"z".repeat(33)} #b200786b3a4e`);
    expect(b.text).toContain(`instance ${"p".repeat(32)}…${"z".repeat(33)} #b200784519a9`);
    expect(a.text).not.toBe(b.text);
    expect(JSON.stringify(a.blocks)).not.toBe(JSON.stringify(b.blocks));
  });

  it("never cuts the redaction marker in a shortened tag value", () => {
    // Short leads keep the marker whole in the shortened value; longer ones leave it out. Never a part of it.
    let keptWhole = 0;
    for (let lead = 0; lead <= 40; lead++) {
      const m = buildOutboundMessage({
        ...gateRow,
        tags: ["workflow", "gate", "workflow:tianqi-mission", `instance:${"x".repeat(lead)}xoxb-${"1".repeat(30)} ${"y".repeat(100)}`],
      }, opts);
      expect(m.text).not.toMatch(/\[redacted-se(?!cret\])/);
      expect(m.text).not.toContain("xoxb-");
      if (m.text.includes("[redacted-secret]")) keptWhole++;
    }
    expect(keptWhole).toBeGreaterThan(0);
  });

  it("shows only the instance when the whole context line would push a near-limit gate over budget", () => {
    const tags = ["workflow", "gate", `workflow:${"&".repeat(100)}`, `instance:${"&".repeat(100)}`, `step:${"&".repeat(100)}`];
    const summary = "s".repeat(2990);
    const m = buildOutboundMessage({ ...gateRow, summary, tags }, opts);
    expect(m.text.length).toBeLessThanOrEqual(SLACK_TEXT_CAP);
    expect(m.text).toContain(summary);
    expect(m.text).not.toContain("Workflow ");
    expect(m.text).toMatch(/instance (&amp;){32}…(&amp;){33} #[0-9a-f]{12}/);
    expect(JSON.stringify(m.blocks)).toContain("instance &amp;");
    // The same tags with an ordinary summary keep the whole line.
    expect(buildOutboundMessage({ ...gateRow, tags }, opts).text).toContain("Workflow &amp;");
  });

  it("leaves the context line out when even the instance part would push the gate over budget", () => {
    const tags = ["workflow", "gate", `workflow:${"&".repeat(100)}`, `instance:${"&".repeat(100)}`];
    const m = buildOutboundMessage(
      { ...gateRow, summary: "s".repeat(2990), evidenceRef: `/tmp/${"e".repeat(850)}`, tags },
      { sourceLabel: "vm-openrig-build" },
    );
    expect(m.text.length).toBeLessThanOrEqual(SLACK_TEXT_CAP);
    expect(m.text).toContain(`Evidence: /tmp/${"e".repeat(850)}`);
    expect(m.text).not.toContain("instance ");
    expect(JSON.stringify(m.blocks)).not.toContain("instance ");
  });

  it("omits the step from the context line when the row carries no step tag", () => {
    const m = buildOutboundMessage(gateRow, opts);
    expect(m.text).toContain("Workflow tianqi-mission · instance 01M4EXAMPLEINSTANCE");
    expect(m.text).not.toContain("step ");
  });
});


describe("question and conversation cues", () => {
  it("marks a human-required question as answerable without labelling an ordinary update an answer", () => {
    const question = { qitemId: "q", ownerNotificationKind: "human-required", summary: "Which branch?", body: "Choose a branch." };
    const shown = buildOutboundMessage(question, { sourceLabel: "fixture" });
    expect(shown.text).toContain("Reply in this thread after this question to answer it.");
    expect(JSON.stringify(shown.blocks)).toContain("Earlier and extra messages still reach the agent as conversation.");
    const update = buildOutboundMessage({ ...question, ownerNotificationKind: "human-update" }, { sourceLabel: "fixture" });
    expect(update.text).not.toContain("to answer it");
    expect(JSON.stringify(update.blocks)).not.toContain("to answer it");
  });
});

describe("an option's then: one line on what happens next, beside its label", () => {
  const refund = (then: boolean) => [{ id: "window", question: "Which refund window?", options: [
    { id: "keep", label: "Keep 30 days", recommended: true, ...(then ? { then: "Support keeps answering refunds the way it does now." } : {}) },
    { id: "short", label: "Move to 14 days", ...(then ? { then: "Support updates the help page and answers new requests with 14 days, from today." } : {}) },
  ] }];
  const sections = (blocks: unknown[]) => (blocks as Array<{ type: string; text?: { text: string } }>).filter((b) => b.type === "section").map((b) => b.text?.text ?? "");

  it("lists each option with its then above the buttons, and in the accessible text; the buttons keep their labels", () => {
    const message = buildOutboundMessage({ qitemId: "q-then", summary: "Refunds", body: "Pick one.", humanQuestions: refund(true) }, { sourceLabel: "test" });
    const list = "• Keep 30 days (recommended): Support keeps answering refunds the way it does now.\n• Move to 14 days: Support updates the help page and answers new requests with 14 days, from today.";
    expect(sections(message.blocks)).toContain(list);
    expect(message.text).toContain(list);
    const buttons = (message.blocks as Array<{ type: string; elements?: Array<{ text: { text: string } }> }>).find((b) => b.type === "actions")?.elements?.map((e) => e.text.text);
    expect(buttons).toEqual(["Keep 30 days", "Move to 14 days"]);
  });

  it("without a then, the message is as it was: no list above the buttons", () => {
    const message = buildOutboundMessage({ qitemId: "q-plain", summary: "Refunds", body: "Pick one.", humanQuestions: refund(false) }, { sourceLabel: "test" });
    expect(sections(message.blocks).some((t) => t.startsWith("• "))).toBe(false);
    expect(message.text).toContain("• Keep 30 days (recommended)\n• Move to 14 days");
  });

  it("in a shared channel (no buttons), the options list carries each then", () => {
    const message = buildOutboundMessage({ qitemId: "q-then-shared", summary: "Refunds", body: "Pick one.", sharedChannel: true, humanQuestions: refund(true) }, { sourceLabel: "test" });
    expect(sections(message.blocks).join("\n")).toContain("• Move to 14 days: Support updates the help page");
  });

  // The longest valid thens, escaped: 160 "&" become 800 units each, so one question's four lines exceed one section.
  const amps = (shared = false) => ({ qitemId: "q-then-amps", summary: "Pick", body: "Pick one.", sharedChannel: shared, humanQuestions: [{ id: "q1", question: "Which?",
    options: ["a", "b", "c", "d"].map((id) => ({ id, label: `Option ${id}`, then: "&".repeat(160) })) }] });

  for (const shared of [false, true]) {
    it(`options whose thens outgrow one section are listed across several, whole lines only${shared ? " (shared channel)" : ""}`, () => {
      const message = buildOutboundMessage(amps(shared), { sourceLabel: "test" });
      const lists = sections(message.blocks).filter((t) => t.startsWith("• "));
      expect(lists.length).toBe(2);
      for (const t of lists) expect(t.length).toBeLessThanOrEqual(SLACK_SECTION_CAP);
      const lines = lists.join("\n").split("\n");
      expect(lines).toEqual(["a", "b", "c", "d"].map((id) => `• Option ${id}: ${"&amp;".repeat(160)}`));
      expect(message.text).toContain(lines.join("\n"));
      expect(message.text.length).toBeLessThanOrEqual(SLACK_TEXT_CAP);
    });
  }

  // Four questions at a valid size: each question and its list fit, but with every then the complete text is over budget.
  const full = (then: boolean) => ({ qitemId: "q-then-full", summary: "Pick", body: "Pick one.", humanQuestions: ["q1", "q2", "q3", "q4"].map((id) => ({
    id, question: `${id} `.padEnd(100, "x"),
    options: ["a", "b", "c", "d"].map((o) => ({ id: o, label: `${id}${o} `.padEnd(75, "l"), ...(then ? { then: `${id}${o} `.padEnd(160, "t") } : {}) })),
  })) });

  it("keeps OpenRig's own notes over the thens: when both can't fit, the note stays and the thens go", () => {
    const ask = (then: boolean, body: string) => ({ qitemId: "q-then-note", summary: "Pick", body, humanQuestions: ["q1", "q2"].map((id) => ({
      id, question: `${id} `.padEnd(500, "x"), options: [{ id: "a", label: "A", ...(then ? { then: "Soon." } : {}) }, { id: "b", label: "B" }],
    })) });
    const opts = { sourceLabel: "test", possibleRepeat: true };
    // Labels only, with the note, ends 3 under the limit; the two thens add 14, which would fit only without the note.
    const body = "x".repeat(1 + SLACK_TEXT_CAP - buildOutboundMessage(ask(false, "x"), opts).text.length - 3);
    const plain = buildOutboundMessage(ask(false, body), opts);
    expect(plain.text.length).toBe(SLACK_TEXT_CAP - 3);
    expect(plain.text).toContain("Delivery may repeat after an earlier unconfirmed attempt.");
    expect(buildOutboundMessage(ask(true, body), opts)).toEqual(plain);
    // With room for both, both are shown.
    const roomy = buildOutboundMessage(ask(true, "x"), opts);
    expect(roomy.text).toContain("Delivery may repeat after an earlier unconfirmed attempt.");
    expect(roomy.text).toContain("• A: Soon.");
  });

  it("when the thens would push the message over its complete budget, it is sent as it would be without them", () => {
    const plain = buildOutboundMessage(full(false), { sourceLabel: "test" });
    const message = buildOutboundMessage(full(true), { sourceLabel: "test" });
    expect(message).toEqual(plain);
    expect(message.text).toContain(`• ${"q4d ".padEnd(75, "l")}`);
    expect(message.text).not.toContain("tttt");
  });
});

describe("Markdown pipe tables become Slack table blocks", () => {
  const opts = { sourceLabel: "test" };
  type TableBlock = { type: "table"; column_settings: Record<string, unknown>[]; rows: Record<string, unknown>[][] };
  const tableMessage = (body: string) => {
    const message = buildOutboundMessage({ qitemId: "q-table", summary: "Status table", body }, opts);
    const tables = (message.blocks as { type?: string }[]).filter((b) => b.type === "table") as unknown as TableBlock[];
    return { message, tables };
  };

  it("renders a GitHub-style pipe table as one table block, header first, and keeps the literal text as the fallback", () => {
    const body = ["| Project | State |", "| --- | --- |", "| tDesign | open |", "| tBrowse | merged |"].join("\n");
    const { message, tables } = tableMessage(body);
    expect(tables).toHaveLength(1);
    expect(tables[0]).toEqual({
      type: "table",
      column_settings: [{}, {}],
      rows: [
        [{ type: "raw_text", text: "Project" }, { type: "raw_text", text: "State" }],
        [{ type: "raw_text", text: "tDesign" }, { type: "raw_text", text: "open" }],
        [{ type: "raw_text", text: "tBrowse" }, { type: "raw_text", text: "merged" }],
      ],
    });
    // The complete fallback still carries the table text for notifications and clients without blocks.
    expect(message.text).toContain("| Project | State |");
    expect(message.text).toContain("| tBrowse | merged |");
    // No mrkdwn section repeats the pipe lines beside the table.
    const sections = message.blocks.filter((b) => (b as { type?: string }).type === "section");
    expect(JSON.stringify(sections)).not.toContain("| tDesign | open |");
  });

  it("takes column alignment from the delimiter row and wraps a column holding long text", () => {
    const long = "a cell long enough to need wrapping in Slack because it passes forty characters";
    const body = ["| Name | Status | Notes |", "|:---|:---:|---:|", `| alpha | ready | ${long} |`, "| beta | held | short |"].join("\n");
    const { tables } = tableMessage(body);
    expect(tables[0]!.column_settings).toEqual([{}, { align: "center" }, { align: "right", is_wrapped: true }]);
  });

  it("renders formatted cells as rich text and leaves plain cells as raw text", () => {
    const body = ["| Item | Note |", "| --- | --- |", "| run `npm test` | see [docs](https://example.com/a) and **bold** |", "| plain | see http://insecure.example and <@U123> |"].join("\n");
    const { tables } = tableMessage(body);
    const rows = tables[0]!.rows;
    expect(rows[1]![0]).toEqual({ type: "rich_text", elements: [{ type: "rich_text_section", elements: [
      { type: "text", text: "run " }, { type: "text", text: "npm test", style: { code: true } },
    ] }] });
    expect(rows[1]![1]).toEqual({ type: "rich_text", elements: [{ type: "rich_text_section", elements: [
      { type: "text", text: "see " }, { type: "link", url: "https://example.com/a", text: "docs" },
      { type: "text", text: " and " }, { type: "text", text: "bold", style: { bold: true } },
    ] }] });
    // A non-https URL and a mention-like string stay plain raw text, never a link or a mention.
    expect(rows[2]![1]).toEqual({ type: "raw_text", text: "see http://insecure.example and <@U123>" });
  });

  it("renders a cell holding an emoji shortcode as rich text, since raw_text cells do not decode shortcodes", () => {
    const body = ["| Item | State |", "| --- | --- |", "| deploy | :white_check_mark: done |", "| plain | ready |"].join("\n");
    const { tables } = tableMessage(body);
    const rows = tables[0]!.rows;
    expect(rows[1]![1]).toEqual({ type: "rich_text", elements: [{ type: "rich_text_section", elements: [
      { type: "text", text: ":white_check_mark: done" },
    ] }] });
    expect(rows[2]![1]).toEqual({ type: "raw_text", text: "ready" });
  });

  it("keeps a pipe inside a code span or escaped with a backslash in one cell", () => {
    const body = ["| Command | Result |", "| --- | --- |", "| `rig queue list \\| head` | ok |", "| `a | b` | x |", "| a \\| b | c |"].join("\n");
    const { tables } = tableMessage(body);
    expect(tables[0]!.rows).toHaveLength(4);
    expect(tables[0]!.rows[1]![0]).toEqual({ type: "rich_text", elements: [{ type: "rich_text_section", elements: [
      { type: "text", text: "rig queue list | head", style: { code: true } },
    ] }] });
    expect(tables[0]!.rows[2]![0]).toEqual({ type: "rich_text", elements: [{ type: "rich_text_section", elements: [
      { type: "text", text: "a | b", style: { code: true } },
    ] }] });
    expect(tables[0]!.rows[3]![0]).toEqual({ type: "raw_text", text: "a | b" });
  });

  it("leaves lines that are not a well-formed table as ordinary text", () => {
    // No delimiter row.
    expect(tableMessage(["| not | a | table |", "| just | pipes | here |"].join("\n")).tables).toHaveLength(0);
    // The delimiter row's column count differs from the header's.
    expect(tableMessage(["| a | b |", "| --- | --- | --- |", "| c | d |"].join("\n")).tables).toHaveLength(0);
    // Inside a fenced code block a pipe table stays code sample text.
    expect(tableMessage(["```", "| a | b |", "| --- | --- |", "| c | d |", "```"].join("\n")).tables).toHaveLength(0);
  });

  it("leaves a table over Slack's limits (20 columns, 100 rows) as text instead of refusing the message", () => {
    const row = (cells: string[]) => `| ${cells.join(" | ")} |`;
    const columns = (n: number, fill: string) => Array.from({ length: n }, (_, i) => `${fill}${i}`);
    const wide = [row(columns(21, "c")), row(Array.from({ length: 21 }, () => "---")), row(columns(21, "v"))].join("\n");
    expect(tableMessage(wide).tables).toHaveLength(0);
    const headers = ["| a | b |", "| --- | --- |"];
    const rows = (n: number) => Array.from({ length: n }, (_, i) => `| r${i} | v${i} |`);
    // 100 rows including the header is the maximum Slack accepts; 101 falls back to text.
    expect(tableMessage([...headers, ...rows(99)].join("\n")).tables).toHaveLength(1);
    expect(tableMessage([...headers, ...rows(100)].join("\n")).tables).toHaveLength(0);
  });

  it("counts Slack's 10,000-character table budget across the whole message and falls back to text past it", () => {
    const table = (label: string, n: number, width: number) =>
      ["| key | value |", "| --- | --- |", ...Array.from({ length: n }, (_, i) => `| ${label}${i} | ${"x".repeat(width)} |`)].join("\n");
    const first = table("k", 50, 160); // about 8,150 characters in its cells
    const second = table("m", 20, 110); // about 2,250, more than the 10,000 budget has left
    const blocks = buildBodyBlocks(`${first}\n\n${second}`) as { type: string }[];
    expect(blocks.filter((b) => b.type === "table")).toHaveLength(1);
    expect(blocks.some((b) => b.type === "section" && JSON.stringify(b).includes("m19"))).toBe(true);
    // With room for both, both are tables.
    const roomy = buildBodyBlocks(`${first}\n\n${table("m", 20, 40)}`) as { type: string }[];
    expect(roomy.filter((b) => b.type === "table")).toHaveLength(2);
  });

  it("redacts secrets inside table cells like every other body text", () => {
    const secret = "xoxb-EXAMPLE-000000000000-doNotUseFake";
    const body = ["| Field | Value |", "| --- | --- |", `| token | ${secret} |`].join("\n");
    const { message, tables } = tableMessage(body);
    expect(tables).toHaveLength(1);
    expect(JSON.stringify(message.blocks)).not.toContain(secret);
    expect(JSON.stringify(tables[0])).toContain("[redacted-secret]");
  });

  it("keeps a list and a table in one body as their own blocks, in order, with empty cells preserved", () => {
    const body = ["- first step", "- second step", "", "| Name | Note |", "| --- | --- |", "| alpha |  |"].join("\n");
    const blocks = buildBodyBlocks(body) as { type: string }[];
    expect(blocks.map((b) => b.type)).toEqual(["rich_text", "table"]);
    expect((blocks[1] as unknown as TableBlock).rows[1]![1]).toEqual({ type: "raw_text", text: " " });
  });
});
