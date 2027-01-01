import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { conversationKnownUnused, piRestoreForecast } from "../src/domain/pi-conversation-record.js";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

function fixture() {
  const db = createFullTestDb();
  cleanups.push(() => db.close());
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-record-"));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const sessionsDir = path.join(root, "sessions");
  fs.mkdirSync(sessionsDir);
  const file = path.join(sessionsDir, "new.jsonl");
  const rigs = new RigRepository(db), sessions = new SessionRegistry(db);
  const rig = rigs.createRig("r");
  const node = rigs.addNode(rig.id, "dev.pi", { runtime: "pi" });
  const session = sessions.registerSession(node.id, "dev-pi@r");
  const generation = sessions.currentOccupantTenure(node.id)!.generationUuid;
  const state = { ready: false, launchId: "launch-1", sessionFile: file, updatedAt: "2026-12-30T00:00:00Z",
    final: { launchId: "launch-1", generation, origin: "fresh", outcome: "unused", signal: "SIGTERM",
      runnerPid: 2147483647, at: "2026-12-30T00:00:00Z" } };
  const reader = { readRunnerSidecar: () => ({ state, sessionsDir, entryPath: "runner.js", stateRoot: root }) };
  const occupant = { id: session.id, nodeId: node.id, sessionName: "dev-pi@r", runtime: "pi" as string | null, resumeToken: null as string | null };
  const grant = (sessionId: string | null = session.id, runId = "launch-1", grantId = "grant-1") => db.prepare(`INSERT INTO activity_grants
    (grant_id, node_id, generation, token_sha256, issued_by, issued_at, run_id, session_id)
    VALUES (?, ?, ?, ?, 'runner-launch', '2026-12-30T00:00:00Z', ?, ?)`).run(grantId, node.id, generation, `sha-${grantId}`, runId, sessionId);
  return { db, root, sessionsDir, file, sessions, node, session, generation, state, reader, occupant, grant };
}

describe("conversationKnownUnused", () => {
  it("trusts an unused final only for its own launch and occupant with an empty sessions folder", () => {
    const f = fixture();
    f.grant();
    expect(conversationKnownUnused(f.db, f.reader, f.occupant)).toBe("known-unused");
  });

  it("reads an announced file as used and an unrelated file as unknown", () => {
    const f = fixture();
    f.grant();
    fs.writeFileSync(f.file, "message\n");
    expect(conversationKnownUnused(f.db, f.reader, f.occupant)).toBe("used");
    fs.rmSync(f.file);
    fs.mkdirSync(path.join(f.sessionsDir, "older"));
    fs.writeFileSync(path.join(f.sessionsDir, "older", "entry.jsonl"), "message\n");
    expect(conversationKnownUnused(f.db, f.reader, f.occupant)).toBe("unknown");
  });

  it("rejects a stale launch, another generation, and a grant for another row", () => {
    const f = fixture();
    f.grant();
    f.state.final.launchId = "older";
    expect(conversationKnownUnused(f.db, f.reader, f.occupant)).toBe("unknown");
    f.state.final.launchId = f.state.launchId;
    f.state.final.generation = "older";
    expect(conversationKnownUnused(f.db, f.reader, f.occupant)).toBe("unknown");
    f.state.final.generation = f.generation;
    const later = f.sessions.registerSession(f.node.id, f.occupant.sessionName!);
    expect(conversationKnownUnused(f.db, f.reader, { ...f.occupant, id: later.id })).toBe("unknown");
  });

  it("rechecks the same row for a token written after a snapshot", () => {
    const f = fixture();
    f.grant();
    f.sessions.updateResumeToken(f.session.id, "pi_session_file", path.join(f.root, "gone.jsonl"), "hook");
    expect(conversationKnownUnused(f.db, f.reader, f.occupant)).toBe("unknown");
  });

  it("reads a used, resumed or forked final as used", () => {
    const f = fixture();
    f.grant();
    f.state.final.outcome = "used";
    expect(conversationKnownUnused(f.db, f.reader, f.occupant)).toBe("used");
    f.state.final.outcome = "unused";
    for (const origin of ["resume", "fork"]) {
      f.state.final.origin = origin;
      expect(conversationKnownUnused(f.db, f.reader, f.occupant)).toBe("used");
    }
  });

  it("reads a handled outcome, a missing final and a missing grant as unknown", () => {
    const f = fixture();
    expect(conversationKnownUnused(f.db, f.reader, f.occupant)).toBe("unknown");
    f.grant();
    f.state.final.outcome = "unknown";
    expect(conversationKnownUnused(f.db, f.reader, f.occupant)).toBe("unknown");
    delete (f.state as { final?: unknown }).final;
    expect(conversationKnownUnused(f.db, f.reader, f.occupant)).toBe("unknown");
  });

  it("rejects a run whose grants name another session as well", () => {
    const f = fixture();
    f.grant();
    f.grant("other-session", "launch-1", "grant-2");
    expect(conversationKnownUnused(f.db, f.reader, f.occupant)).toBe("unknown");
  });

  it("needs the session row itself to be readable", () => {
    const f = fixture();
    f.grant("absent-row");
    expect(conversationKnownUnused(f.db, f.reader, { ...f.occupant, id: "absent-row" })).toBe("unknown");
  });

  it("answers unknown while an account switch is open, and not after it", () => {
    const f = fixture();
    f.grant();
    f.db.pragma("foreign_keys = OFF");
    const columns = f.db.prepare("PRAGMA table_info(seat_runtime_switches)").all() as Array<{ name: string; notnull: number; dflt_value: unknown; pk: number }>;
    const required = columns.filter((c) => (c.notnull || c.pk) && c.dflt_value === null).map((c) => c.name);
    const names = [...new Set([...required, "node_id", "phase"])];
    const values = names.map((n) => n === "node_id" ? f.node.id : n === "phase" ? "preparing" : "x");
    f.db.pragma("ignore_check_constraints = ON");
    f.db.prepare(`INSERT INTO seat_runtime_switches (${names.join(",")}) VALUES (${names.map(() => "?").join(",")})`).run(...values);
    for (const [phase, expected] of [["preparing", "unknown"], ["confirmed", "unknown"], ["finished", "known-unused"], ["abandoned", "known-unused"]] as const) {
      f.db.prepare("UPDATE seat_runtime_switches SET phase = ?").run(phase);
      expect(conversationKnownUnused(f.db, f.reader, f.occupant), phase).toBe(expected);
    }
  });

  it("counts a running pid as the runner only when it carries this launch id", () => {
    const f = fixture();
    f.grant();
    const ask = (words: string[] | null) => conversationKnownUnused(f.db, f.reader, f.occupant, () => words);
    expect(ask(["node", "pi-runner.js", "--launch-id", "launch-1"])).toBe("unknown");
    expect(ask(["node", "pi-runner.js", "--launch-id", "launch-2"])).toBe("known-unused");
    expect(ask(["sleep", "launch-1"])).toBe("known-unused");
    expect(conversationKnownUnused(f.db, f.reader, f.occupant, () => { throw new Error("EPERM"); })).toBe("unknown");
  });

  it("never treats OMP, a missing sidecar, or a failed reader as unused", () => {
    const f = fixture();
    f.grant();
    expect(conversationKnownUnused(f.db, f.reader, { ...f.occupant, runtime: "omp" })).toBe("unknown");
    expect(conversationKnownUnused(f.db, {}, f.occupant)).toBe("unknown");
    expect(conversationKnownUnused(f.db, { readRunnerSidecar: () => { throw new Error("EIO"); } }, f.occupant)).toBe("unknown");
  });
});

