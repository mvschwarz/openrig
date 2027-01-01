import { describe, it, expect } from "vitest";
import { parseAgentSpec, validateAgentSpec, normalizeAgentSpec } from "../src/domain/agent-manifest.js";

const VALID_SPEC = `
version: "0.2"
name: implementer
summary: Single-agent blueprint for code implementation work

imports:
  - ref: local:agents/acme-standards
    version: "1.0.0"

defaults:
  runtime: claude-code
  model: claude-sonnet-4.5
  lifecycle:
    execution_mode: interactive_resident
    compaction_strategy: pod_continuity
    restore_policy: resume_if_possible

startup:
  files:
    - path: startup/base/operating-model.md
      delivery_hint: auto
    - path: startup/base/repo-contract.md
  actions:
    - type: slash_command
      value: /rename implementer
      phase: after_ready
      applies_on: [fresh_start]
      idempotent: true

resources:
  skills:
    - id: deep-pr-review
      path: skills/workflows/deep-pr-review
  guidance:
    - id: tdd-rules
      path: guidance/tdd-rules.md
      target: claude_md
      merge: managed_block
  subagents:
    - id: diff-auditor
      path: subagents/diff-auditor.yaml
  plugins:
    - id: openrig-core
      source:
        kind: local
        path: ~/.openrig/plugins/openrig-core
  runtime_resources:
    - id: codex-review-toolbar
      path: extensions/codex-review-toolbar/
      runtime: codex
      type: plugin

profiles:
  tdd:
    summary: TDD loop
    preferences:
      model: claude-opus-4.1
    startup:
      files:
        - path: startup/profiles/tdd-loop.md
          delivery_hint: auto
      actions: []
    lifecycle:
      execution_mode: interactive_resident
      compaction_strategy: pod_continuity
      restore_policy: resume_if_possible
    uses:
      skills: [deep-pr-review, acme-standards:repo-rules]
      guidance: [tdd-rules]
      subagents: [diff-auditor]
      plugins: [openrig-core]
      runtime_resources: []
`;

