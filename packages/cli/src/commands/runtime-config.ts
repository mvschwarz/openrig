import { Command } from "commander";
import nodePath from "node:path";
import { homedir } from "node:os";
import { DaemonClient, terminalAuthHeaders } from "../client.js";
import { getDaemonStatus, getDaemonUrl, daemonStatusGuard } from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";
import { shellWord } from "../cross-host-executor.js";

interface Item { what: string; file: string; why?: string }
interface Additions {
  home: string; seats: string[]; removable: Item[]; kept: Array<Item & { why: string }>;
  preview: { id: string; files: Array<{ file: string; lines: string[] }>; commands: string[] };
  applied?: { backup: string | null; written: string[]; commands: Array<{ command: string; ok: boolean; detail?: string }> };
  previewChanged?: true;
}

/**
 * `rig runtime-config`: what OpenRig wrote into a Codex home (default: this environment's CODEX_HOME, else ~/.codex), and
 * an explicit removal of only what is OpenRig's and unchanged. The daemon reads and changes the home; nothing here runs
 * by itself, during setup or an upgrade.
 */
export function runtimeConfigCommand(depsOverride?: StatusDeps, env: NodeJS.ProcessEnv = process.env): Command {
  const cmd = new Command("runtime-config").description("See what OpenRig wrote into a Codex home, and take out only what's OpenRig's");
  const getDeps = () => depsOverride ?? { lifecycleDeps: realDeps(), clientFactory: (url: string) => new DaemonClient(url) };
  const homeOf = (given?: string) => given ? nodePath.resolve(given) : env["CODEX_HOME"] || nodePath.join(env["HOME"] ?? homedir(), ".codex");
  const client = async () => {
    const deps = getDeps();
    const status = await getDaemonStatus(deps.lifecycleDeps);
    if (!daemonStatusGuard(status)) return null;
    return deps.clientFactory(getDaemonUrl(status));
  };
  const say = (data: Additions) => {
    console.log(`Codex home ${data.home}`);
    if (data.seats.length) console.log(`  Seats using it, or that may: ${data.seats.join(", ")}. What OpenRig wrote here stays for them.`);
    console.log(data.removable.length ? "  OpenRig's own, unchanged since it wrote them:" : "  Nothing here is OpenRig's to take out.");
    for (const item of data.removable) console.log(`    - ${item.what} (${item.file})`);
    if (data.kept.length) console.log("  Staying:");
    for (const item of data.kept) console.log(`    - ${item.what}: ${item.why}`);
  };
  const preview = (data: Additions, flag: string) => {
    for (const file of data.preview.files) {
      console.log(`  ${file.file}:`);
      for (const line of file.lines) console.log(`    ${line}`);
    }
    for (const command of data.preview.commands) console.log(`  Then Codex's own: ${command} (with CODEX_HOME=${data.home})`);
    if (data.preview.files.length || data.preview.commands.length) {
      console.log(`  To make exactly this change, keeping a copy of each file first: rig runtime-config remove${flag} --apply ${data.preview.id}`);
    }
  };

  cmd.command("report")
    .description("List what OpenRig wrote into a Codex home, what it would take out, and what stays and why (read only)")
    .option("--codex-home <dir>", "The Codex home to read (default: CODEX_HOME, else ~/.codex)")
    .option("--json", "JSON output")
    .action(async (opts: { codexHome?: string; json?: boolean }) => {
      const c = await client();
      if (!c) { process.exitCode = 1; return; }
      const home = homeOf(opts.codexHome);
      const res = await c.get<Additions & { message?: string }>(`/api/runtime-config/codex?home=${encodeURIComponent(home)}`);
      if (opts.json) { console.log(JSON.stringify(res.data, null, 2)); if (res.status >= 400) process.exitCode = 1; return; }
      if (res.status >= 400) { console.error(res.data.message ?? `Report failed (HTTP ${res.status})`); process.exitCode = 1; return; }
      say(res.data);
      if (res.data.removable.length) console.log(`  To see the exact change first: rig runtime-config remove${opts.codexHome ? ` --codex-home ${shellWord(home)}` : ""}`);
    });

  cmd.command("remove")
    .description("Show the exact change that takes out OpenRig's own unchanged additions; with --apply <id>, make it")
    .option("--codex-home <dir>", "The Codex home to change (default: CODEX_HOME, else ~/.codex)")
    .option("--apply <id>", "Make the change the preview with this id showed; a home that changed since keeps everything")
    .option("--json", "JSON output")
    .action(async (opts: { codexHome?: string; apply?: string; json?: boolean }) => {
      const c = await client();
      if (!c) { process.exitCode = 1; return; }
      const home = homeOf(opts.codexHome);
      const flag = opts.codexHome ? ` --codex-home ${shellWord(home)}` : "";
      const res = opts.apply
        ? await c.post<Additions & { message?: string }>("/api/runtime-config/codex/remove", { home, apply: opts.apply }, { headers: terminalAuthHeaders() })
        : await c.get<Additions & { message?: string }>(`/api/runtime-config/codex?home=${encodeURIComponent(home)}`);
      if (opts.json) { console.log(JSON.stringify(res.data, null, 2)); if (res.status >= 400) process.exitCode = 1; return; }
      if (res.data.previewChanged) {
        console.error(`${home} changed since that preview, so nothing was changed. The change it would make now:`);
        say(res.data); preview(res.data, flag); process.exitCode = 1; return;
      }
      if (res.status >= 400) { console.error(res.data.message ?? `Remove failed (HTTP ${res.status})`); process.exitCode = 1; return; }
      say(res.data);
      if (!res.data.applied) { preview(res.data, flag); return; }
      const applied = res.data.applied;
      if (applied.backup) console.log(`  Copies of the files as they were: ${applied.backup}`);
      for (const file of applied.written) console.log(`  Changed ${file}`);
      for (const command of applied.commands) console.log(`  ${command.ok ? "Ran" : "Failed"}: ${command.command}${command.detail ? ` (${command.detail})` : ""}`);
      if (applied.commands.some((command) => !command.ok)) process.exitCode = 1;
      if (!applied.written.length && !applied.commands.length) console.log("  Nothing changed.");
    });
  return cmd;
}
