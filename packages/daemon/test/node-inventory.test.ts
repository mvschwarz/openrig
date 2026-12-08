import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SnapshotRepository } from "../src/domain/snapshot-repository.js";
import { getNodeInventory, getNodeInventoryForAllRigs, getNodeDetail, getNodeInventoryWithContext, getNodeDetailWithContext } from "../src/domain/node-inventory.js";
import { setDaemonTmuxServer } from "../src/adapters/tmux-server.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import type { ContextUsage } from "../src/domain/types.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { AppliedLaunchObservationStore } from "../src/domain/applied-launch-observation-store.js";
import { observeClaudePermission } from "../src/domain/permission-drift.js";
import { FRESHNESS_THRESHOLD_MS, ContextUsageStore } from "../src/domain/context-usage-store.js";

function seedPodAwareRig(db: Database.Database, opts?: { rigName?: string }) {
  const rigName = opts?.rigName ?? "test-rig";
  db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run("rig-1", rigName);
  // Pod
  db.prepare("INSERT INTO pods (id, rig_id, namespace, label) VALUES (?, ?, ?, ?)").run("pod-1", "rig-1", "dev", "Dev");
  // Agent node
  db.prepare(
    "INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd, pod_id, agent_ref, profile, resolved_spec_name, resolved_spec_version, resolved_spec_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run("node-1", "rig-1", "dev.impl", "claude-code", "/project", "pod-1", "local:agents/impl", "default", "impl", "1.0.0", "abc123");
  // Terminal/infrastructure node
  db.prepare(
    "INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd, pod_id, agent_ref, profile) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
  ).run("node-2", "rig-1", "infra.server", "terminal", "/project", "pod-1", "builtin:terminal", "none");
}

function seedSession(db: Database.Database, nodeId: string, sessionName: string, opts?: {
  id?: string;
  status?: string;
  startupStatus?: string;
  resumeType?: string;
  resumeToken?: string;
  startupCompletedAt?: string;
}) {
  const id = opts?.id ?? `sess-${nodeId}-${Date.now()}`;
  db.prepare(
    "INSERT INTO sessions (id, node_id, session_name, status, startup_status, resume_type, resume_token, startup_completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
  ).run(
    id, nodeId, sessionName,
    opts?.status ?? "running",
    opts?.startupStatus ?? "ready",
    opts?.resumeType ?? null,
    opts?.resumeToken ?? null,
    opts?.startupCompletedAt ?? null,
  );
  // Binding with real PK
  const bindingId = `bind-${nodeId}`;
  db.prepare("INSERT OR REPLACE INTO bindings (id, node_id, tmux_session) VALUES (?, ?, ?)").run(bindingId, nodeId, sessionName);
  return id;
}

function seedEvent(db: Database.Database, rigId: string, nodeId: string, type: string, payload: Record<string, unknown>) {
  db.prepare(
    "INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, ?, ?)"
  ).run(rigId, nodeId, type, JSON.stringify({ ...payload, type }));
}

function seedStartupContext(db: Database.Database, nodeId: string, opts?: {
  files?: Array<{ path: string; deliveryHint: string; required: boolean }>;
  actions?: Array<{ type: string; value: string }>;
  projectionEntries?: Array<Record<string, string>>;
  runtime?: string;
}) {
  db.prepare(
    "INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)"
  ).run(
    nodeId,
    JSON.stringify(opts?.projectionEntries ?? []),
    JSON.stringify(opts?.files ?? []),
    JSON.stringify(opts?.actions ?? []),
    opts?.runtime ?? "claude-code",
  );
}

function mockAdapter(overrides?: Partial<RuntimeAdapter>): RuntimeAdapter {
  return {
    runtime: "claude-code",
    listInstalled: vi.fn(async () => []),
    project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
    deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
    checkReady: vi.fn(async () => ({ ready: true })),
    launchHarness: vi.fn(async () => ({ ok: true })),
    ...overrides,
  };
}

describe("Node Inventory Projection", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = createFullTestDb();
  });

  afterEach(() => {
    db.close();
  });

  it.each(["fresh", "stale", "missing", "collector"] as const)("projects the launch decision beside %s context samples", state => {
    seedPodAwareRig(db);
    seedSession(db, "node-1", "dev-impl@test-rig");
    const registry = new SessionRegistry(db);
    registry.mintOccupantTenure("node-1", "initial");
    const generation = registry.currentOccupantTenure("node-1")!.generationUuid;
    const decision = { decision: "kept_custom", layer: "project", collectorAdded: false } as const;
    expect(new AppliedLaunchObservationStore(db).recordGeneration(generation, {
      ...observeClaudePermission(""), ...(state === "collector" ? {} : { statusLineDecision: decision }),
    })).toBe(true);
    const context = new ContextUsageStore(db, { stateDir: "/unused" });
    const sampledAt = new Date(Date.now() - (state === "stale" ? FRESHNESS_THRESHOLD_MS : 1000)).toISOString();
    if (state !== "missing") context.persist("node-1", context.normalizeSample({
      session_id: "conversation", session_name: "dev-impl@test-rig", sampled_at: sampledAt,
      context_window: { used_percentage: 42, remaining_percentage: 58, context_window_size: 200000 },
    }));
    const entry = getNodeInventoryWithContext(db, "rig-1", context).find(n => n.nodeId === "node-1")!;
    if (state === "collector") expect(entry).not.toHaveProperty("statusLineDecision");
    else expect(entry.statusLineDecision).toEqual(decision);
    expect(entry.contextUsage).toMatchObject({
      fresh: state === "fresh" || state === "collector", sampledAt: state === "missing" ? null : sampledAt,
    });
    expect(getNodeInventoryForAllRigs(db).get("rig-1")!.find(n => n.nodeId === "node-1")?.statusLineDecision)
      .toEqual(state === "collector" ? undefined : decision);
  });

  it("projects the collector-added and unknown decisions beside the samples", () => {
    seedPodAwareRig(db);
    seedSession(db, "node-1", "dev-impl@test-rig");
    const registry = new SessionRegistry(db);
    registry.mintOccupantTenure("node-1", "initial");
    const generation = registry.currentOccupantTenure("node-1")!.generationUuid;
    const store = new AppliedLaunchObservationStore(db);
    const context = new ContextUsageStore(db, { stateDir: "/unused" });
    const read = () => getNodeInventoryWithContext(db, "rig-1", context).find(n => n.nodeId === "node-1")?.statusLineDecision;
    const added = { decision: "collector_added", collectorAdded: true } as const;
    expect(store.recordGeneration(generation, { ...observeClaudePermission(""), statusLineDecision: added })).toBe(true);
    expect(read()).toEqual(added);
    const unknown = { decision: "unknown", reason: "private_staging_failed", collectorAdded: false } as const;
    expect(store.updateCurrentStatusLineDecision("node-1", generation, unknown)).toBe(true);
    expect(read()).toEqual(unknown);
    expect(store.recordGeneration(generation, observeClaudePermission(""))).toBe(true);
    expect(read()).toBeUndefined();
  });

  it("projects only a configured Claude account label, preserving unknowns", () => {
    seedPodAwareRig(db);
    const read = () => getNodeInventory(db, "rig-1");
    expect(read().find((n) => n.nodeId === "node-1")?.configuredAccount).toBe("login");
    db.prepare("UPDATE nodes SET account_home = ? WHERE id = ?").run("/private/account-home", "node-1");
    expect(read().find((n) => n.nodeId === "node-1")?.configuredAccount).toBeNull();
    expect(JSON.stringify(read())).not.toContain("/private/account-home");
    expect(read().find((n) => n.nodeId === "node-2")?.configuredAccount).toBeNull();
    db.prepare("UPDATE nodes SET claude_token_ref = ? WHERE id = ?")
      .run(JSON.stringify({ label: "team-1", tokenFile: "/private/token" }), "node-1");
    expect(read().find((n) => n.nodeId === "node-1")?.configuredAccount).toBe("team-1");
    expect(JSON.stringify(read())).not.toContain("/private/token");
    expect(getNodeDetail(db, "rig-1", "dev.impl")?.configuredAccount).toBe("team-1");
    db.prepare("UPDATE nodes SET claude_token_ref = ? WHERE id = ?").run("invalid", "node-1");
    expect(read().find((n) => n.nodeId === "node-1")?.configuredAccount).toBeNull();
  });

  // Test 1: Inventory includes all nodes for a pod-aware rig
  it("includes all nodes for a pod-aware rig", () => {
    seedPodAwareRig(db);
    seedSession(db, "node-1", "dev-impl@test-rig");
    seedSession(db, "node-2", "infra-server@test-rig");

    const entries = getNodeInventory(db, "rig-1");
    expect(entries).toHaveLength(2);
    expect(entries.find((e) => e.logicalId === "dev.impl")?.nodeId).toBe("node-1");
    expect(entries.map((e) => e.logicalId).sort()).toEqual(["dev.impl", "infra.server"]);
    expect(entries.every((e) => e.podNamespace === "dev")).toBe(true);
  });

  it("#2940: reports keepAlive only for a seat that declares it, in the list and the detail", () => {
    seedPodAwareRig(db);
    seedSession(db, "node-1", "dev-impl@test-rig");
    db.prepare("UPDATE nodes SET keep_alive = 1 WHERE id = ?").run("node-1");
    const entries = getNodeInventory(db, "rig-1");
    expect(entries.find((e) => e.nodeId === "node-1")?.keepAlive).toBe(true);
    expect("keepAlive" in entries.find((e) => e.nodeId === "node-2")!).toBe(false);
    expect(getNodeDetail(db, "rig-1", "dev.impl")?.keepAlive).toBe(true);
  });

  it("#2940: an exhausted keep_alive incident asks for attention only until the seat is stopped", () => {
    seedPodAwareRig(db);
    seedSession(db, "node-1", "dev-impl@test-rig", { id: "sess-fell", status: "detached" });
    db.prepare("UPDATE nodes SET keep_alive = 1 WHERE id = ?").run("node-1");
    db.prepare(`INSERT INTO node_keep_alive_budget (node_id, incident_id, fallen_session_id, attempts, last_error, exhausted_at)
      VALUES ('node-1', 'incident-1', 'sess-fell', 2, 'no harness', '2026-11-17 00:00:00')`).run();
    const entry = () => getNodeInventory(db, "rig-1").find((e) => e.nodeId === "node-1")!;
    expect(entry()).toMatchObject({ lifecycleState: "attention_required", keepAliveIncident: { attempts: 2, exhausted: true } });

    // The person stops the seat; the supervisor hasn't ended the incident yet (or never will: an archived rig).
    db.prepare("UPDATE sessions SET status = 'exited', intentionally_stopped = 1 WHERE id = 'sess-fell'").run();
    db.prepare("DELETE FROM bindings WHERE node_id = 'node-1'").run();
    expect(entry().lifecycleState).not.toBe("attention_required");
    expect(entry().intentionallyStopped).toBe(true);
    expect("keepAliveIncident" in entry()).toBe(false);
  });

  // Test 2: Inventory includes correct canonical session names
  it("includes correct canonical session names", () => {
    seedPodAwareRig(db);
    seedSession(db, "node-1", "dev-impl@test-rig");

    const entries = getNodeInventory(db, "rig-1");
    const agentEntry = entries.find((e) => e.logicalId === "dev.impl");
    expect(agentEntry?.canonicalSessionName).toBe("dev-impl@test-rig");
  });

  // Test 3: nodeKind is 'agent' for claude-code/codex, 'infrastructure' for terminal
  it("nodeKind distinguishes agent from infrastructure", () => {
    seedPodAwareRig(db);
    seedSession(db, "node-1", "dev-impl@test-rig");
    seedSession(db, "node-2", "infra-server@test-rig");

    const entries = getNodeInventory(db, "rig-1");
    const agent = entries.find((e) => e.logicalId === "dev.impl");
    const infra = entries.find((e) => e.logicalId === "infra.server");
    expect(agent?.nodeKind).toBe("agent");
    expect(infra?.nodeKind).toBe("infrastructure");
  });

  // Test 4: tmuxAttachCommand computed correctly
  it("tmuxAttachCommand computed from session name", () => {
    seedPodAwareRig(db);
    seedSession(db, "node-1", "dev-impl@test-rig");

    const entries = getNodeInventory(db, "rig-1");
    const entry = entries.find((e) => e.logicalId === "dev.impl");
    // Native Windows always sends the exact-match target; POSIX passes an ordinary name through
    // tmuxSessionWord, which prefixes `=` only for a name that is already a target expression.
    const target = process.platform === "win32" ? "=dev-impl@test-rig" : "dev-impl@test-rig";
    expect(entry?.tmuxAttachCommand).toBe(`tmux attach -t ${target}`);
  });

  it("tmuxAttachCommand names the daemon's tmux server when it isn't the default one", () => {
    seedPodAwareRig(db);
    seedSession(db, "node-1", "dev-impl@test-rig");
    setDaemonTmuxServer(["-L", "person"]);
    try {
      const entry = getNodeInventory(db, "rig-1").find((e) => e.logicalId === "dev.impl");
      const target = process.platform === "win32" ? "=dev-impl@test-rig" : "dev-impl@test-rig";
      expect(entry?.tmuxAttachCommand).toBe(`tmux -L person attach -t ${target}`);
    } finally {
      setDaemonTmuxServer([]);
    }
  });

  // Test 5: resumeCommand uses correct runtime syntax
  it("resumeCommand uses correct runtime syntax", () => {
    seedPodAwareRig(db);
    seedSession(db, "node-1", "dev-impl@test-rig", {
      resumeType: "claude",
      resumeToken: "abc-123-def",
    });

    const entries = getNodeInventory(db, "rig-1");
    const entry = entries.find((e) => e.logicalId === "dev.impl");
    expect(entry?.resumeCommand).toBe("claude --permission-mode acceptEdits --resume 'abc-123-def'");
  });

  it.each([
    ["none", "saved-history"], [null, "saved-history"],
    ["none", undefined], [null, undefined],
  ] as const)("served Claude recovery commands retain MCP choice %s with token %s", (selection, resumeToken) => {
    seedPodAwareRig(db);
    db.prepare("UPDATE nodes SET claude_mcp = ? WHERE id = 'node-1'").run(selection);
    seedSession(db, "node-1", "dev-impl@test-rig", { resumeToken });
    const entry = getNodeInventory(db, "rig-1").find(node => node.nodeId === "node-1")!;
    const detail = getNodeDetail(db, "rig-1", "dev.impl")!;
    if (process.platform === "win32" && selection === "none") {
      const wrapped = [entry.resumeCommand, ...(detail.recoveryGuidance?.commands ?? [])]
        .filter(command => command?.includes("windows-provider-recovery.mjs"));
      expect(wrapped).toHaveLength(resumeToken ? 3 : 1);
      return; // Actual native argv is checked against an owned npm entry below.
    }
    const commands = [entry.resumeCommand, ...(detail.recoveryGuidance?.commands ?? [])]
      .filter((command): command is string => command?.startsWith("claude ") === true);
    expect(commands).toHaveLength(resumeToken ? 3 : 1);
    for (const command of commands) {
      const argv: string[] = process.platform === "win32"
        ? JSON.parse(execFileSync(path.win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe"),
          ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from("function claude { ConvertTo-Json -Compress -InputObject @($args) }\n" + command, "utf16le").toString("base64")],
          { encoding: "utf8", windowsHide: true, timeout: 15000, stdio: "pipe" }).trim())
        : execFileSync("/bin/sh", ["-c", `claude() { printf '%s\\n' "$@"; }; ${command}`], { encoding: "utf8" }).trim().split("\n");
      expect(argv).toContain("--resume");
      expect(argv.filter(arg => arg === "--strict-mcp-config")).toHaveLength(selection === "none" ? 1 : 0);
      expect(argv.filter(arg => arg === "--mcp-config")).toHaveLength(selection === "none" ? 1 : 0);
      if (selection === "none") expect(argv[argv.indexOf("--mcp-config") + 1]).toBe('{"mcpServers":{}}');
    }
  });

  it.runIf(process.platform === "win32").each(["claude", "codex"] as const)("served recovery argv reaches the native npm %s entry unchanged", provider => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "recovery npm # 中文-"));
    const scopeName = provider === "claude" ? "@anthropic-ai" : "@openai", packageLeaf = provider === "claude" ? "claude-code" : "codex";
    const modules = path.join(root, "node_modules"), scope = path.join(modules, scopeName), pkg = path.join(scope, packageLeaf);
    for (const directory of [modules, scope, pkg]) fs.mkdirSync(directory);
    const manifest = path.join(pkg, "package.json"), entry = path.join(pkg, "cli.cjs"), shim = path.join(root, provider + ".cmd"), output = path.join(root, "received.json");
    try {
      fs.writeFileSync(manifest, JSON.stringify({ name: scopeName + "/" + packageLeaf, bin: { [provider]: "cli.cjs" } }));
      fs.writeFileSync(shim, `@rem %dp0%\\node_modules\\${scopeName}\\${packageLeaf}\\cli.cjs\r\n`);
      fs.writeFileSync(entry, "require('fs').writeFileSync(process.env.OPENRIG_RECOVERY_WITNESS,JSON.stringify(process.argv.slice(2)));process.exit(7);");
      seedPodAwareRig(db);
      db.prepare("UPDATE nodes SET claude_mcp = 'none' WHERE id = 'node-1'").run();
      if (provider === "codex") db.prepare("UPDATE nodes SET runtime = 'codex', codex_config_profile = ? WHERE id = 'node-1'").run("owned'profile");
      seedSession(db, "node-1", "dev-impl@test-rig", { resumeToken: "saved-history" });
      const inventory = getNodeInventory(db, "rig-1").find(node => node.nodeId === "node-1")!;
      const detail = getNodeDetail(db, "rig-1", "dev.impl")!;
      const commands = [inventory.resumeCommand, ...detail.recoveryGuidance!.commands].filter((command): command is string => command?.includes("windows-provider-recovery.mjs") === true);
      expect(commands).toHaveLength(provider === "claude" ? 3 : 2);
      const quote = (value: string) => "'" + value.replaceAll("'", "''") + "'";
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !["PATH", "PATHEXT"].includes(key.toUpperCase())));
      Object.assign(env, { PATH: root + ";" + path.dirname(process.execPath), PATHEXT: ".CMD;.EXE", OPENRIG_RECOVERY_WITNESS: output });
      for (const [index, command] of commands.entries()) {
        const script = `function ${provider} { & ${quote(process.execPath)} ${quote(entry)} @args }\n${command}\nexit $global:LASTEXITCODE`;
        const result = spawnSync(path.win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe"),
          ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
          { cwd: root, env, encoding: "utf8", windowsHide: true, timeout: 15000 });
        expect(result.status, result.stderr).toBe(7);
        const expected = provider === "codex" ? ["-p", "owned'profile", "resume", "saved-history"]
          : [...(index === 2 ? ["--resume"] : ["--permission-mode", "acceptEdits", "--resume", "saved-history"]),
            ...(index === 1 ? ["--name", "dev-impl@test-rig"] : []), "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}'];
        expect(JSON.parse(fs.readFileSync(output, "utf8"))).toEqual(expected);
      }
      fs.unlinkSync(shim); fs.unlinkSync(output);
      const missingScript = `function ${provider} { & ${quote(process.execPath)} ${quote(entry)} @args }\n${commands[0]}\nexit $global:LASTEXITCODE`;
      const missing = spawnSync(path.win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe"),
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(missingScript, "utf16le").toString("base64")],
        { cwd: root, env: { ...env, PATH: root }, encoding: "utf8", windowsHide: true, timeout: 15000 });
      expect(missing.status).toBe(1);
      expect(missing.stderr).toContain(`No ${provider} executable`);
      expect(fs.existsSync(output)).toBe(false);
    } finally {
      for (const file of [manifest, entry, shim, output]) if (fs.existsSync(file)) fs.unlinkSync(file);
      for (const directory of [pkg, scope, modules, root]) fs.rmdirSync(directory);
    }
  }, 30000);

  // Test 6: resumeCommand is null when no resume token
  it.each(["claude-code", "codex"])("recovery cwd is literal in the platform shell for %s", runtime => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "recovery-cwd-"));
    const cwd = path.join(root, "work [1] ' 中文"), decoy = path.join(root, "work 1 ' 中文");
    fs.mkdirSync(cwd); fs.mkdirSync(decoy);
    try {
      seedPodAwareRig(db);
      db.prepare("UPDATE nodes SET runtime = ?, cwd = ? WHERE id = 'node-1'").run(runtime, cwd);
      seedSession(db, "node-1", "dev-impl@test-rig", { resumeToken: "saved-history" });
      const detail = getNodeDetail(db, "rig-1", "dev.impl")!;
      const command = detail.recoveryGuidance!.commands.find(value => /^(?:cd |Set-Location )/.test(value))!;
      expect(command).toBeTruthy();
      let observed: string;
      if (process.platform === "win32") {
        const script = "$ErrorActionPreference='Stop'\n" + command + "\n[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((Get-Location).ProviderPath))";
        const encoded = execFileSync(path.win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe"),
          ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
          { cwd: root, encoding: "utf8", windowsHide: true, timeout: 15000, stdio: "pipe" }).trim();
        observed = Buffer.from(encoded, "base64").toString("utf8");
      } else {
        observed = execFileSync("/bin/sh", ["-c", command + " && pwd -P"], { cwd: root, encoding: "utf8", timeout: 15000 }).trim();
      }
      const actual = fs.statSync(observed, { bigint: true }), wanted = fs.statSync(cwd, { bigint: true });
      expect([actual.dev, actual.ino]).toEqual([wanted.dev, wanted.ino]);
    } finally { fs.rmdirSync(cwd); fs.rmdirSync(decoy); fs.rmdirSync(root); }
  });

  it("resumeCommand is null when no resume token", () => {
    seedPodAwareRig(db);
    seedSession(db, "node-1", "dev-impl@test-rig");

    const entries = getNodeInventory(db, "rig-1");
    const entry = entries.find((e) => e.logicalId === "dev.impl");
    expect(entry?.resumeCommand).toBeNull();
  });

  it("recoveryGuidance prefers native Claude resume but includes picker fallback", () => {
    seedPodAwareRig(db);
    seedSession(db, "node-1", "dev-impl@test-rig", {
      resumeToken: "abc-123-def",
    });

    // OPR.0.4.0.26: recoveryGuidance is relocated off the LIST onto the
    // single-node detail path. The LIST entry no longer inlines it.
    const entry = getNodeInventory(db, "rig-1").find((e) => e.logicalId === "dev.impl");
    expect(entry?.recoveryGuidance).toBeNull();
    const detail = getNodeDetail(db, "rig-1", "dev.impl");
    expect(detail?.recoveryGuidance?.summary).toContain("native Claude resume");
    expect(detail?.recoveryGuidance?.commands).toContain("claude --permission-mode acceptEdits --resume 'abc-123-def' --name 'dev-impl@test-rig'");
    expect(detail?.recoveryGuidance?.commands).toContain(process.platform === "win32" ? "Set-Location -LiteralPath '/project'" : "cd /project");
    expect(detail?.recoveryGuidance?.commands).toContain("claude --resume");
    expect(detail?.recoveryGuidance?.notes).toContain("Look for session name: dev-impl@test-rig");
    expect(detail?.recoveryGuidance?.notes).toContain("Choose the full conversation option, not summary.");
  });

  it("recoveryGuidance for Codex without token uses workspace-local picker fallback", () => {
    db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run("rig-2", "test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, namespace, label) VALUES (?, ?, ?, ?)").run("pod-2", "rig-2", "dev", "Dev");
    db.prepare(
      "INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd, pod_id, agent_ref, profile, resolved_spec_name, resolved_spec_version, resolved_spec_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).run("node-codex", "rig-2", "dev.qa", "codex", "/workspace/app", "pod-2", "local:agents/qa", "default", "qa", "1.0.0", "hash");
    seedSession(db, "node-codex", "dev-qa@test-rig");

    const entry = getNodeInventory(db, "rig-2").find((e) => e.logicalId === "dev.qa");
    expect(entry?.resumeCommand).toBeNull();
    expect(entry?.recoveryGuidance).toBeNull(); // relocated to detail
    const detail = getNodeDetail(db, "rig-2", "dev.qa");
    expect(detail?.recoveryGuidance?.summary).toContain(
      "codex -s workspace-write '-c' 'check_for_update_on_startup=false' resume --last"
    );
    expect(detail?.recoveryGuidance?.commands).toEqual([
      process.platform === "win32" ? "Set-Location -LiteralPath '/workspace/app'" : "cd /workspace/app",
      "codex -s workspace-write '-c' 'check_for_update_on_startup=false' resume --last",
    ]);
    expect(detail?.recoveryGuidance?.notes).toContain("flags from current settings");
    expect(detail?.recoveryGuidance?.notes).toContain("Use workspace and recent prompt text to identify the right conversation.");
    expect(detail?.recoveryGuidance?.notes).toContain("If the identity anchor was captured, the picker may include: dev-qa@test-rig");
  });

  it("resumeCommand and recoveryGuidance preserve Codex config profile", () => {
    db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run("rig-2", "test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, namespace, label) VALUES (?, ?, ?, ?)").run("pod-2", "rig-2", "platform", "Platform");
    db.prepare(
      "INSERT INTO nodes (id, rig_id, logical_id, runtime, codex_config_profile, cwd, pod_id, agent_ref, profile, resolved_spec_name, resolved_spec_version, resolved_spec_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).run("node-codex", "rig-2", "platform.mac-admin", "codex", "sysadmin", "/Users/example", "pod-2", "local:agents/mac-admin", "default", "mac-admin", "1.0.0", "hash");
    seedSession(db, "node-codex", "platform-mac-admin@kernel", {
      resumeType: "codex_id",
      resumeToken: "sess-456",
    });

    const entry = getNodeInventory(db, "rig-2").find((e) => e.logicalId === "platform.mac-admin");

    expect(entry?.codexConfigProfile).toBe("sysadmin");
    expect(entry?.resumeCommand).toBe("codex -p 'sysadmin' '-c' 'check_for_update_on_startup=false' resume 'sess-456'");
    expect(entry?.resumeCommandLabel).toBe("flags from current settings");
    expect(entry?.recoveryGuidance).toBeNull(); // relocated to detail
    const detail = getNodeDetail(db, "rig-2", "platform.mac-admin");
    expect(detail?.codexConfigProfile).toBe("sysadmin");
    expect(detail?.recoveryGuidance?.commands).toContain("codex -p 'sysadmin' '-c' 'check_for_update_on_startup=false' resume 'sess-456'");
    expect(detail?.recoveryGuidance?.notes).toContain("flags from current settings");
    expect(detail?.recoveryGuidance?.notes).toContain("Preserve Codex config profile: sysadmin");
  });

  // Test 7: startupStatus reflects session startup_status column
  it("startupStatus reflects session startup_status", () => {
    seedPodAwareRig(db);
    seedSession(db, "node-1", "dev-impl@test-rig", { startupStatus: "failed" });

    const entries = getNodeInventory(db, "rig-1");
    const entry = entries.find((e) => e.logicalId === "dev.impl");
    expect(entry?.startupStatus).toBe("failed");
  });

  // Test 8: restoreOutcome populated from restore.completed event
  it("restoreOutcome = 'resumed' from restore.completed event", () => {
    seedPodAwareRig(db);
    seedSession(db, "node-1", "dev-impl@test-rig");
    seedEvent(db, "rig-1", "node-1", "restore.completed", {
      rigId: "rig-1",
      snapshotId: "snap-1",
      result: {
        snapshotId: "snap-1",
        preRestoreSnapshotId: "snap-0",
        nodes: [
          { nodeId: "node-1", logicalId: "dev.impl", status: "resumed" },
          { nodeId: "node-2", logicalId: "infra.server", status: "failed" },
        ],
        warnings: [],
      },
    });

    const entries = getNodeInventory(db, "rig-1");
    const agent = entries.find((e) => e.logicalId === "dev.impl");
    const infra = entries.find((e) => e.logicalId === "infra.server");
    expect(agent?.restoreOutcome).toBe("resumed");
    expect(infra?.restoreOutcome).toBe("failed");
  });

  // OPR.0.3.4.6 — cross-surface regression guard: restoreOutcome attention_required
  // projects to both restoreOutcome=attention_required AND lifecycleState=attention_required.
  it("OPR.0.3.4.6 guard: restoreOutcome attention_required projects to node lifecycleState attention_required (never failed)", () => {
    seedPodAwareRig(db);
    seedSession(db, "node-1", "dev-impl@test-rig");
    seedEvent(db, "rig-1", "node-1", "restore.completed", {
      rigId: "rig-1",
      snapshotId: "snap-1",
      result: {
        snapshotId: "snap-1",
        preRestoreSnapshotId: "snap-0",
        nodes: [
          { nodeId: "node-1", logicalId: "dev.impl", status: "attention_required" },
        ],
        warnings: [],
      },
    });

    const entries = getNodeInventory(db, "rig-1");
    const node = entries.find((e) => e.logicalId === "dev.impl");
    expect(node?.restoreOutcome).toBe("attention_required");
    expect(node?.lifecycleState).toBe("attention_required");
    expect(node?.lifecycleState).not.toBe("failed");
  });

  // Resume state naming: rebuilt and fresh outcomes from inventory
  it("restoreOutcome maps checkpoint_written to 'rebuilt' and fresh_no_checkpoint to 'fresh'", () => {
    seedPodAwareRig(db);
    seedSession(db, "node-1", "dev-impl@test-rig");
    seedSession(db, "node-2", "infra-server@test-rig");
    seedEvent(db, "rig-1", "node-1", "restore.completed", {
      rigId: "rig-1",
      snapshotId: "snap-1",
      result: {
        snapshotId: "snap-1",
        preRestoreSnapshotId: "snap-0",
        nodes: [
          { nodeId: "node-1", logicalId: "dev.impl", status: "rebuilt" },
          { nodeId: "node-2", logicalId: "infra.server", status: "fresh" },
        ],
        warnings: [],
      },
    });

    const entries = getNodeInventory(db, "rig-1");
    const agent = entries.find((e) => e.logicalId === "dev.impl");
    const infra = entries.find((e) => e.logicalId === "infra.server");
    expect(agent?.restoreOutcome).toBe("rebuilt");
    expect(infra?.restoreOutcome).toBe("fresh");
  });

  // Test 9: latestError populated from startup_failed events
  it("latestError from startup_failed event", () => {
    seedPodAwareRig(db);
    seedSession(db, "node-1", "dev-impl@test-rig", { startupStatus: "failed" });
    seedEvent(db, "rig-1", "node-1", "node.startup_failed", {
      rigId: "rig-1",
      nodeId: "node-1",
      error: "harness launch timeout after 30s",
    });

    const entries = getNodeInventory(db, "rig-1");
    const entry = entries.find((e) => e.logicalId === "dev.impl");
    expect(entry?.latestError).toBe("harness launch timeout after 30s");
  });

  it("clears stale latestError when the newest session is ready", () => {
    seedPodAwareRig(db);
    seedSession(db, "node-1", "dev-impl@test-rig", { startupStatus: "ready" });
    seedEvent(db, "rig-1", "node-1", "node.startup_failed", {
      rigId: "rig-1",
      nodeId: "node-1",
      error: "old startup failure",
    });

    const entries = getNodeInventory(db, "rig-1");
    const entry = entries.find((e) => e.logicalId === "dev.impl");
    expect(entry?.latestError).toBeNull();
  });

  it("clears stale attention_required residue when the newest session is ready", () => {
    seedPodAwareRig(db);
    seedSession(db, "node-1", "dev-impl@test-rig-old", { id: "sess-node-1-0001", startupStatus: "attention_required" });
    seedSession(db, "node-1", "dev-impl@test-rig", { id: "sess-node-1-0002", startupStatus: "ready" });
    seedEvent(db, "rig-1", "node-1", "node.startup_failed", {
      rigId: "rig-1",
      nodeId: "node-1",
      error: "Claude was waiting for trust approval",
    });

    const entries = getNodeInventory(db, "rig-1");
    const entry = entries.find((e) => e.logicalId === "dev.impl");
    expect(entry?.startupStatus).toBe("ready");
    expect(entry?.latestError).toBeNull();
  });

  // Test 10: Legacy rigs produce inventory with legacy session names
  it("legacy rigs produce inventory with legacy session names", () => {
    db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run("rig-leg", "r01");
    db.prepare(
      "INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES (?, ?, ?, ?)"
    ).run("node-leg", "rig-leg", "worker", "claude-code");
    seedSession(db, "node-leg", "r01-worker");

    const entries = getNodeInventory(db, "rig-leg");
    expect(entries).toHaveLength(1);
    expect(entries[0]!.canonicalSessionName).toBe("r01-worker");
    expect(entries[0]!.nodeKind).toBe("agent");
    expect(entries[0]!.podId).toBeNull();
  });

  // Test 11: getNodeDetail returns startupFiles from node_startup_context
  it("getNodeDetail returns startupFiles from node_startup_context", () => {
    seedPodAwareRig(db);
    seedSession(db, "node-1", "dev-impl@test-rig");
    seedStartupContext(db, "node-1", {
      files: [
        { path: "role.md", deliveryHint: "send_text", required: true },
        { path: "culture.md", deliveryHint: "guidance_merge", required: false },
      ],
    });

    const detail = getNodeDetail(db, "rig-1", "dev.impl");
    expect(detail).not.toBeNull();
    expect(detail!.startupFiles).toHaveLength(2);
    expect(detail!.startupFiles[0]!.path).toBe("role.md");
    // Binding.id regression: must match the real PK from bindings table
    expect(detail!.binding).not.toBeNull();
    expect(detail!.binding!.id).toBe("bind-node-1");
  });

  // Test 12: getNodeDetail returns recentEvents using events.node_id
  it("getNodeDetail returns recentEvents for the node", () => {
    seedPodAwareRig(db);
    seedSession(db, "node-1", "dev-impl@test-rig");
    seedEvent(db, "rig-1", "node-1", "node.startup_pending", { rigId: "rig-1", nodeId: "node-1" });
    seedEvent(db, "rig-1", "node-1", "node.startup_ready", { rigId: "rig-1", nodeId: "node-1" });
    // Event for a different node — should not appear
    seedEvent(db, "rig-1", "node-2", "node.startup_pending", { rigId: "rig-1", nodeId: "node-2" });

    const detail = getNodeDetail(db, "rig-1", "dev.impl");
    expect(detail).not.toBeNull();
    expect(detail!.recentEvents).toHaveLength(2);
    expect(detail!.recentEvents.map((e) => e.type)).toEqual(["node.startup_ready", "node.startup_pending"]);
  });

  // Test 13: getNodeDetail installedResources fallback from startup context projection
  it("getNodeDetail installedResources from startup context projection fallback", () => {
    seedPodAwareRig(db);
    seedSession(db, "node-1", "dev-impl@test-rig");
    seedStartupContext(db, "node-1", {
      // Use real persisted shape from startup-orchestrator.ts line 139
      projectionEntries: [
        { effectiveId: "skill-1", category: "skills", target: ".claude/skills/skill-1", sourceSpec: "impl", sourcePath: "skills/s1", resourcePath: "s1", absolutePath: "/project/agents/impl/skills/s1", mergeStrategy: "overwrite" },
        { effectiveId: "guidance-1", category: "guidance", target: "CLAUDE.md", sourceSpec: "impl", sourcePath: "guidance.md", resourcePath: "guidance.md", absolutePath: "/project/agents/impl/guidance.md", mergeStrategy: "append" },
      ],
    });

    const detail = getNodeDetail(db, "rig-1", "dev.impl");
    expect(detail).not.toBeNull();
    expect(detail!.installedResources).toHaveLength(2);
    expect(detail!.installedResources[0]!.id).toBe("skill-1");
    expect(detail!.installedResources[0]!.targetPath).toBe(".claude/skills/skill-1");
  });

  // Test 14: getNodeDetail infrastructureStartupCommand from terminal send_text
  it("getNodeDetail infrastructureStartupCommand for terminal node", () => {
    seedPodAwareRig(db);
    seedSession(db, "node-2", "infra-server@test-rig");
    seedStartupContext(db, "node-2", {
      actions: [
        { type: "send_text", value: "npm run dev" },
        { type: "send_text", value: "echo ready" },
      ],
      runtime: "terminal",
    });

    const detail = getNodeDetail(db, "rig-1", "infra.server");
    expect(detail).not.toBeNull();
    expect(detail!.infrastructureStartupCommand).toBe("npm run dev");
    expect(detail!.nodeKind).toBe("infrastructure");
  });

  // Test 15: getNodeDetail installedResources adapter-backed path
  it("getNodeDetail installedResources via adapter listInstalled", () => {
    seedPodAwareRig(db);
    seedSession(db, "node-1", "dev-impl@test-rig");
    const adapter = mockAdapter({
      listInstalled: vi.fn(() => [
        { effectiveId: "live-skill", category: "skills", installedPath: ".claude/skills/live" },
      ]),
    });

    const detail = getNodeDetail(db, "rig-1", "dev.impl", {
      adapters: { "claude-code": adapter },
    });
    expect(detail).not.toBeNull();
    expect(detail!.installedResources).toHaveLength(1);
    expect(detail!.installedResources[0]!.id).toBe("live-skill");
  });

  // L2 lifecycleState projection
  describe("lifecycleState (L2)", () => {
    function seedSnapshotForRig(rigId: string, sessions: Array<{ nodeId: string; resumeToken: string | null }>): void {
      const data = {
        rig: { id: rigId, name: "rig-name", createdAt: "2026-04-28T00:00:00Z", updatedAt: "2026-04-28T00:00:00Z" },
        nodes: [],
        edges: [],
        sessions: sessions.map((s, i) => ({
          id: `sess-snap-${i}`,
          nodeId: s.nodeId,
          sessionName: `tmux-${s.nodeId}`,
          status: "detached",
          resumeType: s.resumeToken ? "claude" : null,
          resumeToken: s.resumeToken,
          restorePolicy: "resume_if_possible",
          lastSeenAt: null,
          createdAt: "2026-04-28T00:00:00Z",
          origin: "launched" as const,
          startupStatus: "ready" as const,
          startupCompletedAt: null,
        })),
        checkpoints: {},
      };
      db.prepare("INSERT INTO snapshots (id, rig_id, kind, status, data) VALUES (?, ?, ?, ?, ?)")
        .run(`snap-${rigId}`, rigId, "manual", "complete", JSON.stringify(data));
    }

    it("running session -> lifecycleState=running", () => {
      seedPodAwareRig(db);
      seedSession(db, "node-1", "dev-impl@test-rig", { status: "running" });

      const entries = getNodeInventory(db, "rig-1");
      const entry = entries.find((e) => e.logicalId === "dev.impl");
      expect(entry?.lifecycleState).toBe("running");
    });

    it("detached session + usable snapshot with token for THIS node -> lifecycleState=recoverable", () => {
      seedPodAwareRig(db);
      seedSession(db, "node-1", "dev-impl@test-rig", { status: "detached" });
      seedSnapshotForRig("rig-1", [{ nodeId: "node-1", resumeToken: "abc-123" }]);

      const entries = getNodeInventory(db, "rig-1");
      const entry = entries.find((e) => e.logicalId === "dev.impl");
      expect(entry?.lifecycleState).toBe("recoverable");
    });

    it("a snapshot taken before its occupant's native id was recorded reads recoverable once that session's own record has it (#4467)", () => {
      seedPodAwareRig(db);
      seedSession(db, "node-1", "dev-impl@test-rig", { id: "sess-late", status: "detached" });
      const occupant = { id: "sess-late", nodeId: "node-1", sessionName: "dev-impl@test-rig", status: "running", resumeType: null, resumeToken: null,
        restorePolicy: "resume_if_possible", lastSeenAt: null, createdAt: "2026-04-28T00:00:00Z", origin: "launched", startupStatus: "ready", startupCompletedAt: null };
      const data = {
        rig: { id: "rig-1", name: "rig-name", createdAt: "2026-04-28T00:00:00Z", updatedAt: "2026-04-28T00:00:00Z" },
        nodes: [{ id: "node-1", logicalId: "dev.impl", runtime: "claude-code" }], edges: [], sessions: [occupant], checkpoints: {},
        activeSessionIdByNode: { "node-1": "sess-late" }, activeOccupantsByNode: { "node-1": { kind: "resolved", sessionId: "sess-late" } },
      };
      db.prepare("INSERT INTO snapshots (id, rig_id, kind, status, data) VALUES ('snap-late', 'rig-1', 'fresh-launch', 'complete', ?)").run(JSON.stringify(data));
      const state = () => getNodeInventory(db, "rig-1").find((e) => e.logicalId === "dev.impl")?.lifecycleState;
      expect(state()).toBe("detached"); // nothing recorded yet: nothing to resume
      db.prepare("UPDATE sessions SET resume_type = 'claude_id', resume_token = 'reported-after-the-snapshot' WHERE id = 'sess-late'").run();
      expect(state()).toBe("recoverable");
      // Another session's id never counts: an earlier row of this node with an id, while the occupant has none.
      db.prepare("UPDATE sessions SET resume_type = NULL, resume_token = NULL WHERE id = 'sess-late'").run();
      seedSession(db, "node-1", "dev-impl@test-rig", { id: "sess-earlier", status: "exited", resumeType: "claude_id", resumeToken: "other-session" });
      expect(state()).toBe("detached");
      // A later row is the seat's current session: an explicit relaunch resumes it from its own
      // record, so it reads recoverable. That is a selection, not a completion of the occupant's id.
      seedSession(db, "node-1", "dev-impl@test-rig", { id: "sess-later", status: "exited", resumeType: "claude_id", resumeToken: "later-session" });
      expect(state()).toBe("recoverable");
    });

    it("a stored snapshot whose occupant token isn't text is skipped without throwing, and other rigs still read (#4467 R3-C-F1)", () => {
      seedPodAwareRig(db);
      seedSession(db, "node-1", "dev-impl@test-rig", { id: "sess-bad", status: "detached", resumeType: "claude_id", resumeToken: "in-the-record" });
      db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-2', 'healthy-rig')").run();
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES ('node-9', 'rig-2', 'dev.ok', 'claude-code', '/project')").run();
      seedSession(db, "node-9", "dev-ok@healthy-rig", { id: "sess-ok", status: "detached", resumeType: "claude_id", resumeToken: "healthy-token" });
      const snapshot = (rigId: string, nodeId: string, sessionId: string, resumeToken: unknown) => JSON.stringify({
        rig: { id: rigId, name: rigId, createdAt: "2026-04-28T00:00:00Z", updatedAt: "2026-04-28T00:00:00Z" },
        nodes: [{ id: nodeId, logicalId: "dev.x", runtime: "claude-code" }], edges: [], checkpoints: {},
        sessions: [{ id: sessionId, nodeId, sessionName: "x", status: "running", resumeType: "claude_id", resumeToken,
          restorePolicy: "resume_if_possible", lastSeenAt: null, createdAt: "2026-04-28T00:00:00Z", origin: "launched", startupStatus: "ready", startupCompletedAt: null }],
        activeSessionIdByNode: { [nodeId]: sessionId }, activeOccupantsByNode: { [nodeId]: { kind: "resolved", sessionId } },
      });
      db.prepare("INSERT INTO snapshots (id, rig_id, kind, status, data) VALUES ('snap-ok', 'rig-2', 'fresh-launch', 'complete', ?)")
        .run(snapshot("rig-2", "node-9", "sess-ok", "healthy-token"));
      for (const [i, malformed] of [42, false, { id: "x" }].entries()) {
        db.prepare("DELETE FROM snapshots WHERE rig_id = 'rig-1'").run();
        db.prepare("INSERT INTO snapshots (id, rig_id, kind, status, data) VALUES (?, 'rig-1', 'fresh-launch', 'complete', ?)")
          .run(`snap-bad-${i}`, snapshot("rig-1", "node-1", "sess-bad", malformed));
        // Left as read, not completed from the record: the seat reads detached, as it did before #4467.
        expect(getNodeInventory(db, "rig-1").find((e) => e.logicalId === "dev.impl")?.lifecycleState).toBe("detached");
        const all = getNodeInventoryForAllRigs(db);
        expect(all.get("rig-1")?.find((e) => e.logicalId === "dev.impl")?.lifecycleState).toBe("detached");
        expect(all.get("rig-2")?.find((e) => e.logicalId === "dev.ok")?.lifecycleState).toBe("recoverable");
      }
    });

    it("a rig's stopped seats share one launch snapshot selection per inventory build", () => {
      seedPodAwareRig(db);
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd, pod_id) VALUES ('node-3', 'rig-1', 'dev.qa', 'claude-code', '/project', 'pod-1')").run();
      seedSession(db, "node-1", "dev-impl@test-rig", { status: "exited" });
      seedSession(db, "node-3", "dev-qa@test-rig", { status: "exited" });
      // No snapshot names a running occupant, so each stopped seat falls back to the launch's own selection.
      const select = vi.spyOn(SnapshotRepository.prototype, "findLatestRestoreUsable");
      try {
        getNodeInventory(db, "rig-1");
        expect(select).toHaveBeenCalledTimes(1);
        getNodeInventoryForAllRigs(db);
        expect(select).toHaveBeenCalledTimes(2);
      } finally {
        select.mockRestore();
      }
    });

    it("stopped seats sharing one non-null launch snapshot each keep their own forecast", () => {
      seedPodAwareRig(db);
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd, pod_id) VALUES ('node-3', 'rig-1', 'dev.qa', 'claude-code', '/project', 'pod-1')").run();
      // A periodic capture taken while every seat was down: restore-usable, but it names no running occupant, so each seat
      // reads the launch's own selection, and that selection is the same snapshot for both.
      const data = {
        rig: { id: "rig-1", name: "test-rig", createdAt: "2026-04-28T00:00:00Z", updatedAt: "2026-04-28T00:00:00Z" },
        nodes: [{ id: "node-1", logicalId: "dev.impl", runtime: "claude-code" }, { id: "node-3", logicalId: "dev.qa", runtime: "claude-code" }],
        edges: [], sessions: [], checkpoints: {},
        activeOccupantsByNode: { "node-1": { kind: "absent" }, "node-3": { kind: "absent" } },
      };
      db.prepare("INSERT INTO snapshots (id, rig_id, kind, status, data) VALUES ('snap-down', 'rig-1', 'auto-periodic', 'complete', ?)").run(JSON.stringify(data));
      // dev.impl's current session holds a conversation id, so its relaunch follows it; dev.qa's never recorded one.
      seedSession(db, "node-1", "dev-impl@test-rig", { id: "sess-impl", status: "exited", resumeType: "claude_id", resumeToken: "impl-conversation" });
      seedSession(db, "node-3", "dev-qa@test-rig", { id: "sess-qa", status: "exited" });
      const select = vi.spyOn(SnapshotRepository.prototype, "findLatestRestoreUsable");
      try {
        for (const entries of [getNodeInventory(db, "rig-1"), getNodeInventoryForAllRigs(db).get("rig-1") ?? []]) {
          expect(entries.find((e) => e.logicalId === "dev.impl")?.lifecycleState).toBe("recoverable");
          expect(entries.find((e) => e.logicalId === "dev.qa")?.lifecycleState).toBe("detached");
        }
        expect(select).toHaveBeenCalledTimes(2); // one selection per build, shared by both seats
        expect(select.mock.results.every((r) => (r.value as { id?: string } | null)?.id === "snap-down")).toBe(true);
      } finally {
        select.mockRestore();
      }
    });

    it("detached session + snapshot exists but resume token is null for this node -> lifecycleState=detached", () => {
      seedPodAwareRig(db);
      seedSession(db, "node-1", "dev-impl@test-rig", { status: "detached" });
      // Snapshot has token for a DIFFERENT node, not this one
      seedSnapshotForRig("rig-1", [{ nodeId: "node-2", resumeToken: "xyz-789" }]);

      const entries = getNodeInventory(db, "rig-1");
      const entry = entries.find((e) => e.logicalId === "dev.impl");
      expect(entry?.lifecycleState).toBe("detached");
    });

    it("detached session + no snapshot -> lifecycleState=detached", () => {
      seedPodAwareRig(db);
      seedSession(db, "node-1", "dev-impl@test-rig", { status: "detached" });

      const entries = getNodeInventory(db, "rig-1");
      const entry = entries.find((e) => e.logicalId === "dev.impl");
      expect(entry?.lifecycleState).toBe("detached");
    });

    it("restoreOutcome=failed + tmux session alive -> lifecycleState=attention_required (Claude resume-prompt proxy)", () => {
      seedPodAwareRig(db);
      seedSession(db, "node-1", "dev-impl@test-rig", { status: "running" });
      // Persist a restore.completed event with this node failed
      seedEvent(db, "rig-1", "node-1", "restore.completed", {
        result: { rigResult: "partially_restored", nodes: [{ nodeId: "node-1", status: "failed" }] },
      });

      const entries = getNodeInventory(db, "rig-1");
      const entry = entries.find((e) => e.logicalId === "dev.impl");
      expect(entry?.restoreOutcome).toBe("failed");
      expect(entry?.lifecycleState).toBe("attention_required");
    });

    it("exited session + no snapshot -> lifecycleState=detached", () => {
      seedPodAwareRig(db);
      seedSession(db, "node-1", "dev-impl@test-rig", { status: "exited" });

      const entries = getNodeInventory(db, "rig-1");
      const entry = entries.find((e) => e.logicalId === "dev.impl");
      expect(entry?.lifecycleState).toBe("detached");
    });
  });

  describe("deriveRestoreOutcome per-node-latest (OPR.0.3.4.11)", () => {
    it("reads restore.subset_completed for a target node", () => {
      seedPodAwareRig(db);
      seedSession(db, "node-1", "dev-impl@test-rig");
      seedEvent(db, "rig-1", "node-1", "restore.subset_completed", {
        rigId: "rig-1",
        snapshotId: "snap-1",
        result: {
          snapshotId: "snap-1",
          nodes: [
            { nodeId: "node-1", logicalId: "dev.impl", status: "resumed" },
          ],
          warnings: [],
        },
      });

      const entries = getNodeInventory(db, "rig-1");
      const agent = entries.find((e) => e.logicalId === "dev.impl");
      expect(agent?.restoreOutcome).toBe("resumed");
    });

    it("non-target node keeps prior restore.completed outcome after restore.subset_completed", () => {
      seedPodAwareRig(db);
      seedSession(db, "node-1", "dev-impl@test-rig");
      seedSession(db, "node-2", "infra-server@test-rig");
      // Prior full restore: node-2 was attention_required
      seedEvent(db, "rig-1", "node-2", "restore.completed", {
        rigId: "rig-1",
        snapshotId: "snap-0",
        result: {
          snapshotId: "snap-0",
          nodes: [
            { nodeId: "node-1", logicalId: "dev.impl", status: "resumed" },
            { nodeId: "node-2", logicalId: "infra.server", status: "attention_required" },
          ],
          warnings: [],
        },
      });
      // Later subset launch: only node-1
      seedEvent(db, "rig-1", "node-1", "restore.subset_completed", {
        rigId: "rig-1",
        snapshotId: "snap-1",
        result: {
          snapshotId: "snap-1",
          nodes: [
            { nodeId: "node-1", logicalId: "dev.impl", status: "resumed" },
          ],
          warnings: [],
        },
      });

      const entries = getNodeInventory(db, "rig-1");
      const target = entries.find((e) => e.logicalId === "dev.impl");
      const nonTarget = entries.find((e) => e.logicalId === "infra.server");
      expect(target?.restoreOutcome).toBe("resumed");
      // Non-target keeps its prior outcome, NOT clobbered to n-a
      expect(nonTarget?.restoreOutcome).toBe("attention_required");
    });

    it("never-restored node remains n-a even after subset_completed for other nodes", () => {
      seedPodAwareRig(db);
      seedSession(db, "node-1", "dev-impl@test-rig");
      seedEvent(db, "rig-1", "node-1", "restore.subset_completed", {
        rigId: "rig-1",
        snapshotId: "snap-1",
        result: {
          snapshotId: "snap-1",
          nodes: [
            { nodeId: "node-1", logicalId: "dev.impl", status: "resumed" },
          ],
          warnings: [],
        },
      });

      const entries = getNodeInventory(db, "rig-1");
      const other = entries.find((e) => e.logicalId === "infra.server");
      expect(other?.restoreOutcome).toBe("n-a");
    });
  });

  describe("heldReason (OPR.0.3.4.11)", () => {
    it("derives heldReason from node.held event", () => {
      seedPodAwareRig(db);
      seedEvent(db, "rig-1", "node-2", "node.held", {
        rigId: "rig-1",
        nodeId: "node-2",
        logicalId: "infra.server",
        reason: "codex auth expired",
      });

      const entries = getNodeInventory(db, "rig-1");
      const held = entries.find((e) => e.logicalId === "infra.server");
      expect(held?.heldReason).toBe("codex auth expired");
    });

    it("heldReason is null when no node.held event exists", () => {
      seedPodAwareRig(db);

      const entries = getNodeInventory(db, "rig-1");
      const entry = entries.find((e) => e.logicalId === "dev.impl");
      expect(entry?.heldReason).toBeNull();
    });

    it("heldReason is superseded (null) when node has a running session", () => {
      seedPodAwareRig(db);
      seedEvent(db, "rig-1", "node-1", "node.held", {
        rigId: "rig-1",
        nodeId: "node-1",
        logicalId: "dev.impl",
        reason: "excluded_from_subset",
      });
      seedSession(db, "node-1", "dev-impl@test-rig", { status: "running" });

      const entries = getNodeInventory(db, "rig-1");
      const entry = entries.find((e) => e.logicalId === "dev.impl");
      expect(entry?.heldReason).toBeNull();
    });

    it("heldReason is superseded by a newer restore.subset_completed containing the node (rig-scoped event, no node_id)", () => {
      seedPodAwareRig(db);
      // First: held (node-scoped)
      seedEvent(db, "rig-1", "node-1", "node.held", {
        rigId: "rig-1",
        nodeId: "node-1",
        logicalId: "dev.impl",
        reason: "excluded_from_subset",
      });
      // Then: launched via subset — rig-scoped event (node_id NULL in production)
      db.prepare(
        "INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, NULL, ?, ?)"
      ).run("rig-1", "restore.subset_completed", JSON.stringify({
        type: "restore.subset_completed",
        rigId: "rig-1",
        snapshotId: "snap-2",
        result: {
          snapshotId: "snap-2",
          nodes: [
            { nodeId: "node-1", logicalId: "dev.impl", status: "resumed" },
          ],
          warnings: [],
        },
      }));

      const entries = getNodeInventory(db, "rig-1");
      const entry = entries.find((e) => e.logicalId === "dev.impl");
      expect(entry?.heldReason).toBeNull();
    });
  });

  describe("deriveRestoreOutcome folds restore.outcome_reconciled (OPR.0.4.0.16)", () => {
    it("reconcile event overrides earlier failed restore outcome", () => {
      seedPodAwareRig(db);
      seedSession(db, "node-1", "dev-impl@test-rig");
      seedEvent(db, "rig-1", "node-1", "restore.completed", {
        rigId: "rig-1", snapshotId: "snap-1",
        result: { snapshotId: "snap-1", nodes: [{ nodeId: "node-1", logicalId: "dev.impl", status: "failed" }], warnings: [] },
      });
      db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, ?, ?)").run(
        "rig-1", "node-1", "restore.outcome_reconciled",
        JSON.stringify({ type: "restore.outcome_reconciled", rigId: "rig-1", nodeId: "node-1", attemptId: 1, from: "failed", to: "operator_recovered", evidence: { source: "strict" } }),
      );

      const entries = getNodeInventory(db, "rig-1");
      const entry = entries.find((e) => e.logicalId === "dev.impl");
      expect(entry?.restoreOutcome).toBe("operator_recovered");
    });

    it("newer failed restore outcome is NOT overridden by older reconcile", () => {
      seedPodAwareRig(db);
      seedSession(db, "node-1", "dev-impl@test-rig");
      db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, ?, ?)").run(
        "rig-1", "node-1", "restore.outcome_reconciled",
        JSON.stringify({ type: "restore.outcome_reconciled", rigId: "rig-1", nodeId: "node-1", attemptId: 1, from: "failed", to: "operator_recovered", evidence: { source: "strict" } }),
      );
      seedEvent(db, "rig-1", "node-1", "restore.completed", {
        rigId: "rig-1", snapshotId: "snap-2",
        result: { snapshotId: "snap-2", nodes: [{ nodeId: "node-1", logicalId: "dev.impl", status: "failed" }], warnings: [] },
      });

      const entries = getNodeInventory(db, "rig-1");
      const entry = entries.find((e) => e.logicalId === "dev.impl");
      expect(entry?.restoreOutcome).toBe("failed");
    });

    it("reconcile for one node does not affect another node", () => {
      seedPodAwareRig(db);
      seedSession(db, "node-1", "dev-impl@test-rig");
      seedSession(db, "node-2", "infra-server@test-rig");
      seedEvent(db, "rig-1", "node-1", "restore.completed", {
        rigId: "rig-1", snapshotId: "snap-1",
        result: { snapshotId: "snap-1", nodes: [
          { nodeId: "node-1", logicalId: "dev.impl", status: "failed" },
          { nodeId: "node-2", logicalId: "infra.server", status: "failed" },
        ], warnings: [] },
      });
      db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, ?, ?)").run(
        "rig-1", "node-1", "restore.outcome_reconciled",
        JSON.stringify({ type: "restore.outcome_reconciled", rigId: "rig-1", nodeId: "node-1", attemptId: 1, from: "failed", to: "operator_recovered", evidence: { source: "strict" } }),
      );

      const entries = getNodeInventory(db, "rig-1");
      expect(entries.find((e) => e.logicalId === "dev.impl")?.restoreOutcome).toBe("operator_recovered");
      expect(entries.find((e) => e.logicalId === "infra.server")?.restoreOutcome).toBe("failed");
    });

    it("no reconcile event leaves failed restore outcome unchanged", () => {
      seedPodAwareRig(db);
      seedSession(db, "node-1", "dev-impl@test-rig");
      seedEvent(db, "rig-1", "node-1", "restore.completed", {
        rigId: "rig-1", snapshotId: "snap-1",
        result: { snapshotId: "snap-1", nodes: [{ nodeId: "node-1", logicalId: "dev.impl", status: "failed" }], warnings: [] },
      });

      const entries = getNodeInventory(db, "rig-1");
      expect(entries.find((e) => e.logicalId === "dev.impl")?.restoreOutcome).toBe("failed");
    });
  });

  // #116 — a ready fresh launch of the node's current occupant generation means
  // a restore attempt that started before it describes the retired occupant.
  describe("restore outcomes fenced by a ready current-generation fresh launch (#116)", () => {
    beforeEach(() => {
      seedPodAwareRig(db);
      seedSession(db, "node-1", "dev-impl@test-rig", { id: "sess-fresh", status: "running" });
      seedTenure(1, "gen-old", "initial");
    });

    function seedTenure(ordinal: number, generation: string, kind: string) {
      db.prepare("INSERT INTO occupant_tenures (id, node_id, generation_ordinal, generation_uuid, kind) VALUES (?, ?, ?, ?, ?)")
        .run(`tenure-${generation}`, "node-1", ordinal, generation, kind);
    }

    // Restore events are rig-scoped in production (node_id NULL).
    function seedRigEvent(type: string, payload: Record<string, unknown>): number {
      return Number(db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, NULL, ?, ?)")
        .run("rig-1", type, JSON.stringify({ ...payload, type, rigId: "rig-1" })).lastInsertRowid);
    }

    function startRestore(snapshotId: string): number {
      return seedRigEvent("restore.started", { snapshotId, intendedRoster: [{ nodeId: "node-1", logicalId: "dev.impl" }] });
    }

    function completeRestore(snapshotId: string, status: string, type = "restore.completed") {
      seedRigEvent(type, { snapshotId, result: { snapshotId, nodes: [{ nodeId: "node-1", logicalId: "dev.impl", status }], warnings: [] } });
    }

    function freshLaunch(generation: string, opts?: { status?: string; sessionId?: string; type?: string }) {
      seedEvent(db, "rig-1", "node-1", opts?.type ?? "seat.fresh_launched", {
        rigId: "rig-1", nodeId: "node-1", sessionId: opts?.sessionId ?? "sess-fresh",
        newGeneration: generation, status: opts?.status ?? "ready",
      });
    }

    function launchFreshOccupant(opts?: { status?: string }) {
      seedTenure(2, "gen-new", "fresh");
      freshLaunch("gen-new", opts);
    }

    function agent() {
      return getNodeInventory(db, "rig-1").find((e) => e.logicalId === "dev.impl");
    }

    function eventCount(): number {
      return (db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;
    }

    it("a failed full restore followed by a ready fresh launch reads from the live session", () => {
      startRestore("snap-1");
      completeRestore("snap-1", "failed");
      launchFreshOccupant();
      db.prepare("UPDATE nodes SET continuity_outcome = 'fresh', occupant_lifecycle = 'active' WHERE id = 'node-1'").run();
      const before = eventCount();

      expect(agent()).toMatchObject({ restoreOutcome: "n-a", lifecycleState: "running", continuityOutcome: "fresh" });
      expect(eventCount()).toBe(before);
    });

    it("the fleet inventory applies the same fence", () => {
      startRestore("snap-1");
      completeRestore("snap-1", "failed");
      launchFreshOccupant();

      const entry = getNodeInventoryForAllRigs(db).get("rig-1")?.find((e) => e.logicalId === "dev.impl");
      expect(entry).toMatchObject({ restoreOutcome: "n-a", lifecycleState: "running" });
    });

    it("the same occupant keeps the failed outcome", () => {
      startRestore("snap-1");
      completeRestore("snap-1", "failed");

      expect(agent()).toMatchObject({ restoreOutcome: "failed", lifecycleState: "attention_required" });
    });

    it("a restore attempt started after the fresh launch describes the new occupant", () => {
      launchFreshOccupant();
      startRestore("snap-2");
      completeRestore("snap-2", "failed");

      expect(agent()).toMatchObject({ restoreOutcome: "failed", lifecycleState: "attention_required" });
    });

    it("a fresh launch that needed attention leaves the failed outcome", () => {
      startRestore("snap-1");
      completeRestore("snap-1", "failed");
      launchFreshOccupant({ status: "attention_required" });

      expect(agent()).toMatchObject({ restoreOutcome: "failed", lifecycleState: "attention_required" });
    });

    it("a failed fresh launch leaves the failed outcome", () => {
      startRestore("snap-1");
      completeRestore("snap-1", "failed");
      seedTenure(2, "gen-new", "fresh");
      freshLaunch("gen-new", { type: "seat.fresh_launch_failed" });

      expect(agent()).toMatchObject({ restoreOutcome: "failed", lifecycleState: "attention_required" });
    });

    it("a fresh launch of an earlier generation leaves the failed outcome", () => {
      startRestore("snap-1");
      completeRestore("snap-1", "failed");
      launchFreshOccupant();
      seedTenure(3, "gen-later", "handover");

      expect(agent()).toMatchObject({ restoreOutcome: "failed", lifecycleState: "attention_required" });
    });

    it("contradictory fresh launches of the current generation leave the failed outcome", () => {
      startRestore("snap-1");
      completeRestore("snap-1", "failed");
      launchFreshOccupant();
      freshLaunch("gen-new", { sessionId: "sess-other" });

      expect(agent()).toMatchObject({ restoreOutcome: "failed", lifecycleState: "attention_required" });
    });

    it("a full restore that completes after the fresh launch, for an attempt started before it, is fenced", () => {
      startRestore("snap-1");
      launchFreshOccupant();
      completeRestore("snap-1", "failed");

      expect(agent()).toMatchObject({ restoreOutcome: "n-a", lifecycleState: "running" });
    });

    it("a reconciliation of the old attempt cannot make the fresh occupant resumed", () => {
      const attemptId = startRestore("snap-1");
      completeRestore("snap-1", "failed");
      launchFreshOccupant();
      seedEvent(db, "rig-1", "node-1", "restore.outcome_reconciled", {
        rigId: "rig-1", nodeId: "node-1", attemptId, from: "failed", to: "operator_recovered",
        evidence: { tmux: true, fgProcess: "claude", resumeTokenUsed: true, paneState: "usable" },
      });

      // The continuity column is left unset so a derived resume would show.
      expect(agent()).toMatchObject({ restoreOutcome: "n-a", continuityOutcome: null });
    });

    it("a subset completion before the fresh launch is fenced", () => {
      completeRestore("snap-3", "failed", "restore.subset_completed");
      launchFreshOccupant();

      expect(agent()).toMatchObject({ restoreOutcome: "n-a", lifecycleState: "running" });
    });

    // A subset restore records no start, so a completion after the fresh launch
    // may have started before or after it. It stays current, unresolved.
    it("a subset completion after the fresh launch stays current", () => {
      launchFreshOccupant();
      completeRestore("snap-3", "failed", "restore.subset_completed");

      expect(agent()).toMatchObject({ restoreOutcome: "failed", lifecycleState: "attention_required" });
    });

    // Every subset clear writes attemptId 0: it names no attempt and acknowledges the outcome it replaces.
    function clearWithoutAttempt(from: string) {
      seedEvent(db, "rig-1", "node-1", "restore.outcome_reconciled", {
        rigId: "rig-1", nodeId: "node-1", attemptId: 0, from, to: "operator_recovered", evidence: { source: "operator_attestation" },
      });
    }

    it("a zero-ID clear of a subset completed after the fresh launch reads operator_recovered", () => {
      launchFreshOccupant();
      completeRestore("snap-3", "failed", "restore.subset_completed");
      clearWithoutAttempt("failed");

      expect(agent()).toMatchObject({ restoreOutcome: "operator_recovered", lifecycleState: "running" });
    });

    it("a zero-ID clear of a subset completed before the fresh launch stays fenced", () => {
      completeRestore("snap-3", "failed", "restore.subset_completed");
      launchFreshOccupant();
      clearWithoutAttempt("failed");

      expect(agent()).toMatchObject({ restoreOutcome: "n-a" });
    });

    it("a zero-ID acknowledgment of a full attempt started after the fresh launch keeps that attempt current", () => {
      launchFreshOccupant();
      startRestore("snap-2");
      completeRestore("snap-2", "attention_required");
      clearWithoutAttempt("attention_required");

      expect(agent()).toMatchObject({ restoreOutcome: "operator_recovered" });
    });

    // A completed handover, a discovered successor included, puts a new occupant in the seat: an earlier restore's resumed
    // conversation isn't this occupant's, though the restore keeps its outcome.
    function handOver() {
      seedEvent(db, "rig-1", "node-1", "seat.handover_completed", {
        rigId: "rig-1", nodeId: "node-1", logicalId: "dev.impl", previousOccupant: "dev-impl@test-rig",
        currentOccupant: "dev-impl@test-rig", source: "discovered:disc-1",
      });
    }

    it("a resumed restore is the current occupant's conversation", () => {
      startRestore("snap-1");
      completeRestore("snap-1", "resumed");

      expect(agent()).toMatchObject({ restoreOutcome: "resumed", continuityOutcome: "resumed" });
    });

    it("a discovered successor after a resumed restore doesn't inherit its conversation", () => {
      startRestore("snap-1");
      completeRestore("snap-1", "resumed");
      handOver();
      const before = eventCount();

      expect(agent()).toMatchObject({ restoreOutcome: "resumed", continuityOutcome: null });
      expect(getNodeInventoryForAllRigs(db).get("rig-1")?.find((e) => e.logicalId === "dev.impl"))
        .toMatchObject({ continuityOutcome: null });
      expect(eventCount()).toBe(before);
    });

    it("a restore that resumes the successor after its handover is its conversation", () => {
      handOver();
      startRestore("snap-2");
      completeRestore("snap-2", "resumed");

      expect(agent()).toMatchObject({ continuityOutcome: "resumed" });
    });
  });
});