describe("AgentSpec manifest parser + validator", () => {
  it("advises on malformed selections and normalizes scalar IDs", () => {
    const base = { name: "example", version: "1.0" };
    expect(validateAgentSpec({ ...base, profiles: { default: { uses: "skills" } } }).advisories)
      .toContain("profiles.default.uses: expected an object; ignored");
    for (const category of ["skills", "guidance", "subagents", "plugins", "runtime_resources"]) {
      const result = validateAgentSpec({ ...base, profiles: { default: { uses: { [category]: "review" } } } });
      expect(result.valid).toBe(true);
      expect(result.advisories).toContain(`profiles.default.uses.${category}: scalar ID accepted; use a list instead`);
    }
    const invalidEntry = validateAgentSpec({ ...base, profiles: { default: { uses: { skills: [null, ""] } } } });
    expect(invalidEntry.advisories).toEqual([
      "profiles.default.uses.skills[0]: expected a non-empty resource ID; a member using this profile fails to launch",
      "profiles.default.uses.skills[1]: expected a non-empty resource ID; a member using this profile fails to launch",
    ]);
    expect(invalidEntry.valid).toBe(true);
    for (const malformed of ["", 42, false, { id: "review" }]) {
      const result = validateAgentSpec({ ...base, profiles: { default: { uses: { skills: malformed } } } });
      expect(result.valid).toBe(true);
      expect(result.advisories).toContain("profiles.default.uses.skills: expected an array of resource IDs; ignored");
    }
    expect(normalizeAgentSpec({ ...base, profiles: { default: { uses: { skills: [null, ""] } } } }).profiles["default"]!.uses.skills).toEqual([null, ""]);
    expect(validateAgentSpec({ ...base, profiles: { default: { uses: { skills: ["review"] } } } }).valid).toBe(true);
    expect(validateAgentSpec({ ...base, profiles: { default: { uses: null }, other: { uses: { skills: null } } } }).valid).toBe(true);
    expect(validateAgentSpec({ ...base, profiles: { default: { uses: [] } } }).valid).toBe(true);
    expect(validateAgentSpec({ ...base, profiles: { default: { uses: ["review"] } } }).valid).toBe(true);
    const raw = { ...base, profiles: { default: { uses: { skills: "review", guidance: "guide", subagents: "agent", plugins: "plugin", runtime_resources: "runtime" } } } };
    expect(normalizeAgentSpec(raw).profiles["default"]!.uses).toEqual({ skills: ["review"], guidance: ["guide"], subagents: ["agent"], plugins: ["plugin"], runtimeResources: ["runtime"] });
  });

  it("advises on an unknown uses key, keeps the spec valid, and selects nothing from it", () => {
    const base = { name: "example", version: "1.0" };
    const raw = { ...base, profiles: { default: { uses: { skils: ["review"] } } } };
    const result = validateAgentSpec(raw);
    expect(result.valid).toBe(true);
    expect(result.advisories).toEqual(["profiles.default.uses.skils: unknown key ignored; known keys are skills, guidance, subagents, plugins, runtime_resources"]);
    expect(normalizeAgentSpec(raw).profiles["default"]!.uses.skills).toEqual([]);
  });

  it("gives no unknown-key advisory for the five known uses keys", () => {
    const result = validateAgentSpec({ name: "example", version: "1.0",
      profiles: { default: { uses: { skills: [], guidance: [], subagents: [], plugins: [], runtime_resources: [] } } } });
    expect(result.valid).toBe(true);
    expect(result.advisories).toBeUndefined();
  });

  it("keeps the legacy uses.hooks key an error, without a second unknown-key advisory", () => {
    const result = validateAgentSpec({ name: "example", version: "1.0", profiles: { default: { uses: { hooks: ["h"] } } } });
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.startsWith("profiles.default.uses.hooks: removed"))).toBe(true);
    expect(result.advisories ?? []).not.toContainEqual(expect.stringContaining("uses.hooks: unknown key"));
  });

  // T1: valid agent.yaml parses and normalizes with correct defaults
  it("valid spec parses, validates, and normalizes", () => {
    const raw = parseAgentSpec(VALID_SPEC);
    const validation = validateAgentSpec(raw);
    expect(validation.valid).toBe(true);
    expect(validation.errors).toEqual([]);

    const spec = normalizeAgentSpec(raw);
    expect(spec.name).toBe("implementer");
    expect(spec.version).toBe("0.2");
    expect(spec.imports).toHaveLength(1);
    expect(spec.imports[0]!.ref).toBe("local:agents/acme-standards");
    expect(spec.startup.files).toHaveLength(2);
    // Defaults applied
    expect(spec.startup.files[0]!.deliveryHint).toBe("auto");
    expect(spec.startup.files[1]!.deliveryHint).toBe("auto"); // defaulted
    expect(spec.startup.files[0]!.required).toBe(true);
    expect(spec.startup.files[0]!.appliesOn).toEqual(["fresh_start", "restore"]); // defaulted
    expect(spec.resources.skills).toHaveLength(1);
    expect(spec.resources.runtimeResources).toHaveLength(1);
    expect(spec.profiles["tdd"]).toBeDefined();
    expect(spec.profiles["tdd"]!.uses.skills).toContain("deep-pr-review");
    expect(spec.profiles["tdd"]!.uses.skills).toContain("acme-standards:repo-rules");
    expect(spec.profiles["tdd"]!.uses.guidance).toEqual(["tdd-rules"]);
    expect(spec.profiles["tdd"]!.uses.subagents).toEqual(["diff-auditor"]);
    expect(spec.profiles["tdd"]!.uses.plugins).toEqual(["openrig-core"]);
    expect(spec.defaults?.lifecycle?.executionMode).toBe("interactive_resident");
  });

  // T2: missing name or version fails with both errors
  it("missing name or version fails with both errors reported", () => {
    const raw = parseAgentSpec("summary: no name or version");
    const result = validateAgentSpec(raw);
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("name"))).toBe(true);
    expect(result.errors.some((e) => e.includes("version"))).toBe(true);
  });

  // T3a: remote import source rejected
  it("remote import source (github:) is rejected", () => {
    const raw = parseAgentSpec(`
name: test
version: "1.0"
imports:
  - ref: github:foo/bar
`);
    const result = validateAgentSpec(raw);
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toMatch(/must start with "local:" or "path:"/);
  });

  // T3b: local:/abs/path rejected
  it("local: with absolute path is rejected", () => {
    const raw = parseAgentSpec(`
name: test
version: "1.0"
imports:
  - ref: "local:/abs/path"
`);
    const result = validateAgentSpec(raw);
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toMatch(/local:.*relative path/);
  });

  // T3c: path:relative/file rejected
  it("path: with relative path is rejected", () => {
    const raw = parseAgentSpec(`
name: test
version: "1.0"
imports:
  - ref: "path:relative/file"
`);
    const result = validateAgentSpec(raw);
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toMatch(/path:.*absolute path/);
  });

  it("path: with traversal segments is rejected", () => {
    // Single-quoted YAML scalars preserve backslashes literally, so the Windows-shaped
    // spelling reaches the validator instead of failing as an invalid YAML escape.
    for (const ref of ["path:/opt/agents/../secret", "path:C:/agents/../secret", "path:/opt/agents\\..\\secret"]) {
      const scalar = ref.includes("\\") ? `'${ref}'` : `"${ref}"`;
      const result = validateAgentSpec(parseAgentSpec(`name: test\nversion: "1.0"\nimports:\n  - ref: ${scalar}\n`));
      expect(result.valid, ref).toBe(false);
      expect(result.errors[0], ref).toMatch(/path:.*traversal/);
    }
  });

  it("path: with a leading backslash is not accepted as a POSIX absolute path", () => {
    const result = validateAgentSpec(parseAgentSpec("name: test\nversion: \"1.0\"\nimports:\n  - ref: 'path:\\agents\\foo'\n"));
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toMatch(/path:.*absolute path/);
  });

  it("path: drive-relative spelling is rejected as not absolute", () => {
    const result = validateAgentSpec(parseAgentSpec('name: test\nversion: "1.0"\nimports:\n  - ref: "path:C:agents/foo"\n'));
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toMatch(/path:.*absolute path/);
  });

  // T4: version range rejected
  it("version range string is rejected", () => {
    const raw = parseAgentSpec(`
name: test
version: "1.0"
imports:
  - ref: local:agents/foo
    version: "^1.0.0"
`);
    const result = validateAgentSpec(raw);
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toMatch(/version ranges are not supported/);
  });

  // T5: shell startup action rejected
  it("shell startup action is rejected", () => {
    const raw = parseAgentSpec(`
name: test
version: "1.0"
startup:
  actions:
    - type: shell
      value: "npm install"
      idempotent: true
`);
    const result = validateAgentSpec(raw);
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toMatch(/shell.*not supported/);
  });

  // T5b: missing idempotent field rejected
  it("missing idempotent field on startup action is rejected", () => {
    const raw = parseAgentSpec(`
name: test
version: "1.0"
startup:
  actions:
    - type: slash_command
      value: /test
      phase: after_ready
`);
    const result = validateAgentSpec(raw);
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("idempotent") && e.includes("required"))).toBe(true);
  });

  // T5c: restore + idempotent=false rejected
  it("non-idempotent action with restore in applies_on is rejected", () => {
    const raw = parseAgentSpec(`
name: test
version: "1.0"
startup:
  actions:
    - type: slash_command
      value: /setup
      phase: after_ready
      idempotent: false
      applies_on: [fresh_start, restore]
`);
    const result = validateAgentSpec(raw);
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toMatch(/non-idempotent.*must not apply on restore/);
  });

  // T5d: non-idempotent action with fresh_start only accepted
  it("non-idempotent action with fresh_start only is accepted", () => {
    const raw = parseAgentSpec(`
name: test
version: "1.0"
startup:
  actions:
    - type: slash_command
      value: /setup
      phase: after_ready
      idempotent: false
      applies_on: [fresh_start]
`);
    const result = validateAgentSpec(raw);
    expect(result.valid).toBe(true);
  });

  // T6: wake_on_demand rejected
  it("wake_on_demand execution mode is rejected", () => {
    const raw = parseAgentSpec(`
name: test
version: "1.0"
defaults:
  lifecycle:
    execution_mode: wake_on_demand
`);
    const result = validateAgentSpec(raw);
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toMatch(/wake_on_demand.*not supported/);
  });

  // T7a: invalid compaction strategy rejected
  it("invalid compaction strategy is rejected", () => {
    const raw = parseAgentSpec(`
name: test
version: "1.0"
defaults:
  lifecycle:
    compaction_strategy: bogus
`);
    const result = validateAgentSpec(raw);
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toMatch(/compaction_strategy/);
  });

  // T7b: custom_prompt compaction strategy rejected
  it("custom_prompt compaction strategy is rejected", () => {
    const raw = parseAgentSpec(`
name: test
version: "1.0"
defaults:
  lifecycle:
    compaction_strategy: custom_prompt
`);
    const result = validateAgentSpec(raw);
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toMatch(/custom_prompt.*not supported/);
  });

  // T8: path traversal in resource path rejected (forward + backslash)
  it("path traversal in resource path is rejected", () => {
    // Forward slash traversal
    const raw1 = parseAgentSpec("name: test\nversion: '1.0'\nresources:\n  skills:\n    - id: evil\n      path: '../escape/evil.md'");
    expect(validateAgentSpec(raw1).valid).toBe(false);
    expect(validateAgentSpec(raw1).errors[0]).toMatch(/path traversal/);

    // Backslash traversal — inject directly into parsed object to avoid YAML escape issues
    const raw2 = { name: "test", version: "1.0", resources: { skills: [{ id: "evil", path: "..\\escape\\evil.md" }] } };
    expect(validateAgentSpec(raw2).valid).toBe(false);
    expect(validateAgentSpec(raw2).errors[0]).toMatch(/path traversal/);
  });

  // T8b: absolute resource path rejected (Unix + Windows)
  it("absolute resource path is rejected", () => {
    // Unix absolute
    const raw1 = parseAgentSpec("name: test\nversion: '1.0'\nresources:\n  skills:\n    - id: evil\n      path: /tmp/evil.md");
    expect(validateAgentSpec(raw1).valid).toBe(false);
    expect(validateAgentSpec(raw1).errors[0]).toMatch(/absolute paths are not allowed/);

    // Windows drive letter — inject directly
    const raw2 = { name: "test", version: "1.0", resources: { skills: [{ id: "evil", path: "C:\\evil.md" }] } };
    expect(validateAgentSpec(raw2).valid).toBe(false);
    expect(validateAgentSpec(raw2).errors[0]).toMatch(/absolute paths are not allowed/);
  });

  // T9: path traversal in startup file path rejected
  it("path traversal in startup file path is rejected", () => {
    // Forward slash
    const raw1 = parseAgentSpec("name: test\nversion: '1.0'\nstartup:\n  files:\n    - path: '../evil.md'");
    expect(validateAgentSpec(raw1).valid).toBe(false);
    expect(validateAgentSpec(raw1).errors[0]).toMatch(/path traversal/);

    // Backslash — inject directly
    const raw2 = { name: "test", version: "1.0", startup: { files: [{ path: "..\\evil.md" }] } };
    expect(validateAgentSpec(raw2).valid).toBe(false);
    expect(validateAgentSpec(raw2).errors[0]).toMatch(/path traversal/);
  });

  // T9b: absolute startup file path rejected
  it("absolute startup file path is rejected", () => {
    const raw = parseAgentSpec(`
name: test
version: "1.0"
startup:
  files:
    - path: /etc/passwd
`);
    const result = validateAgentSpec(raw);
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toMatch(/absolute paths are not allowed/);
  });

  // T10: duplicate resource ids in one category fail
  it("duplicate resource ids in one category fail", () => {
    const raw = parseAgentSpec(`
name: test
version: "1.0"
resources:
  skills:
    - id: foo
      path: skills/foo
    - id: foo
      path: skills/foo2
`);
    const result = validateAgentSpec(raw);
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toMatch(/duplicate id "foo"/);
  });

  // Skills can be discovered later; other undeclared local resources still fail.
  it("profile uses: defers skill lookup but rejects missing guidance", () => {
    const raw = parseAgentSpec(`
name: test
version: "1.0"
resources:
  skills:
    - id: local-skill
      path: skills/local
profiles:
  main:
    uses:
      skills: [missing-skill, imported-ns:remote-skill]
      guidance: [missing-guidance]
`);
    const result = validateAgentSpec(raw);
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes('"missing-guidance" not found'))).toBe(true);
    expect(result.errors.some((e) => e.includes("missing-skill"))).toBe(false);
    // Qualified "imported-ns:remote-skill" should NOT produce an error
    expect(result.errors.some((e) => e.includes("imported-ns:remote-skill"))).toBe(false);
  });

  it("profile uses: imported unqualified skill is allowed when imports are declared", () => {
    const raw = parseAgentSpec(`
name: test
version: "1.0"
imports:
  - ref: local:../shared
resources:
  skills: []
profiles:
  default:
    uses:
      skills: [openrig-user]
      guidance: []
      subagents: []
      plugins: []
      runtime_resources: []
`);
    const result = validateAgentSpec(raw);
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
  });

  // T12: runtime_resources without runtime field fail
  it("runtime_resources without runtime field fail", () => {
    const raw = parseAgentSpec(`
name: test
version: "1.0"
resources:
  runtime_resources:
    - id: foo
      path: extensions/foo
      type: plugin
`);
    const result = validateAgentSpec(raw);
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toMatch(/runtime.*required/);
  });

  it("runtime_resources without type field fail", () => {
    const raw = parseAgentSpec(`
name: test
version: "1.0"
resources:
  runtime_resources:
    - id: foo
      path: extensions/foo
      runtime: claude-code
`);
    const result = validateAgentSpec(raw);
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toMatch(/type.*required/);
  });

  // T13: multiple errors reported together (including invalid enums)
  it("multiple validation errors reported together", () => {
    const raw = parseAgentSpec(`
name: test
version: "1.0"
startup:
  files:
    - path: startup/test.md
      delivery_hint: bogus
  actions:
    - type: slash_command
      value: /test
      phase: before_ready
      idempotent: true
      applies_on: [rehydrate]
defaults:
  lifecycle:
    execution_mode: wake_on_demand
`);
    const result = validateAgentSpec(raw);
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThanOrEqual(4);
    expect(result.errors.some((e) => e.includes("delivery_hint"))).toBe(true);
    expect(result.errors.some((e) => e.includes("phase"))).toBe(true);
    expect(result.errors.some((e) => e.includes("applies_on") && e.includes("rehydrate"))).toBe(true);
    expect(result.errors.some((e) => e.includes("wake_on_demand"))).toBe(true);
  });

  // T14a: startup.files as object (not array) is rejected
  it("startup.files as object instead of array is rejected", () => {
    const raw = parseAgentSpec(`
name: test
version: "1.0"
startup:
  files:
    path: startup/test.md
`);
    const result = validateAgentSpec(raw);
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("files") && e.includes("array"))).toBe(true);
  });

  // T14b: profiles as array is rejected
  it("profiles as array instead of map is rejected", () => {
    const raw = parseAgentSpec(`
name: test
version: "1.0"
profiles:
  - name: tdd
`);
    const result = validateAgentSpec(raw);
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("profiles") && e.includes("map"))).toBe(true);
  });

  // T14: parse -> validate -> normalize is deterministic
  it("parse -> validate -> normalize is deterministic", () => {
    const raw1 = parseAgentSpec(VALID_SPEC);
    const raw2 = parseAgentSpec(VALID_SPEC);
    const v1 = validateAgentSpec(raw1);
    const v2 = validateAgentSpec(raw2);
    expect(v1).toEqual(v2);
    const n1 = normalizeAgentSpec(raw1);
    const n2 = normalizeAgentSpec(raw2);
    expect(n1).toEqual(n2);
  });

  // Per-seat silence-window-seconds override.
  // The AgentSpec parser preserves `profile.activity.silenceWindowSeconds`
  // through normalization. Currently inert (the live poller uses the
  // global 3s default); retained for a future per-seat-poller decision.
  // Both YAML conventions (snake_case + camelCase) are accepted.
  describe("profile.activity.silenceWindowSeconds normalization (slice 15 HG-7)", () => {
    const baseSpec = (activityBlock: string) => `
name: test-agent
version: "1.0"
profiles:
  default:
    uses:
      skills: []
      guidance: []
      subagents: []
      plugins: []
      runtime_resources: []
${activityBlock}
`;

    it("accepts a valid integer override (snake_case yaml form)", () => {
      const raw = parseAgentSpec(baseSpec(`    activity:\n      silence_window_seconds: 7`));
      const spec = normalizeAgentSpec(raw);
      expect(spec.profiles["default"]!.activity?.silenceWindowSeconds).toBe(7);
    });

    it("accepts a valid integer override (camelCase form)", () => {
      const raw = parseAgentSpec(baseSpec(`    activity:\n      silenceWindowSeconds: 12`));
      const spec = normalizeAgentSpec(raw);
      expect(spec.profiles["default"]!.activity?.silenceWindowSeconds).toBe(12);
    });

    it("accepts boundary values 1 and 3600", () => {
      const lo = normalizeAgentSpec(parseAgentSpec(baseSpec(`    activity:\n      silence_window_seconds: 1`)));
      expect(lo.profiles["default"]!.activity?.silenceWindowSeconds).toBe(1);
      const hi = normalizeAgentSpec(parseAgentSpec(baseSpec(`    activity:\n      silence_window_seconds: 3600`)));
      expect(hi.profiles["default"]!.activity?.silenceWindowSeconds).toBe(3600);
    });

    it("drops out-of-range values (0, 3601, -1) so the launcher default applies", () => {
      const zero = normalizeAgentSpec(parseAgentSpec(baseSpec(`    activity:\n      silence_window_seconds: 0`)));
      expect(zero.profiles["default"]!.activity).toBeUndefined();
      const tooBig = normalizeAgentSpec(parseAgentSpec(baseSpec(`    activity:\n      silence_window_seconds: 3601`)));
      expect(tooBig.profiles["default"]!.activity).toBeUndefined();
      const negative = normalizeAgentSpec(parseAgentSpec(baseSpec(`    activity:\n      silence_window_seconds: -1`)));
      expect(negative.profiles["default"]!.activity).toBeUndefined();
    });

    it("drops non-integer values (3.5, NaN, Infinity)", () => {
      const fractional = normalizeAgentSpec(parseAgentSpec(baseSpec(`    activity:\n      silence_window_seconds: 3.5`)));
      expect(fractional.profiles["default"]!.activity).toBeUndefined();
      const nan = normalizeAgentSpec(parseAgentSpec(baseSpec(`    activity:\n      silence_window_seconds: .nan`)));
      expect(nan.profiles["default"]!.activity).toBeUndefined();
      const inf = normalizeAgentSpec(parseAgentSpec(baseSpec(`    activity:\n      silence_window_seconds: .inf`)));
      expect(inf.profiles["default"]!.activity).toBeUndefined();
    });

    it("drops non-numeric values ('seven', null) — typesafe at the parser boundary", () => {
      const stringy = normalizeAgentSpec(parseAgentSpec(baseSpec(`    activity:\n      silence_window_seconds: "seven"`)));
      expect(stringy.profiles["default"]!.activity).toBeUndefined();
      const empty = normalizeAgentSpec(parseAgentSpec(baseSpec(`    activity: {}`)));
      expect(empty.profiles["default"]!.activity).toBeUndefined();
    });

    it("absent activity block → spec.profiles.default.activity is undefined (launcher default applies)", () => {
      const raw = normalizeAgentSpec(parseAgentSpec(baseSpec(``)));
      expect(raw.profiles["default"]!.activity).toBeUndefined();
    });
  });
});

