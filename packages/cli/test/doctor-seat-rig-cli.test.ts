// rig doctor's seat_rig_cli check: running seats whose rig command isn't the daemon's. Report only: it warns at most, and a
// report it can't read skips.
import { afterEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { buildSeatRigCliCheck, doctorCommand, type DoctorDeps } from "../src/commands/doctor.js";

const config = { daemon: { port: 7433, host: "127.0.0.1" }, db: { path: "/tmp/openrig/openrig.sqlite" }, transcripts: { enabled: true, path: "/tmp/openrig/transcripts" } };

function deps(report: () => Promise<Response>, overrides: Partial<DoctorDeps> = {}): DoctorDeps {
  return {
    exists: () => true, baseDir: "/install/cli/dist", readFile: () => null,
    exec: (cmd: string) => cmd === "tmux -V" ? "tmux 3.4\n" : "",
    checkPort: async () => true, configStore: { resolve: () => config } as DoctorDeps["configStore"], platform: "linux",
    mkdirp: () => {}, checkWritable: () => {},
    // Every other daemon read finds no daemon; only the seat rig report answers as the case says.
    fetch: async (url: string) => url.endsWith("/api/seat/rig-cli") ? report() : { ok: false },
    ownerReportTimeoutMs: 100,
    ...overrides,
  };
}

const answer = (body: unknown, status = 200): (() => Promise<Response>) => async () =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const OLD = "/opt/openrig/0.7.27/lib/node_modules/@openrig/cli/dist/index.js";
const NEW = "/opt/openrig/0.8.4/lib/node_modules/@openrig/cli/dist/index.js";
const next = (seat: string) => `rig seat restart '${seat}' --keep-conversation --reason "<why>" --restart-anyway`;
const daemon = { cli: NEW, version: "0.8.4" };
const current = { seat: "lead@team", runtime: "claude-code", read: "launch_record", state: "current", cli: NEW, version: "0.8.4" };
const stale = { seat: "worker@team", runtime: "codex", read: "live", state: "stale", seatCli: OLD, seatVersion: "0.7.27",
  daemonCli: NEW, daemonVersion: "0.8.4", nextStep: next("dev.worker@team") };
const broken = { seat: "review@team", runtime: "claude-code", read: "launch_record", state: "broken", seatCli: OLD,
  why: `its rig link points to ${OLD}, which no longer exists`, daemonCli: NEW, daemonVersion: "0.8.4", nextStep: next("dev.review@team") };
const unknown = { seat: "helper@team", runtime: "pi", read: "none", state: "unknown", cause: "unreadable", why: "its pane's process couldn't be read, so its processes weren't checked" };
const noRig = { seat: "bare@team", runtime: "claude-code", read: "live", state: "unknown", cause: "no_rig_on_path", why: "no rig on its PATH" };
const launcher = { seat: "wrapped@team", runtime: "claude-code", read: "launch_record", state: "unknown", cause: "launcher",
  why: "its rig is a launcher OpenRig can't follow (/opt/tools/bin/rig)" };

async function runDoctor(report: () => Promise<Response>, json: boolean) {
  const logs: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...a) => { logs.push(a.join(" ")); });
  const origExit = process.exitCode;
  process.exitCode = undefined;
  try {
    await new Command().addCommand(doctorCommand(deps(report))).parseAsync(["node", "rig", "doctor", ...(json ? ["--json"] : [])]);
    return { text: logs.join("\n"), exitCode: process.exitCode };
  } finally {
    process.exitCode = origExit;
    vi.restoreAllMocks();
  }
}

afterEach(() => { vi.restoreAllMocks(); });

