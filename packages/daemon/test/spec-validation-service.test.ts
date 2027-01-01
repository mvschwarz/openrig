import { describe, it, expect, vi } from "vitest";
import { resolveAgentRef, type AgentResolverFsOps } from "../src/domain/agent-resolver.js";
import { validateAgentSpecFromYaml, validateRigSpecFromYaml, validateRigSpecImport } from "../src/domain/spec-validation-service.js";

describe("Spec validation service", () => {
  // T1: valid AgentSpec passes
  it("valid AgentSpec YAML passes validation", () => {
    const yaml = 'name: test\nversion: "1.0"\nprofiles: {}';
    const result = validateAgentSpecFromYaml(yaml);
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
  });

  // T2: invalid AgentSpec returns structured errors
  it("invalid AgentSpec YAML returns structured errors", () => {
    const yaml = "summary: no name or version";
    const result = validateAgentSpecFromYaml(yaml);
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("name"))).toBe(true);
    expect(result.errors.some((e) => e.includes("version"))).toBe(true);
  });

  // T3: valid RigSpec passes
  it("valid RigSpec YAML passes validation", () => {
    const yaml = `
version: "0.2"
name: test-rig
pods:
  - id: dev
    label: Dev
    members:
      - id: impl
        agent_ref: "local:agents/impl"
        profile: default
        runtime: claude-code
        cwd: .
    edges: []
edges: []
`;
    const result = validateRigSpecFromYaml(yaml);
    expect(result.valid).toBe(true);
  });

  // T4: invalid RigSpec returns structured errors
  it("invalid RigSpec YAML returns structured errors", () => {
    const yaml = "name: bad-rig\nversion: '0.2'"; // missing pods
    const result = validateRigSpecFromYaml(yaml);
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("pods"))).toBe(true);
  });

  // T9: side-effect free
  it("validation services are side-effect free (same input, same output)", () => {
    const yaml = 'name: test\nversion: "1.0"\nprofiles: {}';
    const r1 = validateAgentSpecFromYaml(yaml);
    const r2 = validateAgentSpecFromYaml(yaml);
    expect(r1).toEqual(r2);
  });
});

describe("Launch dependency cycle check", () => {
  const pod = (id: string, members: string[], edges: string) =>
    `  - { id: ${id}, label: ${id}, members: [${members.map((m) => `{ id: ${m}, agent_ref: "local:agents/${m}", profile: default, runtime: claude-code, cwd: . }`).join(", ")}], edges: [${edges}] }`;

  // T10: the cycle needs a pod-local edge and both cross-pod edges
  it("a pod-aware cycle across pods fails, naming the qualified members", () => {
    const result = validateRigSpecImport(`
version: "0.2"
name: cycle-rig
pods:
${pod("dev", ["a", "b"], "{ kind: delegates_to, from: a, to: b }")}
${pod("ops", ["c"], "")}
edges:
  - { kind: delegates_to, from: dev.b, to: ops.c }
  - { kind: delegates_to, from: ops.c, to: dev.a }
`);
    expect(result).toMatchObject({ valid: false, errors: ["Dependency cycle detected among nodes: dev.a, dev.b, ops.c"] });
  });

  // T11: a -> b twice loops only when the second edge is spawned_by, which launches its target first
  it.each([["spawned_by", false], ["delegates_to", true], ["can_observe", true]])("delegates_to plus %s between the same members: valid %s", (kind, valid) => {
    const result = validateRigSpecImport(`
version: "0.2"
name: direction-rig
pods:
${pod("dev", ["a", "b"], `{ kind: delegates_to, from: a, to: b }, { kind: ${kind}, from: a, to: b }`)}
`);
    expect(result.valid).toBe(valid);
  });

  // T12: flat specs too
  it("a flat spec with a cycle fails, and passes without the closing edge", () => {
    const flat = (closing: string) => `
version: "1.0"
name: flat-rig
nodes: [{ id: a, runtime: claude-code }, { id: b, runtime: claude-code }]
edges:
  - { kind: delegates_to, from: a, to: b }
${closing}`;
    expect(validateRigSpecImport(flat("  - { kind: delegates_to, from: b, to: a }")))
      .toMatchObject({ valid: false, errors: ["Dependency cycle detected among nodes: a, b"] });
    expect(validateRigSpecImport(flat("")).valid).toBe(true);
  });

  // T13: an id that names an Object.prototype property is an ordinary id
  it("accepts a flat spec without a cycle whose node id is __proto__", () => {
    expect(validateRigSpecImport(`
version: "1.0"
name: proto-rig
nodes: [{ id: __proto__, runtime: claude-code }, { id: b, runtime: claude-code }]
edges:
  - { kind: delegates_to, from: __proto__, to: b }
`)).toMatchObject({ valid: true, errors: [] });
  });
});

