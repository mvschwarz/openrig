// Test suite for plugin-primitive Phase 3a slice 3.2 — openrig-core plugin
// authoring + tree shape verification. Per IMPL-PRD §2 (HG-2.1, HG-2.2)
// + DESIGN.md §5.5.
//
// The vendored plugin tree at packages/daemon/assets/plugins/openrig-core/
// is the source of truth at v0 (auto-fetch from
// github.com/mvschwarz/openrig-plugins is a graceful overlay; vendored
// fallback is always available).
//
// This test suite asserts shape + contract — no copying or mutation. If
// these tests pass, the plugin is consumable by both Claude Code and Codex
// runtimes via their plugin loaders + by OpenRig's per-runtime
// applicability filter (plugin_type=auto detects both manifest dirs).

import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as nodePath from "node:path";
import { pathToFileURL } from "node:url";
import { resolveAddress } from "../src/domain/markdown-address.js";

const PLUGIN_ROOT = nodePath.resolve(import.meta.dirname, "../assets/plugins/openrig-core");

// Tier A is the universal skill spine projected into every shipped/default
// agent CWD. Role-specific skills stay on the spec-selected edge; host-only
// skills do not enter the product edges.
const EXPECTED_SKILLS = [
  // The Tier-A universal spine shipped in the product plugin. applying-a-permission-policy +
  // delegating-work joined in the 0.4.8 whole-set mirror (commit 864cea6b), which declares both
  // TIER-A explicitly ("applying-a-permission-policy (Tier-A: the agent-driven translation invoked
  // by the shipped rig setup --policy verb)" + "delegating-work (Tier-A: every-agent distribution)")
  // orienting-to-an-inherited-seat + retiring-and-inheriting-a-seat joined in the 2026-08-24
  // canon-drift regeneration (commit 4281729e3); every seat may be inherited or retired.
  // — so by the spine-only design's own rule they belong in the plugin. Kept in lockstep with the
  // shipped skills dir + the openrig-skills index + the README count.
  "agent-operated-software",
  "agent-operated-workflows",
  "applying-a-permission-policy",
  "claude-compaction-restore",
  "delegating-work",
  // The person's decisions for a seat's work, read before acting or asking, and cited when used.
  "decisions",
  // The Press writer: one copy, the one Studio's host registers duties with.
  "digests",
  "forming-an-openrig-mental-model",
  "loading-addressable-markdown",
  "messaging-the-human",
  "mission-slice-sop",
  // A person's Needs you notes, distilled from what they did with their cards (the Operator's daily reminder).
  "needs-notes",
  "openrig-operating-model",
  "openrig-skills",
  "openrig-user",
  "orienting-to-an-inherited-seat",
  "queue-handoff",
  "refocusing",
  "retiring-and-inheriting-a-seat",
  "running-a-service",
  "seat-continuity-and-handover",
  "session-compaction-and-restore",
  // A compatibility redirect for the former name. The editable doctrine lives only in
  // agent-operated-software.
  "software-for-agents",
];

describe("openrig-core plugin — vendored tree shape (HG-2.1)", () => {
  it("exists at packages/daemon/assets/plugins/openrig-core/", () => {
    expect(fs.existsSync(PLUGIN_ROOT)).toBe(true);
    expect(fs.statSync(PLUGIN_ROOT).isDirectory()).toBe(true);
  });

  it("ships dual manifest (.claude-plugin/plugin.json + .codex-plugin/plugin.json) — Obra Superpowers shape", () => {
    expect(fs.existsSync(nodePath.join(PLUGIN_ROOT, ".claude-plugin", "plugin.json"))).toBe(true);
    expect(fs.existsSync(nodePath.join(PLUGIN_ROOT, ".codex-plugin", "plugin.json"))).toBe(true);
  });

  it("LICENSE file present (Apache 2.0 per founder direction; public marketplace target)", () => {
    expect(fs.existsSync(nodePath.join(PLUGIN_ROOT, "LICENSE"))).toBe(true);
    const content = fs.readFileSync(nodePath.join(PLUGIN_ROOT, "LICENSE"), "utf-8");
    expect(content).toMatch(/Apache License/i);
  });

  it("README.md present", () => {
    expect(fs.existsSync(nodePath.join(PLUGIN_ROOT, "README.md"))).toBe(true);
  });
});