describe("seat_rig_cli", () => {
  it("passes when every running seat uses the daemon's rig command", async () => {
    const check = await buildSeatRigCliCheck(deps(answer({ daemon, seats: [current] })));
    expect(check).toMatchObject({ name: "seat_rig_cli", status: "pass", seats: [current] });
    expect(check.message).toContain(`rig 0.8.4 at ${NEW}`);
  });

  it("warns, naming each stale, broken and unknown seat with its versions, paths and next step, and fails nothing", async () => {
    const check = await buildSeatRigCliCheck(deps(answer({ daemon, seats: [current, stale, broken, unknown] })));
    expect(check).toMatchObject({ name: "seat_rig_cli", status: "warn", seats: [current, stale, broken, unknown] });
    expect(check.message).toContain("Of 4 running agent seats, 1 runs another rig command than the daemon's (stale)");
    expect(check.message).toContain("1 has a rig link that points nowhere (broken)");
    expect(check.message).toContain("1 couldn't be checked (unknown)");
    expect(check.message).toContain("nothing was changed");
    expect(check.fix).toContain("next step");

    const human = await runDoctor(answer({ daemon, seats: [current, stale, broken, unknown] }), false);
    expect(human.text).toContain("[WARN] seat_rig_cli: Of 4 running agent seats");
    expect(human.text).toContain(`       Rig command (worker@team): stale: it runs rig 0.7.27 at ${OLD}, not the daemon's rig 0.8.4 at ${NEW}. Next step: ${next("dev.worker@team")}`);
    expect(human.text).toContain(`       Rig command (review@team): broken: its rig link points to ${OLD}, which no longer exists; the daemon's is rig 0.8.4 at ${NEW}. Next step: ${next("dev.review@team")}`);
    expect(human.text).toContain(`       Rig command (helper@team): unknown: ${unknown.why}.`);
    expect(human.text).not.toContain("Rig command (lead@team)");

    // Its warning doesn't change doctor's health or exit code.
    const none = await runDoctor(answer({ daemon, seats: [current] }), true);
    const some = await runDoctor(answer({ daemon, seats: [stale, broken, unknown] }), true);
    expect(JSON.parse(some.text).healthy).toBe(JSON.parse(none.text).healthy);
    expect(some.exitCode).toBe(none.exitCode);
    expect(JSON.parse(some.text).checks.find((c: { name: string }) => c.name === "seat_rig_cli")).toMatchObject({ status: "warn", seats: [stale, broken, unknown] });
  });

  it("warns, never passes, when a seat's rig command is only unknown", async () => {
    const check = await buildSeatRigCliCheck(deps(answer({ daemon, seats: [current, unknown] })));
    expect(check.status).toBe("warn");
    expect(check.message).toContain("1 couldn't be checked (unknown)");
    expect(check.reason).toBe("Unknown: 1 couldn't be read (each line below says why).");
    expect(check).not.toHaveProperty("fix");
  });

  it("says plainly when an unknown seat has no rig on its PATH or runs rig through a launcher it can't follow", async () => {
    const check = await buildSeatRigCliCheck(deps(answer({ daemon, seats: [current, noRig, launcher, unknown] })));
    expect(check.status).toBe("warn");
    expect(check.message).toContain("3 couldn't be checked (unknown)");
    expect(check.reason).toBe("Unknown: 1 has no rig on its PATH; 1 runs rig through a launcher OpenRig can't follow (a wrapper script, for example), "
      + "so its version can't be read; 1 couldn't be read (each line below says why).");
    const human = await runDoctor(answer({ daemon, seats: [current, noRig, launcher] }), false);
    expect(human.text).toContain("       Rig command (bare@team): unknown: no rig on its PATH.");
    expect(human.text).toContain("       Rig command (wrapped@team): unknown: its rig is a launcher OpenRig can't follow (/opt/tools/bin/rig).");
    // Beside a stale seat, the reason gives both the cause of the stale one and the unknown ones'.
    const mixed = await buildSeatRigCliCheck(deps(answer({ daemon, seats: [stale, noRig] })));
    expect(mixed.reason).toContain("runs the first rig on its PATH");
    expect(mixed.reason).toContain("Unknown: 1 has no rig on its PATH.");
  });

  it.each([
    ["an older daemon (404)", answer({ error: "not found" }, 404), "older than this check"],
    ["no daemon", async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:7433"); }, "ECONNREFUSED"],
    ["a 500", answer({ error: "boom" }, 500), "HTTP 500"],
    ["an answer that isn't a report", answer({ available: true }), "wasn't a report"],
    ["a seat with a state this CLI doesn't know", answer({ daemon, seats: [{ seat: "x@team", state: "odd" }] }), "wasn't a report"],
  ] as const)("skips, never fails, on %s", async (_label, report, words) => {
    const check = await buildSeatRigCliCheck(deps(report as () => Promise<Response>));
    expect(check.status).toBe("skipped");
    expect(check.message).toContain(words);
  });
});
