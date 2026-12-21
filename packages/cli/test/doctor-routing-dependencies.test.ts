// #5017: rig doctor's routing_dependencies check. Report-only, never a failure: a report it can't read skips.
import { afterEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { buildRoutingDependenciesCheck, doctorCommand, type DoctorDeps } from "../src/commands/doctor.js";
import { parseRoutingReport, readRoutingReport, routingReportLines, RoutingReportNotOffered } from "../src/routing-report.js";

const config = { daemon: { port: 7433, host: "127.0.0.1" }, db: { path: "/tmp/openrig/openrig.sqlite" }, transcripts: { enabled: true, path: "/tmp/openrig/transcripts" } };
type Answer = { ok: boolean; status?: number; json?: () => Promise<unknown> };

function deps(routing: (url: string) => Promise<Answer>, overrides: Partial<DoctorDeps> = {}): DoctorDeps {
  return {
    exists: () => true, baseDir: "/install/cli/dist", readFile: () => null,
    exec: (cmd: string) => cmd === "tmux -V" ? "tmux 3.4\n" : "",
    checkPort: async () => true, configStore: { resolve: () => config } as DoctorDeps["configStore"], platform: "linux",
    mkdirp: () => {}, checkWritable: () => {},
    // Every other daemon read finds no daemon; only the routing report answers as the case says.
    fetch: async (url: string) => url.endsWith("/api/routing-dependencies") ? routing(url) : { ok: false },
    ownerReportTimeoutMs: 100,
    ...overrides,
  };
}

const answer = (body: unknown, status = 200): (() => Promise<Answer>) => async () => ({ ok: status < 300, status, json: async () => body });
const dependency = { kind: "dependency", code: "receiver", seat: "operator-agent@kernel",
  message: "The receiving agent is operator-agent@kernel, which is stopped (the kernel operator, since agents.operator_session is unset): ...",
  action: "Keep it running, or choose another receiving agent with `rig config set agents.operator_session <seat>`." };
const state = { kind: "state", code: "top-level", seat: "orch-lead@team", seats: ["orch-lead@team"], message: "Top-level seats (...): orch-lead@team." };

async function runDoctor(routing: () => Promise<Answer>, json: boolean) {
  const logs: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...a) => { logs.push(a.join(" ")); });
  const origExit = process.exitCode;
  process.exitCode = undefined;
  try {
    await new Command().addCommand(doctorCommand(deps(routing))).parseAsync(["node", "rig", "doctor", ...(json ? ["--json"] : [])]);
    return { text: logs.join("\n"), exitCode: process.exitCode };
  } finally {
    process.exitCode = origExit;
    vi.restoreAllMocks();
  }
}

afterEach(() => { vi.restoreAllMocks(); });

