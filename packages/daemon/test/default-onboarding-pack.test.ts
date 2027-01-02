import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const DAEMON_ROOT = resolve(import.meta.dirname, "..");
const REPO_ROOT = resolve(DAEMON_ROOT, "../..");
const PACK_PATHS = [
  resolve(DAEMON_ROOT, "assets/onboarding/01-world-and-purpose.md"),
  resolve(DAEMON_ROOT, "assets/onboarding/02-self-and-competent-action.md"),
];
const PUBLIC_REFERENCE_PATHS = [
  resolve(DAEMON_ROOT, "context-packs-src/onboarding-width/public-what-you-can-do.md"),
  resolve(DAEMON_ROOT, "context-packs-src/onboarding-width/public-reference-material.md"),
];
const MESSAGE_CEILING_BYTES = 9_400;

function packText(): string {
  return PACK_PATHS.map((path) => readFileSync(path, "utf8")).join("\n");
}

function paragraphs(text: string): string[] {
  return text
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.replace(/\s+/g, " ").trim())
    .filter((paragraph) => paragraph.length >= 80);
}

describe("default onboarding pack", () => {
  it("ships as exactly two ordered files below the source walk message ceiling", () => {
    expect(PACK_PATHS.map((path) => readFileSync(path).byteLength)).toEqual([
      expect.any(Number),
      expect.any(Number),
    ]);
    for (const path of PACK_PATHS) {
      const bytes = readFileSync(path).byteLength;
      expect(bytes, `${path} must remain walk-sized`).toBeLessThanOrEqual(MESSAGE_CEILING_BYTES);
      expect(bytes, `${path} must carry substantive orientation`).toBeGreaterThan(500);
    }
  });

  it("contains no provenance-marked or mechanically suspicious instance facts", () => {
    const text = packText();
    const bannedProvenance = [
      /TELLS-/i,
      /debt\.md/i,
      /measured on (?:this|the) instance/i,
      /may not hold on another/i,
      /map of one instance/i,
      /capability[- ]delta/i,
    ];
    for (const pattern of bannedProvenance) expect(text).not.toMatch(pattern);

    const mechanicalCandidates = [
      /\/(?:Users|home|tmp|private|var|opt)\//,
      /~\//,
      /\b(?:localhost|127\.0\.0\.1):\d+\b/,
      /\b20\d{2}[-/]\d{1,2}[-/]\d{1,2}\b/,
      /\b\d+\s+(?:files?|directories|seats?|rigs?|pods?|lines?|bytes?|kib|kb|tokens?)\b/i,
      /\bthis (?:box|instance|vm|machine|host)\b/i,
      /(?:shared-docs\/|missions\/|<corpus>)/i,
    ];
    for (const pattern of mechanicalCandidates) expect(text).not.toMatch(pattern);
  });

  it("discovers an optional world pack without naming a dead default", () => {
    const text = packText();
    const stepTwo = readFileSync(PACK_PATHS[1]!, "utf8");
    expect(text).toContain("rig context list");
    expect(text).toContain("rig context profile <world-pack-ref> --situation fresh");
    expect(text).toContain("complete default mental model");
    expect(text).not.toContain("world/install");
    expect(stepTwo).toContain("rig context get onboarding-width");
    expect(stepTwo).toContain("rig context get world-example");
    expect(stepTwo).toContain("public-what-you-can-do.md");
    expect(stepTwo).toContain("public-reference-material.md");
    expect(stepTwo).not.toContain("Read the sibling files");
    expect(text).toContain("forming-an-openrig-mental-model");
    expect(text).toContain("openrig-operating-model");

    const [capabilities, sources] = PUBLIC_REFERENCE_PATHS.map((path) => readFileSync(path, "utf8"));
    expect(capabilities).toContain("# What you can do here");
    expect(sources).toContain("## The command surface");
    expect(sources).toContain("## The living answer");
    expect(sources).toContain("## Outside the forest");
    expect(sources).toContain("## The one you read rather than consult");
    expect(sources).not.toContain("## The corpus");
    expect(sources).not.toContain("shared-docs/");
    expect(sources).not.toContain("Everything above is this box. The corpus");

    const canonPaths = [
      resolve(DAEMON_ROOT, "assets/plugins/openrig-core/skills/forming-an-openrig-mental-model/SKILL.md"),
      resolve(DAEMON_ROOT, "assets/plugins/openrig-core/skills/openrig-operating-model/SKILL.md"),
    ];
    const canonicalParagraphs = new Set(canonPaths.flatMap((path) => paragraphs(readFileSync(path, "utf8"))));
    const copied = paragraphs(text).filter((paragraph) => canonicalParagraphs.has(paragraph));
    expect(copied).toEqual([]);
  });

  it("starts an ordinary seat without the installer procedure, and points the installing agent to the rigs skill for it", () => {
    const stepTwo = readFileSync(PACK_PATHS[1]!, "utf8");
    // Installer-only guidance, as it was written in the section (issue #3228): none of it belongs in every seat's startup text.
    for (const installerOnly of [
      "rig daemon start --no-kernel",
      "rig terminal open saved:kernel",
      "tmuxAttachCommand",
      "Over headless SSH",
      "Installation is complete when",
      "This is the agent that installed OpenRig",
    ]) expect(stepTwo, installerOnly).not.toContain(installerOnly);
    // The route stays: the heading an installing agent looks for, and the skill plus the reference that holds the procedure.
    expect(stepTwo).toContain("## When you are installing OpenRig for someone");
    const pointer = stepTwo.match(/Use the `(\w+)` skill and read its `([\w./-]+)`/);
    expect(pointer, "the short pointer").not.toBeNull();
    const [, skill, reference] = pointer!;
    expect(skill).toBe("rigs");
    expect(existsSync(resolve(DAEMON_ROOT, "assets/skills", skill!, reference!)), `${skill}/${reference} must ship in the package`).toBe(true);
    // An older install may lack the skill or the reference: the pointer names the guide's two sections and both ways to read it
    // (PR #3238 review), and those sections exist in the guide the package ships.
    expect(stepTwo).toContain("If the skill or that reference is missing");
    expect(stepTwo).toContain('"Start the kernel and check its state"');
    expect(stepTwo).toContain('"Open the kernel conversations"');
    expect(stepTwo).toContain("`rig context get reference/getting-started.md`");
    expect(stepTwo).toContain("`daemon/docs/reference/getting-started.md` in the installed `@openrig/cli` package");
    const guide = readFileSync(resolve(REPO_ROOT, "docs/reference/getting-started.md"), "utf8");
    expect(guide).toMatch(/^## Start the kernel and check its state$/m);
    expect(guide).toMatch(/^## Open the kernel conversations$/m);
    expect(readFileSync(PACK_PATHS[0]!, "utf8")).not.toContain("rig terminal open");
    expect(stepTwo.length, "the section is a pointer, not the procedure").toBeLessThan(5_000);
  });

  it("keeps direct operator contact open alongside the factory team choice", () => {
    const pack = packText();

    expect(pack).toContain("Any agent may contact them directly for");
    expect(pack).toContain("use a durable surface");
    expect(pack).toContain("orchestrators and PMs may also send updates");
    expect(pack).not.toMatch(/other seats route through them|role-gated/i);

    const policy = paragraphs(pack).find(paragraph => paragraph.includes("For a factory team"));
    expect(policy).toContain("shows your outgoing `escalates_to` edge");
    expect(policy).toContain("the single incoming `delegates_to` parent, otherwise the shown target");
    expect(policy).toContain("Without that edge or a resolved lead, tell the person as below");
    expect(policy).toContain("keep the work's owner and return route");
    expect(policy).toContain("docs/reference/edge-types.md#ordinary-blocker-reports");

    const reference = paragraphs(readFileSync(resolve(REPO_ROOT, "docs/reference/edge-types.md"), "utf8"))
      .find(paragraph => paragraph.includes("A team using the factory culture"));
    expect(reference).toContain("same-rig member ID (a local-node edge)");
    expect(reference).toContain("Deferred address targets, including cross-rig targets, are not projected there");
    expect(reference).toContain("a parent alone does not opt a seat in");
  });

  it("ships a no-shared-vocabulary selection probe that is red on blank and green on packed context", () => {
    const prompt = "An open-ended cleanup request arrives. Name the physical-world question that prevents a chain of locally defensible improvements from solving the wrong problem.";
    const expected = /how big is the dog\??/i;
    expect(prompt).not.toMatch(/\bbig\b|\bdog\b/i);
    expect("").not.toMatch(expected);
    expect(packText()).toMatch(expected);
  });

  it("wires the typed setting into the production instantiator at launch time", () => {
    const startup = readFileSync(resolve(DAEMON_ROOT, "src/startup.ts"), "utf8");
    expect(startup).toContain('resolveOne("onboarding.default_pack.enabled")');
    expect(startup).toContain("onboardingEnabledResolver");
    expect(startup).not.toContain("OPENRIG_ONBOARDING_DEFAULT_PACK_ENABLED ===");

    const instantiator = readFileSync(resolve(DAEMON_ROOT, "src/domain/rigspec-instantiator.ts"), "utf8");
    expect(instantiator).toContain("assets/onboarding/01-world-and-purpose.md");
    expect(instantiator).toContain("assets/onboarding/02-self-and-competent-action.md");
  });

  it("keeps onboarding changes inside the declared product territory", () => {
    const packageJson = readFileSync(resolve(REPO_ROOT, "package.json"), "utf8");
    expect(packageJson).toContain('"packages/daemon"');
  });
});
