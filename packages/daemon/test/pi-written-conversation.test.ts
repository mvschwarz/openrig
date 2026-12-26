// #5224: the positive evidence that a tokenless built-in Pi occupant wrote its session file: the seat's runner sidecar
// names a launch whose run grant was issued for exactly this session, and the file it names is on disk.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { piWrittenConversation, piWrittenConversationOfRow } from "../src/domain/pi-written-conversation.js";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

function fixture() {
  const db = createFullTestDb();
  cleanups.push(() => db.close());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-written-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "2026-12-21T00-00-00-000Z_0197.jsonl");
  fs.writeFileSync(file, "first message\n");
  const rigs = new RigRepository(db), sessions = new SessionRegistry(db);
  const rig = rigs.createRig("r");
  const node = rigs.addNode(rig.id, "dev.pi", { runtime: "pi" });
  const session = sessions.registerSession(node.id, "dev-pi@r");
  const grant = (grantId: string, sessionId: string | null, runId = "launch-1") => db.prepare(`INSERT INTO activity_grants
    (grant_id, node_id, generation, token_sha256, issued_by, issued_at, run_id, session_id)
    VALUES (?, ?, 'g', ?, 'runner-launch', '2026-12-21T00:00:00Z', ?, ?)`).run(grantId, node.id, `sha-${grantId}`, runId, sessionId);
  let sidecar: { launchId?: string; sessionFile?: string } | null = { launchId: "launch-1", sessionFile: file };
  const reader = { readRunnerSidecar: () => ({ state: sidecar }) };
  const occupant = { id: session.id, nodeId: node.id, sessionName: "dev-pi@r", runtime: "pi" as string | null, resumeToken: null as string | null };
  return { db, dir, file, node, session, sessions, grant, reader, occupant, setSidecar: (value: typeof sidecar) => { sidecar = value; } };
}

describe("piWrittenConversation", () => {
  it("names the written file when the sidecar's launch was granted for this session", () => {
    const f = fixture();
    f.grant("agrant-1", f.session.id);
    expect(piWrittenConversation(f.db, f.reader, f.occupant)).toBe(f.file);
    // A grant reissued for the same run names the same session.
    f.grant("agrant-2", f.session.id);
    expect(piWrittenConversation(f.db, f.reader, f.occupant)).toBe(f.file);
  });

  it("returns nothing unless every piece of evidence holds", () => {
    const f = fixture();
    // No grant for the launch (run-bound reporting wasn't issued).
    expect(piWrittenConversation(f.db, f.reader, f.occupant)).toBeNull();
    f.grant("agrant-1", f.session.id);
    // A token is already stored: the token decides, not this.
    expect(piWrittenConversation(f.db, f.reader, { ...f.occupant, resumeToken: f.file })).toBeNull();
    // OMP, a pi-rpc community harness, and no session name stay outside.
    expect(piWrittenConversation(f.db, f.reader, { ...f.occupant, runtime: "omp" })).toBeNull();
    expect(piWrittenConversation(f.db, f.reader, { ...f.occupant, communityHarness: "pi" })).toBeNull();
    expect(piWrittenConversation(f.db, f.reader, { ...f.occupant, sessionName: null })).toBeNull();
    expect(piWrittenConversation(f.db, undefined, f.occupant)).toBeNull();
    // A pending sidecar (a later launch attempt) names no file; a sidecar with no launch can't be tied.
    f.setSidecar({ launchId: "launch-2" });
    expect(piWrittenConversation(f.db, f.reader, f.occupant)).toBeNull();
    f.setSidecar({ sessionFile: f.file });
    expect(piWrittenConversation(f.db, f.reader, f.occupant)).toBeNull();
    f.setSidecar(null);
    expect(piWrittenConversation(f.db, f.reader, f.occupant)).toBeNull();
    f.setSidecar({ launchId: "launch-1", sessionFile: "relative.jsonl" });
    expect(piWrittenConversation(f.db, f.reader, f.occupant)).toBeNull();
    expect(piWrittenConversation(f.db, { readRunnerSidecar: () => { throw new Error("EACCES"); } }, f.occupant)).toBeNull();
  });

  it("never adopts a sidecar whose launch was granted for another session or seat", () => {
    const f = fixture();
    const later = f.sessions.registerSession(f.node.id, "dev-pi@r");
    // The sidecar's launch belongs to the later occupant: the snapshot's occupant doesn't get its file.
    f.grant("agrant-1", later.id);
    expect(piWrittenConversation(f.db, f.reader, f.occupant)).toBeNull();
    expect(piWrittenConversation(f.db, f.reader, { ...f.occupant, id: later.id })).toBe(f.file);
    // A run whose grants disagree on the session is no evidence for either.
    f.grant("agrant-2", f.session.id);
    expect(piWrittenConversation(f.db, f.reader, { ...f.occupant, id: later.id })).toBeNull();
    // A staged successor's grant names no session.
    const g = fixture();
    g.grant("agrant-1", null);
    expect(piWrittenConversation(g.db, g.reader, g.occupant)).toBeNull();
  });

  it("counts only a clean stat of a regular file: missing and unreadable both leave restore's own rule", () => {
    const f = fixture();
    f.grant("agrant-1", f.session.id);
    fs.rmSync(f.file);
    expect(piWrittenConversation(f.db, f.reader, f.occupant)).toBeNull();
    // A directory at the path, or an error reading it, is no evidence of a written file.
    fs.mkdirSync(f.file);
    expect(piWrittenConversation(f.db, f.reader, f.occupant)).toBeNull();
    expect(piWrittenConversation(f.db, f.reader, f.occupant, () => false)).toBeNull();
  });

  it("reads a forecast row's seat and name by id, but takes the token the forecast holds", () => {
    const f = fixture();
    f.grant("agrant-1", f.session.id);
    // The live row got a token after the snapshot: the snapshot's tokenless occupant still forecasts the file.
    f.sessions.updateResumeToken(f.session.id, "pi_session_file", f.file, "hook");
    expect(piWrittenConversationOfRow(f.db, f.reader, { id: f.session.id, resumeToken: null }, "pi")).toBe(f.file);
    expect(piWrittenConversationOfRow(f.db, f.reader, { id: f.session.id, resumeToken: f.file }, "pi")).toBeNull();
    expect(piWrittenConversationOfRow(f.db, f.reader, { id: f.session.id, resumeToken: null }, "omp")).toBeNull();
    expect(piWrittenConversationOfRow(f.db, f.reader, { id: "no-such-session", resumeToken: null }, "pi")).toBeNull();
  });
});