describe("piRestoreForecast", () => {
  it("answers both questions for a recorded row, reading its seat by id", () => {
    const f = fixture();
    f.grant();
    const forecast = piRestoreForecast(f.db, { pi: f.reader });
    expect(forecast({ id: f.session.id, resumeToken: null }, "pi")).toEqual({ written: false, record: "known-unused" });
    fs.writeFileSync(f.file, "message\n");
    expect(forecast({ id: f.session.id, resumeToken: null }, "pi")).toEqual({ written: true, record: null });
  });

  it("gives no record for another runtime or a community harness, and unknown when it can't be read", () => {
    const f = fixture();
    f.grant();
    const forecast = piRestoreForecast(f.db, { pi: f.reader });
    expect(forecast({ id: f.session.id }, "omp").record).toBeNull();
    expect(forecast({ id: f.session.id, communityHarness: "x" }, "pi").record).toBeNull();
    expect(forecast({ id: "no-such-row" }, "pi").record).toBe("unknown");
    expect(piRestoreForecast(f.db, undefined)({ id: f.session.id }, "pi").record).toBe("unknown");
    expect(piRestoreForecast(f.db, { pi: { readRunnerSidecar: () => { throw new Error("EIO"); } } })({ id: f.session.id }, "pi").record).toBe("unknown");
  });
});