describe("AgentSpec wrapper resolution during validation", () => {
  const sourcePath = "/specs/custom/agent.yaml";
  const stock = 'name: stock\nversion: "1.0"\nprofiles: { default: {} }\n';
  const wrapper = 'name: custom\nversion: "1.0"\nwraps: { ref: "local:../stock" }\nprofiles: { default: {} }\n';
  const files = { [sourcePath]: wrapper, "/specs/stock/agent.yaml": stock };
  function fsFor(contents: Record<string, string>): AgentResolverFsOps {
    return { exists: (path) => path in contents, readFile: (path) => contents[path]! };
  }
  it.each([
    ["missing reference", wrapper.replace("../stock", "../absent"), stock],
    ["wrong version", wrapper.replace('ref: "local:../stock"', 'ref: "local:../stock", version: "2.0"'), stock],
    ["missing profile", wrapper.replace("default: {}", "gone: {}"), stock],
    ["cycle", wrapper.replace("../stock", "."), stock],
    ["another wrapper", wrapper, stock.replace('profiles:', 'wraps: { ref: "local:../custom" }\nprofiles:')],
    ["broken stock YAML", wrapper, "["],
    ["missing stock import", wrapper, stock + 'imports: [{ ref: "local:../absent" }]\n'],
  ])("reports %s with launch's exact reason", (_case, yaml, base) => {
    const fsOps = fsFor({ ...files, [sourcePath]: yaml, "/specs/stock/agent.yaml": base });
    const launch = resolveAgentRef("path:/specs/custom", "/specs", fsOps);
    expect(launch.ok).toBe(false);
    if (launch.ok) throw new Error("fixture unexpectedly resolves");
    const errors = launch.code === "validation_failed" ? launch.errors : [launch.error];
    expect(validateAgentSpecFromYaml(yaml, { sourcePath, fsOps })).toMatchObject({
      valid: false, resolution: "not_resolvable", errors,
    });
  });
  it("keeps a resolving wrapper and an ordinary spec's result unchanged", () => {
    const yaml = wrapper + 'resources: { guidance: [{ id: role, path: "custom.md" }] }\n';
    const base = stock + 'resources: { guidance: [{ id: role, path: "stock.md" }] }\n';
    const fsOps = fsFor({ ...files, [sourcePath]: yaml, "/specs/stock/agent.yaml": base });
    expect(validateAgentSpecFromYaml(yaml, { sourcePath, fsOps })).toEqual({ valid: true, errors: [] });
    const unused = { exists: vi.fn(), readFile: vi.fn() };
    expect(validateAgentSpecFromYaml(stock, { sourcePath, fsOps: unused })).toEqual({ valid: true, errors: [] });
    expect(unused.exists).not.toHaveBeenCalled();
    expect(unused.readFile).not.toHaveBeenCalled();
  });
  it("uses the submitted YAML and its folder, not an on-disk wrapper or the process cwd", () => {
    const fsOps = fsFor({ ...files, [sourcePath]: "not the submitted wrapper" });
    expect(validateAgentSpecFromYaml(wrapper, { sourcePath, fsOps })).toEqual({ valid: true, errors: [] });
  });
  it("reports unknown without an absolute source location", () => {
    for (const context of [undefined, { sourcePath: "agent.yaml", fsOps: fsFor(files) }]) {
      expect(validateAgentSpecFromYaml(wrapper, context)).toMatchObject({ valid: null, resolution: "unknown" });
    }
  });
  it.each(["exists", "readFile"] as const)("reports an unreadable referenced path as unknown (%s)", (operation) => {
    const fsOps = fsFor(files);
    fsOps[operation] = () => { throw new Error("EACCES: /specs/stock/agent.yaml"); };
    const result = validateAgentSpecFromYaml(wrapper, { sourcePath, fsOps });
    expect(result).toMatchObject({ valid: null, resolution: "unknown" });
    expect(result.errors.join("; ")).toContain("EACCES: /specs/stock/agent.yaml");
  });
});
