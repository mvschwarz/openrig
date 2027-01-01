import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { checkBundleFolder } from "../src/lib/bundle-check.js";
import { bundleCommand } from "../src/commands/bundle.js";
import { readDeclaredConfigurations, resolveConfiguration } from "../src/lib/bundle-configuration.js";
import type { StatusDeps } from "../src/commands/status.js";

const SPEC = `version: "0.2"
name: author-fixture
docs: [{path: README.md}]
pods:
  - id: infra
    label: Infrastructure
    members:
      - { id: observer, runtime: terminal, agent_ref: "builtin:terminal", profile: none, cwd: "." }
    edges: []
edges: []
`;

describe("advisory bundle check", () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "bundle-check-test-"));
    fs.writeFileSync(path.join(root, "rig.yaml"), SPEC); fs.writeFileSync(path.join(root, "README.md"), "# Test team\n");
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));


  function wrapperBundle(): void {
    fs.writeFileSync(path.join(root, "rig.yaml"), SPEC.replace("builtin:terminal", "local:agent").replace("runtime: terminal", "runtime: codex").replace("profile: none", "profile: default"));
    for (const dir of ["agent", "stock", "imported"]) fs.mkdirSync(path.join(root, dir));
    fs.writeFileSync(path.join(root, "stock/agent.yaml"), 'name: stock\nversion: "1.0"\nprofiles: { default: {} }\n');
    fs.writeFileSync(path.join(root, "imported/agent.yaml"), 'name: imported\nversion: "1.0"\nprofiles: {}\n');
    fs.writeFileSync(path.join(root, "agent/context.md"), "Wrapper guidance\n");
    fs.writeFileSync(path.join(root, "agent/agent.yaml"), 'name: custom\nversion: "1.0"\nwraps: { ref: "local:../stock" }\nimports: [{ ref: "local:../imported" }]\nresources: { guidance: [{ id: role, path: context.md }] }\nprofiles: { default: {} }\n');
  }

  it.each([false, true])("a valid wrapper bundle passes the command (json=%s)", async (json) => {
    wrapperBundle();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const previousExit = process.exitCode;
    process.exitCode = undefined;
    try {
      const deps = { clientFactory: vi.fn(), lifecycleDeps: {} } as unknown as StatusDeps;
      await new Command().addCommand(bundleCommand(deps)).parseAsync(["bundle", "check", root, ...(json ? ["--json"] : [])], { from: "user" });
      expect(process.exitCode).toBeUndefined();
      const output = log.mock.calls.map(c => String(c[0])).join("\n");
      if (json) expect(JSON.parse(output).checks.filter((c: { status: string }) => c.status === "finding")).toEqual([]);
      else expect(output).not.toContain("finding:");
    } finally { log.mockRestore(); process.exitCode = previousExit; }
  });

  it.each(["agent/context.md", "imported/agent.yaml"])("still checks a wrapper's declared resource or import: %s", async (file) => {
    wrapperBundle();
    fs.rmSync(path.join(root, file));
    const checks = (await checkBundleFolder(root)).checks;
    expect(checks).toContainEqual(expect.objectContaining({ ruleId: "referenced_files", status: "finding", path: file }));
    expect(checks.some(c => c.reason.includes("Cannot check wraps"))).toBe(false);
  });

  it("still reports a wrapper's structural error", async () => {
    wrapperBundle();
    fs.writeFileSync(path.join(root, "agent/agent.yaml"), 'name: custom\nversion: "1.0"\nwraps: { ref: 123 }\nprofiles: {}\n');
    expect((await checkBundleFolder(root)).checks).toContainEqual(expect.objectContaining({ ruleId: "portable_agents", status: "finding", path: "agent" }));
  });

  it("checks mechanical rules while leaving prose and arbitrary secrets explicitly unverified", async () => {
    const result = await checkBundleFolder(root);
    expect(result.standardVersion).toBe("openrig.bundle-standard/v1");
    expect(result.checks.filter(c => c.status === "finding")).toEqual([]);
    expect(result.checks.filter(c => c.status === "not_checked").map(c => c.ruleId)).toEqual(["readme_coverage", "embedded_secrets"]);
    expect(fs.readFileSync(path.join(root, "rig.yaml"), "utf8")).toBe(SPEC);
  });

  it.each([
    ["pod_aware_rig", () => fs.writeFileSync(path.join(root, "rig.yaml"), "not: a rig\n")],
    ["readme_in_docs", () => fs.rmSync(path.join(root, "README.md"))],
    ["portable_agents", () => fs.writeFileSync(path.join(root, "rig.yaml"), SPEC.replace("builtin:terminal", "path:/outside/agent").replace("runtime: terminal", "runtime: codex").replace("profile: none", "profile: default"))],
    ["minimum_versions", () => fs.writeFileSync(path.join(root, "bundle.yaml"), "compatibility:\n  min_cli_version: false\n")],
    ["configurations", () => fs.writeFileSync(path.join(root, "configurations.yaml"), "schema: wrong\n")],
    ["credential_paths", () => fs.writeFileSync(path.join(root, ".env"), "FAKE_TEST_ONLY=placeholder\n")],
  ] as const)("reports a broken %s rule", async (rule, breakRule) => {
    breakRule();
    expect((await checkBundleFolder(root)).checks).toEqual(expect.arrayContaining([expect.objectContaining({ ruleId: rule, status: "finding" })]));
  });


  it("reports a launch dependency cycle and a credential filename together", async () => {
    const member = (id: string) => `{ id: ${id}, runtime: terminal, agent_ref: "builtin:terminal", profile: none, cwd: "." }`;
    fs.writeFileSync(path.join(root, "rig.yaml"), SPEC.replace(member("observer"), `${member("observer")}\n      - ${member("worker")}`)
      .replace("    edges: []", "    edges: [{ kind: delegates_to, from: observer, to: worker }, { kind: delegates_to, from: worker, to: observer }]"));
    fs.writeFileSync(path.join(root, ".env"), "");
    const { checks } = await checkBundleFolder(root);
    expect(checks.filter(c => c.status === "finding")).toEqual([
      expect.objectContaining({ ruleId: "pod_aware_rig", reason: "Dependency cycle detected among nodes: infra.observer, infra.worker" }),
      expect.objectContaining({ ruleId: "credential_paths", path: ".env" }),
    ]);
  });

  it("reports a README directory instead of treating it as a readable document", async () => {
    fs.rmSync(path.join(root, "README.md")); fs.mkdirSync(path.join(root, "README.md"));
    const result = await checkBundleFolder(root);
    expect(result.checks).toContainEqual(expect.objectContaining({ ruleId: "readme_in_docs", status: "finding" }));
    expect(result.checks).toContainEqual(expect.objectContaining({ ruleId: "referenced_files", status: "finding", reason: "Declared file is a directory, expected a file.", path: "README.md" }));
  });

  it("checks startup paths relative to the declaring local agent", async () => {
    const dir = path.join(root, "agent"); fs.mkdirSync(dir);
    fs.writeFileSync(path.join(root, "rig.yaml"), SPEC.replace("builtin:terminal", "local:agent").replace("runtime: terminal", "runtime: codex").replace("profile: none", "profile: default"));
    fs.mkdirSync(path.join(dir, "skill"));
    fs.writeFileSync(path.join(dir, "agent.yaml"), 'name: fixture\nversion: "1.0"\nresources:\n  skills:\n    - {id: fixture, path: skill}\nstartup:\n  files:\n    - path: context.md\nprofiles:\n  default: {}\n');
    fs.writeFileSync(path.join(dir, "context.md"), "Context");
    expect((await checkBundleFolder(root)).checks.filter(c => c.status === "finding")).toEqual([]);
    fs.rmSync(path.join(dir, "context.md"));
    expect((await checkBundleFolder(root)).checks).toEqual(expect.arrayContaining([expect.objectContaining({ ruleId: "referenced_files", status: "finding", path: "agent/context.md" })]));
    fs.mkdirSync(path.join(dir, "context.md"));
    expect((await checkBundleFolder(root)).checks).toEqual(expect.arrayContaining([expect.objectContaining({ ruleId: "referenced_files", status: "finding", reason: "Declared file is a directory, expected a file.", path: "agent/context.md" })]));
  });

  it("leaves an openrig-home: plugin to the host and still checks a bundle-relative plugin path", async () => {
    const dir = path.join(root, "agent"); fs.mkdirSync(dir);
    fs.writeFileSync(path.join(root, "rig.yaml"), SPEC.replace("builtin:terminal", "local:agent").replace("runtime: terminal", "runtime: codex").replace("profile: none", "profile: default"));
    const manifest = (pluginPath: string) => `name: fixture\nversion: "1.0"\nresources:\n  plugins:\n    - id: openrig-core\n      source:\n        kind: local\n        path: "${pluginPath}"\nprofiles:\n  default:\n    uses:\n      plugins: [openrig-core]\n`;
    fs.writeFileSync(path.join(dir, "agent.yaml"), manifest("openrig-home:plugins/openrig-core"));
    const hostResolved = (await checkBundleFolder(root)).checks;
    expect(hostResolved.filter(c => c.status === "finding")).toEqual([]);
    expect(hostResolved).toContainEqual(expect.objectContaining({ ruleId: "host_resources", status: "not_checked", path: "agent" }));
    fs.writeFileSync(path.join(dir, "agent.yaml"), manifest("plugins/missing"));
    expect((await checkBundleFolder(root)).checks).toContainEqual(expect.objectContaining({ ruleId: "referenced_files", status: "finding", path: "agent/plugins/missing" }));
  });

  it("command does not resolve a daemon, create a bundle, or invoke preflight", async () => {
    const factory = vi.fn(() => { throw new Error("daemon must not be used"); });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const deps = { clientFactory: factory, lifecycleDeps: new Proxy({}, { get() { throw new Error("lifecycle must not be used"); } }) } as StatusDeps;
      await new Command().addCommand(bundleCommand(deps)).parseAsync(["bundle", "check", root, "--json"], { from: "user" });
      expect(factory).not.toHaveBeenCalled(); expect(log).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(log.mock.calls[0]![0])).standardVersion).toBe("openrig.bundle-standard/v1");
    } finally { log.mockRestore(); }
  });

  it("human output names the file a finding is about", async () => {
    fs.writeFileSync(path.join(root, "rig.yaml"), SPEC.replace("docs: [{path: README.md}]", "docs: [{path: README.md}, {path: docs/missing.md}]"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const exitCode = process.exitCode;
    try {
      const deps = { clientFactory: vi.fn(), lifecycleDeps: {} } as unknown as StatusDeps;
      await new Command().addCommand(bundleCommand(deps)).parseAsync(["bundle", "check", root], { from: "user" });
      expect(log.mock.calls.map(c => String(c[0]))).toContain("finding: referenced_files: Declared file is missing, unreadable or outside the bundle folder. (docs/missing.md)");
      expect(process.exitCode).toBe(1);
    } finally { log.mockRestore(); process.exitCode = exitCode; }
  });

  it("checks that the recommended configuration is the authored team", async () => {
    const config = `schema: openrig.bundle-configurations/v1
recommended: authored
seats:
  infra.observer: { runtimes: { terminal: none, codex: default } }
presets:
  authored: { infra.observer: terminal }
  alternate: { infra.observer: codex }
`;
    fs.writeFileSync(path.join(root, "configurations.yaml"), config);
    expect((await checkBundleFolder(root)).checks).toContainEqual(expect.objectContaining({ ruleId: "configurations", status: "pass" }));
    fs.writeFileSync(path.join(root, "configurations.yaml"), config.replace("recommended: authored", "recommended: alternate"));
    expect((await checkBundleFolder(root)).checks).toContainEqual(expect.objectContaining({ ruleId: "configurations", status: "finding" }));
  });

  it("reports schema-invalid preset and runtime names even when mappings resolve", async () => {
    const config = `schema: openrig.bundle-configurations/v1
recommended: authored
seats:
  infra.observer: { runtimes: { terminal: none, codex: default } }
presets:
  authored: { infra.observer: terminal }
`;
    const check = async (text: string) => {
      fs.writeFileSync(path.join(root, "configurations.yaml"), text);
      return (await checkBundleFolder(root)).checks.find(c => c.ruleId === "configurations")?.status;
    };
    expect(await check(config)).toBe("pass");
    expect(await check(config.replaceAll("authored", "Authored"))).toBe("finding");
    expect(await check(config.replace("codex: default", "Codex: default"))).toBe("finding");
    fs.writeFileSync(path.join(root, "configurations.yaml"), config.replaceAll("authored", "Authored"));
    const declared = readDeclaredConfigurations(root)!;
    expect(resolveConfiguration(declared, { "infra.observer": "terminal" }, { preset: "Authored" }).mapping).toEqual({ "infra.observer": "terminal" });
  });
});