// ─── OPR.0.5.6.20 P3 — compaction_strategy wiring (locked A1 compat rule) ───────
// RED-FIRST: committed at pristine base f7301d6ba before the implementation commit.
// At base: the four new values REJECT (closed old set), the alias cases carry no
// advisory, and normalize emits the old spelling — each labeled per-case below.

describe("compaction_strategy — S20 four-mode wiring + A1 compat (OPR.0.5.6.20)", () => {
  const specWithStrategy = (v: string) => `
version: "0.2"
name: s20-fixture
defaults:
  runtime: claude-code
  lifecycle:
    compaction_strategy: ${v}
profiles:
  default: {}
`;

  it("accepts all four new canonical values (RED at base: closed-set rejection)", () => {
    for (const v of ["default-compaction", "managed-compaction", "handover", "apprentice-handover"]) {
      const result = validateAgentSpec(parseAgentSpec(specWithStrategy(v)));
      expect(result.errors).toEqual([]);
      expect(result.valid).toBe(true);
    }
  });

  it("harness_native: deprecated alias — validates WITH advisory, normalizes to default-compaction (RED at base: no advisory, old spelling normalized)", () => {
    const raw = parseAgentSpec(specWithStrategy("harness_native"));
    const result = validateAgentSpec(raw);
    expect(result.valid).toBe(true);
    expect((result.advisories ?? []).join(" ")).toMatch(/harness_native.*deprecated.*default-compaction/);
    const spec = normalizeAgentSpec(raw);
    expect(spec.defaults.lifecycle.compactionStrategy).toBe("default-compaction");
  });

  it("pod_continuity: deprecated alias — validates WITH advisory, normalizes to handover (RED at base: no advisory, old spelling normalized)", () => {
    const raw = parseAgentSpec(specWithStrategy("pod_continuity"));
    const result = validateAgentSpec(raw);
    expect(result.valid).toBe(true);
    expect((result.advisories ?? []).join(" ")).toMatch(/pod_continuity.*deprecated.*handover/);
    const spec = normalizeAgentSpec(raw);
    expect(spec.defaults.lifecycle.compactionStrategy).toBe("handover");
  });

  it("custom_prompt rejection is byte-identical to the shipped teaching error (regression floor — green at base)", () => {
    const result = validateAgentSpec(parseAgentSpec(specWithStrategy("custom_prompt")));
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes('"custom_prompt" is not supported in v1'))).toBe(true);
  });

  it("unknown values reject with a teaching error naming the CURRENT vocabulary (RED at base: error names only the old set)", () => {
    const result = validateAgentSpec(parseAgentSpec(specWithStrategy("yolo-mode")));
    expect(result.valid).toBe(false);
    expect(result.errors.join(" ")).toMatch(/default-compaction/);
  });

  it("unspecified normalizes to default-compaction — today's behavior under the new name, F-6 authority (RED at base: harness_native)", () => {
    const raw = parseAgentSpec(`
version: "0.2"
name: s20-fixture
defaults:
  runtime: claude-code
profiles:
  default: {}
`);
    const spec = normalizeAgentSpec(raw);
    expect(spec.defaults.lifecycle.compactionStrategy).toBe("default-compaction");
  });
});

