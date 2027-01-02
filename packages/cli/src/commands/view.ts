import { Command } from "commander";
import { DaemonClient } from "../client.js";
import { getDaemonStatus, getDaemonUrl , daemonStatusGuard} from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";
import { labelReadRigScope, readRigScope } from "../read-rig-scope.js";

/**
 * `rig view` — coordination primitive L5 (view) commands (PL-004 Phase B).
 *
 * Backed by `/api/views`. 7 built-in views (recently-active, founder,
 * pod-load, escalations, held, activity, pickup) + custom view registration.
 * `escalations` carries both escalation-closed rows and the S01 wake-ladder's
 * open aggregated escalations (the operator rung's delivery floor).
 */

export interface ViewDeps extends StatusDeps {}

async function withClient<T>(
  deps: ViewDeps,
  fn: (client: DaemonClient) => Promise<T>
): Promise<T | undefined> {
  const status = await getDaemonStatus(deps.lifecycleDeps);
  if (!daemonStatusGuard(status)) return undefined;
  const client = deps.clientFactory(getDaemonUrl(status));
  return fn(client);
}

function printResult(json: boolean, body: unknown, status: number): void {
  if (json) {
    console.log(JSON.stringify(body));
  } else {
    console.log(JSON.stringify(body, null, 2));
  }
  if (status >= 400) process.exitCode = status >= 500 ? 2 : 1;
}

export function viewCommand(depsOverride?: ViewDeps): Command {
  const cmd = new Command("view").description(
    "Coordination L5 — daemon-backed views over coordination state",
  );
  const getDeps = (): ViewDeps => depsOverride ?? {
    lifecycleDeps: realDeps(),
    clientFactory: (url: string) => new DaemonClient(url),
  };

  cmd
    .command("list")
    .description("List built-in + custom views")
    .option("--json", "JSON output for agents")
    .action(async (opts: { json?: boolean }) => {
      const deps = getDeps();
      await withClient(deps, async (client) => {
        const res = await client.get<unknown>("/api/views/list");
        printResult(opts.json ?? false, res.data, res.status);
      });
    });

  cmd
    .command("show <viewName>")
    .description(
      "Run a view (built-in or custom). Built-in views: recently-active, founder, pod-load, escalations, held, activity, pickup",
    )
    .option("--rig <rig>", "Filter by rig name (matches destination_session OR source_session @<rig>)")
    .option("-A, --all-rigs", "Show all rigs (default: current rig for activity, recently-active, pod-load, held and pickup)")
    .option("--limit <n>", "Result row limit", "100")
    .option("--mission <id>", "Mission scope for the execution view (defaults to the newest release-* mission)")
    .option("--project <name>", "Project scope for the execution view")
    .option("--json", "JSON output for agents")
    .action(async (viewName: string, opts: { rig?: string; allRigs?: boolean; limit: string; mission?: string; project?: string; json?: boolean }) => {
      const deps = getDeps();
      const params = new URLSearchParams();
      const rig = readRigScope(opts, ["activity", "recently-active", "pod-load", "held", "pickup"].includes(viewName));
      if (rig !== undefined) params.set("rig", rig);
      if (opts.limit) params.set("limit", opts.limit);
      if (opts.mission) params.set("mission", opts.mission);
      if (opts.project) params.set("project", opts.project);
      const query = params.toString();
      await withClient(deps, async (client) => {
        const path = `/api/views/${encodeURIComponent(viewName)}${query ? `?${query}` : ""}`;
        const res = await client.get<unknown>(path);
        printResult(opts.json ?? false, res.status < 400 ? labelReadRigScope(res.data, rig, opts.json ?? false) : res.data, res.status);
      });
    });

  cmd
    .command("register")
    .description("Register or update a custom view")
    .requiredOption("--name <name>", "Custom view name (must NOT collide with built-in names)")
    .requiredOption("--definition <sql>", "SQL definition (operator-supplied; not validated for taxonomy)")
    .requiredOption("--session <session>", "Registering operator session")
    .option("--json", "JSON output for agents")
    .action(async (opts: { name: string; definition: string; session: string; json?: boolean }) => {
      const deps = getDeps();
      await withClient(deps, async (client) => {
        const res = await client.post<unknown>("/api/views/custom/register", {
          viewName: opts.name,
          definition: opts.definition,
          registeredBySession: opts.session,
        });
        printResult(opts.json ?? false, res.data, res.status);
      });
    });

  return cmd;
}
