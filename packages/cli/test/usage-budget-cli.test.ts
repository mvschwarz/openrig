import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { serve, type ServerType } from "@hono/node-server";
import { Hono } from "hono";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createDb } from "../../daemon/src/db/connection.js";
import { migrate } from "../../daemon/src/db/migrate.js";
import { ALL_MIGRATIONS } from "../../daemon/src/db/all-migrations.js";
import { telemetryRoutes } from "../../daemon/src/routes/telemetry.js";

const bin = fileURLToPath(new URL("../dist/bin-wrapper.js", import.meta.url));
const period = ["--since", "2026-12-14T08:00:00+08:00", "--until", "2026-12-14T04:00:00Z"];
let home: string;
let db: ReturnType<typeof createDb>;
let server: ServerType;
let url: string;

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "openrig-usage-budget-"));
  db = createDb(join(home, "usage.db"));
  migrate(db, ALL_MIGRATIONS);
  db.exec(`
    INSERT INTO rigs (id, name) VALUES ('team-id', 'team'), ('elsewhere', 'other'), ('empty', 'empty'),
      ('duplicate-1', 'duplicate'), ('duplicate-2', 'duplicate');
    INSERT INTO nodes (id, rig_id, logical_id) VALUES
      ('a', 'team-id', 'alpha'), ('b', 'team-id', 'beta'),
      ('c', 'elsewhere', 'charlie'), ('d', 'elsewhere', 'delta');
  `);
  const insert = db.prepare(`
    INSERT INTO usage_samples (lane, seat_session, node_id, source, captured_at,
      total_input_tokens, total_output_tokens, native_session_id)
    VALUES ('context', ?, ?, 'codex', ?, ?, ?, ?)
  `);
  function sample(seat: string, node: string | null, time: string, input: number | null, output: number, native = "native") {
    insert.run(seat, node, `2026-12-14T${time}:00.000Z`, input, output, native);
  }
  sample("alpha@team", "a", "00:00", 10, 5);
  sample("alpha@team", "a", "01:00", 30, 10);
  sample("alpha@team", "a", "01:00", 60, 15);
  sample("alpha@team", "a", "04:00", 999, 999);
  sample("beta@team", "b", "00:00", 0, 10);
  sample("beta@team", "b", "02:00", 30, 20);
  sample("charlie@other", "c", "00:00", 10, 5);
  sample("charlie@other", "c", "01:00", 8, 50); // Input reset despite increasing combined totals.
  sample("charlie@other", "c", "02:00", 20, 80);
  sample("zero@team", null, "00:00", 8, 8);
  sample("zero@team", null, "01:00", 8, 8);
  sample("same-time@team", null, "01:00", 5, 5);
  sample("same-time@team", null, "01:00", 7, 7);
  sample("history@team", null, "00:00", 5, 5);
  sample("history@team", null, "01:00", 10, 10, "new-session");
  sample("missing@team", null, "00:00", 5, 5);
  sample("missing@team", null, "01:00", null, 6);
  sample("missing@team", null, "02:00", 10, 10);
  db.exec(`
    INSERT INTO pods (id, rig_id, label, namespace) VALUES ('p', 'team-id', 'Build', 'build');
    UPDATE nodes SET role = 'developer' WHERE id IN ('a','c');
    UPDATE nodes SET pod_id = 'p' WHERE id = 'a';
    INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body)
      VALUES ('job', '2026-12-13', '2026-12-14', 'lead', 'work@team', 'done', 'test'),
        ('one', '2026-12-13', '2026-12-14', 'lead', 'busy@team', 'in-progress', 'test'),
        ('two', '2026-12-13', '2026-12-14', 'lead', 'busy@team', 'in-progress', 'test');
    INSERT INTO queue_transitions_archive (transition_id, qitem_id, ts, state, actor_session, archived_at)
      VALUES (1, 'job', '2026-12-13T23:00:00.000Z', 'in-progress', 'work@team', '2026-12-15');
    INSERT INTO queue_transitions (transition_id, qitem_id, ts, state, actor_session) VALUES
      (2, 'job', '2026-12-14T00:45:00.000Z', 'blocked', 'work@team'),
      (3, 'job', '2026-12-14T01:00:00.000Z', 'in-progress', 'work@team'),
      (4, 'job', '2026-12-14T01:45:00.000Z', 'done', 'work@team'),
      (5, 'one', '2026-12-14T00:00:00.000Z', 'in-progress', 'busy@team'),
      (6, 'two', '2026-12-14T00:00:00.000Z', 'in-progress', 'busy@team');
  `);
  for (const seat of ["work@team", "busy@team"]) {
    sample(seat, null, "00:00", 0, 0);
    sample(seat, null, "00:30", 20, 0);
    sample(seat, null, "01:00", 100, 0);
    sample(seat, null, "01:30", 130, 0);
    sample(seat, null, "02:00", 200, 0);
  }
  db.pragma("query_only = ON");

  const app = new Hono();
  app.get("/healthz", (c) => c.json({ status: "ok" }));
  app.route("/api/telemetry", telemetryRoutes({ db: () => db }));
  url = await new Promise<string>((resolve) => {
    server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 },
      ({ port }) => resolve(`http://127.0.0.1:${port}`));
  });
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve, reject) =>
    server.close((error) => error ? reject(error) : resolve()));
  db?.close();
  if (home) await rm(home, { recursive: true, force: true });
});

