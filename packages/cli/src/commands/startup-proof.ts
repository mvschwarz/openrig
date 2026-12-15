import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { formatDaemonHostForUrl, openRigUrlHeaders } from "../client.js";
import { readOpenRigUrl } from "../openrig-compat.js";
import { redirectWithHeaders, redirectNotFollowed } from "@openrig/daemon/host-headers";

export interface StartupProofDeps {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  readFile?: (path: string) => string;
}

export interface StartupProofSubmitResult {
  ok: true;
  oriented: "verified";
  nodeId: string;
  challengeId: string;
}

interface Endpoint {
  baseUrl: string;
  token: string;
}

function first(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return null;
}

export function resolveStartupProofEndpoint(deps: StartupProofDeps = {}): Endpoint | null {
  const env = deps.env ?? process.env;
  const readFile = deps.readFile ?? ((p: string) => fs.readFileSync(p, "utf8"));
  const home = first(env["OPENRIG_HOME"], env["RIGGED_HOME"]) ?? path.join(os.homedir(), ".openrig");
  // Startup proof has always trimmed these and skipped blank ones; keep that, then pick and
  // normalize through the shared reader like every other OPENRIG_URL reader.
  let baseUrl = readOpenRigUrl({ OPENRIG_URL: env["OPENRIG_URL"]?.trim(), RIGGED_URL: env["RIGGED_URL"]?.trim() }) ?? null;
  let token = first(env["OPENRIG_ACTIVITY_HOOK_TOKEN"], env["RIGGED_ACTIVITY_HOOK_TOKEN"]);

  if (!baseUrl || !token) {
    try {
      const endpoint = JSON.parse(readFile(path.join(home, "activity-endpoint.json"))) as Record<string, unknown>;
      baseUrl ??= first(endpoint["baseUrl"]);
      token ??= first(endpoint["token"]);
    } catch {
      // File discovery is best-effort; env and host/port fallback may still work.
    }
  }

  if (!baseUrl) {
    const port = first(env["OPENRIG_PORT"], env["RIGGED_PORT"]);
    if (port) baseUrl = `http://${formatDaemonHostForUrl(first(env["OPENRIG_HOST"], env["RIGGED_HOST"]) ?? "127.0.0.1")}:${port}`;
  }

  return baseUrl && token ? { baseUrl, token } : null;
}

export async function submitStartupProof(
  input: { challengeId: string; answer: string },
  deps: StartupProofDeps = {},
): Promise<StartupProofSubmitResult> {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const endpoint = resolveStartupProofEndpoint(deps);
  if (!endpoint) {
    throw new Error("OpenRig startup proof endpoint is unavailable");
  }

  // OPENRIG_URL's entrance may want its headers (a sign-in door's pass); only for that origin, never the local daemon or another address.
  const extra = openRigUrlHeaders(endpoint.baseUrl, env);
  const redirect = redirectWithHeaders(extra, undefined);
  const res = await fetchImpl(new URL("/api/activity/hooks", endpoint.baseUrl).toString(), {
    method: "POST",
    ...(redirect ? { redirect } : {}),
    headers: {
      ...extra,
      "content-type": "application/json",
      authorization: `Bearer ${endpoint.token}`,
    },
    body: JSON.stringify({
      eventFamily: "startup_proof",
      sessionName: first(env["OPENRIG_SESSION_NAME"], env["RIGGED_SESSION_NAME"]),
      nodeId: first(env["OPENRIG_NODE_ID"], env["RIGGED_NODE_ID"]),
      runtime: first(env["OPENRIG_RUNTIME"], env["RIGGED_RUNTIME"]),
      challengeId: input.challengeId,
      answer: input.answer,
    }),
  });
  if (Object.keys(extra).length && res.status >= 300 && res.status < 400) {
    throw new Error(`startup_proof rejected: ${redirectNotFollowed(res.status)}`);
  }
  const text = await res.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { ok: false, error: text };
  }
  if (!res.ok) {
    const message = typeof parsed === "object" && parsed && "error" in parsed
      ? String((parsed as { error?: unknown }).error)
      : text;
    throw new Error(`startup_proof rejected: ${res.status} ${message}`);
  }
  return parsed as StartupProofSubmitResult;
}

export function startupProofCommand(depsOverride?: StartupProofDeps): Command {
  const cmd = new Command("startup-proof")
    .description("Submit and inspect startup orientation proof");

  cmd.command("submit")
    .description("Submit this seat's startup proof through the authenticated OpenRig activity hook")
    .requiredOption("--challenge-id <id>", "Startup challenge id from the startup prompt")
    .requiredOption("--answer <answer>", "Expected answer from the startup prompt")
    .option("--json", "Print raw JSON response")
    .action(async (opts: { challengeId: string; answer: string; json?: boolean }) => {
      try {
        const result = await submitStartupProof({ challengeId: opts.challengeId, answer: opts.answer }, depsOverride);
        if (opts.json) {
          console.log(JSON.stringify(result));
        } else {
          console.log(`startup_proof: ${result.oriented}`);
          console.log(`node_id: ${result.nodeId}`);
          console.log(`challenge_id: ${result.challengeId}`);
        }
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
      }
    });

  return cmd;
}
