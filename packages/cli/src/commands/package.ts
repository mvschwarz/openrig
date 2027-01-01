import { Command } from "commander";
import { resolve } from "node:path";
import { DaemonClient } from "../client.js";
import { getDaemonStatus, getDaemonUrl, type LifecycleDeps , daemonStatusGuard} from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";

/** A skill or agent that installs outside its kind's usual folder (still inside the target): it installs as named. */
function printOutsideKindFolder(warnings: string[] | undefined): void {
  if (!warnings?.length) return;
  console.log("Outside the usual folder (installed as named):");
  for (const warning of warnings) console.log(`  ${warning}`);
}

export function packageCommand(depsOverride?: StatusDeps): Command {
  const cmd = new Command("package").description("Manage agent packages (legacy)");
  const getDeps = () => depsOverride ?? { lifecycleDeps: realDeps(), clientFactory: (url: string) => new DaemonClient(url) };

  async function getClient(deps: StatusDeps): Promise<DaemonClient | null> {
    const status = await getDaemonStatus(deps.lifecycleDeps);
    if (!daemonStatusGuard(status)) return null;
    return deps.clientFactory(getDaemonUrl(status));
  }

  // rig package validate <path>
  cmd
    .command("validate <path>")
    .description("Validate a package manifest")
    .action(async (sourcePath: string) => {
      const deps = getDeps();
      const client = await getClient(deps);
      if (!client) { process.exitCode = 1; return; }

      const res = await client.post<{
        valid: boolean;
        error?: string;
        errors?: string[];
        manifest?: { name: string; version: string; summary: string; runtimes: string[]; exportCounts: Record<string, number> };
      }>("/api/packages/validate", { sourceRef: sourcePath, cwd: process.cwd() });

      if (res.status >= 400 || !res.data.valid) {
        if (res.data.errors) {
          console.error("Validation errors:");
          for (const e of res.data.errors) {
            console.error(`  - ${e}`);
          }
        } else {
          console.error(res.data.error ?? "Validation failed");
        }
        process.exitCode = 1;
        return;
      }

      const m = res.data.manifest!;
      console.log(`Valid: ${m.name} v${m.version}`);
      console.log(`  ${m.summary}`);
      console.log(`  Runtimes: ${m.runtimes.join(", ")}`);
      const ec = m.exportCounts;
      console.log(`  Exports: skills: ${ec.skills}, guidance: ${ec.guidance}, agents: ${ec.agents}, hooks: ${ec.hooks}, mcp: ${ec.mcp}`);
    });

  // rig package plan <path>
  cmd
    .command("plan <path>")
    .description("Preview install plan (dry run)")
    .option("--target <dir>", "Target repository root", ".")
    .option("--runtime <runtime>", "Runtime (claude-code or codex)", "claude-code")
    .option("--role <name>", "Role to install")
    .action(async (sourcePath: string, opts: { target: string; runtime: string; role?: string }) => {
      const deps = getDeps();
      const client = await getClient(deps);
      if (!client) { process.exitCode = 1; return; }

      const res = await client.post<{
        packageName: string;
        packageVersion: string;
        entries: Array<{
          exportType: string;
          exportName: string;
          classification: string;
          targetPath: string;
          deferred: boolean;
          deferReason?: string;
          conflict?: { existingPath: string; reason: string };
        }>;
        actionable: number;
        deferred: number;
        conflicts: number;
        noOps: number;
        warnings?: string[];
        error?: string;
        errors?: string[];
      }>("/api/packages/plan", {
        sourceRef: sourcePath,
        cwd: process.cwd(),
        targetRoot: resolve(opts.target),
        runtime: opts.runtime,
        roleName: opts.role,
      });

      if (res.status >= 400) {
        if (res.data.errors) {
          console.error("Validation errors:");
          for (const e of res.data.errors) {
            console.error(`  - ${e}`);
          }
        } else {
          console.error(res.data.error ?? "Plan failed");
        }
        process.exitCode = 1;
        return;
      }

      console.log(`Plan: ${res.data.packageName} v${res.data.packageVersion}`);
      console.log(`  Actionable: ${res.data.actionable}  Deferred: ${res.data.deferred}  Conflicts: ${res.data.conflicts}  No-ops: ${res.data.noOps}`);

      if (res.data.entries.length > 0) {
        console.log("");
        for (const e of res.data.entries) {
          const suffix = e.conflict ? ` — ${e.conflict.reason}` : e.deferReason ? ` — ${e.deferReason}` : "";
          console.log(`  ${e.exportType.padEnd(12)} ${e.exportName.padEnd(20)} ${e.classification.padEnd(18)} ${e.targetPath || "(deferred)"}${suffix}`);
        }
      }
      printOutsideKindFolder(res.data.warnings);
    });

  // rig package install <path>
  cmd
    .command("install <path>")
    .description("Install a package")
    .option("--target <dir>", "Target repository root", ".")
    .option("--runtime <runtime>", "Runtime (claude-code or codex)", "claude-code")
    .option("--role <name>", "Role to install")
    .option("--allow-merge", "Allow managed block merges into existing files")
    .action(async (sourcePath: string, opts: { target: string; runtime: string; role?: string; allowMerge?: boolean }) => {
      const deps = getDeps();
      const client = await getClient(deps);
      if (!client) { process.exitCode = 1; return; }

      const res = await client.post<{
        installId?: string;
        packageId?: string;
        packageName?: string;
        applied?: Array<{ exportType: string; action: string; targetPath: string; classification: string; status: string }>;
        deferred?: Array<{ exportType: string; exportName: string; deferReason?: string }>;
        conflicts?: Array<{ existingPath: string; reason: string }>;
        verification?: { passed: boolean };
        policyRejected?: Array<{ entry: { exportType: string; exportName: string }; reason: string }>;
        notes?: string[];
        warnings?: string[];
        error?: string;
        errors?: string[];
        code?: string;
        rejected?: Array<{ entry: { exportType: string; exportName: string }; reason: string }>;
      }>("/api/packages/install", {
        sourceRef: sourcePath,
        cwd: process.cwd(),
        targetRoot: resolve(opts.target),
        runtime: opts.runtime,
        roleName: opts.role,
        allowMerge: opts.allowMerge ?? false,
      });

      // 500 → exitCode 2
      if (res.status >= 500) {
        console.error(res.data.error ?? "Install failed");
        process.exitCode = 2;
        return;
      }

      // 400/409/422 → exitCode 1
      if (res.status >= 400) {
        if (res.data.errors) {
          console.error("Validation errors:");
          for (const e of res.data.errors) {
            console.error(`  - ${e}`);
          }
        } else if (res.data.code === "conflict_blocked" && res.data.conflicts) {
          console.error("Unresolved conflicts:");
          for (const c of res.data.conflicts) {
            console.error(`  - ${c.existingPath}: ${c.reason}`);
          }
        } else if (res.data.code === "policy_rejected" && res.data.rejected) {
          console.error("Policy rejected — no entries approved:");
          for (const r of res.data.rejected) {
            console.error(`  - ${r.entry.exportType} ${r.entry.exportName}: ${r.reason}`);
          }
        } else {
          console.error(res.data.error ?? "Install failed");
        }
        process.exitCode = 1;
        return;
      }

      // Success
      console.log(`Installed: ${res.data.packageName} (${res.data.installId})`);

      if (res.data.applied && res.data.applied.length > 0) {
        console.log("Applied:");
        for (const a of res.data.applied) {
          console.log(`  ${a.exportType.padEnd(12)} ${a.action.padEnd(14)} ${a.targetPath}`);
        }
      }

      if (res.data.deferred && res.data.deferred.length > 0) {
        console.log("Deferred:");
        for (const d of res.data.deferred) {
          console.log(`  ${d.exportType.padEnd(12)} ${d.exportName.padEnd(20)} ${d.deferReason ?? ""}`);
        }
      }

      if (res.data.policyRejected && res.data.policyRejected.length > 0) {
        console.log("Policy rejected:");
        for (const r of res.data.policyRejected) {
          console.log(`  ${r.entry.exportType.padEnd(12)} ${r.entry.exportName.padEnd(20)} ${r.reason}`);
        }
      }

      if (res.data.notes && res.data.notes.length > 0) {
        console.log("Left as it is:");
        for (const note of res.data.notes) console.log(`  ${note}`);
      }
      printOutsideKindFolder(res.data.warnings);
    });

  // rig package rollback <installId>
  cmd
    .command("rollback <installId>")
    .description("Rollback an install; stops when a file was edited since")
    .option("--discard-edits", "Roll back even so, and throw away the edits made to installed files since the install")
    .action(async (installId: string, opts: { discardEdits?: boolean }) => {
      const deps = getDeps();
      const client = await getClient(deps);
      if (!client) { process.exitCode = 1; return; }

      const res = await client.post<{
        installId: string;
        restored: string[];
        deleted: string[];
        discardedEdits?: string[];
        editedFiles?: string[];
        error?: string;
      }>(`/api/packages/${encodeURIComponent(installId)}/rollback`, opts.discardEdits ? { discardEdits: true } : undefined);

      if (res.status >= 500) {
        console.error(res.data.error ?? "Rollback failed");
        process.exitCode = 2;
        return;
      }

      if (res.status >= 400) {
        console.error(res.data.error ?? "Rollback failed");
        if (res.data.editedFiles?.length) console.error("Nothing was changed. To throw these edits away, add --discard-edits.");
        process.exitCode = 1;
        return;
      }

      for (const f of res.data.discardedEdits ?? []) console.log(`Discarded the edits in ${f}`);
      console.log(`Rolled back ${res.data.installId}: ${res.data.restored.length} restored, ${res.data.deleted.length} deleted`);
      if (res.data.restored.length > 0) {
        for (const f of res.data.restored) { console.log(`  restored: ${f}`); }
      }
      if (res.data.deleted.length > 0) {
        for (const f of res.data.deleted) { console.log(`  deleted: ${f}`); }
      }
    });

  // rig package list
  cmd
    .command("list")
    .description("List installed packages")
    .action(async () => {
      const deps = getDeps();
      const client = await getClient(deps);
      if (!client) { process.exitCode = 1; return; }

      const res = await client.get<Array<{
        id: string;
        name: string;
        version: string;
        sourceKind: string;
        sourceRef: string;
        summary: string | null;
        createdAt: string;
      }>>("/api/packages");

      if (res.status >= 400) {
        console.error("Failed to list packages");
        process.exitCode = 1;
        return;
      }

      const pkgs = res.data;
      if (pkgs.length === 0) {
        console.log("No packages installed");
        return;
      }

      console.log("Name                 Version    Source                Created");
      for (const p of pkgs) {
        console.log(`${p.name.padEnd(21)} ${p.version.padEnd(11)} ${p.sourceRef.padEnd(22)} ${p.createdAt}`);
      }
    });

  return cmd;
}
