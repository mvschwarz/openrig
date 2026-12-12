import { Command } from "commander";
import fs from "node:fs";
import path from "node:path";
import { DaemonClient } from "../client.js";
import { getDaemonStatus, getDaemonUrl , daemonStatusGuard} from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";

export interface AgentDeps extends StatusDeps {
  readFile: (path: string) => string;
}

/** Extract a top-level scalar value from YAML text (simple line-based). */
function yamlScalar(text: string, key: string): string | undefined {
  const re = new RegExp(`^${key}:\\s*(.+)$`, "m");
  const m = text.match(re);
  return m?.[1]?.replace(/^["']|["']$/g, "").trim();
}

export function agentCommand(depsOverride?: AgentDeps): Command {
  const cmd = new Command("agent").description("Manage agent specs");
  const getDeps = (): AgentDeps => depsOverride ?? {
    lifecycleDeps: realDeps(),
    clientFactory: (url: string) => new DaemonClient(url),
    readFile: (p) => fs.readFileSync(p, "utf-8"),
  };

  cmd
    .command("validate <path>")
    .description("Validate an agent spec (agent.yaml)")
    .option("--json", "JSON output")
    .action(async (filePath: string, opts: { json?: boolean }) => {
      const deps = getDeps();

      let yaml: string;
      try {
        yaml = deps.readFile(filePath);
      } catch {
        console.error(`Cannot read file: ${filePath}`);
        process.exitCode = 1;
        return;
      }

      const status = await getDaemonStatus(deps.lifecycleDeps);
      if (!daemonStatusGuard(status, { json: opts.json })) return;

      const client = deps.clientFactory(getDaemonUrl(status));

      const res = await client.postText<{ valid?: boolean | null; errors?: string[]; advisories?: string[]; resolution?: "not_resolvable" | "unknown" }>("/api/agents/validate?sourcePath=" + encodeURIComponent(path.resolve(filePath)), yaml);

      if (opts.json) {
        console.log(JSON.stringify(res.data));
        if (res.status >= 400 || (!res.data.valid && res.data.resolution !== "unknown")) process.exitCode = 1;
        return;
      }

      if (res.status >= 400) {
        const data = res.data;
        if (data.errors && data.errors.length > 0) {
          console.error(`Agent spec invalid:\n${data.errors.map((e) => `  ${e}`).join("\n")}\nFix: update ${filePath} and re-validate.`);
        } else {
          console.error(`Validation failed (HTTP ${res.status}). Check agent.yaml syntax.`);
        }
        process.exitCode = 1;
        return;
      }

      const data = res.data;
      // Advisories are printed whether or not the spec is valid; they never make it invalid.
      for (const advisory of data.advisories ?? []) console.error(`⚠ agent spec advisory: ${advisory}`);
      if (data.resolution) {
        const label = data.resolution === "unknown" ? "resolution unknown" : "not resolvable";
        console.error("Agent spec " + label + ":\n" + (data.errors ?? []).map((error) => "  " + error).join("\n"));
        if (data.resolution === "not_resolvable") process.exitCode = 1;
        return;
      }
      if (data.valid) {
        const name = yamlScalar(yaml, "name") ?? "unknown";
        const version = yamlScalar(yaml, "version") ?? "unknown";
        console.log(`Agent spec valid: ${name} v${version}`);
      } else {
        if (data.errors && data.errors.length > 0) {
          console.error(`Agent spec invalid:\n${data.errors.map((e) => `  ${e}`).join("\n")}\nFix: update ${filePath} and re-validate.`);
        }
        process.exitCode = 1;
      }
    });

  return cmd;
}