// OPR.0.4.0.26 — node-LIST payload source dedupe. The LIST drops the heavy
// per-node recoveryGuidance prose and the currentUsage blob; the full data
// is RELOCATED (not deleted) onto the single-node detail / whoami path.
describe("OPR.0.4.0.26 — node-list payload source dedupe", () => {
  let db: Database.Database;
  beforeEach(() => { db = createFullTestDb(); });
  afterEach(() => { db.close(); });

  // A quote-free marker inside the blob so substring checks survive JSON
  // escaping when the value is serialized inside a larger payload.
  const HEAVY_BLOB_MARKER = "ZZHEAVYCURRENTUSAGEBLOBZZ";
  const HEAVY_CURRENT_USAGE = JSON.stringify({ model_context_window: 258400, blob: HEAVY_BLOB_MARKER + "x".repeat(4000) });

  function fullUsage(): ContextUsage {
    return {
      availability: "known",
      reason: null,
      source: "codex_token_count_jsonl",
      usedPercentage: 42,
      remainingPercentage: 58,
      contextWindowSize: 200000,
      totalInputTokens: 1000,
      totalOutputTokens: 2000,
      currentUsage: HEAVY_CURRENT_USAGE,
      transcriptPath: null,
      sessionId: "sess-x",
      sessionName: "dev-impl@test-rig",
      sampledAt: "2026-06-20T00:00:00.000Z",
      fresh: true,
    };
  }

  // Stub store: returns the full usage for every node so we can observe the
  // list-vs-detail split without persisting real samples.
  function stubStore(): ContextUsageStore {
    return {
      getForNodes: (entries: Array<{ nodeId: string }>) =>
        new Map(entries.map((e) => [e.nodeId, fullUsage()])),
      getForNode: () => fullUsage(),
      unknownUsage: () => ({ ...fullUsage(), availability: "unknown", reason: "no_data" }),
    } as unknown as ContextUsageStore;
  }

  it("LIST omits recoveryGuidance (relocated to detail)", () => {
    seedPodAwareRig(db);
    seedSession(db, "node-1", "dev-impl@test-rig", { resumeToken: "abc-123-def" });

    const listEntry = getNodeInventory(db, "rig-1").find((e) => e.logicalId === "dev.impl");
    expect(listEntry?.recoveryGuidance).toBeNull();

    const detail = getNodeDetail(db, "rig-1", "dev.impl");
    expect(detail?.recoveryGuidance).not.toBeNull();
    expect(detail?.recoveryGuidance?.summary).toBeTruthy();
  });

  it("LIST contextUsage drops currentUsage but keeps every scalar", () => {
    seedPodAwareRig(db);
    seedSession(db, "node-1", "dev-impl@test-rig");

    const listEntry = getNodeInventoryWithContext(db, "rig-1", stubStore())
      .find((e) => e.logicalId === "dev.impl");
    const ctx = listEntry?.contextUsage;
    // The heavy blob is gone from the LIST...
    expect(ctx?.currentUsage).toBeNull();
    // ...but the scalars the ring/table/filter consumers use are intact.
    expect(ctx?.usedPercentage).toBe(42);
    expect(ctx?.remainingPercentage).toBe(58);
    expect(ctx?.contextWindowSize).toBe(200000);
    expect(ctx?.totalInputTokens).toBe(1000);
    expect(ctx?.totalOutputTokens).toBe(2000);
    expect(ctx?.sampledAt).toBe("2026-06-20T00:00:00.000Z");
    expect(ctx?.fresh).toBe(true);
    expect(ctx?.source).toBe("codex_token_count_jsonl");
    expect(ctx?.availability).toBe("known");
  });

  it("LIST exposes per-seat transcript ingest health from the capture store", () => {
    seedPodAwareRig(db);
    seedSession(db, "node-1", "dev-impl@test-rig");
    const getIngestHealth = vi.fn(() => ({
      state: "degraded",
      reason: "capture_stale",
      lastCapturedAt: "2026-08-02T08:00:00.000Z",
    }));
    const getWithTranscriptHealth = getNodeInventoryWithContext as unknown as (
      db: Database.Database,
      rigId: string,
      contextStore: ContextUsageStore,
      transcriptStore: { getIngestHealth: typeof getIngestHealth },
    ) => ReturnType<typeof getNodeInventoryWithContext>;

    const entry = getWithTranscriptHealth(db, "rig-1", stubStore(), { getIngestHealth })
      .find((candidate) => candidate.logicalId === "dev.impl");

    expect(getIngestHealth).toHaveBeenCalledWith("test-rig", "dev-impl@test-rig");
    expect(entry?.transcriptIngest).toEqual({
      state: "degraded",
      runtime: "claude-code",
      reason: "capture_stale",
      lastCapturedAt: "2026-08-02T08:00:00.000Z",
    });
  });

  it("DETAIL contextUsage retains the full currentUsage (relocation, not loss)", () => {
    seedPodAwareRig(db);
    seedSession(db, "node-1", "dev-impl@test-rig");

    const detail = getNodeDetailWithContext(db, "rig-1", "dev.impl", stubStore());
    expect(detail?.contextUsage?.currentUsage).toBe(HEAVY_CURRENT_USAGE);
    // Detail also carries full recoveryGuidance.
    expect(detail?.recoveryGuidance).not.toBeNull();
  });

  it("AC-1: LIST JSON omits the heavy blobs; DETAIL JSON keeps them (slimmed + relocated)", () => {
    seedPodAwareRig(db);
    seedSession(db, "node-1", "dev-impl@test-rig", { resumeToken: "abc-123-def" });

    const listJson = JSON.stringify(getNodeInventoryWithContext(db, "rig-1", stubStore()));
    // The heavy currentUsage blob and the per-node guidance prose are NOT in
    // the LIST payload — the two source hogs no longer dominate.
    expect(listJson).not.toContain(HEAVY_BLOB_MARKER);
    expect(listJson).not.toContain("Choose the full conversation option");
    expect(listJson).toContain('"recoveryGuidance":null');

    const detailJson = JSON.stringify(getNodeDetailWithContext(db, "rig-1", "dev.impl", stubStore()));
    // The full data remains retrievable on the single-node DETAIL path.
    expect(detailJson).toContain(HEAVY_BLOB_MARKER);
    expect(detailJson).toContain("Choose the full conversation option");
  });
});

