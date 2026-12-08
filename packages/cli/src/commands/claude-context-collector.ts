import { spawn } from "node:child_process";
import path from "node:path";
import { Command } from "commander";
import { getDaemonPath } from "../daemon-lifecycle.js";

/** Run the installed collector with its existing stdin, arguments and environment contract. */
export function claudeContextCollectorCommand(): Command {
  return new Command("claude-context-collector")
    .description("Collect Claude status line JSON from stdin (no daemon required)")
    .argument("<context-output-path-or-dir>", "Context sample file or seat-keyed sample directory")
    .argument("[provider-usage-dir]", "Optional provider usage sample directory")
    .action(async (contextOutput: string, providerUsage?: string) => {
      const asset = path.join(getDaemonPath(), "assets", "claude-statusline-context.cjs");
      const child = spawn(process.execPath, [asset, contextOutput, ...(providerUsage ? [providerUsage] : [])], {
        stdio: "inherit",
      });
      await new Promise<void>((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", (code, signal) => {
          process.exitCode = code ?? (signal ? 1 : 0);
          resolve();
        });
      });
    });
}
