import { describe, it, expect } from "vitest";
import { RigSpecCodec, LegacyRigSpecCodec } from "../src/domain/rigspec-codec.js";
import { RigSpecSchema, LegacyRigSpecSchema } from "../src/domain/rigspec-schema.js";
import type { RigSpec, LegacyRigSpec } from "../src/domain/types.js";

const VALID_RIG: RigSpec = {
  version: "0.2",
  name: "dev-rig",
  summary: "Dev rig",
  cultureFile: "culture.md",
  pods: [
    {
      id: "dev",
      label: "Development",
      members: [
        { id: "impl", agentRef: "local:agents/impl", profile: "tdd", runtime: "claude-code", cwd: "." },
        { id: "qa", agentRef: "local:agents/qa", profile: "reviewer", runtime: "codex", cwd: "." },
      ],
      edges: [{ kind: "can_observe", from: "qa", to: "impl" }],
    },
  ],
  edges: [],
};

describe("RigSpec codec (pod-aware)", () => {
  it("serialize -> parse -> validate round-trips", () => {
    const yaml = RigSpecCodec.serialize(VALID_RIG);
    const parsed = RigSpecCodec.parse(yaml);
    const validation = RigSpecSchema.validate(parsed);
    expect(validation.valid).toBe(true);

    const normalized = RigSpecSchema.normalize(parsed as Record<string, unknown>);
    expect(normalized.name).toBe("dev-rig");
    expect(normalized.cultureFile).toBe("culture.md");
    expect(normalized.pods).toHaveLength(1);
    expect(normalized.pods[0]!.members).toHaveLength(2);
    expect(normalized.pods[0]!.edges).toHaveLength(1);
  });

  it("round-trips explicit role orientation through rig, pod and member startup", () => {
    const spec = structuredClone(VALID_RIG);
    const startup = { files: [{ path: "role.md", orientation: "role" as const, deliveryHint: "send_text" as const, required: true, appliesOn: ["fresh_start" as const] }], actions: [] };
    spec.startup = startup;
    spec.pods[0].startup = startup;
    spec.pods[0].members[0].startup = startup;
    const parsed = RigSpecCodec.parse(RigSpecCodec.serialize(spec)) as Record<string, unknown>;
    expect(RigSpecSchema.validate(parsed).valid).toBe(true);
    const result = RigSpecSchema.normalize(parsed);
    for (const block of [result.startup, result.pods[0].startup, result.pods[0].members[0].startup]) {
      expect(block?.files[0].orientation).toBe("role");
    }
  });

  it("preserves pod/member/edge ordering", () => {
    const yaml = RigSpecCodec.serialize(VALID_RIG);
    const parsed = RigSpecCodec.parse(yaml) as Record<string, unknown>;
    const pods = parsed["pods"] as Array<Record<string, unknown>>;
    expect(pods[0]!["id"]).toBe("dev");
    const members = pods[0]!["members"] as Array<Record<string, unknown>>;
    expect(members[0]!["id"]).toBe("impl");
    expect(members[1]!["id"]).toBe("qa");
  });

  it("a rig's top-level label round-trips through serialize, parse and normalize, written after its name", () => {
    const yaml = RigSpecCodec.serialize({ ...VALID_RIG, label: "Build and check" });
    expect(yaml.split("\n").slice(0, 3)).toEqual(['version: "0.2"', "name: dev-rig", "label: Build and check"]);
    const parsed = RigSpecCodec.parse(yaml) as Record<string, unknown>;
    expect(RigSpecSchema.validate(parsed).valid).toBe(true);
    expect(RigSpecSchema.normalize(parsed).label).toBe("Build and check");
    expect(RigSpecCodec.serialize(VALID_RIG)).not.toMatch(/^label:/m);
  });

  it("culture_file round-trips through serialize/parse", () => {
    const yaml = RigSpecCodec.serialize(VALID_RIG);
    expect(yaml).toContain("culture_file: culture.md");
    const parsed = RigSpecCodec.parse(yaml) as Record<string, unknown>;
    expect(parsed["culture_file"]).toBe("culture.md");
  });

  it("member effort round-trips through serialize/parse/normalize", () => {
    const rigWithEffort: RigSpec = {
      version: "0.2",
      name: "effort-test",
      pods: [{
        id: "dev",
        label: "Dev",
        members: [{ id: "impl", agentRef: "local:agents/impl", profile: "tdd", runtime: "claude-code", cwd: ".", effort: "high" }],
        edges: [],
      }],
      edges: [],
    };

    const yaml = RigSpecCodec.serialize(rigWithEffort);
    expect(yaml).toContain("effort: high");
    const parsed = RigSpecCodec.parse(yaml) as Record<string, unknown>;
    const normalized = RigSpecSchema.normalize(parsed);
    expect(normalized.pods[0]!.members[0]!.effort).toBe("high");
  });

  it("member mechanic round-trips through serialize/parse/normalize", () => {
    const yaml = RigSpecCodec.serialize({
      ...VALID_RIG,
      pods: [{ ...VALID_RIG.pods[0]!, members: [{ ...VALID_RIG.pods[0]!.members[0]!, mechanic: "mech@dev-rig" }] }],
    });
    expect(yaml).toContain("mechanic: mech@dev-rig");
    const normalized = RigSpecSchema.normalize(RigSpecCodec.parse(yaml) as Record<string, unknown>);
    expect(normalized.pods[0]!.members[0]!.mechanic).toBe("mech@dev-rig");
  });

  it("loads YAML with member effort through validation, normalization, and serializes back", () => {
    const rawYaml = `
version: "0.2"
name: yaml-effort-rig
pods:
  - id: dev
    label: Development
    members:
      - id: seat-a
        agent_ref: local:agents/impl
        profile: tdd
        runtime: claude-code
        effort: low
        cwd: .
      - id: seat-b
        agent_ref: local:agents/qa
        profile: reviewer
        runtime: codex
        effort: xhigh
        cwd: .
    edges: []
edges: []
`;
    const parsed = RigSpecCodec.parse(rawYaml) as Record<string, unknown>;
    const val = RigSpecSchema.validate(parsed);
    expect(val.valid).toBe(true);

    const normalized = RigSpecSchema.normalize(parsed);
    expect(normalized.pods[0]!.members[0]!.effort).toBe("low");
    expect(normalized.pods[0]!.members[1]!.effort).toBe("xhigh");

    const reserialized = RigSpecCodec.serialize(normalized);
    expect(reserialized).toContain("effort: low");
    expect(reserialized).toContain("effort: xhigh");

    const reparsed = RigSpecCodec.parse(reserialized) as Record<string, unknown>;
    const renorm = RigSpecSchema.normalize(reparsed);
    expect(renorm.pods[0]!.members[0]!.effort).toBe("low");
    expect(renorm.pods[0]!.members[1]!.effort).toBe("xhigh");
  });

  // R1: continuity_policy nested booleans round-trip through serialize -> parse -> normalize
  it("continuity_policy nested booleans round-trip correctly", () => {
    const rigWithCp: RigSpec = {
      version: "0.2",
      name: "cp-test",
      pods: [{
        id: "dev",
        label: "Dev",
        continuityPolicy: {
          enabled: true,
          syncTriggers: ["pre_compaction", "manual"],
          artifacts: { sessionLog: true, restoreBrief: false, quiz: true },
          restoreProtocol: { peerDriven: true, verifyViaQuiz: false },
        },
        members: [{ id: "impl", agentRef: "local:agents/impl", profile: "tdd", runtime: "claude-code", cwd: "." }],
        edges: [],
      }],
      edges: [],
    };

    const yaml = RigSpecCodec.serialize(rigWithCp);
    const parsed = RigSpecCodec.parse(yaml) as Record<string, unknown>;
    const normalized = RigSpecSchema.normalize(parsed);

    const cp = normalized.pods[0]!.continuityPolicy!;
    expect(cp.enabled).toBe(true);
    expect(cp.syncTriggers).toEqual(["pre_compaction", "manual"]);
    expect(cp.artifacts!.sessionLog).toBe(true);
    expect(cp.artifacts!.restoreBrief).toBe(false);
    expect(cp.artifacts!.quiz).toBe(true);
    expect(cp.restoreProtocol!.peerDriven).toBe(true);
    expect(cp.restoreProtocol!.verifyViaQuiz).toBe(false);
  });

  it("legacy codec still serializes/parses old flat specs", () => {
    const legacySpec = {
      schemaVersion: 1, name: "test", version: "1.0",
      nodes: [{ id: "impl", runtime: "claude-code" }],
      edges: [],
    };
    const yaml = LegacyRigSpecCodec.serialize(legacySpec);
    expect(yaml).toContain("schema_version: 1");
    const parsed = LegacyRigSpecCodec.parse(yaml) as Record<string, unknown>;
    expect(parsed["name"]).toBe("test");
  });

  // Agent Starter v1 vertical M1 R2 — codec roundtrip for `starter_ref`.
  // Guard finding: the M1 R1 commit normalized snake-case input into
  // `member.starterRef` but the canonical pod-aware serializer never
  // wrote `starter_ref` back out. The forward-compat smoke at
  // pod-rigspec-instantiator was therefore a false proof. R2 fix: emit
  // `starter_ref` in `RigSpecCodec.serialize()` and assert the wire
  // shape end-to-end (serialize → parse → validate → normalize).
  it("starter_ref round-trips through serialize → parse → validate → normalize (R2)", () => {
    const spec: RigSpec = {
      ...VALID_RIG,
      pods: [
        {
          id: "dev",
          label: "Development",
          members: [
            {
              id: "impl",
              agentRef: "local:agents/impl",
              profile: "default",
              runtime: "claude-code",
              cwd: ".",
              starterRef: { name: "openrig-builder-base--claude-code" },
            },
          ],
          edges: [],
        },
      ],
    };

    // Serialize → wire shape MUST contain starter_ref:
    const yaml = RigSpecCodec.serialize(spec);
    expect(yaml).toContain("starter_ref:");
    expect(yaml).toContain("openrig-builder-base--claude-code");

    // Parse → validate
    const parsed = RigSpecCodec.parse(yaml);
    const validation = RigSpecSchema.validate(parsed);
    expect(validation.valid).toBe(true);
    expect(validation.errors).toEqual([]);

    // Normalize → starterRef preserved with the seed shape
    const normalized = RigSpecSchema.normalize(parsed);
    const member = normalized.pods[0]!.members[0]!;
    expect(member.starterRef).toEqual({ name: "openrig-builder-base--claude-code" });
  });

  it("starter_ref + session_source.mode='rebuild' both survive roundtrip (composition allowed)", () => {
    const spec: RigSpec = {
      ...VALID_RIG,
      pods: [
        {
          id: "dev",
          label: "Development",
          members: [
            {
              id: "impl",
              agentRef: "local:agents/impl",
              profile: "default",
              runtime: "claude-code",
              cwd: ".",
              starterRef: { name: "fixture-starter" },
              sessionSource: {
                mode: "rebuild",
                ref: { kind: "artifact_set", value: ["/tmp/fixture.md"] },
              },
            },
          ],
          edges: [],
        },
      ],
    };

    const yaml = RigSpecCodec.serialize(spec);
    expect(yaml).toContain("starter_ref:");
    expect(yaml).toContain("session_source:");
    expect(yaml).toContain("rebuild");

    const parsed = RigSpecCodec.parse(yaml);
    const validation = RigSpecSchema.validate(parsed);
    expect(validation.valid).toBe(true);

    const normalized = RigSpecSchema.normalize(parsed);
    const member = normalized.pods[0]!.members[0]!;
    expect(member.starterRef).toEqual({ name: "fixture-starter" });
    expect(member.sessionSource).toEqual({
      mode: "rebuild",
      ref: { kind: "artifact_set", value: ["/tmp/fixture.md"] },
    });
  });

  it("specs with no starter_ref roundtrip cleanly (no spurious field emitted)", () => {
    const yaml = RigSpecCodec.serialize(VALID_RIG);
    expect(yaml).not.toContain("starter_ref:");
  });

  it("member launch_wrapper round-trips non-empty argv, retains explicit [], and omits absent", () => {
    const argv = ["mtn", "sandbox", "exec", "", "--flag='quoted $VAR ;'", "--"];
    const withWrapper: RigSpec = {
      ...VALID_RIG,
      pods: [
        {
          id: "dev",
          label: "Development",
          members: [
            { id: "impl", agentRef: "local:agents/impl", profile: "tdd", runtime: "claude-code", cwd: "." },
            { id: "qa", agentRef: "local:agents/qa", profile: "reviewer", runtime: "codex", cwd: ".", launchWrapper: argv },
          ],
          edges: [],
        },
      ],
    };

    const yaml = RigSpecCodec.serialize(withWrapper);
    expect(yaml).toContain("launch_wrapper:");
    const parsed = RigSpecCodec.parse(yaml);
    expect(RigSpecSchema.validate(parsed)).toEqual({ valid: true, errors: [] });
    const normalized = RigSpecSchema.normalize(parsed as Record<string, unknown>);
    expect(normalized.pods[0]!.members[0]!.launchWrapper).toBeUndefined();
    expect(normalized.pods[0]!.members[1]!.launchWrapper).toEqual(argv);

    const withClear: RigSpec = {
      ...VALID_RIG,
      pods: [
        {
          id: "dev",
          label: "Development",
          members: [
            { id: "qa", agentRef: "local:agents/qa", profile: "reviewer", runtime: "pi", cwd: ".", launchWrapper: [] },
          ],
          edges: [],
        },
      ],
    };
    const clearYaml = RigSpecCodec.serialize(withClear);
    expect(clearYaml).toContain("launch_wrapper: []");
    const clearParsed = RigSpecCodec.parse(clearYaml);
    expect(RigSpecSchema.validate(clearParsed)).toEqual({ valid: true, errors: [] });
    expect(RigSpecSchema.normalize(clearParsed as Record<string, unknown>).pods[0]!.members[0]!.launchWrapper).toEqual([]);

    const defaultYaml = RigSpecCodec.serialize(VALID_RIG);
    expect(defaultYaml).not.toContain("launch_wrapper");
  });

  it("A codec round trip keeps a valid block, and `normalize` drops a malformed one without throwing.", () => {
    const yamlWith = (pool: string) => [
      "version: \"0.2\"", "name: pool-rig", "pods:", "  - id: dev", "    label: Dev", "    members:",
      "      - id: impl", "        agent_ref: local:agents/impl", "        profile: default", "        runtime: claude-code",
      "        cwd: .", `        pool: ${pool}`, "    edges: []", "edges: []", "",
    ].join("\n");

    const valid = RigSpecSchema.normalize(RigSpecCodec.parse(yamlWith("{ max: 3, dispatch_tag: \"role:impl\", cwd_template: \"/work/{rig}/{slot}\" }")) as Record<string, unknown>);
    const pool = valid.pods[0]!.members[0]!.pool;
    expect(pool).toEqual({ max: 3, min: 0, dispatchAfterSeconds: 60, idleGraceSeconds: 300, cooldownSeconds: 60,
      dispatchTag: "role:impl", cwdTemplate: "/work/{rig}/{slot}", drain: false });
    const again = RigSpecCodec.parse(RigSpecCodec.serialize(valid));
    expect(RigSpecSchema.validate(again)).toEqual({ valid: true, errors: [] });
    expect(RigSpecSchema.normalize(again as Record<string, unknown>).pods[0]!.members[0]!.pool).toEqual(pool);

    // every field away from its default, and dispatch_after_s != cooldown_s, so a swapped or fixed field shows
    const full = RigSpecSchema.normalize(RigSpecCodec.parse(yamlWith(
      "{ max: 5, min: 2, dispatch_after_s: 45, idle_grace_s: 120, cooldown_s: 90, dispatch_tag: \"role:qa\", cwd_template: \"/work/{slot}\", drain: true }",
    )) as Record<string, unknown>);
    const fullPool = full.pods[0]!.members[0]!.pool;
    expect(fullPool).toEqual({ max: 5, min: 2, dispatchAfterSeconds: 45, idleGraceSeconds: 120, cooldownSeconds: 90,
      dispatchTag: "role:qa", cwdTemplate: "/work/{slot}", drain: true });
    const fullAgain = RigSpecCodec.parse(RigSpecCodec.serialize(full));
    expect(RigSpecSchema.normalize(fullAgain as Record<string, unknown>).pods[0]!.members[0]!.pool).toEqual(fullPool);

    const malformed = RigSpecCodec.parse(yamlWith("{ max: 3, min: 5 }")) as Record<string, unknown>;
    let normalized!: RigSpec;
    expect(() => { normalized = RigSpecSchema.normalize(malformed); }).not.toThrow();
    expect(normalized.pods[0]!.members[0]!.pool).toBeUndefined();
    const written = RigSpecCodec.serialize(normalized);
    expect(written).not.toMatch(/^\s*pool:/m);
    expect(RigSpecSchema.validate(RigSpecCodec.parse(written))).toEqual({ valid: true, errors: [] });
  });

  it("A malformed block that refers to itself through a YAML alias is dropped without throwing, and what is kept for its node can be stored.", () => {
    const yaml = [
      "version: \"0.2\"", "name: alias-rig", "pods:", "  - id: dev", "    label: Dev", "    members:",
      "      - id: impl", "        agent_ref: local:agents/impl", "        profile: default", "        runtime: claude-code",
      "        cwd: .", "        pool: &loop", "          max: 1", "          again: *loop", "    edges: []", "edges: []", "",
    ].join("\n");
    const parsed = RigSpecCodec.parse(yaml) as Record<string, unknown>;
    expect(() => JSON.stringify(parsed)).toThrow(/circular/i);
    expect(RigSpecSchema.validate(parsed).valid).toBe(true);
    const member = RigSpecSchema.normalize(parsed).pods[0]!.members[0]!;
    expect(member.pool).toBeUndefined();
    expect(() => JSON.stringify(member)).not.toThrow();
  });

  it("`pool: {}` round-trips as the explicit clear, and a member without the key writes none.", () => {
    const withClear: RigSpec = { ...VALID_RIG, pods: [{ ...VALID_RIG.pods[0]!, members: [
      { id: "impl", agentRef: "local:agents/impl", profile: "tdd", runtime: "claude-code", cwd: ".", pool: null },
    ], edges: [] }] };
    const yaml = RigSpecCodec.serialize(withClear);
    expect(yaml).toContain("pool: {}");
    expect(RigSpecSchema.normalize(RigSpecCodec.parse(yaml) as Record<string, unknown>).pods[0]!.members[0]!.pool).toBeNull();
    expect(RigSpecCodec.serialize(VALID_RIG)).not.toMatch(/^\s*pool:/m);
  });
});