describe("node detail reports a guidance block's installed file only from evidence (#64)", () => {
  let db: Database.Database;
  let cwd: string;
  const block = (id: string, marker = "OpenRig") => `<!-- BEGIN ${marker} MANAGED BLOCK: ${id} -->\nrole text\n<!-- END ${marker} MANAGED BLOCK: ${id} -->\n`;
  const guidance = (target?: string, mergeStrategy = "managed_block") => ({
    effectiveId: "role", category: "guidance", sourceSpec: "impl", sourcePath: "guidance/role.md", resourcePath: "guidance/role.md",
    absolutePath: "/project/agents/impl/guidance/role.md", mergeStrategy, ...(target ? { target } : {}),
  });
  const installed = (runtime = "claude-code", entries: Array<Record<string, string>> = [guidance("AGENTS.md")]) => {
    seedStartupContext(db, "node-1", { runtime, projectionEntries: entries });
    return getNodeDetail(db, "rig-1", "dev.impl")!.installedResources;
  };
  beforeEach(() => {
    db = createFullTestDb();
    seedPodAwareRig(db);
    seedSession(db, "node-1", "dev-impl@test-rig");
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), "inventory-guidance-"));
    db.prepare("UPDATE nodes SET cwd = ? WHERE id = 'node-1'").run(cwd);
  });
  afterEach(() => { db.close(); fs.rmSync(cwd, { recursive: true, force: true }); });

  it("reports the file the runtime merged into, not the spec's declared target, while that file holds the block", () => {
    fs.writeFileSync(path.join(cwd, "CLAUDE.md"), `# Mine\n\n${block("role")}`);
    expect(installed()).toEqual([{ id: "role", category: "guidance", targetPath: path.join(cwd, "CLAUDE.md"),
      declaredTarget: "AGENTS.md", effectiveTarget: path.join(cwd, "CLAUDE.md") }]);
  });

  it("shows no installed path when the runtime's file lacks the block, even where the declared target holds one", () => {
    fs.writeFileSync(path.join(cwd, "CLAUDE.md"), "# Mine\n");
    fs.writeFileSync(path.join(cwd, "AGENTS.md"), block("role"));
    expect(installed()).toEqual([{ id: "role", category: "guidance", targetPath: "",
      declaredTarget: "AGENTS.md", effectiveTarget: path.join(cwd, "CLAUDE.md") }]);
  });

  it("follows the rig's Claude managed-blocks file, Codex's and Pi's AGENTS.md, and the older block markers", () => {
    new RigRepository(db).setRigClaudeManagedBlockFile("rig-1", "CLAUDE.local.md");
    fs.writeFileSync(path.join(cwd, "CLAUDE.local.md"), block("role", "RIGGED"));
    expect(installed()[0]).toMatchObject({ targetPath: path.join(cwd, "CLAUDE.local.md"), effectiveTarget: path.join(cwd, "CLAUDE.local.md") });
    db.prepare("DELETE FROM node_startup_context WHERE node_id = 'node-1'").run();
    fs.writeFileSync(path.join(cwd, "AGENTS.md"), block("role"));
    expect(installed("codex", [guidance("CLAUDE.md")])[0]).toMatchObject({ targetPath: path.join(cwd, "AGENTS.md"),
      declaredTarget: "CLAUDE.md", effectiveTarget: path.join(cwd, "AGENTS.md") });
    db.prepare("DELETE FROM node_startup_context WHERE node_id = 'node-1'").run();
    expect(installed("pi", [guidance("CLAUDE.md")])[0]).toMatchObject({ targetPath: path.join(cwd, "AGENTS.md"),
      declaredTarget: "CLAUDE.md", effectiveTarget: path.join(cwd, "AGENTS.md") });
  });

  it("follows a Pi seat's recorded guidance file in its agent folder, not the repository AGENTS.md (#875)", () => {
    const agentFile = path.join(cwd, "pi-state", "dev-impl@test-rig", "agent", "AGENTS.md");
    fs.mkdirSync(path.dirname(agentFile), { recursive: true });
    fs.writeFileSync(agentFile, block("role"));
    fs.writeFileSync(path.join(cwd, "AGENTS.md"), block("role")); // a stale repository copy isn't evidence for this seat
    seedStartupContext(db, "node-1", { runtime: "pi", projectionEntries: [guidance("AGENTS.md")] });
    db.prepare("UPDATE node_startup_context SET guidance_file = ? WHERE node_id = 'node-1'").run(agentFile);
    expect(getNodeDetail(db, "rig-1", "dev.impl")!.installedResources[0]).toMatchObject({ targetPath: agentFile, effectiveTarget: agentFile });
  });

  it("claims nothing for a runtime with no known guidance file, a merge that writes nothing, or a half-written block", () => {
    fs.writeFileSync(path.join(cwd, "AGENTS.md"), block("role"));
    expect(installed("synth")[0]).toEqual({ id: "role", category: "guidance", targetPath: "", declaredTarget: "AGENTS.md" });
    db.prepare("DELETE FROM node_startup_context WHERE node_id = 'node-1'").run();
    fs.writeFileSync(path.join(cwd, "CLAUDE.md"), block("role"));
    expect(installed("claude-code", [guidance(undefined, "append")])[0]).toMatchObject({ targetPath: "" });
    db.prepare("DELETE FROM node_startup_context WHERE node_id = 'node-1'").run();
    fs.writeFileSync(path.join(cwd, "CLAUDE.md"), "<!-- BEGIN OpenRig MANAGED BLOCK: role -->\nrole text\n");
    expect(installed()[0]).toMatchObject({ targetPath: "" });
  });

  it.each(["OpenRig", "RIGGED"])("claims nothing for a reversed %s pair or an orphan END, which no writer produces", (marker) => {
    const begin = `<!-- BEGIN ${marker} MANAGED BLOCK: role -->`, end = `<!-- END ${marker} MANAGED BLOCK: role -->`;
    for (const text of [`${end}\n${begin}\npartial role text\n`, `# Mine\n${end}\n`]) {
      db.prepare("DELETE FROM node_startup_context WHERE node_id = 'node-1'").run();
      fs.writeFileSync(path.join(cwd, "CLAUDE.md"), text);
      expect(installed()[0]).toEqual({ id: "role", category: "guidance", targetPath: "",
        declaredTarget: "AGENTS.md", effectiveTarget: path.join(cwd, "CLAUDE.md") });
    }
  });

  it("reads the runtime's file at the node's current cwd: a changed cwd whose file lacks the block shows no installed path", () => {
    fs.writeFileSync(path.join(cwd, "CLAUDE.md"), block("role"));
    const moved = fs.mkdtempSync(path.join(os.tmpdir(), "inventory-guidance-moved-"));
    try {
      db.prepare("UPDATE nodes SET cwd = ? WHERE id = 'node-1'").run(moved);
      expect(installed()[0]).toEqual({ id: "role", category: "guidance", targetPath: "",
        declaredTarget: "AGENTS.md", effectiveTarget: path.join(moved, "CLAUDE.md") });
    } finally { fs.rmSync(moved, { recursive: true, force: true }); }
  });
});

