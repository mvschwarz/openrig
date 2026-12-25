// #5129 combined round, review F4: rig down with the routing report failing is byte for byte rig down with the report
// turned off. Each run is its own process (fixtures/down-runner.ts) whose real stdout and stderr bytes are captured until
// it exits, so output written late or by any route (console, process.stdout/stderr.write) is in the comparison. The report
// uses the production one-second budget; nothing is shortened.
import { afterAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import http from "node:http";
import { fileURLToPath } from "node:url";

const RUNNER = fileURLToPath(new URL("./fixtures/down-runner.ts", import.meta.url));

type Mode = "report" | "absent" | "error-500" | "error-503" | "malformed" | "partial" | "wrong-rig" | "hang" | "body-stall"
  | "late" | "endless";
type Teardown = "ok" | "errors" | "reset";

const REPORT = {
  scope: "rig", rigId: "rig-1", unavailable: [],
  findings: [{ kind: "dependency", code: "return-routes", seat: "orch-lead@team",
    message: "2 open rows carry a return route to orch-lead@team, which this rig down stops.", rows: ["q1", "q2"], count: 2 }],
};

const servers: http.Server[] = [];
afterAll(() => { for (const server of servers) { server.closeAllConnections(); server.close(); } });

/** A stub daemon for one run. Records the request paths it saw. */
async function daemon(mode: Mode, teardown: Teardown, ownRig: boolean) {
  const seen: string[] = [];
  const server = http.createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain */ }
    const url = req.url ?? "";
    seen.push(`${req.method} ${url.split("?")[0]}`);
    const json = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (url.startsWith("/api/routing-dependencies")) {
      switch (mode) {
        case "report": return json(200, REPORT);
        case "absent": return json(404, { error: "not found" });
        case "error-500": return json(500, { error: "boom" });
        case "error-503": return json(503, { error: "routing_report_unavailable", why: "timeout" });
        case "malformed": return json(200, { scope: "rig", findings: "x", unavailable: [] });
        case "partial": return json(200, { ...REPORT, unavailable: ["open rows"] });
        case "wrong-rig": return json(200, { ...REPORT, rigId: "rig-2" });
        case "hang": return; // no headers, ever
        case "body-stall": // headers and half a body, then nothing: the body timeout
          res.writeHead(200, { "content-type": "application/json" });
          res.write(JSON.stringify(REPORT).slice(0, 40));
          return;
        case "late": // a complete report, after the one-second budget has passed
          setTimeout(() => { if (!res.destroyed) json(200, REPORT); }, 1_400);
          return;
        case "endless": { // a body that never ends; the CLI must stop reading past its cap
          res.writeHead(200, { "content-type": "application/json" });
          res.write("{\"scope\":\"rig\",\"rigId\":\"rig-1\",\"unavailable\":[],\"findings\":[],\"pad\":\"");
          const chunk = "x".repeat(64 * 1024);
          const pump = () => { while (!res.destroyed && res.write(chunk)) { /* fill */ } if (!res.destroyed) res.once("drain", pump); };
          pump();
          return;
        }
      }
    }
    if (url.startsWith("/api/whoami") && ownRig) return json(200, { identity: { rigId: "rig-1", attachmentType: "tmux" } });
    if (url === "/api/down" && req.method === "POST") {
      if (teardown === "reset") { req.socket.destroy(); return; }
      return json(200, { rigId: "rig-1", sessionsKilled: 2, snapshotId: null, deleted: false, deleteBlocked: false, alreadyStopped: false,
        errors: teardown === "errors" ? ["Kill failed for session 'a@team': timeout"] : [] });
    }
    return json(404, { error: "not found" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return { port: (server.address() as { port: number }).port, seen, server };
}

interface Run { stdout: Buffer; stderr: Buffer; code: number | null; seen: string[]; ms: number }

/** One `rig down` process: its exact output bytes until exit, its exit code and what it asked the daemon. */
async function run(options: { args?: string[]; mode?: Mode; teardown?: Teardown; ownRig?: boolean; decline?: boolean; disabled?: boolean }): Promise<Run> {
  const { port, seen, server } = await daemon(options.mode ?? "absent", options.teardown ?? "ok", options.ownRig === true);
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of ["TMUX", "TMUX_PANE", "OPENRIG_NODE_ID", "OPENRIG_SESSION_NAME", "OPENRIG_URL", "RIGGED_URL"]) delete env[key];
  if (options.ownRig) env["OPENRIG_NODE_ID"] = "node-1";
  const started = performance.now();
  const child = spawn(process.execPath, ["--import", "tsx", RUNNER,
    JSON.stringify({ port, args: ["rig-1", ...(options.args ?? [])], disabled: options.disabled, decline: options.decline })],
  { env, stdio: ["ignore", "pipe", "pipe"] });
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
  // "close" waits for the process to exit AND both pipes to end: everything it ever wrote is in.
  const code = await new Promise<number | null>((resolve) => child.once("close", (c) => resolve(c)));
  const ms = performance.now() - started;
  server.closeAllConnections();
  // Each run has its own stub daemon, so its port is the one token that differs by construction (an error naming the
  // daemon's address). Only that token is normalized; every other byte is compared as written.
  const portless = (bytes: Buffer) => Buffer.from(bytes.toString("latin1").split(`127.0.0.1:${port}`).join("127.0.0.1:PORT"), "latin1");
  return { stdout: portless(Buffer.concat(out)), stderr: portless(Buffer.concat(err)), code, seen: [...seen], ms };
}

function sameBytes(actual: Run, baseline: Run, label: string) {
  expect(actual.stdout.equals(baseline.stdout), `${label}: stdout\n--- with report:\n${actual.stdout}\n--- disabled:\n${baseline.stdout}`).toBe(true);
  expect(actual.stderr.equals(baseline.stderr), `${label}: stderr\n--- with report:\n${actual.stderr}\n--- disabled:\n${baseline.stderr}`).toBe(true);
  expect(actual.code, `${label}: exit`).toBe(baseline.code);
}

const FAILURES: Mode[] = ["absent", "error-500", "error-503", "malformed", "partial", "wrong-rig", "hang", "body-stall", "late", "endless"];

describe("rig down in its own process: a failed, partial or late report changes no byte", { timeout: 180_000 }, () => {
  it("plain rig down: every failure mode equals the disabled run; a complete report is shown", async () => {
    const baseline = await run({ disabled: true });
    expect(baseline.seen.some((s) => s.includes("routing-dependencies"))).toBe(false);
    expect(baseline.code).toBe(0);
    const runs = await Promise.all(FAILURES.map(async (mode) => [mode, await run({ mode })] as const));
    for (const [mode, result] of runs) {
      expect(result.seen, mode).toContain("GET /api/routing-dependencies");
      expect(result.seen, mode).toContain("POST /api/down");
      sameBytes(result, baseline, mode);
    }
    const shown = await run({ mode: "report" });
    expect(shown.stdout.equals(baseline.stdout)).toBe(true);
    expect(shown.code).toBe(baseline.code);
    expect(shown.stderr.toString()).toContain("What depends on rig-1's seats");
  });

  it("the body timeout: headers then a stalled body end the wait within the one-second budget, and nothing follows", async () => {
    const baseline = await run({ disabled: true });
    const stalled = await run({ mode: "body-stall" });
    sameBytes(stalled, baseline, "body-stall");
    // The stall costs the budget (about one second) and no more; process start-up is the rest of both runs.
    expect(stalled.ms - baseline.ms).toBeGreaterThan(700);
    expect(stalled.ms - baseline.ms).toBeLessThan(2_500);
  });

  const COMMANDS: Array<{ label: string; options: { args?: string[]; teardown?: Teardown; ownRig?: boolean; decline?: boolean } }> = [
    { label: "--force", options: { args: ["--force"] } },
    { label: "--snapshot", options: { args: ["--snapshot"] } },
    { label: "own rig, confirmation declined", options: { ownRig: true, decline: true } },
    { label: "own rig, no terminal (non-TTY guard)", options: { ownRig: true } },
    { label: "teardown transport failure", options: { teardown: "reset" } },
    { label: "teardown errors", options: { teardown: "errors" } },
  ];
  for (const command of COMMANDS) {
    it(`${command.label}: failure modes equal the disabled run`, async () => {
      const baseline = await run({ ...command.options, disabled: true });
      const runs = await Promise.all((["hang", "body-stall", "partial", "error-503", "endless"] as Mode[])
        .map(async (mode) => [mode, await run({ ...command.options, mode })] as const));
      for (const [mode, result] of runs) sameBytes(result, baseline, `${command.label} / ${mode}`);
      if (command.options.ownRig) {
        // Declined or guarded: nothing was stopped, in both runs.
        expect(baseline.seen).not.toContain("POST /api/down");
        for (const [, result] of runs) expect(result.seen).not.toContain("POST /api/down");
      }
    });
  }

  it("--json asks for no report and its bytes are unchanged", async () => {
    const baseline = await run({ args: ["--json"], disabled: true });
    const withReport = await run({ args: ["--json"], mode: "report" });
    expect(withReport.seen.some((s) => s.includes("routing-dependencies"))).toBe(false);
    sameBytes(withReport, baseline, "--json");
  });
});