describe("LegacyRigSpecCodec", () => {
  it("legacy node effort round-trips through serialize/parse/normalize", () => {
    const legacyRig: LegacyRigSpec = {
      schemaVersion: 1,
      name: "legacy-effort-rig",
      version: "1.0.0",
      nodes: [
        {
          id: "worker",
          runtime: "claude-code",
          model: "claude-3-7-sonnet-20250219",
          effort: "high",
          cwd: "/workspace",
        },
      ],
      edges: [],
    };

    const yaml = LegacyRigSpecCodec.serialize(legacyRig);
    expect(yaml).toContain("effort: high");

    const parsed = LegacyRigSpecCodec.parse(yaml);
    const validation = LegacyRigSpecSchema.validate(parsed);
    expect(validation.valid).toBe(true);

    const normalized = LegacyRigSpecSchema.normalize(parsed);
    expect(normalized.nodes[0]!.effort).toBe("high");
  });

  it("legacy node launch_wrapper round-trips non-empty argv on Pi, Codex and Claude, retains explicit [], and omits absent", () => {
    const piArgv = ["mtn", "sandbox", "exec", "", "--flag='quoted $VAR ;'", "--"];
    const codexArgv = ["/usr/local/bin/codex-wrap", "--seat", "qa", "--"];
    const legacyWithWrapper: LegacyRigSpec = {
      schemaVersion: 1,
      name: "legacy-wrapper-rig",
      version: "1.0.0",
      nodes: [
        { id: "orch", runtime: "claude-code", cwd: "/workspace" },
        { id: "pi-worker", runtime: "pi", cwd: "/workspace", launchWrapper: piArgv },
        { id: "codex-worker", runtime: "codex", cwd: "/workspace", launchWrapper: codexArgv },
      ],
      edges: [],
    };

    const yaml = LegacyRigSpecCodec.serialize(legacyWithWrapper);
    expect(yaml).toContain("launch_wrapper:");
    const parsed = LegacyRigSpecCodec.parse(yaml);
    expect(LegacyRigSpecSchema.validate(parsed)).toEqual({ valid: true, errors: [] });
    const normalized = LegacyRigSpecSchema.normalize(parsed);
    expect(normalized.nodes[0]!.launchWrapper).toBeUndefined();
    expect("launchWrapper" in normalized.nodes[0]!).toBe(false);
    expect(normalized.nodes[1]!.launchWrapper).toEqual(piArgv);
    expect(normalized.nodes[2]!.launchWrapper).toEqual(codexArgv);

    const legacyWithClear: LegacyRigSpec = {
      schemaVersion: 1,
      name: "legacy-wrapper-clear-rig",
      version: "1.0.0",
      nodes: [
        { id: "pi-clear", runtime: "pi", cwd: "/workspace", launchWrapper: [] },
        { id: "codex-clear", runtime: "codex", cwd: "/workspace", launchWrapper: [] },
      ],
      edges: [],
    };
    const clearYaml = LegacyRigSpecCodec.serialize(legacyWithClear);
    expect(clearYaml).toContain("launch_wrapper: []");
    const clearParsed = LegacyRigSpecCodec.parse(clearYaml);
    expect(LegacyRigSpecSchema.validate(clearParsed)).toEqual({ valid: true, errors: [] });
    const clearNormalized = LegacyRigSpecSchema.normalize(clearParsed);
    expect(clearNormalized.nodes[0]!.launchWrapper).toEqual([]);
    expect(clearNormalized.nodes[1]!.launchWrapper).toEqual([]);

    const claudeArgv = ["/usr/local/bin/claude-wrap", "--seat", "claude", "--"];
    const claudeYaml = LegacyRigSpecCodec.serialize({ schemaVersion: 1, name: "legacy-claude-wrapper", version: "1.0.0",
      nodes: [{ id: "claude-worker", runtime: "claude-code", cwd: "/workspace", launchWrapper: claudeArgv }], edges: [] });
    const claudeParsed = LegacyRigSpecCodec.parse(claudeYaml);
    expect(LegacyRigSpecSchema.validate(claudeParsed)).toEqual({ valid: true, errors: [] });
    expect(LegacyRigSpecSchema.normalize(claudeParsed).nodes[0]!.launchWrapper).toEqual(claudeArgv);

    const defaultYaml = LegacyRigSpecCodec.serialize({
      schemaVersion: 1,
      name: "legacy-no-wrapper",
      version: "1.0.0",
      nodes: [{ id: "worker", runtime: "codex", cwd: "/workspace" }],
      edges: [],
    });
    expect(defaultYaml).not.toContain("launch_wrapper");
  });
});
