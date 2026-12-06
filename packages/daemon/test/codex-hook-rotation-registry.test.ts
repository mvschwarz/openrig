// #3484: the registry records a Codex rotation only inside one transaction that re-checks, at the write, what the route read
// earlier. Each test below drives that call with a report the route could have built from a stale read, and shows the
// token is written as for any hook while no rotation is recorded.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { createFullTestDb } from "./helpers/test-app.js";

const T1 = "01970000-0000-7000-8000-000000000001";
const T2 = "01970000-0000-7000-8000-000000000002";
const T3 = "01970000-0000-7000-8000-000000000003";
const STARTED = "Sat Jan  1 12:00:00 2000";
const PROCESS = { pid: 901, startedAt: STARTED };

describe("recording a Codex rotation at the write (#3484)", () => {
  let db: Database.Database;
  let registry: SessionRegistry;
  let sessionId: string;

  beforeEach(() => {
    db = createFullTestDb();
    registry = new SessionRegistry(db);
    const repo = new RigRepository(db);
    const rig = repo.createRig("rotation-registry");
    const node = repo.addNode(rig.id, "builder", { runtime: "codex" });
    sessionId = registry.registerSession(node.id, "builder@rotation-registry").id;
    registry.updateStatus(sessionId, "running");
  });
  afterEach(() => db.close());

  const stored = () => db.prepare("SELECT resume_token, resume_provenance FROM sessions WHERE id = ?").get(sessionId) as
    { resume_token: string; resume_provenance: string };
  /** The resume launch proved process 901 on T1 and recorded it as the anchor. */
  const anchored = (provenance: "adoption" | "operator" = "adoption") => {
    registry.updateResumeToken(sessionId, "codex_id", T1, provenance);
    expect(registry.recordCodexResumeLaunchAnchor(sessionId, T1, PROCESS)).toBe(true);
  };
  /** What the route builds when it reads the hook's process as the one running T1. */
  const read = (over: Partial<{ token: string; storedToken: string }> = {}) => ({ token: T1, storedToken: T1, process: PROCESS, ...over });

  it("records the rotation when every check holds", () => {
    anchored();
    expect(registry.recordCodexHookSessionIdentity(sessionId, "codex_id", T2, read())).toBe(true);
    expect(stored()).toMatchObject({ resume_token: T2, resume_provenance: "hook" });
    expect(registry.codexResumeState(sessionId).rotation).toEqual({ token: T1, process: PROCESS });
  });

  it("records no rotation when the row no longer stores the conversation the route read", () => {
    anchored();
    // After the route read T1, the row moved to T3 and the same process was anchored on it.
    registry.updateResumeToken(sessionId, "codex_id", T3, "hook");
    expect(registry.recordCodexResumeLaunchAnchor(sessionId, T3, PROCESS)).toBe(true);
    expect(registry.recordCodexHookSessionIdentity(sessionId, "codex_id", T2, read())).toBe(true);
    expect(stored().resume_token).toBe(T2);
    expect(registry.codexResumeState(sessionId).rotation).toBeNull();
  });

  it("records no rotation when the process names a conversation other than the stored one", () => {
    anchored();
    expect(registry.recordCodexHookSessionIdentity(sessionId, "codex_id", T2, read({ token: T3 }))).toBe(true);
    expect(stored().resume_token).toBe(T2);
    expect(registry.codexResumeState(sessionId).rotation).toBeNull();
  });

  it("records no rotation when the process is not the anchored one", () => {
    anchored();
    const other = { pid: 902, startedAt: STARTED };
    expect(registry.recordCodexHookSessionIdentity(sessionId, "codex_id", T2, { ...read(), process: other })).toBe(true);
    expect(registry.codexResumeState(sessionId).rotation).toBeNull();
  });

  it("records nothing when the token write is refused, and does not even write the rotation columns", () => {
    // An operator-set token outranks a hook: the write is refused, so the row neither moves nor gains a rotation. A
    // rotation write of the same values would leave the row unchanged, so a trigger that aborts any such write shows it.
    anchored("operator");
    db.exec("CREATE TEMP TRIGGER no_rotation_write BEFORE UPDATE OF resume_rotated_from, resume_rotated_process ON sessions "
      + "BEGIN SELECT RAISE(ABORT, 'rotation columns written'); END");
    expect(registry.recordCodexHookSessionIdentity(sessionId, "codex_id", T2, read())).toBe(false);
    expect(stored()).toMatchObject({ resume_token: T1, resume_provenance: "operator" });
    expect(registry.codexResumeState(sessionId)).toMatchObject({ rotation: null, anchor: PROCESS });
  });
});
