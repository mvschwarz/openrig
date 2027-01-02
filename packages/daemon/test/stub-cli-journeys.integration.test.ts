import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, realpathSync, cpSync, unlinkSync } from "node:fs";
import Database from "better-sqlite3";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { prepareHermeticEnv, type HermeticScaffold } from "./helpers/hermetic-env.js";
import { runRig, spawnScenarioDaemon, type ScenarioDaemon } from "./helpers/scenario-daemon.js";

// Real CLI/daemon/SQLite/tmux with two scripted agents. These journeys exercise
// ordinary user commands; they do not model a provider prompt or agent acknowledgement.
// Reuse one private fixture to keep the PR cost bounded. Each assertion uses its
// own marker/selector. The stream and cwd cases restart this fixture's daemon.
const here = dirname(fileURLToPath(import.meta.url));
const rigBin = resolve(here, "../../cli/dist/bin-wrapper.js");
const library = resolve(here, "../../test-system/scenarios");

describe("stub CLI journeys", () => {
  let scaffold: HermeticScaffold | undefined;
  let daemon: ScenarioDaemon | undefined;
  const launchedRigs: string[] = [];
  const sender = "work-worker@rig-alpha";
  const recipient = "work-worker@rig-beta";

  // A send the seat's own typing setting holds isn't delivered, so it exits 1 ("Retained, not delivered"). Only a call that
  // expects that may exit 1, and its receipt must then say retained; every other call exits 0.
  async function cli(args: string[], { retained = false } = {}) {
    const result = await runRig(args, { ...daemon!.readEnv, OPENRIG_SESSION_NAME: sender }, rigBin);
    expect(result.code, JSON.stringify({ args, ...result })).toBe(retained ? 1 : 0);
    const out = JSON.parse(result.stdout);
    if (retained) expect(out).toMatchObject({ outcome: "retained", sent: false });
    return out;
  }

  beforeAll(async () => {
    scaffold = prepareHermeticEnv({ baseEnv: { PATH: process.env.PATH, TERM: "xterm-256color" } });
    daemon = await spawnScenarioDaemon(scaffold, { rigBin });
    for (const name of ["alpha", "beta"]) {
      const cwd = join(scaffold.root, name);
      mkdirSync(cwd);
      const result = await runRig(["up", join(library, `rig-${name}-stub.yaml`), "--cwd", cwd, "--json", "--yes"], daemon.readEnv, rigBin, 120_000);
      expect(result.code, JSON.stringify({ name, ...result })).toBe(0);
      launchedRigs.push(`rig-${name}`);
    }
  }, 120_000);

  afterAll(async () => {
    if (!daemon) { scaffold?.cleanup(); return; }
    try {
      // Stop the launched seats while their daemon can still coordinate teardown.
      // Removing the scratch tree with live rigs can race their final writes.
      for (const rig of launchedRigs) await cli(["down", rig, "--json", "--force", "--yes"]);
    } finally {
      await daemon.stop();
    }
  }, 60_000);

  it.each(["normal", "narrow soft-wrap"])("verified send renders in the addressed pane and not its sibling: %s", async (mode) => {
    if (mode === "narrow soft-wrap") {
      execFileSync("tmux", ["-S", scaffold!.tmuxSocketPath, "resize-window", "-t", `=${recipient}:`, "-x", "42", "-y", "40"], { env: scaffold!.env });
    }
    // A long token forces real mid-word terminal wrapping, not just modeled newlines.
    const marker = `verified-send-${randomUUID()}` + (mode === "narrow soft-wrap" ? "-" + "x".repeat(100) + " tail" : "");
    const receipt = await cli(["send", recipient, marker, "--verify", "--json"]);
    expect(receipt.verified).toBe(true);
    const target = await cli(["capture", recipient, "--json"]);
    const sibling = await cli(["capture", sender, "--json"]);
    if (mode === "narrow soft-wrap") expect(JSON.stringify(target)).not.toContain(marker);
    expect(JSON.stringify(target).replace(/\\n/g, "")).toContain(marker);
    expect(JSON.stringify(sibling).replace(/\\n/g, "")).not.toContain(marker);
    // Pane rendering is the contract here. The stub discards stdin without acknowledging it.
  }, 60_000);

  it("keeps the current-rig view exact while explicit scopes reach the other live rig", async () => {
    const all = await cli(["ps", "--nodes", "--all-rigs", "--json"]);
    expect(all.map((n: { canonicalSessionName: string }) => n.canonicalSessionName).sort()).toEqual([sender, recipient]);
    for (const [rig, seat] of [["rig-alpha", sender], ["rig-beta", recipient]]) {
      const nodes = await cli(["ps", "--nodes", "--rig", rig, "--json"]);
      expect(nodes.map((n: { canonicalSessionName: string }) => n.canonicalSessionName)).toEqual([seat]);
      expect(nodes[0].sessionStatus).toBe("running");
    }
    const current = await cli(["ps", "--nodes", "--json"]);
    expect(current.entries.map((n: { canonicalSessionName: string }) => n.canonicalSessionName)).toEqual([sender]);
    expect(current.scope).toMatchObject({ rig: "rig-alpha", rigsOnHost: 2 });
    // Exact arrays, not subset matches: an extra sibling is a failure.
  }, 60_000);

  it("hold mode retains a CLI send outside its pane and exposes its original ID", async () => {
    const marker = `typing-guard-${randomUUID()}`;
    try {
      const preference = await cli(["seat", "set-typing-guard", recipient, "--mode", "hold", "--reason", "fixture manual input", "--json"]);
      expect(preference).toMatchObject({ effective: true, effectiveMode: "hold", pending: false });
      const receipt = await cli(["send", recipient, marker, "--verify", "--json"], { retained: true });
      expect(receipt).toMatchObject({ outcome: "retained", sent: false, verified: false });
      expect(receipt.outboxIds).toHaveLength(1);
      const id = receipt.outboxIds[0];
      const retained = await cli(["seat", "held-messages", recipient, "--id", id, "--json"]);
      expect(retained.entry).toMatchObject({ outboxId: id, deliveryState: "retained", destinationSession: recipient });
      expect(retained.entry.body).toContain(marker);
      expect(JSON.stringify(await cli(["capture", recipient, "--json"]))).not.toContain(marker);
      expect(await cli(["seat", "status", sender, "--json"])).toMatchObject({ typingGuard: { effective: false, effectiveMode: "off" } });
    } finally {
      await cli(["seat", "set-typing-guard", recipient, "--enabled", "false", "--reason", "fixture cleanup", "--json"]);
    }
  }, 60_000);

  it("replays one exact stream item after restart and an idempotent emit retry", async () => {
    const id = `journey-${randomUUID()}`;
    const tag = `journey-tag-${randomUUID()}`;
    const body = `durable-body-${randomUUID()}`;
    const emit = ["stream", "emit", "--source", sender, "--id", id, "--body", body, "--hint-tags", tag, "--json"];
    const item = await cli(emit);
    expect(item).toMatchObject({ streamItemId: id, sourceSession: sender, body });
    await cli(["stream", "emit", "--source", recipient, "--body", "unrelated-stream-control", "--json"]);
    const read = () => cli(["stream", "list", "--tag", tag, "--json"]);
    expect(await read()).toEqual([item]);
    await daemon!.restart();
    expect(await read()).toEqual([item]);
    expect(await cli(emit)).toEqual(item);
    expect(await read()).toEqual([item]);
    // Durable CLI replay, not an SSE/live-watch or stub-activity-hook claim.
  }, 60_000);

  it("changes one seat's future cwd, preserving its live process and durable work until a fresh launch", async () => {
    const before = (await cli(["ps", "--nodes", "--rig", "rig-beta", "--json", "--full"]))[0];
    expect(before.nodeId).toEqual(expect.any(String));
    const destination = join(realpathSync(scaffold!.root), "relocated worker");
    const oldNotes = join(before.cwd, "operator-notes.txt");
    writeFileSync(oldNotes, "Keep shared workspace notes.\n");
    // tmux can sanitize control characters in formats; use a printable separator.
    const pane = () => execFileSync("tmux", ["-S", scaffold!.tmuxSocketPath, "list-panes",
      "-t", `=${recipient}:`, "-F", "#{pane_current_path}|#{pane_pid}"], { encoding: "utf8" }).trim().split("|");
    const oldPane = pane();
    expect(oldPane[0]).toBe(realpathSync(before.cwd));
    const qitemId = `cwd-${randomUUID()}`;
    await cli(["queue", "create", "--destination", recipient, "--id", qitemId,
      "--body", "Retain this work across directory changes", "--summary", "Directory continuity fixture", "--no-nudge", "--json"]);
    const db = new Database(join(scaffold!.stateDir, "scenario.db"), { readonly: true });
    try {
      const queue = () => db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get(qitemId);
      const sessions = () => db.prepare("SELECT id, session_name, status FROM sessions WHERE node_id = ? ORDER BY id").all(before.nodeId);
      const originalQueue = queue();
      const originalSessions = sessions();
      expect(originalQueue).toBeDefined();
      expect(originalSessions).toHaveLength(1);
      const changed = await cli(["seat", "set-cwd", recipient, "--cwd", destination, "--reason", "isolate workspace", "--json"]);
      expect(changed).toMatchObject({ ok: true, changed: true, from: before.cwd, to: destination, effect: "next_launch" });
      expect(pane()).toEqual(oldPane);
      expect(sessions()).toEqual(originalSessions);
      expect(queue()).toEqual(originalQueue);
      expect(await cli(["seat", "status", recipient, "--json"])).toMatchObject({ launch_cwd: destination, current_occupant: recipient });
      expect((await cli(["ps", "--nodes", "--rig", "rig-alpha", "--json", "--full"]))[0].cwd).toBe(join(scaffold!.root, "alpha"));

      await daemon!.restart();
      expect(await cli(["seat", "status", recipient, "--json"])).toMatchObject({ launch_cwd: destination });
      expect(pane()).toEqual(oldPane);
      const launched = await cli(["seat", "launch", recipient, "--fresh", "--stop", "--reason", "use selected directory", "--json"]);
      expect(launched).toMatchObject({ ok: true, sessionName: recipient });
      expect(pane()[0]).toBe(destination);
      expect(pane()[1]).not.toBe(oldPane[1]);
      expect((await cli(["ps", "--nodes", "--rig", "rig-beta", "--json", "--full"]))[0]).toMatchObject({ nodeId: before.nodeId, cwd: destination });
      expect(sessions()).toHaveLength(originalSessions.length + 1);
      expect(sessions().map(row => (row as { id: string }).id)).toEqual(expect.arrayContaining(originalSessions.map(row => (row as { id: string }).id)));
      expect(queue()).toEqual(originalQueue);
      expect(readFileSync(oldNotes, "utf8")).toBe("Keep shared workspace notes.\n");

      const invalid = await runRig(["seat", "set-cwd", recipient, "--cwd", "relative/path", "--reason", "invalid fixture", "--json"], daemon!.readEnv, rigBin);
      expect(invalid.code).toBe(1);
      expect(JSON.parse(invalid.stdout)).toMatchObject({ ok: false, code: "invalid_cwd" });
      expect(await cli(["seat", "status", recipient, "--json"])).toMatchObject({ launch_cwd: destination });
    } finally { db.close(); }
  }, 120_000);
  it("updates one seat's startup text with stale-revision protection and uses it at the next start", async () => {
    const cwd = join(scaffold!.root, "startup-text");
    mkdirSync(cwd);
    const source = join(scaffold!.root, "startup-source");
    mkdirSync(source);
    cpSync(join(library, "agents", "startup-worker"), join(source, "agents", "startup-worker"), { recursive: true });
    cpSync(join(library, "culture.md"), join(source, "culture.md"));
    cpSync(join(library, "rig-startup-text-stub.yaml"), join(source, "rig.yaml"));
    const agentFile = join(source, "agents", "startup-worker", "agent.yaml");
    const oldFile = join(dirname(agentFile), "old.md"), newFile = join(dirname(agentFile), "new.md");
    writeFileSync(oldFile, "old file selection");
    const agentText = readFileSync(agentFile, "utf8").replace("startup:\n", "startup:\n  files:\n    - path: old.md\n      delivery_hint: send_text\n      required: true\n      applies_on: [fresh_start]\n");
    writeFileSync(agentFile, agentText);
    const up = await runRig(["up", join(source, "rig.yaml"), "--cwd", cwd, "--json", "--yes"], daemon!.readEnv, rigBin, 120_000);
    expect(up.code, JSON.stringify(up)).toBe(0);
    launchedRigs.push("rig-startup-text");
    const seat = "work-worker@rig-startup-text";
    const node = (await cli(["ps", "--nodes", "--rig", "rig-startup-text", "--json", "--full"]))[0];
    const qitemId = `startup-${randomUUID()}`;
    await cli(["queue", "create", "--destination", seat, "--id", qitemId, "--body", "Keep this work", "--summary", "Startup text fixture", "--no-nudge", "--json"]);
    const db = new Database(join(scaffold!.stateDir, "scenario.db"), { readonly: true });
    try {
    const queue = () => db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get(qitemId);
    const sessions = () => db.prepare("SELECT id, session_name, status FROM sessions WHERE node_id = ? ORDER BY id").all(node.nodeId);
    const originalQueue = queue();
    const originalSessions = sessions();
    expect(JSON.stringify(await cli(["capture", seat, "--json"]))).toContain("old startup instruction");
    const replacement = join(cwd, "replacement.txt");
    writeFileSync(replacement, "new startup instruction");
    const options = ["seat", "set-startup-text", seat, "--layer", "member", "--recipe-index", "0", "--context-index", "0", "--text-file", replacement, "--json"];
    const inspected = await cli(["seat", "set-startup-text", seat, "--inspect", "--json"]);
    const candidate = inspected.candidates.find((entry: { value: string }) => entry.value === "old startup instruction");
    expect(candidate).toMatchObject({ layer: "member", recipeIndex: 0 });
    options[options.indexOf("--context-index") + 1] = String(candidate.contextIndex);
    const preview = await cli(options);
    expect(preview).toMatchObject({ preview: true, from: "old startup instruction", to: "new startup instruction" });
    writeFileSync(replacement, "concurrent startup instruction");
    await cli([...options, "--expected-revision", preview.revision]);
    writeFileSync(replacement, "new startup instruction");
    const stale = await runRig([...options, "--expected-revision", preview.revision], { ...daemon!.readEnv, OPENRIG_SESSION_NAME: sender }, rigBin);
    expect(stale.code).not.toBe(0);
    expect(JSON.parse(stale.stdout)).toMatchObject({ code: "stale_revision" });
    const second = await cli(options);
    expect(second.from).toBe("concurrent startup instruction");
    await cli([...options, "--expected-revision", second.revision]);
    const sourceCandidate = (await cli(["seat", "set-startup-text", seat, "--inspect", "--json"])).candidates.find((entry: { value: string }) => entry.value === "shared source instruction");
    expect(sourceCandidate).toMatchObject({ layer: "context" });
    writeFileSync(replacement, "seat-specific source instruction");
    const sourceOptions = ["seat", "set-startup-text", seat, "--layer", "context", "--recipe-index", "0", "--context-index", String(sourceCandidate.contextIndex), "--text-file", replacement, "--json"];
    const sourcePreview = await cli(sourceOptions);
    await cli([...sourceOptions, "--expected-revision", sourcePreview.revision]);
    expect(queue()).toEqual(originalQueue);
    expect(sessions()).toEqual(originalSessions);
    expect(JSON.stringify(await cli(["capture", seat, "--json"]))).not.toContain("new startup instruction");
    writeFileSync(newFile, "new file selection 5771");
    writeFileSync(agentFile, agentText.replace("path: old.md", "path: new.md"));
    unlinkSync(oldFile);
    const selectionPreview = await cli(["seat", "launch", seat, "--fresh", "--stop", "--plan", "--json"]);
    expect(selectionPreview.startup.selection).toMatchObject({ added: [newFile], removed: [oldFile] });
    await cli(["seat", "launch", seat, "--fresh", "--stop", "--reason", "startup text fixture", "--json"]);
    const captured = await cli(["capture", seat, "--json"]);
    expect(JSON.stringify(captured)).toContain("new startup instruction");
    expect(JSON.stringify(captured)).toContain("seat-specific source instruction");
    expect(JSON.stringify(captured)).toContain("new file selection 5771");
    expect(queue()).toEqual(originalQueue);
    const afterStart = await cli(["seat", "set-startup-text", seat, "--inspect", "--json"]);
    const override = afterStart.candidates.find((entry: { value: string }) => entry.value === "seat-specific source instruction");
    const clearOptions = ["seat", "set-startup-text", seat, "--clear-override", "--context-index", String(override.contextIndex), "--json"];
    const clear = await cli(clearOptions);
    expect(clear).toMatchObject({ preview: true, clearOverride: true });
    expect(await cli([...clearOptions, "--expected-revision", clear.revision])).toMatchObject({ preview: false, clearOverride: true });
    expect(queue()).toEqual(originalQueue);
    } finally { db.close(); }
  }, 120_000);

  it("delivers a watchdog reminder, then nothing more once it is stopped", async () => {
    // The daemon's own scheduler and delivery, into a stub seat. A stub can't answer, so a delivery here is the job's
    // history row saying it was typed, plus its text in the addressed pane (see "What a stub can and cannot prove").
    type History = { evaluatedAt: string; outcome: string; deliveryStatus: string | null };
    type Status = { job: { state: string; lastEvaluationAt: string | null; lastFireAt: string | null }; recentHistory: History[];
      quiet?: { total: number } };
    const target = sender;
    const run = randomUUID().slice(0, 8);
    const register = async (role: string, intervalSeconds: number) => {
      const marker = `wd-${role}-${run}`;
      const spec = join(scaffold!.root, `watchdog-${marker}.yaml`);
      writeFileSync(spec, `message: "watchdog journey ${marker}"\n`);
      const job = await cli(["watchdog", "register", "--policy", "periodic-reminder", "--spec", spec, "--target-session", target,
        "--interval-seconds", String(intervalSeconds), "--registered-by", sender, "--json"]);
      expect(job).toMatchObject({ policy: "periodic-reminder", targetSession: target, state: "active" });
      return { jobId: job.jobId as string, marker };
    };
    const status = (jobId: string): Promise<Status> => cli(["watchdog", "status", jobId, "--json"]);
    const typed = (s: Status) => s.recentHistory.filter((h) => h.outcome === "sent" && h.deliveryStatus === "ok");
    // The pane's text only (a capture can also carry input-box fields), newlines removed: a long line wraps.
    const pane = async (seat: string) =>
      String((await cli(["capture", seat, "--lines", "500", "--json"])).content ?? "").replace(/\n/g, "");
    const count = (text: string, marker: string) => text.split(marker).length - 1;
    // `rig watchdog status` shows only a job's last 20 evaluations, so the complete count of typed deliveries is read
    // from the history table itself (read-only, as the startup-text case above does).
    const db = new Database(join(scaffold!.stateDir, "scenario.db"), { readonly: true });
    const recordedDeliveries = (jobId: string): number => (db.prepare(
      "SELECT COUNT(*) AS n FROM watchdog_history WHERE job_id = ? AND outcome = 'sent' AND delivery_status = 'ok'",
    ).get(jobId) as { n: number }).n;
    const delivered = async (job: { jobId: string; marker: string }) =>
      typed(await status(job.jobId)).length > 0 && count(await pane(target), job.marker) > 0;
    // One deadline for every wait in this case, well inside its 120 s timeout, so a slow run usually fails with its last
    // reading rather than the test timeout. The fast path takes a few seconds.
    const deadline = Date.now() + 90_000;
    const waitFor = async <T>(what: string, read: () => Promise<T>, done: (value: T) => boolean): Promise<T> => {
      for (;;) {
        const value = await read();
        if (done(value)) return value;
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(value)}`);
        await new Promise((r) => setTimeout(r, 250));
      }
    };
    const jobs: string[] = [];
    try {
      // A control that never comes due: the delivery check must fail on it.
      const never = await register("never", 3600);
      jobs.push(never.jobId);
      const subject = await register("subject", 2);
      jobs.push(subject.jobId);

      // One delivery: recorded as typed, its text in the addressed pane and not in the other seat's.
      // The send does not ask for render verification, so the pane can trail the history row: wait for both, with the
      // same deadline as every other wait here, instead of reading the pane once.
      await waitFor("the first delivery, recorded and in the pane", () => delivered(subject), (seen) => seen);
      // The scheduler's header names the job. Only the id is matched: capture trims a space left at a wrapped line's end.
      expect(await pane(target)).toContain(subject.jobId);
      expect(count(await pane(recipient), subject.marker)).toBe(0);

      // Stop it. The stop records no time, so take ours once the daemon has answered.
      const stopped = await cli(["watchdog", "stop", subject.jobId, "--reason", "watchdog journey", "--json"]);
      const stoppedAt = Date.now();
      expect(stopped).toMatchObject({ jobId: subject.jobId, state: "stopped", terminalReason: "watchdog journey" });
      expect((await cli(["watchdog", "list", "--json"])).map((j: { jobId: string }) => j.jobId)).not.toContain(subject.jobId);
      expect((await cli(["watchdog", "list", "--all", "--json"])).find((j: { jobId: string }) => j.jobId === subject.jobId))
        .toMatchObject({ state: "stopped" });
      // Evaluations that write no history (quiet skips) are counted in memory; none may follow the stop either.
      const quietAtStop = (await status(subject.jobId)).quiet?.total;

      // The quiet window ends on evidence, not a sleep. Had the stop not held, the subject would be due by
      // stoppedAt + 2 s. A second job at the same seat is evaluated once per scheduler pass, and passes don't overlap:
      // the pass after its first delivery past that time would include the subject, and its third delivery comes from
      // a pass that began after that one had finished and recorded everything. Its deliveries also show the scheduler
      // ran and the seat took input throughout, so nothing here passes because nothing ran.
      const keeper = await register("keeper", 1);
      jobs.push(keeper.jobId);
      const dueAgain = stoppedAt + 2_000;
      await waitFor("three deliveries of a running job after the stopped one would be due again", () => status(keeper.jobId),
        (s) => typed(s).filter((h) => Date.parse(h.evaluatedAt) >= dueAgain).length >= 3);

      // No further deliveries: no evaluation since the stop, and the pane holds one copy per recorded delivery, counted
      // from the complete history rather than status's last 20. A delivery already under way at the stop may finish;
      // it is evaluated before the stop, so it counts as before.
      const after = await status(subject.jobId);
      expect(after.job.state).toBe("stopped");
      expect(after.recentHistory.filter((h) => Date.parse(h.evaluatedAt) >= stoppedAt)).toEqual([]);
      expect(Date.parse(after.job.lastEvaluationAt ?? "")).toBeLessThan(stoppedAt);
      expect(after.quiet?.total).toBe(quietAtStop);
      const recorded = recordedDeliveries(subject.jobId);
      expect(recorded).toBeGreaterThan(0);
      expect(count(await pane(target), subject.marker)).toBe(recorded);

      // The control never fired, and the same check that passed for the subject fails for it.
      const control = await status(never.jobId);
      expect(control.recentHistory).toEqual([]);
      expect(control.job.lastFireAt).toBeNull();
      expect(count(await pane(target), never.marker)).toBe(0);
      expect(await delivered(never)).toBe(false);
    } finally {
      for (const jobId of jobs) {
        await runRig(["watchdog", "stop", jobId, "--reason", "watchdog journey cleanup", "--json"], daemon!.readEnv, rigBin, 5_000);
      }
      db.close();
    }
  }, 120_000);
});