describe("Node inventory launchWrapper projection (#2328)", () => {
  let db: Database.Database;
  beforeEach(() => { db = createFullTestDb(); });
  afterEach(() => { db.close(); });

  it.each(["pi", "codex", "claude-code"])("projects %s launchWrapper in inventory and detail, omitting absent or cleared values", runtime => {
    const repo = new RigRepository(db);
    const rig = repo.createRig("wrapper-inv-rig");
    const wrapped = repo.addNode(rig.id, "dev.pi-wrapped", {
      runtime,
      cwd: "/project",
      launchWrapper: ["mtn", "sandbox", "exec", "--seat", "synthetic", "--"],
    });
    const unwrapped = repo.addNode(rig.id, "dev.codex-plain", {
      runtime: "codex",
      cwd: "/project",
    });

    const entries = getNodeInventory(db, rig.id);
    const wrappedEntry = entries.find((e) => e.nodeId === wrapped.id)!;
    const unwrappedEntry = entries.find((e) => e.nodeId === unwrapped.id)!;

    expect(wrappedEntry.launchWrapper).toEqual(["mtn", "sandbox", "exec", "--seat", "synthetic", "--"]);
    expect(unwrappedEntry.launchWrapper).toBeUndefined();
    expect("launchWrapper" in unwrappedEntry).toBe(false);

    const allRigsMap = getNodeInventoryForAllRigs(db);
    expect(allRigsMap.get(rig.id)?.find((e) => e.nodeId === wrapped.id)?.launchWrapper).toEqual([
      "mtn", "sandbox", "exec", "--seat", "synthetic", "--",
    ]);
    expect("launchWrapper" in (allRigsMap.get(rig.id)?.find((e) => e.nodeId === unwrapped.id) ?? {})).toBe(false);

    const detail = getNodeDetail(db, rig.id, "dev.pi-wrapped");
    expect(detail?.launchWrapper).toEqual(["mtn", "sandbox", "exec", "--seat", "synthetic", "--"]);

    repo.setNodeLaunchWrapper(wrapped.id, []);
    const clearedEntry = getNodeInventory(db, rig.id).find((e) => e.nodeId === wrapped.id)!;
    expect(clearedEntry.launchWrapper).toBeUndefined();
    expect("launchWrapper" in clearedEntry).toBe(false);
  });

  it.each(["pi", "codex", "claude-code"])("fails closed when stored %s launch_wrapper is malformed or attached to an unsupported runtime", runtime => {
    const repo = new RigRepository(db);
    const rig = repo.createRig("bad-wrapper-inv-rig");
    const node = repo.addNode(rig.id, "dev.codex", { runtime, cwd: "/project" });
    db.prepare("UPDATE nodes SET launch_wrapper = ? WHERE id = ?").run("[]", node.id);
    expect(() => getNodeInventory(db, rig.id)).toThrow(/launch_wrapper/);

    db.prepare("UPDATE nodes SET runtime = 'terminal', launch_wrapper = ? WHERE id = ?")
      .run('["mtn","--"]', node.id);
    expect(() => getNodeInventory(db, rig.id)).toThrow(/pi|codex/i);
  });
});