describe("continuity mechanic — AgentSpec lifecycle ingress (S20 A7/A8)", () => {
  const specWithMechanic = (value: string) => `
version: "0.2"
name: mechanic-fixture
defaults:
  runtime: claude-code
  lifecycle:
    compaction_strategy: apprentice-handover
    mechanic: ${value}
profiles:
  default: {}
`;

  it("accepts a canonical cross-rig seat address and preserves it", () => {
    const raw = parseAgentSpec(specWithMechanic("operator-agent@kernel"));
    expect(validateAgentSpec(raw).valid).toBe(true);
    expect(normalizeAgentSpec(raw).defaults?.lifecycle?.mechanic).toBe("operator-agent@kernel");
  });

  it("rejects a non-canonical mechanic address with a field-shaped error", () => {
    const result = validateAgentSpec(parseAgentSpec(specWithMechanic("operator-agent")));
    expect(result.valid).toBe(false);
    expect(result.errors.join(" ")).toMatch(/lifecycle\.mechanic.*canonical.*seat@rig/i);
  });
});

// ─── Effort advisory — defaults + profile preferences (mirrors member-level) ─
describe("effort advisory — non-string value in defaults and profile preferences", () => {
  it("defaults.effort: non-string value produces advisory and spec remains valid", () => {
    const raw = parseAgentSpec(`
version: "0.2"
name: effort-advisory-fixture
defaults:
  runtime: claude-code
  effort: 42
profiles:
  default: {}
`);
    const result = validateAgentSpec(raw);
    expect(result.valid).toBe(true);
    expect(result.advisories).toBeDefined();
    expect(result.advisories!.join(" ")).toMatch(/defaults\.effort.*non-string.*42.*ignored/);
  });

  it("defaults.effort: empty string produces advisory", () => {
    const raw = parseAgentSpec(`
version: "0.2"
name: effort-advisory-fixture
defaults:
  runtime: claude-code
  effort: ""
profiles:
  default: {}
`);
    const result = validateAgentSpec(raw);
    expect(result.valid).toBe(true);
    expect(result.advisories).toBeDefined();
    expect(result.advisories!.join(" ")).toMatch(/defaults\.effort.*non-string.*ignored/);
  });

  it("defaults.effort: valid string value produces no advisory", () => {
    const raw = parseAgentSpec(`
version: "0.2"
name: effort-advisory-fixture
defaults:
  runtime: claude-code
  effort: high
profiles:
  default: {}
`);
    const result = validateAgentSpec(raw);
    expect(result.valid).toBe(true);
    expect((result.advisories ?? []).some((a) => a.includes("defaults.effort"))).toBe(false);
  });

  it("profiles.<name>.preferences.effort: non-string value produces advisory and spec remains valid", () => {
    const raw = parseAgentSpec(`
version: "0.2"
name: effort-advisory-fixture
defaults:
  runtime: claude-code
profiles:
  heavy:
    preferences:
      effort: true
`);
    const result = validateAgentSpec(raw);
    expect(result.valid).toBe(true);
    expect(result.advisories).toBeDefined();
    expect(result.advisories!.join(" ")).toMatch(/profiles\.heavy\.preferences\.effort.*non-string.*ignored/);
  });

  it("profiles.<name>.preferences.effort: valid string value produces no advisory", () => {
    const raw = parseAgentSpec(`
version: "0.2"
name: effort-advisory-fixture
defaults:
  runtime: claude-code
profiles:
  heavy:
    preferences:
      effort: high
`);
    const result = validateAgentSpec(raw);
    expect(result.valid).toBe(true);
    expect((result.advisories ?? []).some((a) => a.includes("preferences.effort"))).toBe(false);
  });
});