function run(args: string[]) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    execFile(process.execPath, [bin, "usage", "budget", ...args], {
      timeout: 5000,
      env: { ...process.env, OPENRIG_HOME: home, OPENRIG_URL: url, RIGGED_URL: url, TMUX: "" },
    }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") reject(error);
      else resolve({ code: typeof error?.code === "number" ? error.code : 0, stdout, stderr });
    });
  });
}

it("sums current members and uses capture and insertion order with [since, until)", async () => {
  const result = await run(["--rig", "team", ...period, "--tokens", "180", "--json"]);
  expect(result.code, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    scope: { id: "team-id", attribution: "current_membership" },
    since: "2026-12-14T00:00:00.000Z",
    status: "remaining", observedTokens: 100, remainingTokens: 80, tokensPerHour: 80,
    asOf: "2026-12-14T02:00:00.000Z", projectedExhaustionAt: "2026-12-14T03:00:00.000Z",
    projectedWithinPeriod: true,
    members: [
      { seat: "alpha", nodeId: "a", samples: 3, spanMs: 3_600_000, observedTokens: 60 },
      { seat: "beta", nodeId: "b", samples: 2, spanMs: 7_200_000, observedTokens: 40 },
    ],
  });
});

it.each([["--role", "developer"], ["--pod", "build"]])("scopes %s to the rig", async (flag, value) => {
  const result = await run(["--rig", "team", flag, value, ...period, "--tokens", "80", "--json"]);
  expect(result.code, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ observedTokens: 60, members: [{ nodeId: "a" }] });
});

it.each([["--queue", "work@team"], ["--qitem", "job"]])("excludes paused and finished work for %s", async (flag, target) => {
  const result = await run([flag, target, ...period, "--tokens", "80", "--json"]);
  expect(result.code, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    observedTokens: 50, remainingTokens: 30, tokensPerHour: 50, projectedExhaustionAt: null,
    members: [{ samples: 4, spanMs: 3600000 }],
  });
});

it("counts overlapping work once and leaves the individual task unknown", async () => {
  const queue = await run(["--queue", "busy@team", ...period, "--tokens", "210"]);
  expect(queue.stdout).toContain("Sampled growth: 200  Remaining: 10");
  const task = await run(["--qitem", "one", ...period, "--tokens", "210", "--json"]);
  expect(JSON.parse(task.stdout)).toMatchObject({ observedTokens: null, reasons: expect.arrayContaining(["concurrent_items"]) });
});

it("prints the period, sampled growth and reached allowance in text", async () => {
  const result = await run(["--seat", "alpha@team", ...period, "--tokens", "50"]);
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toContain("Sampled growth: 60  Remaining: 0");
  expect(result.stdout).toContain("Allowance reached");
  expect(result.stdout).toContain("3 samples");
});

it("reports exhaustion at the exclusive end as outside the allowance period", async () => {
  const result = await run(["--rig", "team-id", ...period, "--tokens", "260", "--json"]);
  expect(result.code, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    projectedExhaustionAt: "2026-12-14T04:00:00.000Z", projectedWithinPeriod: false,
  });
});

it.each([
  ["--rig", "other", ["counter_reset", "insufficient_sample_span"]],
  ["--rig", "empty", ["no_current_members"]],
  ["--seat", "same-time@team", ["insufficient_sample_span"]],
  ["--seat", "history@team", ["counter_history_changed"]],
  ["--seat", "missing@team", ["missing_or_invalid_counters"]],
] as const)("reports unknown for %s %s", async (flag, target, reasons) => {
  const result = await run([flag, target, ...period, "--tokens", "100", "--json"]);
  expect(result.code, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    status: "unknown", observedTokens: null, remainingTokens: null, tokensPerHour: null,
    projectedExhaustionAt: null, reasons,
  });
});

it("distinguishes a measured zero rate from missing evidence", async () => {
  const result = await run(["--seat", "zero@team", ...period, "--tokens", "100", "--json"]);
  expect(result.code, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ observedTokens: 0, tokensPerHour: 0, projectedExhaustionAt: null });
});

it.each([
  [["--seat", "alpha@team", "--rig", "team", ...period, "--tokens", "10"], "exactly one"],
  [["--rig", "duplicate", ...period, "--tokens", "10"], "ambiguous"],
  [["--queue", "team", "--role", "developer", ...period, "--tokens", "10"], "--rig only"],
  [["--qitem", "absent", ...period, "--tokens", "10"], "not found"],
  [["--rig", "team", "--since", "2026-02-30T00:00:00Z", "--until", period[3]!, "--tokens", "10"], "ISO timestamps"],
  [["--rig", "team", ...period, "--tokens", "9007199254740992"], "positive safe integer"],
])("rejects invalid command arguments", async (args, message) => {
  const result = await run([...args, "--json"]);
  expect(result.code).toBe(1);
  expect(JSON.parse(result.stdout).error).toContain(message);
});
