// A verified `rig queue update` prints the canonical row it read back, and keeps what only the write's response carries:
// the park advisory (#2739). A real `queueCommand` talks over loopback HTTP to the real queueRoutes and QueueRepository,
// so the POST and the GET that reads it back are the daemon's own.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { createDb } from "../../daemon/src/db/connection.js";
import { migrate } from "../../daemon/src/db/migrate.js";
import { ALL_MIGRATIONS } from "../../daemon/src/db/all-migrations.js";
import { EventBus } from "../../daemon/src/domain/event-bus.js";
import { QueueRepository } from "../../daemon/src/domain/queue-repository.js";
import { CodexConfigChanges } from "../../daemon/src/domain/codex-config-changes.js";
import { queueRoutes } from "../../daemon/src/routes/queue.js";
import { DaemonClient } from "../src/client.js";
import { queueCommand } from "../src/commands/queue.js";
import { STATE_FILE } from "../src/daemon-lifecycle.js";

let db: Database.Database;
let repo: QueueRepository;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let server: any;
let port = 0;
const changes = new CodexConfigChanges();

beforeAll(async () => {
  db = createDb();
  migrate(db, ALL_MIGRATIONS);
  const bus = new EventBus(db);
  repo = new QueueRepository(db, bus, { validateRig: () => true });
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("eventBus" as never, bus); c.set("queueRepo" as never, repo); c.set("codexConfigChanges" as never, changes); await next();
  });
  app.route("/api/queue", queueRoutes());
  await new Promise<void>((resolve) => {
    server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 }, (info: { port: number }) => { port = info.port; resolve(); });
  });
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  db?.close();
});

beforeEach(() => {
  // A seat, on this host's own daemon: the CLI stamps it as the sender. Ambient endpoints would win over the state file.
  vi.stubEnv("OPENRIG_SESSION_NAME", "dev-x@rig");
  vi.stubEnv("TMUX_PANE", "");
  for (const key of ["OPENRIG_URL", "RIGGED_URL", "OPENRIG_PORT"]) vi.stubEnv(key, "");
});
afterEach(() => vi.unstubAllEnvs());

async function runCli(args: string[]): Promise<{ out: string; err: string; exit: number | undefined; order: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const order: string[] = [];
  const ol = console.log, oe = console.error;
  console.log = (...a: unknown[]) => { out.push(a.join(" ")); order.push(`out ${a.join(" ")}`); };
  console.error = (...a: unknown[]) => { err.push(a.join(" ")); order.push(`err ${a.join(" ")}`); };
  process.exitCode = undefined;
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await queueCommand({
      lifecycleDeps: {
        spawn: () => ({ pid: 1, unref() {} }), fetch: async () => ({ ok: true }), kill: () => true,
        readFile: (p: string) => (p === STATE_FILE ? JSON.stringify({ pid: 1, port, host: "127.0.0.1", db: "x", startedAt: "x" }) : null),
        writeFile() {}, removeFile() {}, exists: (p: string) => p === STATE_FILE, mkdirp() {}, openForAppend: () => 3, isProcessAlive: () => true,
      },
      clientFactory: (url: string) => new DaemonClient(url),
    } as any).parseAsync(["node", "rig", ...args]);
  } finally {
    console.log = ol;
    console.error = oe;
  }
  const exit = process.exitCode;
  process.exitCode = undefined;
  return { out: out.join("\n"), err: err.join("\n"), exit, order };
}

async function claimedRow(): Promise<string> {
  const row = await repo.create({ sourceSession: "orch@rig", destinationSession: "dev-x@rig", body: "work", nudge: false });
  repo.claim({ qitemId: row.qitemId, destinationSession: "dev-x@rig" });
  return row.qitemId;
}

const park = (id: string) => ["update", id, "--state", "blocked", "--blocked-on", "external:vendor-fix", "--note", "waiting on the vendor"];