describe("keep_alive — AgentSpec lifecycle ingress (#2940)", () => {
  const spec = (defaultsLifecycle: string, profileLifecycle: string) => `
version: "0.2"
name: keep-alive-fixture
defaults:
  runtime: claude-code
  lifecycle:
    execution_mode: interactive_resident
${defaultsLifecycle}
profiles:
  default:
    lifecycle:
      execution_mode: interactive_resident
${profileLifecycle}
`;

  it("accepts keep_alive in defaults and profiles and keeps each value as written", () => {
    const raw = parseAgentSpec(spec("    keep_alive: true", "      keep_alive: false"));
    expect(validateAgentSpec(raw).errors).toEqual([]);
    const normalized = normalizeAgentSpec(raw);
    expect(normalized.defaults?.lifecycle?.keepAlive).toBe(true);
    expect(normalized.profiles["default"]!.lifecycle?.keepAlive).toBe(false);
  });

  it("preserves absence at both levels: nothing is materialized, so a spec without it reads exactly as before", () => {
    const normalized = normalizeAgentSpec(parseAgentSpec(spec("", "")));
    expect("keepAlive" in normalized.defaults!.lifecycle!).toBe(false);
    expect("keepAlive" in normalized.profiles["default"]!.lifecycle!).toBe(false);
  });

  it.each([["defaults", spec("    keep_alive: yes-please", ""), "defaults.lifecycle.keep_alive"],
    ["profiles", spec("", "      keep_alive: 1"), "profiles.default.lifecycle.keep_alive"]])(
    "refuses a non-boolean keep_alive in %s by name", (_level, text, field) => {
      const result = validateAgentSpec(parseAgentSpec(text));
      expect(result.valid).toBe(false);
      expect(result.errors.join(" ")).toContain(`${field}: must be true or false`);
    });
});