describe("what keeps a record from reading unused", () => {
  it("reads unknown when a token stored after the snapshot names a file elsewhere (the preview's line)", () => {
    const f = fixture();
    f.grant();
    const snapshotRow = { id: f.session.id, resumeToken: null };
    f.sessions.updateResumeToken(f.session.id, "pi_session_file", path.join(f.root, "elsewhere.jsonl"), "hook");
    expect(piRestoreForecast(f.db, { pi: f.reader })(snapshotRow, "pi")).toEqual({ written: false, record: "unknown" });
  });

  it("answers for the newer row when only an older row stores a token", () => {
    const f = fixture();
    f.sessions.updateResumeToken(f.session.id, "pi_session_file", path.join(f.root, "never.jsonl"), "hook");
    const newer = f.sessions.registerSession(f.node.id, f.occupant.sessionName);
    f.state.final.generation = f.sessions.currentOccupantTenure(f.node.id)!.generationUuid;
    f.grant(newer.id);
    expect(conversationKnownUnused(f.db, f.reader, { ...f.occupant, id: newer.id })).toBe("known-unused");
    expect(conversationKnownUnused(f.db, f.reader, f.occupant)).toBe("unknown");
  });

  it("reads unknown when reading the session row fails", () => {
    const f = fixture();
    f.grant();
    const failing = new Proxy(f.db, { get(target, key) {
      if (key === "prepare") return (sql: string) => {
        if (sql.includes("resume_token FROM sessions")) throw new Error("SQLITE_IOERR");
        return target.prepare(sql);
      };
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    expect(conversationKnownUnused(failing, f.reader, f.occupant)).toBe("unknown");
  });
});

describe("the evidence a known-unused answer needs", () => {
  const answerFor = (f: ReturnType<typeof fixture>, words: string[] | null = null) =>
    conversationKnownUnused(f.db, f.reader, f.occupant, () => words);
  const proven = () => { const f = fixture(); f.grant(); return f; };

  it("reads a sidecar that isn't there as unknown", () => {
    const f = proven();
    expect(conversationKnownUnused(f.db, { readRunnerSidecar: () => ({ state: null, sessionsDir: f.sessionsDir }) }, f.occupant)).toBe("unknown");
  });

  it("rejects a grant issued to another node", () => {
    const f = fixture();
    f.db.pragma("foreign_keys = OFF");
    f.grant();
    f.db.prepare("UPDATE activity_grants SET node_id = 'another-node'").run();
    expect(answerFor(f)).toBe("unknown");
  });

  it("needs a fresh origin", () => {
    const f = proven();
    f.state.final.origin = "adopted";
    expect(answerFor(f)).toBe("unknown");
  });

  it("counts a blank token as none", () => {
    const f = proven();
    f.db.prepare("UPDATE sessions SET resume_token = '  ' WHERE id = ?").run(f.session.id);
    expect(conversationKnownUnused(f.db, f.reader, { ...f.occupant, resumeToken: "  " })).toBe("known-unused");
  });

  it("can't call a launch unused when the announced file can't be looked at", () => {
    const f = proven();
    const plain = path.join(f.root, "plain");
    fs.writeFileSync(plain, "");
    f.state.sessionFile = path.join(plain, "new.jsonl");
    expect(answerFor(f)).toBe("unknown");
  });

  it("takes empty folders, or no sessions folder at all, as no file", () => {
    const f = proven();
    fs.mkdirSync(path.join(f.sessionsDir, "a", "b"), { recursive: true });
    expect(answerFor(f)).toBe("known-unused");
    fs.rmSync(f.sessionsDir, { recursive: true });
    expect(answerFor(f)).toBe("known-unused");
  });

  it("can't call a launch unused when the sessions folder can't be listed", () => {
    const f = proven();
    fs.rmSync(f.sessionsDir, { recursive: true });
    fs.writeFileSync(f.sessionsDir, "");
    f.state.sessionFile = path.join(f.root, "new.jsonl");
    expect(answerFor(f)).toBe("unknown");
  });

  it.each([0, -1, 1.5])("counts a runner pid of %s, which can't be checked, as alive", (pid) => {
    const f = proven();
    f.state.final.runnerPid = pid;
    expect(answerFor(f)).toBe("unknown");
  });

  it("counts a pid it isn't allowed to look at as alive", () => {
    const f = proven();
    const kill = vi.spyOn(process, "kill").mockImplementation(() => { throw Object.assign(new Error("denied"), { code: "EPERM" }); });
    try {
      expect(conversationKnownUnused(f.db, f.reader, f.occupant)).toBe("unknown");
    } finally {
      kill.mockRestore();
    }
  });

  it.each([process.platform, "darwin"] as const)("reads a live process's own command line (as %s)", async (platform) => {
    const f = proven();
    const child = spawn(process.execPath, ["-e", "console.log('up'); setInterval(() => {}, 1000)", "--", "--launch-id", "launch-1"], { stdio: ["ignore", "pipe", "ignore"] });
    const original = Object.getOwnPropertyDescriptor(process, "platform")!;
    try {
      await once(child.stdout!, "data");
      f.state.final.runnerPid = child.pid!;
      Object.defineProperty(process, "platform", { ...original, value: platform });
      expect(conversationKnownUnused(f.db, f.reader, f.occupant)).toBe("unknown");
      f.state.launchId = "launch-2";
      f.state.final.launchId = "launch-2";
      f.grant(f.session.id, "launch-2", "grant-2");
      expect(conversationKnownUnused(f.db, f.reader, f.occupant)).toBe("known-unused");
    } finally {
      Object.defineProperty(process, "platform", original);
      child.kill("SIGKILL");
    }
  });

  it("forecasts nothing for another runtime's row", () => {
    const f = proven();
    expect(piRestoreForecast(f.db, { pi: f.reader })({ id: f.session.id }, "omp")).toEqual({ written: false, record: null });
  });

  it("forecasts unknown when the row's seat can't be read", () => {
    const f = proven();
    const failing = new Proxy(f.db, { get(target, key) {
      if (key === "prepare") return (sql: string) => {
        if (sql.includes("session_name FROM sessions")) throw new Error("SQLITE_IOERR");
        return target.prepare(sql);
      };
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    expect(piRestoreForecast(failing, { pi: f.reader })({ id: f.session.id }, "pi")).toEqual({ written: false, record: "unknown" });
  });
});