describe("a verified queue update keeps the write's park advisory", () => {
  it.each([
    ["the compact JSON receipt", "true", ["--json"]],
    ["the full JSON row", "false", ["--json"]],
    ["the full row with --full", "true", ["--full", "--json"]],
  ] as const)("in %s", async (_label, compact, flags) => {
    vi.stubEnv("OPENRIG_OUTPUT_COMPACT", compact);
    const id = await claimedRow();
    const { out, err, exit } = await runCli([...park(id), ...flags]);

    expect(exit, err).toBeFalsy();
    const printed = JSON.parse(out) as { state?: string; advisories?: Array<{ code?: string }> };
    expect(printed.advisories).toEqual([expect.objectContaining({ code: "park_without_wake" })]);
    expect(repo.getByIdOrThrow(id)).toMatchObject({ state: "blocked", blockedOn: "external:vendor-fix" });
  });

  it("in the compact text receipt", async () => {
    vi.stubEnv("OPENRIG_OUTPUT_COMPACT", "true");
    const id = await claimedRow();
    const { out, err, exit } = await runCli(park(id));

    expect(exit, err).toBeFalsy();
    expect(out).toMatch(/advisory: No wake is set for this park/);
  });

  it("and a park with a wake carries none", async () => {
    vi.stubEnv("OPENRIG_OUTPUT_COMPACT", "true");
    const id = await claimedRow();
    const { out, err, exit } = await runCli([...park(id), "--wake-after", "10m", "--json"]);

    expect(exit, err).toBeFalsy();
    expect((JSON.parse(out) as { advisories?: unknown }).advisories).toBeUndefined();
  });
});

