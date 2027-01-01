// A create whose answer didn't arrive in time may still commit. Before reporting an unknown outcome, the CLI reads the row back once
// by the ID it sent, from the daemon that holds it. A row found there is reported as created; anything else stays
// INDETERMINATE, with the ID to reconcile by. The create is never sent again.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { QueueDeps } from "../src/commands/queue.js";
import { createProgram } from "../src/index.js";
import { DaemonClient, DaemonResponseError, DaemonTimeoutError, SENDER_IDENTITY_HEADER, senderIdentityHeaders } from "../src/client.js";
import { CREATE_FIELDS_COMPARED_ON_THEIR_OWN, CREATE_FIELDS_NOT_STORED_AS_SENT, CREATE_FIELDS_STORED_IN_ANOTHER_FORM, readBackFieldsOf } from "../src/commands/queue.js";
import { getDaemonUrl } from "../src/daemon-lifecycle.js";

vi.mock("../src/daemon-lifecycle.js", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../src/daemon-lifecycle.js");
  return {
    ...actual,
    getDaemonStatus: vi.fn(async () => ({ state: "running", healthy: true, pid: 1234, port: 7433 })),
    getDaemonUrl: vi.fn(() => "http://localhost:7433"),
  };
});
// This instance's host id, which a request to a daemon not proven local carries in its sender.
vi.mock("../src/local-origin.js", () => ({ readLocalOrigin: () => "host-a" }));

const LOCAL = "http://localhost:7433";
const REMOTE = "http://vps-b.example:7433";
/** A by-sender answer marked with this has no `sideApplied` key: a daemon from before side-aware read-back. */
const SIDE_NOT_SENT = "<no sideApplied>";
const ID = "qitem-20261025050000-0123456789abcdef";
const AUTH_VALUE = "fixture-only-value";
// What the daemon stores for this create: the destination and body sent, and the sender's session as its source (stamped
// with the forwarding daemon's host id on a cross-host row).
const ROW = { qitemId: ID, destinationSession: "dev@rig-b", sourceSession: "lead@rig-a", body: "b", state: "pending" };
const REMOTE_ROW = { ...ROW, sourceSession: "lead@rig-a@host-a" };
const FORWARD_UNKNOWN = { status: 502, data: { error: "remote_queue_write_failed", failureClass: "unreachable", outcome: "indeterminate" } };

type Reply = { status: number; data: unknown } | Error;
type Call = { base: string; method: "get" | "post"; path: string; options?: { timeoutMs?: number; headers?: Record<string, string> }; body?: unknown };

function makeDeps(posts: Reply[], gets: Record<string, Reply>): { deps: QueueDeps; calls: Call[] } {
  // --verify reads the row once and reports what it holds, without waiting.
  const deliveryVerify = { timeoutMs: 0, intervalMs: 0, sleep: async () => {} };
  const calls: Call[] = [];
  const answer = (reply: Reply | undefined, fallback: Reply) => {
    const r = reply ?? fallback;
    if (r instanceof Error) throw r;
    return r;
  };
  return {
    calls,
    deps: {
      deliveryVerify,
      lifecycleDeps: {} as QueueDeps["lifecycleDeps"],
      clientFactory: (base: string) => ({
        baseUrl: base,
        // A client for the local daemon, proven local: its requests carry the seat's own name.
        senderIdentity: async () => ({ session: senderIdentityHeaders()[SENDER_IDENTITY_HEADER], originUnknown: false }),
        get: vi.fn(async (p: string, options?: Call["options"]) => {
          calls.push({ base, method: "get", path: p, options });
          // #3269: a current daemon answers the by-sender read with this sender's row: the row this fixture holds under
          // the id, as created with this file's --summary and the default priority, or the route's own 404.
          const bySender = /^\/api\/queue\/by-sender\/([^?]+)\?/.exec(p);
          // #4345 item 10: a current daemon says which side it read back (`sideApplied`); a fixture that sets the key
          // itself (or answers with an error) keeps its own answer.
          const applied = (r: Reply): Reply => {
            if (!bySender || r instanceof Error || !r.data || typeof r.data !== "object") return r;
            // A daemon from before this version: no `sideApplied` at all.
            if ((r.data as Record<string, unknown>).sideApplied === SIDE_NOT_SENT) {
              const { sideApplied: _none, ...rest } = r.data as Record<string, unknown>;
              return { ...r, data: rest };
            }
            if ("sideApplied" in (r.data as object)) return r;
            return { ...r, data: { ...(r.data as Record<string, unknown>), sideApplied: new URLSearchParams(p.split("?")[1]).get("side") } };
          };
          if (bySender && gets[`${base}${p}`] === undefined) {
            const held = gets[`${base}/api/queue/${bySender[1]}`];
            if (held && !(held instanceof Error) && held.status === 200) {
              return applied({ status: 200, data: { summary: "s", priority: "routine", ...(held.data as Record<string, unknown>), senderQitemId: decodeURIComponent(bySender[1]!) } });
            }
            return applied({ status: 404, data: { error: "qitem_not_found", rowUnderId: "none" } });
          }
          if (bySender) return applied(answer(gets[`${base}${p}`], { status: 404, data: { error: "not_found" } }));
          // A daemon reports its host id unless a test says otherwise.
          if (p === "/healthz" && gets[`${base}${p}`] === undefined) return { status: 200, data: { selfHostId: "host-a" } };
          return answer(gets[`${base}${p}`], { status: 404, data: { error: "not_found" } });
        }),
        post: vi.fn(async (p: string, body: unknown, options?: Call["options"]) => {
          calls.push({ base, method: "post", path: p, options, body });
          return answer(posts.shift(), { status: 500, data: { error: "unrouted" } });
        }),
      }) as unknown as ReturnType<QueueDeps["clientFactory"]>,
    },
  };
}