describe("routing_dependencies", () => {
  it("warns, with the report's lines, when something depends on a stopped seat", async () => {
    const check = await buildRoutingDependenciesCheck(deps(answer({ scope: "host", findings: [dependency, state], unavailable: [] })));
    expect(check).toMatchObject({ name: "routing_dependencies", status: "warn", findings: [dependency, state] });
    expect(check.message).toContain("1 routing dependency");
    expect(check.message).toContain("nothing was changed");
    expect(check.fix).toContain("your call");
  });

  it("passes with only state lines, and says what wasn't checked as a warning", async () => {
    expect(await buildRoutingDependenciesCheck(deps(answer({ scope: "host", findings: [state], unavailable: [] }))))
      .toMatchObject({ status: "pass", findings: [state] });
    const partial = await buildRoutingDependenciesCheck(deps(answer({ scope: "host", findings: [], unavailable: ["open rows"] })));
    expect(partial.status).toBe("warn");
    expect(partial.message).toContain("Not checked: open rows.");
    expect(partial.message).toContain("sections that could be read");
    expect(partial.message).not.toContain("Nothing here depends");
    expect(partial).not.toHaveProperty("findings");
    const partialJson = await runDoctor(answer({ scope: "host", findings: [], unavailable: ["open rows"] }), true);
    const parsed = JSON.parse(partialJson.text).checks.find((c: { name: string }) => c.name === "routing_dependencies");
    expect(parsed.status).toBe("warn");
    expect(parsed.message).toContain("Not checked: open rows.");
    expect(parsed.message).not.toContain("Nothing here depends");
    const partialHuman = await runDoctor(answer({ scope: "host", findings: [], unavailable: ["open rows"] }), false);
    expect(partialHuman.text).toContain("[WARN] routing_dependencies:");
    expect(partialHuman.text).toContain("Not checked: open rows.");
    expect(partialHuman.text).not.toContain("Nothing here depends");
  });

  it.each([
    ["an older daemon (404)", answer({ error: "not found" }, 404), "older than this check"],
    ["no daemon", async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:7433"); }, "ECONNREFUSED"],
    ["a 500", answer({ error: "boom" }, 500), "HTTP 500"],
    ["a malformed body", answer({ scope: "host", findings: "nope", unavailable: [] }), "wasn't a routing report"],
    ["a worker that timed out (503)", answer({ error: "routing_report_unavailable", why: "timeout" }, 503), "HTTP 503"],
    ["one rig's report for a host request", answer({ scope: "rig", rigId: "r", findings: [], unavailable: [] }), "wasn't a routing report"],
    ["a body that never arrives", async () => ({ ok: true, status: 200, json: () => new Promise<unknown>(() => {}) }), "couldn't be read"],
  ] as const)("skips, never fails, on %s", async (_label, routing, words) => {
    const started = Date.now();
    const check = await buildRoutingDependenciesCheck(deps(routing as (url: string) => Promise<Answer>));
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(check.status).toBe("skipped");
    expect(check.message).toContain(words);
  });

  it("rig doctor prints the lines under the check and its health and exit code don't depend on them", async () => {
    const none = await runDoctor(answer({ error: "not found" }, 404), true);
    const some = await runDoctor(answer({ scope: "host", findings: [dependency], unavailable: [] }), true);
    expect(JSON.parse(some.text).healthy).toBe(JSON.parse(none.text).healthy);
    expect(some.exitCode).toBe(none.exitCode);
    const parsed = JSON.parse(some.text).checks.find((c: { name: string }) => c.name === "routing_dependencies");
    expect(parsed).toMatchObject({ status: "warn", findings: [dependency] });
    const human = await runDoctor(answer({ scope: "host", findings: [dependency], unavailable: [] }), false);
    expect(human.text).toContain("[WARN] routing_dependencies: 1 routing dependency");
    expect(human.text).toContain(`       ${dependency.message}`);
    expect(human.text).toContain(`         Possible action: ${dependency.action}`);
  });
});

describe("routing report reading", () => {
  it("accepts a report and rejects anything else", () => {
    expect(parseRoutingReport({ scope: "rig", rigId: "r", findings: [dependency], unavailable: [] })).not.toBeNull();
    for (const bad of [null, "x", { scope: "both", findings: [], unavailable: [] }, { scope: "host", findings: [{ kind: "odd" }], unavailable: [] },
      { scope: "host", findings: [], unavailable: [1] }, { scope: "host", findings: [{ ...dependency, rows: [1] }], unavailable: [] }]) {
      expect(parseRoutingReport(bad)).toBeNull();
    }
  });

  it("never throws: a throw, a synchronous throw and a timeout each come back as a reason", async () => {
    expect(await readRoutingReport(async () => { throw new Error("boom\nsecond line"); })).toEqual({ ok: false, why: "boom" });
    expect(await readRoutingReport(() => { throw new Error("sync"); })).toEqual({ ok: false, why: "sync" });
    expect(await readRoutingReport(() => new Promise(() => {}), 50)).toEqual({ ok: false, why: "no answer within 0.05 s" });
    expect(await readRoutingReport(async () => { throw new RoutingReportNotOffered(); })).toMatchObject({ ok: false, notOffered: true });
  });

  it("formats each line with its action and a bounded row list", () => {
    expect(routingReportLines({ scope: "host", unavailable: ["escalation"], findings: [
      { kind: "dependency", code: "return-routes", seat: "a@r", message: "M.", action: "A.", rows: ["q1", "q2"], count: 9 },
      { kind: "state", code: "top-level", seat: "b@r", message: "S." },
    ] })).toEqual(["  M.", "    Possible action: A.", "    Rows: q1, q2, and 7 more", "  S.", "  Not checked (couldn't be read): escalation."]);
  });
});