describe("#4541: a park on a blank blocker succeeds and warns", () => {
  const verbs = {
    block: (id: string, blank: string) => ["block", id, "--on", blank, "--note", "parked"],
    update: (id: string, blank: string) => ["update", id, "--state", "blocked", "--blocked-on", blank, "--note", "parked"],
  };
  const armedTimer = (id: string) => db.prepare(`SELECT j.interval_seconds, j.state FROM queue_transition_wakes w JOIN watchdog_jobs j ON j.job_id = w.wake_ref
    WHERE w.qitem_id = ? AND w.phase = 'armed'`).get(id);

  it.each([
    ["block", ""], ["block", "   "], ["update", ""], ["update", "   "],
  ] as const)("rig queue %s with blocker %j, with and without --wake-after", async (verb, blank) => {
    for (const wake of [[], ["--wake-after", "10m"]]) {
      const id = await claimedRow();
      const { out, err, exit } = await runCli([...verbs[verb](id, blank), ...wake, "--json"]);

      expect(exit, err).toBeFalsy();
      const printed = JSON.parse(out) as { advisories?: Array<{ code?: string; message?: string }> };
      const advisory = printed.advisories?.find((entry) => entry.code === "blank_blocker");
      expect(advisory?.message).toMatch(wake.length > 0 ? /Its timed wake \(watchdog:/ : /No timed wake is set/);
      expect(repo.getByIdOrThrow(id)).toMatchObject({ state: "blocked", blockedOn: blank });
      if (wake.length > 0) expect(armedTimer(id)).toMatchObject({ interval_seconds: 600, state: "active" });
      else expect(armedTimer(id)).toBeUndefined();
    }
  });
});

describe("#4868: rig queue block on an untyped name with no local item succeeds and warns", () => {
  it.each([["JSON", ["--json"]], ["text", []]] as const)("in the %s receipt", async (_label, flags) => {
    vi.stubEnv("OPENRIG_OUTPUT_COMPACT", "true");
    const id = await claimedRow();
    const { out, err, exit } = await runCli(["block", id, "--on", "fc-4868-cli-remote", "--wake-after", "30m", "--note", "parked", ...flags]);

    expect(exit, err).toBeFalsy();
    expect(repo.getByIdOrThrow(id)).toMatchObject({ state: "blocked", blockedOn: "fc-4868-cli-remote" });
    if (flags.length > 0) {
      const printed = JSON.parse(out) as { advisories?: Array<{ code?: string; message?: string }> };
      const advisory = printed.advisories?.find((entry) => entry.code === "blocker_no_local_item");
      expect(advisory?.message).toMatch(/external:<host>\/<id> with --wake-after <duration> or --wake-watchdog <job-id>/);
    } else {
      expect(out).toMatch(/advisory: .*fc-4868-cli-remote.*external:<host>\/<id>/);
    }
  });

  it("a block on a live local custom-id row prints no such warning", async () => {
    vi.stubEnv("OPENRIG_OUTPUT_COMPACT", "true");
    await repo.create({ qitemId: "fc-4868-cli-live", sourceSession: "orch@rig", destinationSession: "dev-y@rig", body: "upstream", nudge: false });
    const id = await claimedRow();
    const { out, err, exit } = await runCli(["block", id, "--on", "fc-4868-cli-live", "--note", "parked", "--json"]);

    expect(exit, err).toBeFalsy();
    const printed = JSON.parse(out) as { advisories?: Array<{ code?: string }> };
    expect(printed.advisories?.find((entry) => entry.code === "blocker_no_local_item")).toBeUndefined();
  });
});

describe("a conversation's close of a question prints the plugin offer's cue first, on stderr", () => {
  // A front-door conversation: it handed its goal over naming itself as the return route.
  const CONVERSATION = "conversation-5d1e8a2c9b30@team";
  const CUE = "The rigs skill you're following for this person (in your skills list, or the file you read it from) makes its optional openrig plugin offer here (its step 2). If this app doesn't already have the plugin, they haven't said no to it or said not to ask about it, and you haven't offered it in this conversation, ask them once no other question to them is still open (relay any that is, and wait for the reply, first), in a message of its own, before relaying anything new; in Codex, where asking ends your turn, relay anything new first in the same reply and ask last, as its own question (a bare yes to that reply isn't a yes to the plugin: ask once more, alone, unless they said 'don't ask about the plugin', 'don't ask again' or 'ask once'). After a yes, until it's installed or they say not now, end each message to them with its install command.";
  async function question(): Promise<string> {
    await repo.create({ sourceSession: CONVERSATION, destinationSession: "dev-y@rig", summary: "Goal", body: "Add word counts",
      returnRoute: CONVERSATION, returnRouteBasis: "caller", nudge: false });
    const asked = await repo.create({ sourceSession: "dev-y@rig", destinationSession: CONVERSATION, summary: "Launch?",
      body: "Should I launch the team?", nudge: false });
    vi.stubEnv("OPENRIG_SESSION_NAME", CONVERSATION);
    expect((await runCli(["claim", asked.qitemId])).exit).toBeFalsy();
    return asked.qitemId;
  }
  const close = (id: string) => ["update", id, "--state", "done", "--closure-reason", "no-follow-on", "--resolution", "yes, launch it"];

  it("in text: on stderr, and not in the receipt a filter reads", async () => {
    for (const compact of ["true", "false"]) {
      vi.stubEnv("OPENRIG_OUTPUT_COMPACT", compact);
      const id = await question();
      const { out, err, exit } = await runCli(close(id));
      expect(exit, err).toBeFalsy();
      expect(err.split("\n")).toContain(CUE);
      expect(out).not.toContain("openrig plugin");
    }
  });

  it("prints the cue last, after the receipt, so a tail of the merged output keeps it", async () => {
    vi.stubEnv("OPENRIG_OUTPUT_COMPACT", "false");
    const id = await question();
    const { order, exit, err } = await runCli(close(id));
    expect(exit, err).toBeFalsy();
    expect(order.some((line) => line.startsWith("out "))).toBe(true);
    expect(order.at(-1)).toBe(`err ${CUE}`);
  });

  it("waits until stdout has written the receipt, not only for room in its buffer, so a pending piped write isn't passed", async () => {
    vi.stubEnv("OPENRIG_OUTPUT_COMPACT", "false");
    const id = await question();
    // stdout as a pipe whose write is still pending below the high-water mark: each write's callback waits for release.
    const held: Array<() => void> = [];
    const write = vi.spyOn(process.stdout, "write").mockImplementation(((_chunk: unknown, encoding?: unknown, callback?: unknown) => {
      const done = typeof encoding === "function" ? encoding : callback;
      if (typeof done === "function") held.push(done as () => void);
      return true;
    }) as never);
    try {
      let settled = false;
      const run = runCli(close(id)).finally(() => { settled = true; });
      await vi.waitFor(() => expect(held.length).toBeGreaterThan(0));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(settled).toBe(false);
      for (const done of held.splice(0)) done();
      const { order, exit, err } = await run;
      expect(exit, err).toBeFalsy();
      expect(order.at(-1)).toBe(`err ${CUE}`);
    } finally {
      write.mockRestore();
    }
  });

  it("still prints the cue last and finishes when stdout's write never calls back", async () => {
    vi.stubEnv("OPENRIG_OUTPUT_COMPACT", "false");
    const id = await question();
    const write = vi.spyOn(process.stdout, "write").mockImplementation((() => true) as never);
    try {
      const started = Date.now();
      const { order, exit, err } = await runCli(close(id));
      expect(exit, err).toBeFalsy();
      expect(order.at(-1)).toBe(`err ${CUE}`);
      expect(Date.now() - started).toBeLessThan(4000);
    } finally {
      write.mockRestore();
    }
  });

  it("keeps listening for stdout's error after a failed write calls back, so that error can't end the command before the cue", async () => {
    vi.stubEnv("OPENRIG_OUTPUT_COMPACT", "false");
    const id = await question();
    const baseline = process.stdout.listenerCount("error");
    const listening: number[] = [];
    const epipe = () => Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    const write = vi.spyOn(process.stdout, "write").mockImplementation(((_chunk: unknown, encoding?: unknown, callback?: unknown) => {
      const done = typeof encoding === "function" ? encoding : callback;
      // As Node does for a failed write: the callback first, then the stream's error on a later turn.
      process.nextTick(() => {
        if (typeof done === "function") (done as (error: Error) => void)(epipe());
        process.nextTick(() => {
          listening.push(process.stdout.listenerCount("error") - baseline);
          if (process.stdout.listenerCount("error") > baseline) process.stdout.emit("error", epipe());
        });
      });
      return false;
    }) as never);
    try {
      const { order, exit, err } = await runCli(close(id));
      expect(exit, err).toBeFalsy();
      expect(listening).toHaveLength(1);
      expect(listening[0]).toBeGreaterThan(0);
      expect(order.at(-1)).toBe(`err ${CUE}`);
      await new Promise((resolve) => setImmediate(resolve));
      expect(process.stdout.listenerCount("error")).toBe(baseline);
    } finally {
      write.mockRestore();
    }
  });

  it("what OpenRig changed in a Codex config prints after the receipt too, ahead of the cue, and leaves the receipt", async () => {
    vi.stubEnv("OPENRIG_OUTPUT_COMPACT", "false");
    const id = await question();
    changes.record("/home/sam/.codex/config.toml", "", "[features]\nhooks = true\n");
    const { order, out, exit, err } = await runCli(close(id));
    expect(exit, err).toBeFalsy();
    const told = order.findIndex((line) => line.startsWith("err OpenRig changed Codex config while starting its Codex seats."));
    expect(told).toBeGreaterThan(order.map((line) => line.startsWith("out ")).lastIndexOf(true));
    expect(order[told]).toContain("turned Codex hooks on (features.hooks = true).");
    expect(order.at(-1)).toBe(`err ${CUE}`);
    expect(out).not.toContain("OpenRig changed");
  });

  it("with --json: on stderr, and kept in the receipt's advisories", async () => {
    vi.stubEnv("OPENRIG_OUTPUT_COMPACT", "true");
    const id = await question();
    const { out, err, exit } = await runCli([...close(id), "--json"]);
    expect(exit, err).toBeFalsy();
    expect(err.split("\n")).toContain(CUE);
    expect((JSON.parse(out) as { advisories?: unknown }).advisories).toContainEqual(expect.objectContaining({ code: "conversation_answer_recorded", message: CUE }));
  });
});

describe("a verified note on another seat's open row keeps the write's note advisory", () => {
  const OWNER = "dev-y@rig";
  async function ownedRow(): Promise<string> {
    // dev-y is a seat in an active rig: the note's owner is another agent seat, as the advisory requires.
    db.prepare("INSERT OR IGNORE INTO rigs (id, name) VALUES ('rig-rig', 'rig')").run();
    db.prepare("INSERT OR IGNORE INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES ('node-dev-y', 'rig-rig', 'dev.y', 'claude-code', '/tmp')").run();
    return (await repo.create({ sourceSession: "orch@rig", destinationSession: OWNER, body: "work", nudge: false })).qitemId;
  }
  const answer = (id: string) => ["update", id, "--note", "Answer to your question: the fixture path is stale."];

  it("in the compact JSON receipt", async () => {
    vi.stubEnv("OPENRIG_OUTPUT_COMPACT", "true");
    const id = await ownedRow();
    const { out, err, exit } = await runCli([...answer(id), "--json"]);

    expect(exit, err).toBeFalsy();
    const printed = JSON.parse(out) as { advisories?: Array<{ code?: string; owner?: string }> };
    expect(printed.advisories).toEqual([expect.objectContaining({ code: "note_without_wake", owner: OWNER })]);
    expect(repo.listTransitions(id).at(-1)).toMatchObject({ actorSession: "dev-x@rig", transitionNote: "Answer to your question: the fixture path is stale." });
  });

  it("in the compact text receipt", async () => {
    vi.stubEnv("OPENRIG_OUTPUT_COMPACT", "true");
    const id = await ownedRow();
    const { out, err, exit } = await runCli(answer(id));

    expect(exit, err).toBeFalsy();
    expect(out).toMatch(new RegExp(`advisory: Recorded on ${id}'s history\\. This note does not wake ${OWNER}\\.`));
  });

  it("and the owner's own note carries none", async () => {
    vi.stubEnv("OPENRIG_OUTPUT_COMPACT", "true");
    vi.stubEnv("OPENRIG_SESSION_NAME", OWNER);
    const id = await ownedRow();
    const { out, err, exit } = await runCli([...answer(id), "--json"]);

    expect(exit, err).toBeFalsy();
    expect((JSON.parse(out) as { advisories?: unknown }).advisories).toBeUndefined();
  });
});