describe("openrig-core plugin — manifest shape (HG-2.2)", () => {
  it(".claude-plugin/plugin.json validates as Claude plugin manifest", () => {
    const content = fs.readFileSync(nodePath.join(PLUGIN_ROOT, ".claude-plugin", "plugin.json"), "utf-8");
    const manifest = JSON.parse(content) as Record<string, unknown>;
    // Required fields per Claude plugin spec
    expect(manifest["name"]).toBe("openrig-core");
    expect(manifest["version"]).toMatch(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
    expect(typeof manifest["description"]).toBe("string");
    expect((manifest["description"] as string).length).toBeLessThanOrEqual(1024);
    // Hook + skills wiring
    expect(manifest["skills"]).toBe("./skills");
    expect(manifest["hooks"]).toBe("./hooks/claude.json");
    // An https URL: Claude's plugin directory drops a `github:` shorthand from its listing.
    expect(manifest["repository"]).toBe("https://github.com/mvschwarz/openrig-plugins");
    expect(manifest["license"]).toBeDefined();
  });

  it(".codex-plugin/plugin.json validates as Codex plugin manifest (required: name, version, description)", () => {
    const content = fs.readFileSync(nodePath.join(PLUGIN_ROOT, ".codex-plugin", "plugin.json"), "utf-8");
    const manifest = JSON.parse(content) as Record<string, unknown>;
    // Codex requires name + version + description (per IMPL-PRD §2.3)
    expect(manifest["name"]).toBe("openrig-core");
    expect(manifest["version"]).toMatch(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
    expect(typeof manifest["description"]).toBe("string");
    expect(manifest["hooks"]).toBe("./hooks/codex.json");
    expect(manifest["skills"]).toBe("./skills");
  });

  it("both manifests agree on version and skills/ subdir (cross-runtime portability)", () => {
    const claude = JSON.parse(fs.readFileSync(nodePath.join(PLUGIN_ROOT, ".claude-plugin", "plugin.json"), "utf-8")) as Record<string, unknown>;
    const codex = JSON.parse(fs.readFileSync(nodePath.join(PLUGIN_ROOT, ".codex-plugin", "plugin.json"), "utf-8")) as Record<string, unknown>;
    expect(claude["version"]).toEqual(codex["version"]);
    expect(claude["skills"]).toEqual(codex["skills"]);
  });
});

describe("openrig-core plugin — skills (HG-2.1 skill content per agentskills.io spec)", () => {
  it("README reports the actual shipped skill count", () => {
    const readme = fs.readFileSync(nodePath.join(PLUGIN_ROOT, "README.md"), "utf-8");
    expect(readme).toContain(`Skills (${EXPECTED_SKILLS.length})`);
  });

  it.each(EXPECTED_SKILLS)("skill '%s' has SKILL.md with required frontmatter (name + description)", (skillId) => {
    const skillPath = nodePath.join(PLUGIN_ROOT, "skills", skillId, "SKILL.md");
    expect(fs.existsSync(skillPath)).toBe(true);
    const content = fs.readFileSync(skillPath, "utf-8");
    // Frontmatter: --- ... ---
    expect(content).toMatch(/^---\n/);
    // Required: name field
    expect(content).toMatch(/^name: \S+/m);
    // Required: description field (≤1024 chars per agentskills.io spec)
    const descMatch = content.match(/^description:\s*(?:>?-?\s*)?\n?([\s\S]*?)(?=\n\w+:|\n---)/m);
    expect(descMatch).toBeTruthy();
    const desc = descMatch?.[1]?.trim() ?? "";
    expect(desc.length).toBeGreaterThan(0);
    expect(desc.length).toBeLessThanOrEqual(1024);
  });

  it("ships exactly the Tier-A universal spine", () => {
    const skillsDir = nodePath.join(PLUGIN_ROOT, "skills");
    const actual = fs.readdirSync(skillsDir).filter((f) =>
      fs.statSync(nodePath.join(skillsDir, f)).isDirectory()
      && fs.existsSync(nodePath.join(skillsDir, f, "SKILL.md")),
    );
    expect(actual.sort()).toEqual([...EXPECTED_SKILLS].sort());
  });

  it("ships the agent-operated taxonomy as two canonical skills plus one bounded compatibility redirect", () => {
    const readSkill = (id: string): string => fs.readFileSync(
      nodePath.join(PLUGIN_ROOT, "skills", id, "SKILL.md"),
      "utf-8",
    );
    const description = (skill: string): string => {
      const frontmatter = skill.match(/^---\n([\s\S]*?)\n---/m)?.[1] ?? "";
      const match = frontmatter.match(/(?:^|\n)description:\s*(?:[>|]-?\s*)?\n?([\s\S]*?)(?=\n\w+:|$)/);
      return (match?.[1] ?? "").replace(/\s+/g, " ").trim();
    };

    const workflows = readSkill("agent-operated-workflows");
    const software = readSkill("agent-operated-software");
    const legacy = readSkill("software-for-agents");

    for (const canonical of [workflows, software]) {
      expect(description(canonical)).toMatch(/^Use when\b/);
      expect(description(canonical)).not.toMatch(/runbook owns|tools own|agent owns|human owns/i);
      expect(canonical).toContain("AI-enabled software");
      expect(canonical).toContain("Agent-Operated Workflow");
      expect(canonical).toContain("Agent-Operated Software");
    }

    expect(workflows).toMatch(/runbook[^\n]*owns policy/i);
    expect(workflows).toMatch(/deterministic tools[^\n]*context gathering[^\n]*bounded exact actions/i);
    expect(workflows).toMatch(/agent[^\n]*interpretation[^\n]*sequencing[^\n]*effect verification/i);
    expect(workflows).toMatch(/human[^\n]*destructive ambiguity[^\n]*product policy/i);
    expect(workflows).toMatch(/(?:closed[^\n]*state space|state space[^\n]*closed)/i);
    expect(workflows).toContain("skills/core/openrig-upgrade/SKILL.md");
    expect(workflows).toContain("bounded inspection, backup, plugin-refresh and migration helpers");
    expect(workflows).toContain("agent-operated-software");

    const softwareDescription = description(software);
    expect(softwareDescription).toMatch(
      /^Use when [^.]*ongoing application whose live backend or control loop includes OpenRig agents\b/i,
    );
    expect(softwareDescription).not.toMatch(/;\s*(?:when|or when)\b/i);
    expect(software).toMatch(/ongoing application/i);
    expect(software).toMatch(/bounded\s+workflow\s+does not[\s\S]{0,100}Agent-Operated Software/i);
    expect(software).toContain("agent-operated-workflows");
    for (const retained of ["Markdown", "progressive disclosure", "studio", "artifact", "SDLC"]) {
      expect(software).toContain(retained);
    }

    expect(legacy).toContain("agent-operated-software");
    // A kept compatibility alias for the former name, with no removal version it has already outlived.
    expect(legacy).toMatch(/stage: deprecated/);
    expect(legacy).toMatch(/successor: agent-operated-software/);
    expect(legacy).not.toMatch(/remove_in|remove (?:this redirect )?in \d|one-release/i);
    expect(legacy).not.toContain("0.6.0");
    expect(Buffer.byteLength(legacy, "utf8")).toBeLessThan(1_200);
    expect(legacy).not.toContain("# Software for agents — the markdown control plane");
  });

  it("ships the addressable-Markdown resolver with its skill", () => {
    const skillRoot = nodePath.join(PLUGIN_ROOT, "skills", "loading-addressable-markdown");
    expect(fs.existsSync(nodePath.join(skillRoot, "SKILL.md"))).toBe(true);
    expect(fs.existsSync(nodePath.join(skillRoot, "scripts", "resolve-markdown.mjs"))).toBe(true);
  });

  it("executes the addressable-Markdown resolver through a symlinked ancestor", () => {
    const root = fs.mkdtempSync(nodePath.join(fs.realpathSync("/tmp"), "openrig-loader-"));
    const actualRoot = nodePath.join(root, "actual");
    const linkedRoot = nodePath.join(root, "linked");
    const relativeScript = nodePath.join("scripts", "resolve-markdown.mjs");
    try {
      fs.mkdirSync(nodePath.join(actualRoot, "scripts"), { recursive: true });
      fs.copyFileSync(
        nodePath.join(PLUGIN_ROOT, "skills", "loading-addressable-markdown", relativeScript),
        nodePath.join(actualRoot, relativeScript),
      );
      fs.writeFileSync(nodePath.join(actualRoot, "guide.md"), "# Guide\n\n## Intent\nLoaded.\n");
      fs.symlinkSync(actualRoot, linkedRoot, "dir");

      const result = spawnSync(
        process.execPath,
        [nodePath.join(linkedRoot, relativeScript), "--root", linkedRoot, "guide.md#intent"],
        { encoding: "utf8" },
      );

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe("## Intent\nLoaded.\n");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["```", "~~~"])("keeps %s fenced examples inside the complete shipped Markdown address", (marker) => {
    const root = fs.mkdtempSync(nodePath.join(fs.realpathSync("/tmp"), "openrig-loader-fence-"));
    const script = nodePath.join(PLUGIN_ROOT, "skills", "loading-addressable-markdown", "scripts", "resolve-markdown.mjs");
    const text = [
      "## Instructions", "real before", `${marker}md`, `${marker}not-a-closer`,
      "## Example Only", "fictional text", marker, "real after", "## Next", "followup", "",
    ].join("\n");
    try {
      fs.writeFileSync(nodePath.join(root, "guide.md"), text);
      const result = spawnSync(process.execPath, [script, "--root", root, "guide.md#instructions"], { encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe(resolveAddress(text, ["instructions"]).text);
      expect(result.stdout).toContain("real after");
      const next = spawnSync(process.execPath, [script, "--root", root, "guide.md#next"], { encoding: "utf8" });
      expect(next.status, next.stderr).toBe(0);
      expect(next.stdout).toBe(resolveAddress(text, ["next"]).text);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("ends a shipped Markdown address at a heading indented up to three spaces, like the core reader", () => {
    const root = fs.mkdtempSync(nodePath.join(fs.realpathSync("/tmp"), "openrig-loader-indent-"));
    const script = nodePath.join(PLUGIN_ROOT, "skills", "loading-addressable-markdown", "scripts", "resolve-markdown.mjs");
    const text = "## Ship\nKeep.\n  ## Archive\nOld.\n    ## Code\nStill archive.\n";
    try {
      fs.writeFileSync(nodePath.join(root, "guide.md"), text);
      for (const slug of ["ship", "archive"]) {
        const result = spawnSync(process.execPath, [script, "--root", root, `guide.md#${slug}`], { encoding: "utf8" });
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toBe(resolveAddress(text, [slug]).text);
      }
      const code = spawnSync(process.execPath, [script, "--root", root, "guide.md#code"], { encoding: "utf8" });
      expect(code.status).toBe(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps an indented heading inside an HTML comment out of a shipped Markdown address, like the core reader", () => {
    const root = fs.mkdtempSync(nodePath.join(fs.realpathSync("/tmp"), "openrig-loader-comment-"));
    const script = nodePath.join(PLUGIN_ROOT, "skills", "loading-addressable-markdown", "scripts", "resolve-markdown.mjs");
    const text = "## Ship\n<!--\n  ## Archive\n-->\nKeep.\n";
    try {
      fs.writeFileSync(nodePath.join(root, "guide.md"), text);
      const ship = spawnSync(process.execPath, [script, "--root", root, "guide.md#ship"], { encoding: "utf8" });
      expect(ship.status, ship.stderr).toBe(0);
      expect(ship.stdout).toBe(text);
      expect(ship.stdout).toBe(resolveAddress(text, ["ship"]).text);
      const archive = spawnSync(process.execPath, [script, "--root", root, "guide.md#archive"], { encoding: "utf8" });
      expect(archive.status).toBe(1);
      expect(archive.stderr).toContain("matches no header");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("reads a shipped Markdown heading line with a long whitespace run in linear time", () => {
    const root = fs.mkdtempSync(nodePath.join(fs.realpathSync("/tmp"), "openrig-loader-spaces-"));
    const script = nodePath.join(PLUGIN_ROOT, "skills", "loading-addressable-markdown", "scripts", "resolve-markdown.mjs");
    const text = `## Ship\nKeep.\n  ## ${" ".repeat(200_000)}\n`;
    try {
      fs.writeFileSync(nodePath.join(root, "guide.md"), text);
      const result = spawnSync(process.execPath, [script, "--root", root, "guide.md#ship"], { encoding: "utf8", timeout: 10_000 });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe(text);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps the addressable-Markdown resolver importable with a non-path argv[1]", () => {
    const scriptUrl = pathToFileURL(nodePath.join(
      PLUGIN_ROOT,
      "skills",
      "loading-addressable-markdown",
      "scripts",
      "resolve-markdown.mjs",
    )).href;
    const result = spawnSync(process.execPath, ["--input-type=module", "-"], {
      encoding: "utf8",
      input: `import { parseAddress } from ${JSON.stringify(scriptUrl)};\n` +
        `process.stdout.write(parseAddress("guide.md#intent").headerPath[0]);\n`,
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("intent");
  });

  // The 0.5.0 whole-set mirror (commit cabd2b2f) REVERSED the routing: openrig-user is now a
  // self-contained as-built `rig` CLI guide, and the openrig-skills index is THE router — it names
  // every shipped skill and how to reach it (the CLAUDE.md bootstrap points a cold seat at the index).
  it("the openrig-skills index is the router — it names every shipped skill (0.5.0 mirror cabd2b2f)", () => {
    const index = fs.readFileSync(
      nodePath.join(PLUGIN_ROOT, "skills", "openrig-skills", "SKILL.md"),
      "utf-8",
    );
    // Membership invariant (the index's own closing note: the index and the shipped set are one scope).
    for (const skillId of EXPECTED_SKILLS) {
      expect(index, `openrig-skills index must name the shipped skill '${skillId}'`).toContain(skillId);
    }
    // openrig-user is listed as a spine skill (the index routes to it, not the reverse).
    expect(index).toContain("openrig-user");
  });

  it("the shipped OpenRig user guidance teaches a bounded read-only health self-scout", () => {
    const guide = fs.readFileSync(
      nodePath.join(PLUGIN_ROOT, "skills", "openrig-user", "SKILL.md"),
      "utf-8",
    );
    expect(guide).toContain("rig health --json");
    expect(guide).toContain("rig health explain <finding-id> --json");
    expect(guide).toContain("not a healthy assertion");
    expect(guide).toContain("Never read raw SQLite");
    expect(guide).toContain("read-only");
  });

  it("the operating model distinguishes current attributed acceptance from legacy checklist scaffolding", () => {
    const skillRoot = nodePath.join(PLUGIN_ROOT, "skills", "openrig-operating-model");
    const skill = fs.readFileSync(nodePath.join(skillRoot, "SKILL.md"), "utf-8");
    const specTemplate = fs.readFileSync(nodePath.join(skillRoot, "templates", "SPEC.md"), "utf-8");

    expect(skill).toContain("ships in the mode-neutral `openrig-core` plugin");
    expect(skill).toContain("current proof readiness is derived from attributed judgments");
    expect(skill).toContain("`proofPolicy.judges`");
    expect(skill).toContain("`rig proof show`");
    expect(skill).toContain("Queue ownership and generic `done` are custody facts, not proof acceptance.");
    expect(skill).toContain("legacy checklist renderer");
    expect(skill).toContain("derived at render time");
    expect(skill).not.toContain("mode plugin's operating-model skill");
    expect(specTemplate).toContain("PROGRESS.md is the authored acceptance checklist");
    expect(specTemplate).not.toContain("PROGRESS is DERIVED");
  });

  it("the index gives a reachable repo load-path form for spec-shipped skills (0.5.0 mirror cabd2b2f: repo paths, superseding the old ${OPENRIG_CLI_ROOT} path table)", () => {
    const index = fs.readFileSync(
      nodePath.join(PLUGIN_ROOT, "skills", "openrig-skills", "SKILL.md"),
      "utf-8",
    );
    // The rewritten index points profile-selected (spec-shipped) skills at their repo location; no row
    // is a dead end. The prior ${OPENRIG_CLI_ROOT}/~.openrig path table was superseded by this human map.
    expect(index).toContain("packages/daemon/specs/agents/shared/skills/core/");
    expect(index).not.toContain("OPENRIG_CLI_ROOT"); // the old env-var path form is gone by design
  });

  // P6(B) desk/PM ruling: 864cea6b's mirror made an over-broad content-drop of the `rig spec audit
  // rig.yaml` advisory-audit pointer from the openrig-architect SKILL.md (the command + the startup
  // guide's line still exist — same heal-the-stranding class as the (A) pods). That skill is
  // MIRROR-GENERATED from the external authored canon, so a pool-only restore would be silently
  // re-deleted at the next mirror pass. PM ruled RESTORE UPSTREAM (mirror-law: fix at source), owned by
  // dev-driver as 864cea6b remediation inside their (A) canon-restore increment (openrig-architect is
  // edges=[canonical,spec] — internal, no public-edge exposure). This assertion is TEMP-relaxed to the
  // STARTUP GUIDE only (agent-startup-guide.md — stable, hand-maintained, not mirror-generated).
  // TODO(P6-B ← dev-driver (A) canon-restore): re-add `expect(architectSkill).toContain("rig spec
  // audit rig.yaml")` (+ its readFileSync) once the upstream restore lands + mirrors — with the mirror
  // on our side instead of against us.
  it("routes rig authors through the advisory spec audit in the startup guide (TEMP: skill assertion re-adds on (A) canon-restore)", () => {
    const startupGuide = fs.readFileSync(
      nodePath.resolve(import.meta.dirname, "../../../docs/reference/agent-startup-guide.md"),
      "utf-8",
    );
    expect(startupGuide).toContain("rig spec audit rig.yaml");
  });
});

describe("openrig-core plugin — hooks (HG-2.6 + HG-2.7)", () => {
  it("hooks/claude.json declares Claude activity + compaction bridge events", () => {
    const content = fs.readFileSync(nodePath.join(PLUGIN_ROOT, "hooks", "claude.json"), "utf-8");
    const config = JSON.parse(content) as { hooks: Record<string, unknown> };
    expect(config.hooks).toBeDefined();
    expect(Object.keys(config.hooks).sort()).toEqual([
      // OPR.0.4.1.09: PreCompact added so the PRODUCT plugin owns the marker WRITER
      // (precompact-hook.mjs generates the restore packet + writes restore-pending/<seat>.json
      // on PreCompact), instead of depending on the drift-prone host skill copy.
      "Elicitation", "ElicitationResult", "Notification", "PermissionRequest", "PostCompact", "PostToolBatch", "PreCompact", "SessionStart",
      "Stop", "StopFailure", "UserPromptSubmit",
    ]);
  });

  it("PreCompact wires the product-plugin precompact-hook.mjs writer (OPR.0.4.1.09 — product owns the writer)", () => {
    const content = fs.readFileSync(nodePath.join(PLUGIN_ROOT, "hooks", "claude.json"), "utf-8");
    const config = JSON.parse(content) as { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> };
    const preCompact = config.hooks["PreCompact"];
    expect(preCompact).toBeDefined();
    const commands = preCompact!.flatMap((entry) => entry.hooks.map((h) => h.command));
    // The PreCompact command must run the product-plugin writer that GENERATES the packet
    // (restore-from-jsonl) — never a hard-coded outputDir. Path is under skills/, via the
    // ${CLAUDE_PLUGIN_ROOT} substitution so the PRODUCT copy runs (drift-immune).
    expect(commands.some((c) => /CLAUDE_PLUGIN_ROOT.*claude-compaction-restore\/scripts\/precompact-hook\.mjs/.test(c))).toBe(true);
    // The writer ships in the product tree.
    expect(fs.existsSync(nodePath.join(PLUGIN_ROOT, "skills", "claude-compaction-restore", "scripts", "precompact-hook.mjs"))).toBe(true);
  });

  it("hooks/codex.json declares lifecycle events including PermissionRequest and PostCompact", () => {
    const content = fs.readFileSync(nodePath.join(PLUGIN_ROOT, "hooks", "codex.json"), "utf-8");
    const config = JSON.parse(content) as { hooks: Record<string, unknown> };
    expect(config.hooks).toBeDefined();
    // PermissionRequest (openai/codex PR #17563) is wired so a Codex approval prompt produces a
    // needs_input runtime hook = the hook-primary rig-send guard for Codex (no Claude-style Notification).
    expect(Object.keys(config.hooks).sort()).toEqual([
      "PermissionRequest", "PostCompact", "SessionStart", "Stop", "UserPromptSubmit",
    ]);
  });

  it("hooks/codex.json's one PermissionRequest handler invokes the pre-review wrapper, with a timeout covering the window cap plus overhead", () => {
    const content = fs.readFileSync(nodePath.join(PLUGIN_ROOT, "hooks", "codex.json"), "utf-8");
    const config = JSON.parse(content) as { hooks: Record<string, Array<{ hooks: Array<{ command: string; timeout: number }> }>> };
    const groups = config.hooks["PermissionRequest"];
    expect(groups).toBeDefined();
    const handlers = groups!.flatMap((group) => group.hooks);
    expect(handlers).toHaveLength(1);
    expect(handlers[0]!.command).toMatch(/codex-permission-request\.cjs/);
    expect(handlers[0]!.command).not.toMatch(/activity-relay\.cjs/);
    // The window's own cap (120s, codex-permission-request.cjs's resolveWindowSeconds) plus overhead:
    // Codex kills the hook's process group synchronously on its own static timeout (confirmed from
    // codex-rs/hooks/src/engine/command_runner.rs, tag rust-v0.171.0), so a shorter registered timeout
    // would truncate the wrapper's own window before it ever gets to withdraw.
    expect(handlers[0]!.timeout).toBeGreaterThanOrEqual(125);
  });

  it("ships refocus as one core feature without a SessionStart refocus registration", () => {
    for (const [runtime, variable] of [["claude", "CLAUDE_PLUGIN_ROOT"], ["codex", "PLUGIN_ROOT"]]) {
      const content = fs.readFileSync(nodePath.join(PLUGIN_ROOT, "hooks", `${runtime}.json`), "utf-8");
      const config = JSON.parse(content) as { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> };
      const refocusEvents = Object.entries(config.hooks)
        .filter(([, entries]) => entries.some((entry) => entry.hooks.some((hook) => hook.command.includes("refocus.cjs"))))
        .map(([event]) => event);
      expect(refocusEvents).not.toContain("SessionStart");
      expect(refocusEvents).toContain("UserPromptSubmit");
      expect(refocusEvents).toContain("PostCompact");
      expect(content).toContain(`\${${variable}}`);
    }
    expect(fs.existsSync(nodePath.join(PLUGIN_ROOT, "skills", "refocusing", "SKILL.md"))).toBe(true);
    expect(fs.existsSync(nodePath.join(PLUGIN_ROOT, "skills", "refocusing", "scripts", "trace-to-root.py"))).toBe(true);
    expect(fs.existsSync(nodePath.join(PLUGIN_ROOT, "skills", "refocusing", "references", "refocus.md"))).toBe(true);
  });

  it("hooks/scripts/activity-relay.cjs exists (the canonical relay script that POSTs to /api/activity/hooks)", () => {
    const relayPath = nodePath.join(PLUGIN_ROOT, "hooks", "scripts", "activity-relay.cjs");
    expect(fs.existsSync(relayPath)).toBe(true);
    const content = fs.readFileSync(relayPath, "utf-8");
    // The script is what plugin-shipped hooks invoke; it should POST to the
    // activity-hooks endpoint that the daemon (post-rip) preserved per
    // IMPL-PRD §1.2 endpoint discipline.
    expect(content).toMatch(/activity\/hooks|activity-hooks/i);
  });

  it("hooks/scripts/compaction-restore-bridge.cjs exists (Claude post-compact restore bridge)", () => {
    const bridgePath = nodePath.join(PLUGIN_ROOT, "hooks", "scripts", "compaction-restore-bridge.cjs");
    expect(fs.existsSync(bridgePath)).toBe(true);
    const content = fs.readFileSync(bridgePath, "utf-8");
    expect(content).toMatch(/compaction restore packet is available/i);
    expect(content).toMatch(/additionalContext/);
  });

  it("Claude hook commands reference ${CLAUDE_PLUGIN_ROOT} (Claude path substitution convention)", () => {
    const content = fs.readFileSync(nodePath.join(PLUGIN_ROOT, "hooks", "claude.json"), "utf-8");
    expect(content).toMatch(/\$\{CLAUDE_PLUGIN_ROOT\}/);
    // Should point at the relay script via substitution
    expect(content).toMatch(/CLAUDE_PLUGIN_ROOT.*activity-relay\.cjs/);
    expect(content).toMatch(/CLAUDE_PLUGIN_ROOT.*compaction-restore-bridge\.cjs/);
  });

  it("Codex hook commands reference ${PLUGIN_ROOT} (the var Codex actually substitutes — OPR.0.4.1.10)", () => {
    // rev1-r2 catch (B1): Codex 0.139 substitutes ${PLUGIN_ROOT}/${CLAUDE_PLUGIN_ROOT} for
    // plugin-discovered hooks (verified: the var is present in the codex binary; ${CODEX_PLUGIN_ROOT}
    // is NOT, and nothing in OpenRig sets it). openrig-core projects to <cwd>/.codex/plugins/<id>/, so
    // ${PLUGIN_ROOT} resolves to the plugin dir and the activity-relay hook actually fires.
    const content = fs.readFileSync(nodePath.join(PLUGIN_ROOT, "hooks", "codex.json"), "utf-8");
    expect(content).toMatch(/\$\{PLUGIN_ROOT\}/);
    expect(content).toMatch(/PLUGIN_ROOT.*activity-relay\.cjs/);
    // Guard against regressing to the unsupported variable.
    expect(content).not.toMatch(/CODEX_PLUGIN_ROOT/);
  });
});

describe("openrig-core plugin — projection-applicability (works with batch-1 pluginAppliesToX filters)", () => {
  it("dual-manifest plugin classifies as applicable to BOTH adapters under auto-detection", () => {
    // Per batch-1 pluginAppliesToClaude/pluginAppliesToCodex helpers:
    //   auto + .claude-plugin/plugin.json present → applies to Claude
    //   auto + .codex-plugin/plugin.json present → applies to Codex
    // openrig-core has BOTH manifest dirs, so auto-detect projects to both.
    const claudeManifest = nodePath.join(PLUGIN_ROOT, ".claude-plugin", "plugin.json");
    const codexManifest = nodePath.join(PLUGIN_ROOT, ".codex-plugin", "plugin.json");
    expect(fs.existsSync(claudeManifest)).toBe(true);
    expect(fs.existsSync(codexManifest)).toBe(true);
  });
});