describe("a queue create that got no answer is read back once by its ID", () => {
  let home: string;
  let stdout: string[];
  let stderr: string[];

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "queue-reconcile-"));
    vi.stubEnv("OPENRIG_HOME", home);
    vi.stubEnv("OPENRIG_SESSION_NAME", "lead@rig-a");
    stdout = [];
    stderr = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { stdout.push(a.join(" ")); });
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => { stderr.push(a.join(" ")); });
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => { stderr.push(String(chunk)); return true; });
    process.exitCode = undefined;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    fs.rmSync(home, { recursive: true, force: true });
    process.exitCode = undefined;
  });

  async function run(destination: string, posts: Reply[], gets: Record<string, Reply> = {}, extra: string[] = []): Promise<{ calls: Call[]; error: unknown }> {
    const { deps, calls } = makeDeps(posts, gets);
    const program = createProgram({ queueDeps: deps });
    program.exitOverride();
    let error: unknown = null;
    try {
      await program.parseAsync(["node", "rig", "queue", "create", "--destination", destination, "--body", "b", "--summary", "s", "--id", ID, "--json", ...extra]);
    } catch (err) { error = err; }
    return { calls, error };
  }

  const posts = (calls: Call[]) => calls.filter((c) => c.method === "post");
  // A read-back: this sender's item by its id (#3269), or the row by its id from a daemon without that route.
  const readBacks = (calls: Call[]) => calls.filter((c) => c.method === "get" && (c.path === `/api/queue/${ID}` || c.path.startsWith(`/api/queue/by-sender/${ID}?`)));
  const plainReads = (calls: Call[]) => calls.filter((c) => c.method === "get" && c.path === `/api/queue/${ID}`);

  it.each([
    ["an explicit host", "dev@rig-b", ["--host", "vps-b"]],
    ["a host-qualified destination", "dev@rig-b@vps-b", []],
  ])("create --verify reads the remote receipt with %s and its bearer, never the local row", async (_case, destination, extra) => {
    fs.writeFileSync(path.join(home, "hosts.yaml"), `hosts:\n  - id: vps-b\n    transport: http\n    url: ${REMOTE}\n    bearer_env: XH_AUTH\n`);
    vi.stubEnv("XH_AUTH", AUTH_VALUE);
    const { calls, error } = await run(destination, [{ status: 201, data: REMOTE_ROW }], {
      [`${LOCAL}/healthz`]: { status: 200, data: { selfHostId: "host-a" } },
      [`${LOCAL}/api/queue/${ID}`]: { status: 404, data: { error: "qitem_not_found" } },
      [`${REMOTE}/api/queue/${ID}`]: { status: 200, data: { ...REMOTE_ROW, lastNudgeResult: "verified" } },
    }, ["--verify", ...extra]);
    expect(error).toBeNull();
    expect(posts(calls)).toEqual([expect.objectContaining({ base: LOCAL, path: "/api/queue/create" })]);
    expect(readBacks(calls)).toEqual([expect.objectContaining({ base: REMOTE,
      options: { timeoutMs: 10_000, headers: { Authorization: `Bearer ${AUTH_VALUE}` } } })]);
    expect(JSON.parse(stdout.join("\n"))).toMatchObject({ qitemId: ID, persisted: true,
      delivery: { receiptSource: "terminal", outcome: "verified", wakeResult: "verified" } });
    expect(stdout.join("\n") + stderr.join("\n")).not.toContain(AUTH_VALUE);
  });

  it.each([
    ["missing", { status: 404, data: { error: "qitem_not_found" } }],
    ["unreachable", new DaemonTimeoutError("remote receipt timed out")],
    ["wrong id", { status: 200, data: { ...REMOTE_ROW, qitemId: "another-id", lastNudgeResult: "verified" } }],
    ["wrong destination", { status: 200, data: { ...REMOTE_ROW, destinationSession: "other@rig-b", lastNudgeResult: "verified" } }],
    ["wrong source", { status: 200, data: { ...REMOTE_ROW, sourceSession: "other@rig-a", lastNudgeResult: "verified" } }],
    ["wrong body", { status: 200, data: { ...REMOTE_ROW, body: "different", lastNudgeResult: "verified" } }],
  ] satisfies Array<[string, Reply]>)("create --verify keeps a %s remote receipt indeterminate without resending", async (_case, receipt) => {
    fs.writeFileSync(path.join(home, "hosts.yaml"), `hosts:\n  - id: vps-b\n    transport: http\n    url: ${REMOTE}\n`);
    const { calls, error } = await run("dev@rig-b@vps-b", [{ status: 201, data: REMOTE_ROW }], {
      [`${LOCAL}/healthz`]: { status: 200, data: { selfHostId: "host-a" } },
      [`${LOCAL}/api/queue/${ID}`]: { status: 200, data: { ...REMOTE_ROW, lastNudgeResult: "verified" } },
      [`${REMOTE}/api/queue/${ID}`]: receipt,
    }, ["--verify"]);
    expect(error).toBeNull();
    expect(posts(calls)).toHaveLength(1);
    expect(readBacks(calls)).toEqual([expect.objectContaining({ base: REMOTE })]);
    expect(JSON.parse(stdout.join("\n"))).toMatchObject({ persisted: true, delivery: { outcome: "indeterminate" } });
  });

  it("create --verify does not guess a receipt host missing from this CLI's registry", async () => {
    const { calls, error } = await run("dev@rig-b@vps-b", [{ status: 201, data: REMOTE_ROW }], {
      [`${LOCAL}/healthz`]: { status: 200, data: { selfHostId: "host-a" } },
      [`${LOCAL}/api/queue/${ID}`]: { status: 200, data: { ...REMOTE_ROW, lastNudgeResult: "verified" } },
    }, ["--verify"]);
    expect(error).toBeNull();
    expect(posts(calls)).toHaveLength(1);
    expect(plainReads(calls)).toHaveLength(0);
    expect(JSON.parse(stdout.join("\n"))).toMatchObject({ persisted: true, delivery: { outcome: "indeterminate" } });
  });

  it("does not verify an older stored body returned by a successful colliding create", async () => {
    fs.writeFileSync(path.join(home, "hosts.yaml"), `hosts:\n  - id: vps-b\n    transport: http\n    url: ${REMOTE}\n`);
    const oldRow = { ...REMOTE_ROW, body: "older body", lastNudgeResult: "verified" };
    const { calls, error } = await run("dev@rig-b@vps-b", [{ status: 200, data: { ...oldRow,
      createWarning: { code: "qitem_body_not_saved", message: "The supplied body was not saved." } } }], {
      [`${LOCAL}/healthz`]: { status: 200, data: { selfHostId: "host-a" } },
      [`${REMOTE}/api/queue/${ID}`]: { status: 200, data: oldRow },
    }, ["--verify"]);
    expect(error).toBeNull();
    expect(posts(calls)).toHaveLength(1);
    expect(readBacks(calls)).toHaveLength(1);
    expect(JSON.parse(stdout.join("\n"))).toMatchObject({ persisted: true, delivery: { outcome: "indeterminate" } });
    expect(stderr.join("\n")).toContain("not saved");
  });

  it("create --verify reads locally when --host names this daemon, without requiring a registry entry", async () => {
    const { calls, error } = await run("dev@rig-b", [{ status: 201, data: ROW }], {
      [`${LOCAL}/healthz`]: { status: 200, data: { selfHostId: "host-a" } },
      [`${LOCAL}/api/queue/${ID}`]: { status: 200, data: { ...ROW, lastNudgeResult: "verified" } },
    }, ["--host", "host-a", "--verify"]);
    expect(error).toBeNull();
    expect(posts(calls)).toHaveLength(1);
    expect(readBacks(calls)).toEqual([expect.objectContaining({ base: LOCAL })]);
    expect(JSON.parse(stdout.join("\n"))).toMatchObject({ persisted: true, delivery: { outcome: "verified" } });
  });

  it("a reconciled remote create still verifies its remote receipt without another write", async () => {
    fs.writeFileSync(path.join(home, "hosts.yaml"), `hosts:\n  - id: vps-b\n    transport: http\n    url: ${REMOTE}\n`);
    const { calls, error } = await run("dev@rig-b@vps-b", [FORWARD_UNKNOWN], {
      [`${LOCAL}/healthz`]: { status: 200, data: { selfHostId: "host-a" } },
      [`${REMOTE}/api/queue/${ID}`]: { status: 200, data: { ...REMOTE_ROW, lastNudgeResult: "verified" } },
    }, ["--verify"]);
    expect(error).toBeNull();
    expect(posts(calls)).toHaveLength(1);
    expect(readBacks(calls)).toHaveLength(2);
    expect(readBacks(calls).every(c => c.base === REMOTE)).toBe(true);
    expect(JSON.parse(stdout.join("\n"))).toMatchObject({ persisted: true, delivery: { outcome: "verified" } });
  });

  it("a local create that committed after the CLI stopped waiting reads back as created, and isn't sent again", async () => {
    const { calls, error } = await run("dev@rig-b", [new DaemonTimeoutError(`Request to ${LOCAL}/api/queue/create timed out after 5000ms`)],
      { [`${LOCAL}/api/queue/${ID}`]: { status: 200, data: ROW } });
    expect(error).toBeNull();
    expect(posts(calls)).toHaveLength(1);
    expect(readBacks(calls)).toEqual([expect.objectContaining({ base: LOCAL, options: expect.objectContaining({ timeoutMs: expect.any(Number) }) })]);
    expect(stderr.join("\n")).toContain(`An equal create from this sender is there: row ${ID}`);
    expect(JSON.parse(stdout.join("\n"))).toMatchObject({ qitemId: ID });
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("a local create with no row yet stays INDETERMINATE, says it may still commit, and isn't sent again", async () => {
    const { calls, error } = await run("dev@rig-b", [new DaemonTimeoutError(`Request to ${LOCAL}/api/queue/create timed out after 5000ms`)]);
    expect(error).not.toBeNull();
    expect(posts(calls)).toHaveLength(1);
    expect(readBacks(calls)).toHaveLength(1);
    const all = stderr.join("\n");
    expect(all).toContain(`No row for ${ID} from this sender yet`);
    expect(all).toContain("may still commit");
    expect(all).toContain("The write outcome is INDETERMINATE");
  });

  it("a cross-host create the destination committed late reads back from that host, with its bearer, never printed", async () => {
    fs.writeFileSync(path.join(home, "hosts.yaml"), `hosts:\n  - id: vps-b\n    transport: http\n    url: ${REMOTE}\n    bearer_env: XH_AUTH\n`);
    vi.stubEnv("XH_AUTH", AUTH_VALUE);
    const { calls, error } = await run("dev@rig-b@vps-b", [FORWARD_UNKNOWN],
      { [`${REMOTE}/api/queue/${ID}`]: { status: 200, data: REMOTE_ROW }, [`${LOCAL}/healthz`]: { status: 200, data: { selfHostId: "host-a" } } });
    expect(error).toBeNull();
    expect(posts(calls)).toHaveLength(1);
    expect(readBacks(calls)).toEqual([expect.objectContaining({ base: REMOTE, options: expect.objectContaining({ headers: { Authorization: `Bearer ${AUTH_VALUE}` } }) })]);
    expect(stderr.join("\n")).toContain(`An equal create from this sender is there: row ${ID} on host 'vps-b'`);
    expect(process.exitCode ?? 0).toBe(0);
    expect([...stdout, ...stderr].join("\n")).not.toContain(AUTH_VALUE);
  });

  // #3269: the destination may keep this create under its own id, when another sender's work holds this one there.
  describe("a create the destination keeps under its own id", () => {
    const MOVED = "qitem-20261201120000-fedcba9876543210";
    const BY_SENDER = `${REMOTE}/api/queue/by-sender/${ID}?sender=host-a&side=relay`;
    const bySenderCalls = (calls: Call[]) => calls.filter((c) => c.method === "get" && c.path.startsWith(`/api/queue/by-sender/${ID}`));
    beforeEach(() => fs.writeFileSync(path.join(home, "hosts.yaml"), `hosts:\n  - id: vps-b\n    transport: http\n    url: ${REMOTE}\n`));

    // #4658 round 3: the sender (host-a) isn't the receiving host's own id, so a current daemon applies no side and
    // answers `sideApplied: null`, which confirms as the exact side does.
    it.each([["no side applies there (null)", null], ["the relay's side", "relay"]] as const)("after a lost answer, reads back this sender's own item by the id it sent, and takes that row: %s", async (_label, sideApplied) => {
      const { calls, error } = await run("dev@rig-b@vps-b", [FORWARD_UNKNOWN], {
        [`${LOCAL}/healthz`]: { status: 200, data: { selfHostId: "host-a" } },
        [BY_SENDER]: { status: 200, data: { ...REMOTE_ROW, summary: "s", priority: "routine", qitemId: MOVED, senderQitemId: ID, sideApplied } },
      });
      expect(error).toBeNull();
      expect(bySenderCalls(calls)).toEqual([expect.objectContaining({ base: REMOTE })]);
      expect(plainReads(calls)).toHaveLength(0);
      expect(stderr.join("\n")).toContain(`An equal create from this sender is there: row ${MOVED} on host 'vps-b' (this create was sent as ${ID})`);
      expect(process.exitCode ?? 0).toBe(0);
    });

    it("never takes another sender's row with this id, even with equal content: the outcome stays unknown", async () => {
      const { calls } = await run("dev@rig-b@vps-b", [FORWARD_UNKNOWN], {
        [`${LOCAL}/healthz`]: { status: 200, data: { selfHostId: "host-a" } },
        [BY_SENDER]: { status: 404, data: { error: "qitem_not_found", rowUnderId: "another-sender" } },
        [`${REMOTE}/api/queue/${ID}`]: { status: 200, data: REMOTE_ROW },
      });
      expect(plainReads(calls)).toHaveLength(0);
      const all = stderr.join("\n");
      expect(all).toContain(`No row for ${ID} from this sender on host 'vps-b' can be shown: a row with this ID there is another sender's work`);
      expect(process.exitCode).toBe(2);
    });

    it("a remote row whose sender wasn't recorded is never taken for this create, even with equal content: the outcome stays unknown", async () => {
      const { calls } = await run("dev@rig-b@vps-b", [FORWARD_UNKNOWN], {
        [`${LOCAL}/healthz`]: { status: 200, data: { selfHostId: "host-a" } },
        [BY_SENDER]: { status: 404, data: { error: "qitem_not_found", rowUnderId: "cross-host-unrecorded" } },
        [`${REMOTE}/api/queue/${ID}`]: { status: 200, data: REMOTE_ROW },
      });
      expect(plainReads(calls)).toHaveLength(0);
      expect(stderr.join("\n")).toContain("work whose sender wasn't recorded, not shown to be this create");
      expect(process.exitCode).toBe(2);
    });

    it("this sender's item that arrived and is no longer there says so, never 'may still commit'", async () => {
      await run("dev@rig-b@vps-b", [FORWARD_UNKNOWN], {
        [`${LOCAL}/healthz`]: { status: 200, data: { selfHostId: "host-a" } },
        [BY_SENDER]: { status: 404, data: { error: "qitem_not_found", localQitemId: MOVED } },
      });
      const all = stderr.join("\n");
      expect(all).toContain(`arrived on host 'vps-b' as ${MOVED}, which is no longer there`);
      expect(all).not.toContain("may still commit");
    });

    it("another seat's item on the same sender host is never taken for this create: the source decides", async () => {
      const { calls } = await run("dev@rig-b@vps-b", [FORWARD_UNKNOWN], {
        [`${LOCAL}/healthz`]: { status: 200, data: { selfHostId: "host-a" } },
        [BY_SENDER]: { status: 200, data: { ...REMOTE_ROW, sourceSession: "other-seat@rig-a@host-a", senderQitemId: ID } },
      });
      expect(plainReads(calls)).toHaveLength(0);
      const all = stderr.join("\n");
      expect(all).toContain("isn't this create (its source differs)");
      expect(all).not.toContain("committed after all");
      expect(process.exitCode).toBe(2);
    });

    it("a success under another id prints it, keeps the sent id in --json, and verifies delivery on that row", async () => {
      const moved = { ...REMOTE_ROW, qitemId: MOVED, senderQitemId: ID,
        advisories: [{ code: "qitem_id_reassigned", message: `This host already held ${ID} for other work, so this item arrived as ${MOVED}.` }] };
      const { calls, error } = await run("dev@rig-b@vps-b", [{ status: 201, data: moved }], {
        [`${LOCAL}/healthz`]: { status: 200, data: { selfHostId: "host-a" } },
        [`${REMOTE}/api/queue/${MOVED}`]: { status: 200, data: { ...moved, lastNudgeResult: "verified" } },
      }, ["--verify"]);
      expect(error).toBeNull();
      expect(calls.filter((c) => c.method === "get" && c.path === `/api/queue/${MOVED}`).length).toBeGreaterThan(0);
      expect(stderr.join("\n")).toContain(`Note: This host already held ${ID} for other work, so this item arrived as ${MOVED}.`);
      expect(JSON.parse(stdout.join("\n"))).toMatchObject({ qitemId: MOVED, senderQitemId: ID, persisted: true, delivery: { outcome: "verified" } });
    });

    it("a create that couldn't be checked against an older row under this host's id prints that as a note", async () => {
      const message = `The row ${ID} here was recorded under this host's id before this host told a seat's own create from one relayed under its id, so this create couldn't be checked against it. The usual rule for this host's id applied.`;
      const { error } = await run("dev@rig-b", [{ status: 201, data: { ...ROW, advisories: [{ code: "push_origin_unchecked", message }] } }], {
        [`${LOCAL}/healthz`]: { status: 200, data: { selfHostId: "host-a" } },
      });
      expect(error).toBeNull();
      expect(stderr.join("\n")).toContain(`Note: ${message}`);
    });
  });

  // #3269 (advisor-lead, round 3): without the sender the daemon recorded, nothing is confirmed by equal fields.
  it("a local create whose daemon's host id can't be read stays unknown, even with an equal row under the id", async () => {
    const { calls, error } = await run("dev@rig-b", [new DaemonTimeoutError(`Request to ${LOCAL}/api/queue/create timed out after 5000ms`)], {
      [`${LOCAL}/healthz`]: { status: 503, data: {} },
      [`${LOCAL}/api/queue/by-sender/${ID}?sender=unknown&side=seat`]: { status: 404, data: { error: "qitem_not_found", rowUnderId: "sender-unrecorded" } },
      [`${LOCAL}/api/queue/${ID}`]: { status: 200, data: ROW },
    });
    expect(error).not.toBeNull();
    expect(plainReads(calls)).toHaveLength(0);
    const all = stderr.join("\n");
    expect(all).toContain("This CLI couldn't read this daemon's host id, so it can't name this create's sender");
    expect(all).not.toContain("committed after all");
  });

  // #4658 review: a lost create is read back for its own side (a create this CLI's own daemon took from its seat is a seat's),
  // and the daemon's row under its own host id that is the other create's, an item moved there from another id, or one
  // recorded before the two were told apart, never confirms it, even with equal content.
  it.each([
    ["other-side", "the row with this ID there is the other create's under that host's own ID"],
    ["unchecked", "was recorded before that host told a seat's create from a relayed one"],
    ["moved-item", "is an item that moved there from another ID, not this create"],
  ])("a lost local create read back as %s stays unknown, with the same-ID retry", async (rowUnderId, text) => {
    const READ = `/api/queue/by-sender/${ID}?sender=host-a&side=seat`;
    const { calls, error } = await run("dev@rig-b", [new DaemonTimeoutError(`Request to ${LOCAL}/api/queue/create timed out after 5000ms`)], {
      [`${LOCAL}/healthz`]: { status: 200, data: { selfHostId: "host-a" } },
      [`${LOCAL}${READ}`]: { status: 404, data: { error: "qitem_not_found", rowUnderId } },
      [`${LOCAL}/api/queue/${ID}`]: { status: 200, data: ROW },
    });
    expect(error).not.toBeNull();
    expect(calls.filter((c) => c.method === "get" && c.path.startsWith(`/api/queue/by-sender/${ID}`)).map((c) => c.path)).toEqual([READ]);
    const all = stderr.join("\n");
    expect(all).toContain(text);
    expect(all).toContain(`Retry with the same --id '${ID}'.`);
    expect(all).not.toContain("committed after all");
  });

  // #4658 round 3 (maintainer review 7538672883, BiAgI): a daemon with the by-sender route from before it read `side`
  // (0.7.30) answers by sender alone, so under its own id its row may be the relay's. Without an answer that says it
  // applied this create's side, nothing is settled: a 200 with every field equal isn't confirmed, and an item it says
  // arrived and is gone doesn't stop a retry. An answer for the other side isn't this create's either.
  it.each([
    ["no side in the answer (a daemon from before this version)", undefined],
    ["the other create's side", "relay"],
  ])("a lost local create read back from a daemon that names %s stays unknown, with the same-ID retry", async (_label, sideApplied) => {
    const READ = `/api/queue/by-sender/${ID}?sender=host-a&side=seat`;
    const side = { sideApplied: sideApplied ?? SIDE_NOT_SENT };
    for (const reply of [
      { status: 200, data: { summary: "s", priority: "routine", ...ROW, senderQitemId: ID, ...side } },
      { status: 404, data: { error: "qitem_not_found", localQitemId: "qitem-20261201120000-0123456789abcdef", message: "gone", ...side } },
    ]) {
      stderr.length = 0;
      const { error } = await run("dev@rig-b", [new DaemonTimeoutError(`Request to ${LOCAL}/api/queue/create timed out after 5000ms`)], {
        [`${LOCAL}/healthz`]: { status: 200, data: { selfHostId: "host-a" } },
        [`${LOCAL}${READ}`]: reply,
        [`${LOCAL}/api/queue/${ID}`]: { status: 200, data: ROW },
      });
      expect(error).not.toBeNull();
      const all = stderr.join("\n");
      expect(all).toContain("didn't say it read this create's side back");
      expect(all).toContain(`Retry with the same --id '${ID}'.`);
      expect(all).not.toContain("committed after all");
      expect(all).not.toContain("An equal create from this sender is there");
      expect(all).not.toContain("Don't retry it as new work");
    }
  });

  it("a lost local create read back from a current daemon that applied the seat's side is confirmed", async () => {
    const READ = `/api/queue/by-sender/${ID}?sender=host-a&side=seat`;
    const { error } = await run("dev@rig-b", [new DaemonTimeoutError(`Request to ${LOCAL}/api/queue/create timed out after 5000ms`)], {
      [`${LOCAL}/healthz`]: { status: 200, data: { selfHostId: "host-a" } },
      [`${LOCAL}${READ}`]: { status: 200, data: { summary: "s", priority: "routine", ...ROW, senderQitemId: ID, sideApplied: "seat" } },
      [`${LOCAL}/api/queue/${ID}`]: { status: 200, data: ROW },
    });
    expect(error).toBeNull();
    expect(stderr.join("\n")).toContain("An equal create from this sender is there");
  });

  // Maintainer review 7338519382 (optional): a daemon with no host id is named as such, apart from an id that couldn't be
  // read.
  it.each([
    ["a local create", "dev@rig-b", [new DaemonTimeoutError(`Request to ${LOCAL}/api/queue/create timed out after 5000ms`)], false],
    ["a forwarded create", "dev@rig-b@vps-b", [FORWARD_UNKNOWN], true],
  ] as const)("%s whose daemon reports no host id says so, not that its host id couldn't be read", async (_label, destination, replies, forwarded) => {
    if (forwarded) fs.writeFileSync(path.join(home, "hosts.yaml"), `hosts:\n  - id: vps-b\n    transport: http\n    url: ${REMOTE}\n`);
    await run(destination, [...replies], {
      [`${LOCAL}/healthz`]: { status: 200, data: {} },
      ...(forwarded ? { [`${REMOTE}/api/queue/${ID}`]: { status: 200, data: REMOTE_ROW } } : {}),
    });
    const all = stderr.join("\n");
    expect(all).toContain("This daemon reports no host id, so no sender was recorded for this create.");
    expect(all).not.toContain("couldn't read this daemon's host id");
  });

  // #4345: without a host id on the forwarding daemon the forward may carry no relay header, so the receiver can't be
  // relied on to match a retry. The advice is to check first, and nothing is refused.
  describe("a forwarded create whose daemon has no readable host id gives check-first advice", () => {
    beforeEach(() => fs.writeFileSync(path.join(home, "hosts.yaml"), `hosts:\n  - id: vps-b\n    transport: http\n    url: ${REMOTE}\n`));
    it.each([
      ["reports no host id", { status: 200, data: {} }],
      ["has a host id this CLI couldn't read", { status: 503, data: {} }],
    ])("a daemon that %s", async (_case, health) => {
      const { calls } = await run("dev@rig-b@vps-b", [FORWARD_UNKNOWN], { [`${LOCAL}/healthz`]: health, [`${REMOTE}/api/queue/${ID}`]: { status: 200, data: REMOTE_ROW } });
      expect(posts(calls)).toHaveLength(1);
      const all = stderr.join("\n");
      expect(all).toContain("a retry may deliver it again: check that host first");
      expect(all).toContain(`retry with the same --id '${ID}' only if it isn't there`);
      expect(all).not.toContain("can't match a retry");
      expect(all).not.toContain(`Retry with the same --id`);
      expect(JSON.parse(stdout.join("\n"))).toMatchObject({
        ...FORWARD_UNKNOWN.data, qitemId: ID,
        recovery: expect.stringContaining(`check that host first, then retry with the same --id '${ID}' only if it isn't there`),
      });
      expect(process.exitCode).toBe(2);
    });

    // The advice doesn't wait for a read-back target: a forward whose registry entry is missing gets it too.
    it.each([
      ["reports no host id", { status: 200, data: {} }],
      ["has a host id this CLI couldn't read", { status: 503, data: {} }],
    ])("a forward whose host isn't in this CLI's registry, from a daemon that %s, gives it anyway", async (_case, health) => {
      fs.rmSync(path.join(home, "hosts.yaml"), { force: true });
      const { calls } = await run("dev@rig-b@vps-b", [FORWARD_UNKNOWN], { [`${LOCAL}/healthz`]: health });
      expect(calls.filter((call) => call.method === "post")).toHaveLength(1);
      const all = stderr.join("\n");
      // A location no registry entry names may be a machine on the network, so it isn't called a host. Red before: "from host 'vps-b' (it isn't in this CLI's host registry)".
      expect(all).toContain("couldn't read the row back from 'vps-b', which isn't in this CLI's host registry");
      expect(all).toContain("a retry may deliver it again: check that host first");
      expect(all).not.toContain("Retry with the same --id");
      expect(JSON.parse(stdout.join("\n")).recovery).toContain(`check that host first, then retry with the same --id '${ID}' only if it isn't there`);
    });

    it("a forward whose host isn't in the registry, from a daemon with a host id that names this seat, keeps the plain retry advice", async () => {
      fs.rmSync(path.join(home, "hosts.yaml"), { force: true });
      await run("dev@rig-b@vps-b", [FORWARD_UNKNOWN], { [`${LOCAL}/healthz`]: { status: 200, data: { selfHostId: "host-a" } } });
      const all = stderr.join("\n");
      expect(all).toContain("couldn't read the row back from 'vps-b', which isn't in this CLI's host registry");
      expect(all).toContain(`Retry with the same --id '${ID}'.`);
      expect(all).not.toContain("check that host first");
      expect(JSON.parse(stdout.join("\n")).recovery).not.toContain("check that host first");
    });

    it("a local create under a daemon with no host id keeps the plain retry advice: the same daemon matches its own row", async () => {
      await run("dev@rig-b", [new DaemonTimeoutError(`Request to ${LOCAL}/api/queue/create timed out after 5000ms`)], { [`${LOCAL}/healthz`]: { status: 200, data: {} } });
      expect(stderr.join("\n")).toContain(`Retry with the same --id '${ID}'.`);
    });
  });

  // #3269 (advisor-lead, round 4): one rule. A lost create is reported as there only on positive proof for this exact
  // write: the by-sender route names this sender's item, and every field this create sent that the daemon stores
  // unchanged is equal. Every other answer leaves the outcome unknown, with the retry by the same id.
  describe("read-back after a lost create: every answer shape", () => {
    const BY_SENDER_READ = `${REMOTE}/api/queue/by-sender/${ID}?sender=host-a&side=relay`;
    const SENT = { ...REMOTE_ROW, summary: "s", priority: "routine", senderQitemId: ID };
    beforeEach(() => fs.writeFileSync(path.join(home, "hosts.yaml"), `hosts:\n  - id: vps-b\n    transport: http\n    url: ${REMOTE}\n`));
    // #4345: the receiver's own answer that the row has no recorded sender (a request relayed by a proxy to this home's own
    // daemon, say): a retry isn't matched to it there, whatever host id the daemon reported.
    it.each(["sender-unrecorded", "cross-host-unrecorded"])("the receiver answering %s gives check-first advice, whatever the health id says", async (rowUnderId) => {
      const { calls } = await run("dev@rig-b@vps-b", [FORWARD_UNKNOWN], {
        [`${LOCAL}/healthz`]: { status: 200, data: { selfHostId: "host-a" } },
        [BY_SENDER_READ]: { status: 404, data: { error: "qitem_not_found", rowUnderId } },
      });
      const all = stderr.join("\n");
      expect(all).toContain("work whose sender wasn't recorded");
      expect(all).toContain("a retry may deliver it again: check that host first");
      expect(all).not.toContain("Retry with the same --id");
      expect(posts(calls)).toHaveLength(1);
      expect(readBacks(calls)).toHaveLength(1);
      expect(JSON.parse(stdout.join("\n")).recovery).toContain(`check that host first, then retry with the same --id '${ID}' only if it isn't there`);
    });

    it("a receiver that reports no row yet keeps the plain retry advice for a sender it recorded", async () => {
      await run("dev@rig-b@vps-b", [FORWARD_UNKNOWN], {
        [`${LOCAL}/healthz`]: { status: 200, data: { selfHostId: "host-a" } },
        [BY_SENDER_READ]: { status: 404, data: { error: "qitem_not_found", rowUnderId: "none" } },
      });
      expect(stderr.join("\n")).toContain(`Retry with the same --id '${ID}'.`);
    });

    it.each(["structured failure", "timeout"] as const)("an older receiver holding a different row gives check-first advice after a %s", async (failure) => {
      const writeError = new DaemonTimeoutError("create timed out");
      const { calls, error } = await run("dev@rig-b@vps-b", [failure === "timeout" ? writeError : FORWARD_UNKNOWN], {
        [`${LOCAL}/healthz`]: { status: 200, data: {} },
        [`${REMOTE}/api/queue/by-sender/${ID}?sender=unknown&side=relay`]: new DaemonResponseError(404, "404 Not Found"),
        [`${REMOTE}/api/queue/${ID}`]: { status: 200, data: { ...REMOTE_ROW, destinationSession: "other@rig-b" } },
      });
      const advice = `check that host first, then retry with the same --id '${ID}' only if it isn't there`;
      expect(posts(calls)).toHaveLength(1);
      expect(readBacks(calls)).toHaveLength(2);
      expect(stderr.join("\n")).toContain("Don't reuse this ID for other work.");
      if (failure === "timeout") {
        expect(error).toBe(writeError);
        expect(writeError.message).toContain(advice);
      } else {
        expect(JSON.parse(stdout.join("\n"))).toMatchObject({
          ...FORWARD_UNKNOWN.data, qitemId: ID, recovery: expect.stringContaining(advice),
        });
        expect(process.exitCode).toBe(2);
      }
      expect(stderr.join("\n")).toContain(advice);
    });

    it.each<[string, Reply, "there" | "unknown", string]>([
      ["200 naming this sender's item, every field equal", { status: 200, data: SENT }, "there", `An equal create from this sender is there: row ${ID}`],
      ["200 naming another seat's item on the same sender host", { status: 200, data: { ...SENT, sourceSession: "other@rig-a@host-a" } }, "unknown", "isn't this create (its source differs)"],
      ["200 with a stored field this create sent differently (its digest would differ)", { status: 200, data: { ...SENT, priority: "urgent" } }, "unknown", "isn't this create (its priority differs)"],
      ["200 naming an item that arrived by pull", { status: 200, data: { ...SENT, tags: ["pulled-from:vps-a"] } }, "unknown", "arrived by pull"],
      ["200 that doesn't name this create's id", { status: 200, data: { ...SENT, senderQitemId: "qitem-other" } }, "unknown", "doesn't name it"],
      ["a clean plain-text 404 (a daemon from before the route)", new DaemonResponseError(404, "404 Not Found"), "unknown", "matches this create's destination, source and body"],
      ["the route's 404: a row whose sender wasn't recorded", { status: 404, data: { error: "qitem_not_found", rowUnderId: "sender-unrecorded" } }, "unknown", "work whose sender wasn't recorded"],
      ["the route's 404: no row yet", { status: 404, data: { error: "qitem_not_found", rowUnderId: "none" } }, "unknown", "may still commit"],
      ["a 404 whose body is malformed", new DaemonResponseError(404, "{\"error\": "), "unknown", "unreadable answer (HTTP 404)"],
      ["a 404 whose body was lost", new DaemonResponseError(404, ""), "unknown", "unreadable answer (HTTP 404)"],
      ["a JSON 404 that isn't the route's own", { status: 404, data: { error: "not_found" } }, "unknown", "answered 404"],
      ["409: this sender has more than one item under the id", { status: 409, data: { error: "sender_item_ambiguous", localQitemIds: [ID, "qitem-x"] } }, "unknown", "more than one item"],
      ["5xx", { status: 503, data: { error: "busy" } }, "unknown", "answered 503"],
    ])("%s", async (_label, answer, outcome, note) => {
      const { calls, error } = await run("dev@rig-b@vps-b", [FORWARD_UNKNOWN], {
        [`${LOCAL}/healthz`]: { status: 200, data: { selfHostId: "host-a" } },
        [BY_SENDER_READ]: answer,
        [`${REMOTE}/api/queue/${ID}`]: { status: 200, data: REMOTE_ROW },
      });
      const all = stderr.join("\n");
      expect(all).toContain(note);
      if (outcome === "there") {
        expect(error).toBeNull();
        expect(process.exitCode ?? 0).toBe(0);
      } else {
        expect(all).not.toContain("An equal create from this sender is there");
        expect(process.exitCode).toBe(2);
      }
      // Never sent again.
      expect(posts(calls)).toHaveLength(1);
    });
  });

  // #3269 (advisor-lead, round 5): the compared fields are derived from the request this CLI sends, never listed by hand.
  describe("every field the create request sends that the daemon stores unchanged is compared", () => {
    const BY_SENDER_READ = `${REMOTE}/api/queue/by-sender/${ID}?sender=host-a&side=relay`;
    const EXTRA = ["--priority", "urgent", "--tier", "deep", "--expires-at", "2026-12-31T00:00:00.000Z"];
    beforeEach(() => fs.writeFileSync(path.join(home, "hosts.yaml"), `hosts:\n  - id: vps-b\n    transport: http\n    url: ${REMOTE}\n`));
    const lostAnswer = (answer: Reply) => run("dev@rig-b@vps-b", [FORWARD_UNKNOWN],
      { [`${LOCAL}/healthz`]: { status: 200, data: { selfHostId: "host-a" } }, [BY_SENDER_READ]: answer }, EXTRA);
    const sentRequest = async () => {
      const { calls } = await lostAnswer({ status: 404, data: { error: "qitem_not_found", rowUnderId: "none" } });
      return posts(calls)[0]!.body as Record<string, unknown>;
    };

    it("derives them from the request: expiresAt, priority, tier and summary among them; the rest is classified", async () => {
      const request = await sentRequest();
      const { fields } = readBackFieldsOf(request);
      expect(Object.keys(fields)).toEqual(expect.arrayContaining(["expiresAt", "priority", "tier", "summary"]));
      const classified = new Set<string>([...CREATE_FIELDS_COMPARED_ON_THEIR_OWN, ...CREATE_FIELDS_NOT_STORED_AS_SENT, ...CREATE_FIELDS_STORED_IN_ANOTHER_FORM]);
      for (const key of Object.keys(request).filter((k) => request[k] !== undefined)) {
        expect(classified.has(key) || key in fields).toBe(true);
      }
    });

    it("each compared field that differs on the stored row leaves the outcome unknown, naming it; all equal is the match", async () => {
      const { fields } = readBackFieldsOf(await sentRequest());
      const stored = { ...REMOTE_ROW, ...fields, senderQitemId: ID };
      for (const key of Object.keys(fields)) {
        stderr.length = 0;
        process.exitCode = undefined;
        const value = fields[key];
        await lostAnswer({ status: 200, data: { ...stored, [key]: typeof value === "string" ? `${value}-other` : null } });
        expect(stderr.join("\n")).toContain(`isn't this create (its ${key} differs)`);
      }
      stderr.length = 0;
      process.exitCode = undefined;
      const { error } = await lostAnswer({ status: 200, data: stored });
      expect(error).toBeNull();
      expect(stderr.join("\n")).toContain(`An equal create from this sender is there: row ${ID}`);
    });
  });

  it("a cross-host create whose host this CLI can't read stays INDETERMINATE and says why", async () => {
    const { calls } = await run("dev@rig-b@vps-b", [FORWARD_UNKNOWN]);
    expect(posts(calls)).toHaveLength(1);
    expect(plainReads(calls)).toHaveLength(0);
    const all = stderr.join("\n");
    expect(all).toContain("couldn't read the row back from 'vps-b', which isn't in this CLI's host registry");
    expect(all).toContain("The write outcome is INDETERMINATE");
    expect(process.exitCode).toBe(2);
  });

  // The daemon returns the stored row for a same-ID create only when its destination and source match, and says when the body
  // wasn't saved. The read-back holds a row to the same test: a row with this ID that isn't this create leaves it unknown.
  it.each([
    ["destination", { ...ROW, destinationSession: "other@rig-c", sourceSession: "other@rig-c", body: "older work" }],
    ["source", { ...ROW, sourceSession: "someone@rig-z" }],
    ["body", { ...ROW, body: "older work" }],
  ])("a row with this ID whose %s differs isn't this create: the outcome stays unknown, and the ID isn't for other work", async (field, row) => {
    const { calls, error } = await run("dev@rig-b", [new DaemonTimeoutError(`Request to ${LOCAL}/api/queue/create timed out after 5000ms`)],
      { [`${LOCAL}/api/queue/${ID}`]: { status: 200, data: row } });
    expect(error).not.toBeNull();
    expect(posts(calls)).toHaveLength(1);
    expect(readBacks(calls)).toHaveLength(1);
    const all = stderr.join("\n");
    expect(all).not.toContain("committed after all");
    expect(all).toContain(`isn't this create (its ${field} differs)`);
    expect(all).toContain("Don't reuse this ID for other work");
    expect(all).toContain("The write outcome is INDETERMINATE");
  });

  it("a create read back after it timed out keeps --verify: its delivery is reported as on any create", async () => {
    const { calls, error } = await run("dev@rig-b", [new DaemonTimeoutError(`Request to ${LOCAL}/api/queue/create timed out after 5000ms`)],
      { [`${LOCAL}/api/queue/${ID}`]: { status: 200, data: { ...ROW, lastNudgeResult: "retained:typing_guard" } } }, ["--verify"]);
    expect(error).toBeNull();
    expect(posts(calls)).toHaveLength(1);
    expect(stderr.join("\n")).toContain(`An equal create from this sender is there: row ${ID}`);
    expect(JSON.parse(stdout.join("\n"))).toMatchObject({ qitemId: ID, persisted: true, delivery: expect.any(Object) });
    // Only a blocked create's read-back is flagged recovered; this create's --verify output stays as on main.
    expect(JSON.parse(stdout.join("\n")).delivery).not.toHaveProperty("recovered");
  });

  // A same-body retry of a blocked create whose reply was lost: the row read back may be an earlier attempt's, with that
  // attempt's Slack receipt. --verify keeps the gateway fields as recorded and says the row was recovered, not created now.
  const SLACK_ROW = { ...ROW, state: "blocked", blockedOn: "external:deploy", destinationClass: "gateway-routable",
    deliveryOutcome: "posted", lastNudgeResult: "gateway-owned:posted" };

  it("create --verify reports a blocked create recovered by read-back as recovered, possibly from an earlier attempt", async () => {
    const { calls, error } = await run("dev@rig-b", [new DaemonTimeoutError(`Request to ${LOCAL}/api/queue/create timed out after 5000ms`)],
      { [`${LOCAL}/api/queue/${ID}`]: { status: 200, data: SLACK_ROW } }, ["--blocked-on", "external:deploy", "--verify"]);
    expect(error).toBeNull();
    expect(posts(calls)).toHaveLength(1);
    expect(stderr.join("\n")).toContain(`An equal create from this sender is there: row ${ID}`);
    const { delivery } = JSON.parse(stdout.join("\n")) as { delivery: Record<string, unknown> };
    expect(delivery).toMatchObject({ receiptSource: "gateway", outcome: "posted", connectorAccepted: true, recovered: true });
    expect(delivery.detail).toContain("read back by its ID after the create's reply was lost");
    expect(delivery.detail).toContain("may come from an earlier attempt with this ID");
    expect(delivery.detail).not.toMatch(/retry/i);
    expect(delivery.nextAction).toBe(`rig queue show ${ID} --json`);
  });

  it.each(["dev@rig-b", "reader@external"])("create --verify keeps a recovered blocked create's recorded receipt for %s when the next receipt read fails", async (destination) => {
    // The read-back answers with the row; the receipt read after it fails.
    let reads = 0;
    const gets: Record<string, Reply> = {};
    Object.defineProperty(gets, `${LOCAL}/api/queue/${ID}`, { get: () => (++reads === 1
      ? { status: 200, data: { ...SLACK_ROW, destinationSession: destination } }
      : { status: 503, data: { error: "unavailable" } }) });
    const { calls, error } = await run(destination, [new DaemonTimeoutError(`Request to ${LOCAL}/api/queue/create timed out after 5000ms`)],
      gets, ["--blocked-on", "external:deploy", "--verify"]);
    expect(error).toBeNull();
    expect(posts(calls)).toHaveLength(1);
    expect(reads).toBe(2);
    const { delivery } = JSON.parse(stdout.join("\n")) as { delivery: Record<string, unknown> };
    expect(delivery).toMatchObject({ receiptSource: "gateway", outcome: "posted", connectorAccepted: true, recovered: true, refreshFailed: true,
      nextAction: `rig queue show ${ID} --json` });
    expect(delivery.detail).toContain("may come from an earlier attempt with this ID");
    expect(delivery.detail).toContain("couldn't be read again (delivery receipt could not be read: receipt lookup returned HTTP 503)");
  });

  it("create --verify reports the same blocked create answered directly without the recovered note", async () => {
    await run("dev@rig-b", [{ status: 201, data: { ...SLACK_ROW, parkWarning: null } }],
      { [`${LOCAL}/api/queue/${ID}`]: { status: 200, data: SLACK_ROW } }, ["--blocked-on", "external:deploy", "--verify"]);
    const { delivery } = JSON.parse(stdout.join("\n")) as { delivery: Record<string, unknown> };
    expect(delivery).toMatchObject({ receiptSource: "gateway", outcome: "posted", connectorAccepted: true, nextAction: null });
    expect(delivery).not.toHaveProperty("recovered");
  });

  it("a create whose response body was lost after its headers is read back too", async () => {
    const { calls, error } = await run("dev@rig-b", [new DaemonResponseError(201, "")], { [`${LOCAL}/api/queue/${ID}`]: { status: 200, data: ROW } });
    expect(error).toBeNull();
    expect(posts(calls)).toHaveLength(1);
    expect(readBacks(calls)).toHaveLength(1);
    expect(stderr.join("\n")).toContain(`An equal create from this sender is there: row ${ID}`);
    expect(process.exitCode ?? 0).toBe(0);
  });

  // The source a row must carry is the one the daemon stores for this create: the sender this client sent, as that daemon
  // canonicalizes it, and on a forwarded create stamped with the forwarding daemon's own host id.
  it("a forwarded create whose stored source names another origin host isn't this create", async () => {
    fs.writeFileSync(path.join(home, "hosts.yaml"), `hosts:\n  - id: vps-b\n    transport: http\n    url: ${REMOTE}\n`);
    const { calls, error } = await run("dev@rig-b@vps-b", [FORWARD_UNKNOWN],
      { [`${REMOTE}/api/queue/${ID}`]: { status: 200, data: { ...ROW, sourceSession: "lead@rig-a@host-c" } }, [`${LOCAL}/healthz`]: { status: 200, data: { selfHostId: "host-a" } } });
    expect(error).toBeNull();
    expect(posts(calls)).toHaveLength(1);
    expect(readBacks(calls)).toHaveLength(1);
    const all = stderr.join("\n");
    expect(all).not.toContain("committed after all");
    expect(all).toContain(`isn't this create (its source differs)`);
    expect(process.exitCode).toBe(2);
  });

  it("a forwarded create whose forwarding daemon's host id can't be read stays unknown", async () => {
    fs.writeFileSync(path.join(home, "hosts.yaml"), `hosts:\n  - id: vps-b\n    transport: http\n    url: ${REMOTE}\n`);
    const { calls } = await run("dev@rig-b@vps-b", [FORWARD_UNKNOWN], { [`${REMOTE}/api/queue/${ID}`]: { status: 200, data: REMOTE_ROW },
      [`${LOCAL}/healthz`]: { status: 503, data: {} } });
    expect(posts(calls)).toHaveLength(1);
    const all = stderr.join("\n");
    expect(all).not.toContain("committed after all");
    expect(all).toContain("This CLI couldn't read this daemon's host id, so it can't name this create's sender");
    expect(process.exitCode).toBe(2);
  });

  // The daemon forwards only to another host: a --host naming its own id is a local create, stored without a host suffix.
  it.each([
    ["the bare seat, a local create's source, reads back as created", "lead@rig-a", true],
    ["the source a forward would stamp isn't this create", "lead@rig-a@host-a", false],
  ])("with --host naming the daemon's own id, %s", async (_case, stored, created) => {
    fs.writeFileSync(path.join(home, "hosts.yaml"), `hosts:\n  - id: host-a\n    transport: http\n    url: ${LOCAL}\n`);
    const { calls } = await run("dev@rig-b", [new DaemonTimeoutError(`Request to ${LOCAL}/api/queue/create timed out after 5000ms`)],
      { [`${LOCAL}/api/queue/${ID}`]: { status: 200, data: { ...ROW, sourceSession: stored } }, [`${LOCAL}/healthz`]: { status: 200, data: { selfHostId: "host-a" } } },
      ["--host", "host-a"]);
    expect(posts(calls)).toHaveLength(1);
    expect(readBacks(calls)).toHaveLength(1);
    const all = stderr.join("\n");
    if (created) {
      expect(all).toContain(`An equal create from this sender is there: row ${ID}`);
      expect(process.exitCode ?? 0).toBe(0);
    } else {
      expect(all).not.toContain("committed after all");
      expect(all).toContain("isn't this create (its source differs)");
    }
  });

  describe("with the real client's sender", () => {
    type Request = { method: string; path: string; sender: string | null };
    async function runReal(reply: (method: string, url: URL) => Response, extra: string[] = []): Promise<{ requests: Request[]; error: unknown }> {
      const requests: Request[] = [];
      const fetchImpl: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        const method = init?.method ?? "GET";
        requests.push({ method, path: url.pathname, sender: new Headers(init?.headers).get(SENDER_IDENTITY_HEADER) });
        return reply(method, url);
      };
      const deps = {
        lifecycleDeps: {} as QueueDeps["lifecycleDeps"],
        clientFactory: (base: string) => new DaemonClient(base, { fetchImpl, ownerProbe: async () => ({ state: "unverified" }) as never }),
      } as unknown as QueueDeps;
      const program = createProgram({ queueDeps: deps });
      program.exitOverride();
      let error: unknown = null;
      try {
        await program.parseAsync(["node", "rig", "queue", "create", "--destination", "dev@rig-b", "--body", "b", "--summary", "s", "--id", ID, "--json", ...extra]);
      } catch (err) { error = err; }
      return { requests, error };
    }
    // A daemon from before #3269's by-sender route: its path answers a plain-text 404, and the read by id follows.
    const lostCreate = (selfHostId: string, stored: string) => (method: string, url: URL): Response => {
      if (url.pathname === "/healthz") return Response.json({ selfHostId });
      if (url.pathname.startsWith("/api/queue/by-sender/")) return new Response("404 Not Found", { status: 404 });
      if (method === "POST") throw new TypeError("connection lost");
      return Response.json({ ...ROW, sourceSession: stored });
    };

    describe("sent straight to another host's daemon (OPENRIG_URL)", () => {
      beforeEach(() => {
        vi.stubEnv("OPENRIG_URL", REMOTE);
        vi.mocked(getDaemonUrl).mockReturnValue(REMOTE);
      });
      afterEach(() => { vi.mocked(getDaemonUrl).mockReturnValue(LOCAL); });

      it("an older daemon that stored the sender with this host's id shows the matching row, and the outcome stays unknown", async () => {
        const { requests, error } = await runReal(lostCreate("host-b", "lead@rig-a@host-a"));
        expect(requests.filter((r) => r.method === "POST")).toEqual([expect.objectContaining({ sender: "lead@rig-a@host-a" })]);
        // #3269: a daemon without the by-sender route never confirms a lost create (a mixed-version limit).
        expect(error).not.toBeNull();
        expect(stderr.join("\n")).toContain(`Row ${ID} there matches this create's destination, source and body`);
      });

      // #4345: with no host id to compare the seat's host with, the endpoint can't be shown to be local: check first.
      it.each([
        ["reports no id", () => Response.json({})],
        ["has unreadable health", () => Response.json({}, { status: 503 })],
      ])("a create naming its host, sent to a daemon that %s, gives check-first advice", async (_label, health) => {
        const { requests, error } = await runReal((method, url) => {
          if (url.pathname === "/healthz") return health();
          if (method === "POST") throw new TypeError("connection lost");
          return Response.json({ error: "qitem_not_found", rowUnderId: "sender-unrecorded" }, { status: 404 });
        });
        expect(error).toMatchObject({
          name: "DaemonConnectionError", writeOutcome: "unknown",
          message: expect.stringContaining(`check that host first, then retry with the same --id '${ID}' only if it isn't there`),
        });
        expect(requests.filter((req) => req.method === "POST")).toEqual([expect.objectContaining({ sender: "lead@rig-a@host-a" })]);
        const all = stderr.join("\n");
        expect(all).toContain("a retry may deliver it again: check that host first");
        expect(all).not.toContain("Retry with the same --id");
      });

      // #4345: no seat, and the endpoint isn't shown to be this home's own daemon: its retry isn't matched there.
      it.each([
        ["reports no id", () => Response.json({})],
        ["reports another host id", () => Response.json({ selfHostId: "host-b" })],
      ])("a create with no seat, sent to a daemon that %s, gives check-first advice", async (_case, health) => {
        vi.stubEnv("OPENRIG_SESSION_NAME", undefined);
        const { requests, error } = await runReal((method, url) => {
          if (url.pathname === "/healthz") return health();
          if (method === "POST") throw new TypeError("connection lost");
          return Response.json({ error: "qitem_not_found", rowUnderId: "sender-unrecorded" }, { status: 404 });
        }, ["--source", "operator@external"]);
        expect(error).not.toBeNull();
        expect(requests.filter((req) => req.method === "POST")).toEqual([expect.objectContaining({ sender: null })]);
        const all = stderr.join("\n");
        expect(all).toContain("This create named no sender seat");
        expect(all).toContain("a retry may deliver it again: check that host first");
        expect(all).not.toContain("Retry with the same --id");
      });

      it("a daemon with the by-sender route never gives its own row under this id to a create sent straight to it", async () => {
        // host-b holds its own local row under the id with this destination and body; the create from host-a was lost.
        const senders: Array<string | null> = [];
        const reply = (method: string, url: URL): Response => {
          if (url.pathname === "/healthz") return Response.json({ selfHostId: "host-b" });
          if (method === "POST") throw new TypeError("connection lost");
          if (url.pathname.startsWith("/api/queue/by-sender/")) {
            senders.push(url.searchParams.get("sender"));
            return Response.json({ error: "qitem_not_found", rowUnderId: "sender-unrecorded" }, { status: 404 });
          }
          return Response.json({ ...ROW, sourceSession: "lead@rig-a@host-a" });
        };
        const { requests, error } = await runReal(reply);
        expect(error).not.toBeNull();
        // Read back as host-a's item, never as the target's own.
        expect(senders).toEqual(["host-a"]);
        expect(requests.filter((r) => r.method === "GET" && r.path === `/api/queue/${ID}`)).toEqual([]);
        expect(stderr.join("\n")).not.toContain("committed after all");
      });

      it("a create sent straight to another host never takes that host's earlier item from this host as its own", async () => {
        // host-b already holds an item host-a's daemon forwarded under this id, with the same fields; this direct create
        // has no relayed sender there, so nothing names it.
        const reply = (method: string, url: URL): Response => {
          if (url.pathname === "/healthz") return Response.json({ selfHostId: "host-b" });
          if (method === "POST") throw new TypeError("connection lost");
          if (url.pathname.startsWith("/api/queue/by-sender/")) return Response.json({ ...ROW, sourceSession: "lead@rig-a@host-a", senderQitemId: ID });
          return Response.json({ ...ROW, sourceSession: "lead@rig-a@host-a" });
        };
        const { requests, error } = await runReal(reply);
        expect(error).not.toBeNull();
        expect(requests.filter((r) => r.method === "GET" && r.path === `/api/queue/${ID}`)).toEqual([]);
        const all = stderr.join("\n");
        expect(all).toContain("This create was sent straight to another host's daemon, which recorded no sender for it.");
        // A retry there isn't matched to this create: check first.
        expect(all).toContain("a retry may deliver it again: check that host first");
        expect(all).not.toContain("committed after all");
      });

      it("isn't this create when the stored source names another origin host", async () => {
        const { requests, error } = await runReal(lostCreate("host-b", "lead@rig-a@host-c"));
        expect(requests.filter((r) => r.method === "POST")).toHaveLength(1);
        expect(error).not.toBeNull();
        expect(stderr.join("\n")).toContain(`isn't this create (its source differs)`);
      });

      it("keeps the original create error when an older daemon's by-ID response is unreadable", async () => {
        const { requests, error } = await runReal((method, url) => {
          if (url.pathname === "/healthz") return Response.json({ selfHostId: "host-b" });
          if (method === "POST") throw new TypeError("create response lost");
          if (url.pathname.startsWith("/api/queue/by-sender/")) return new Response("404 Not Found", { status: 404 });
          return new Response("{", { status: 200 });
        });
        expect(requests.filter((request) => request.method === "POST")).toHaveLength(1);
        expect(requests.filter((request) => request.path === `/api/queue/${ID}`)).toHaveLength(1);
        expect(error).toMatchObject({
          name: "DaemonConnectionError", writeOutcome: "unknown",
          message: expect.stringContaining(`check that host first, then retry with the same --id '${ID}' only if it isn't there`),
        });
        expect(stderr.join("\n")).toContain(`Reading row ${ID} back didn't answer`);
      });
    });

    it("a local create with no seat, to this home's own daemon, keeps the plain retry advice", async () => {
      vi.stubEnv("OPENRIG_SESSION_NAME", undefined);
      const { error } = await runReal((method, url) => {
        if (url.pathname === "/healthz") return Response.json({ selfHostId: "host-a" });
        if (method === "POST") throw new TypeError("connection lost");
        return Response.json({ error: "qitem_not_found", rowUnderId: "none" }, { status: 404 });
      }, ["--source", "operator@external"]);
      expect(error).not.toBeNull();
      const all = stderr.join("\n");
      expect(all).toContain(`Retry with the same --id '${ID}'.`);
      expect(all).not.toContain("check that host first");
    });

    it.each([
      ["names its own host", "lead@rig-a@host-a"],
      ["has stray spaces", " lead@rig-a "],
    ])("a local create from a seat whose session name %s matches the bare seat an older daemon stores; the outcome stays unknown", async (_case, session) => {
      vi.stubEnv("OPENRIG_SESSION_NAME", session);
      const { requests, error } = await runReal(lostCreate("host-a", "lead@rig-a"));
      expect(requests.filter((r) => r.method === "POST")).toHaveLength(1);
      expect(error).not.toBeNull();
      expect(stderr.join("\n")).toContain(`Row ${ID} there matches this create's destination, source and body`);
    });
  });
});
