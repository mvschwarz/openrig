import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { KERNEL_OPERATOR_SESSION } from "../src/domain/default-receiver.js";
import { routingDependencies, type RoutingFinding } from "../src/domain/routing-dependencies.js";
import { resolveEscalationOwnerOfNode } from "../src/domain/escalation-owner.js";
import { routingDependenciesRoutes } from "../src/routes/routing-dependencies.js";

const NOW = Date.parse("2026-12-18T08:00:00.000Z");
const minutesAgo = (m: number) => new Date(NOW - m * 60_000).toISOString();
const closes: Array<() => void> = [];
afterEach(() => { vi.restoreAllMocks(); for (const close of closes.splice(0)) close(); });

/** A daemon store with rigs, agent seats (each with one session, or none), edges and queue rows. */
function store() {
  const db = createDb();
  migrate(db, ALL_MIGRATIONS);
  closes.push(() => db.close());
  const rigNames = new Map<string, string>();
  let nodes = 0;
  let edges = 0;
  let sessions = 0;
  return {
    db,
    rig(id: string, name: string) {
      rigNames.set(id, name);
      db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run(id, name);
    },
    /** A seat `pod.member` in a rig; its address is `pod-member@<rig name>`. status null: no session recorded. */
    seat(rigId: string, logicalId: string, status: string | null, intentional = false): string {
      const id = `node-${++nodes}`;
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES (?, ?, ?, 'claude-code')").run(id, rigId, logicalId);
      if (status) {
        // Session ids sort in insertion order: the escalation resolver picks a seat's newest session by id.
        db.prepare("INSERT INTO sessions (id, node_id, session_name, status, intentionally_stopped) VALUES (?, ?, ?, ?, ?)")
          .run(`session-${String(++sessions).padStart(4, "0")}`, id, `${logicalId.replaceAll(".", "-")}@${rigNames.get(rigId)}`, status, intentional ? 1 : 0);
      }
      return id;
    },
    /** An edge between two seats of one rig (the store refuses one across rigs). */
    edge(rigId: string, source: string, target: string, kind: "delegates_to" | "escalates_to") {
      db.prepare("INSERT INTO edges (id, rig_id, source_id, target_id, kind) VALUES (?, ?, ?, ?, ?)").run(`edge-${++edges}`, rigId, source, target, kind);
    },
    /** An escalates_to edge to a seat by its address, as one to another rig is declared. */
    edgeTo(rigId: string, source: string, ref: string) {
      db.prepare("INSERT INTO edges (id, rig_id, source_id, target_ref, kind) VALUES (?, ?, ?, ?, 'escalates_to')").run(`edge-${++edges}`, rigId, source, ref);
    },
    /** Record how the seat is attached (`external_cli` is the one OpenRig doesn't stop). */
    binding(nodeId: string, attachmentType: string) {
      db.prepare("INSERT INTO bindings (id, node_id, attachment_type) VALUES (?, ?, ?)").run(`binding-${nodeId}`, nodeId, attachmentType);
    },
    row(id: string, destination: string, state: string, returnRoute: string | null, updated = minutesAgo(5)) {
      db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body, return_route)
        VALUES (?, ?, ?, 'someone@elsewhere', ?, ?, 'work', ?)`).run(id, updated, updated, destination, state, returnRoute);
    },
  };
}

const unset = () => null;
const codes = (findings: RoutingFinding[]) => findings.map((f) => `${f.kind}:${f.code}:${f.seat}`);

/** The kernel rig with its operator seat, which is the receiving agent when agents.operator_session is unset. */
function withKernel(s: ReturnType<typeof store>, status: string, intentional = false) {
  s.rig("rig-kernel", "kernel");
  return s.seat("rig-kernel", "operator.agent", status, intentional);
}

describe("routing dependencies (#5017): report-only", () => {
  it("does not report a retained external-CLI seat as stopped by an ordinary rig down; with --delete it is removed, not stopped", () => {
    const s = store();
    s.rig("rig-team", "team");
    const external = s.seat("rig-team", "dev.external", "exited");
    s.binding(external, "external_cli");
    s.seat("rig-team", "orch.lead", "running");
    // The managed receiver is a seat this rig down stops; the external seat is left running and not part of the scope.
    const ordinary = routingDependencies(s.db, { rigId: "rig-team", configuredReceiver: () => "orch-lead@team", now: NOW });
    expect(ordinary.findings.find((f) => f.code === "receiver")).toMatchObject({ seat: "orch-lead@team" });
    expect(ordinary.findings.some((f) => f.seat === "dev-external@team")).toBe(false);
    // Even configured as the receiver, an external seat is left running by an ordinary down.
    const externalReceiver = routingDependencies(s.db, { rigId: "rig-team", configuredReceiver: () => "dev-external@team", now: NOW });
    expect(externalReceiver.findings.some((f) => f.seat === "dev-external@team")).toBe(false);
    // Host scope still includes any non-live seat on this host, external or not.
    const host = routingDependencies(s.db, { configuredReceiver: () => "orch-lead@team", now: NOW });
    expect(host.findings.some((f) => f.seat === "dev-external@team" && f.kind === "state")).toBe(true);
    // With --delete the seat record is removed, its process is still left running, and its dependents are still reported.
    const deleted = routingDependencies(s.db, { rigId: "rig-team", delete: true, configuredReceiver: () => "dev-external@team", now: NOW });
    const receiver = deleted.findings.find((f) => f.code === "receiver")!;
    expect(receiver.seat).toBe("dev-external@team");
    expect(receiver.message).toContain("removes while leaving its external CLI process running");
    expect(receiver.message).toContain("while its seat is removed");
    expect(receiver.message).not.toMatch(/stopped|killed/);
  });

  it("says rig down releases a claimed seat, leaving its session running, rather than that it stops it", () => {
    const s = store();
    s.rig("rig-team", "team");
    const claimed = s.seat("rig-team", "orch.lead", "running");
    s.db.prepare("UPDATE sessions SET origin = 'claimed' WHERE node_id = ?").run(claimed);
    const launched = s.seat("rig-team", "dev.worker", "running");
    s.row("qitem-for-launched", "dev-worker@team", "pending", null);
    const report = routingDependencies(s.db, { rigId: "rig-team", configuredReceiver: () => "orch-lead@team", now: NOW });
    const receiver = report.findings.find((f) => f.code === "receiver")!;
    expect(receiver.seat).toBe("orch-lead@team");
    expect(receiver.message).toContain("which this rig down releases from its seat as `rig unclaim` does, leaving its session running");
    expect(receiver.message).toContain("wait for it while it's released");
    expect(receiver.message).not.toMatch(/which this rig down stops|stopped|killed/);
    // A seat OpenRig launched is still one this rig down stops.
    expect(report.findings.find((f) => f.code === "addressed-rows")!.message).toBe("1 open row is addressed to dev-worker@team, which this rig down stops.");
    expect(launched).not.toBe(claimed);
  });

  it("names the receiving agent as something that depends on a seat rig down stops", () => {
    const s = store();
    withKernel(s, "running");
    const report = routingDependencies(s.db, { rigId: "rig-kernel", configuredReceiver: unset, now: NOW });
    const receiver = report.findings.find((f) => f.code === "receiver");
    expect(receiver).toMatchObject({ kind: "dependency", seat: KERNEL_OPERATOR_SESSION });
    expect(receiver?.message).toContain("which this rig down stops");
    expect(receiver?.message).toContain("agents.operator_session is unset");
    expect(receiver?.action).toContain("rig config set agents.operator_session <seat>");
    expect(receiver?.action).toContain("your choice");
    expect(report.unavailable).toEqual([]);
  });

  it("a setting that couldn't be used is named as such, not as unset", () => {
    const s = store();
    withKernel(s, "exited", true);
    const report = routingDependencies(s.db, { configuredReceiver: () => ({ session: null, problem: "not an agent's session" }), now: NOW });
    const receiver = report.findings.find((f) => f.code === "receiver")!;
    expect(receiver.message).toContain("since agents.operator_session couldn't be used: not an agent's session");
    expect(receiver.message).not.toContain("is unset");
  });

  it("reports on 61 seats and 6,000 rows within a bound, and prints how long it took (daemon-side cost)", () => {
    const s = store();
    withKernel(s, "exited", true);
    for (let r = 0; r < 6; r++) {
      s.rig(`rig-${r}`, `team${r}`);
      const lead = s.seat(`rig-${r}`, "orch.lead", r % 2 ? "running" : "exited", r % 3 === 0);
      for (let m = 0; m < 9; m++) s.edge(`rig-${r}`, lead, s.seat(`rig-${r}`, `dev.m${m}`, m % 4 ? "running" : "exited"), "delegates_to");
    }
    const insert = s.db.transaction(() => {
      for (let i = 0; i < 6_000; i++) {
        const state = ["pending", "in-progress", "blocked", "handed-off", "done"][i % 5]!;
        s.row(`qitem-load-${i}`, `dev-m${i % 9}@team${i % 6}`, state, i % 2 ? KERNEL_OPERATOR_SESSION : `orch-lead@team${i % 6}`, minutesAgo(i % 90));
      }
    });
    insert();
    for (const rigId of [undefined, "rig-0", "rig-kernel"]) {
      const started = performance.now();
      const report = routingDependencies(s.db, { ...(rigId ? { rigId } : {}), configuredReceiver: unset, now: NOW });
      const ms = performance.now() - started;
      console.log(`routing report (${rigId ?? "host"}): ${ms.toFixed(1)} ms, ${report.findings.length} lines`);
      expect(report.unavailable).toEqual([]);
      expect(ms).toBeLessThan(2_000);
    }
  });

  it("does not attribute duplicate addresses or session names to one candidate, even when only one candidate is in scope", () => {
    // Two rigs with the same name give two seats the same derived address; only rig-a is in scope for a rig down.
    const sameRig = store();
    sameRig.rig("rig-a", "team");
    sameRig.rig("rig-b", "team");
    const a = sameRig.seat("rig-a", "dev.worker", "exited", true);
    const b = sameRig.seat("rig-b", "dev.worker", "running");
    sameRig.row("qitem-duplicate-address", "dev-worker@team", "pending", null);
    const addressReport = routingDependencies(sameRig.db, { rigId: "rig-a", configuredReceiver: unset, now: NOW });
    expect(addressReport.findings.filter((f) => f.kind === "dependency")).toEqual([]);
    const sameNames = sameRig.db.prepare("SELECT session_name FROM sessions WHERE node_id IN (?, ?) ORDER BY node_id").all(a, b) as Array<{ session_name: string }>;
    expect(sameNames.map((row) => row.session_name)).toEqual(["dev-worker@team", "dev-worker@team"]);
    expect(addressReport.unavailable.some((u) => u.includes('ambiguous seat reference "dev-worker@team"') && u.includes(a) && u.includes(b))).toBe(true);

    // Two seats in different rigs with the same session name: only rig-a is in scope, but the name still names both.
    const sameSession = store();
    sameSession.rig("rig-a", "team-a");
    sameSession.rig("rig-b", "team-b");
    const c = sameSession.seat("rig-a", "dev.worker", "exited", true);
    const d = sameSession.seat("rig-b", "dev.worker", "running");
    sameSession.db.prepare("UPDATE sessions SET session_name = ? WHERE node_id IN (?, ?)").run("shared-session@team-a", c, d);
    sameSession.row("qitem-duplicate-session", "shared-session@team-a", "pending", null);
    const sessionReport = routingDependencies(sameSession.db, { rigId: "rig-a", configuredReceiver: unset, now: NOW });
    expect(sessionReport.findings.filter((f) => f.kind === "dependency")).toEqual([]);
    expect(sessionReport.unavailable.some((u) => u.includes('ambiguous seat reference "shared-session@team-a"') && u.includes(c) && u.includes(d))).toBe(true);
  });

  it("does not count an open row with an ambiguous destination against its return route", () => {
    // Two rigs named team give both dev.worker seats the derived address dev-worker@team, but distinct exact session names.
    const s = store();
    s.rig("rig-a", "team");
    s.rig("rig-b", "team");
    const a = s.seat("rig-a", "dev.worker", "exited", true);
    const b = s.seat("rig-b", "dev.worker", "running");
    s.db.prepare("UPDATE sessions SET session_name = ? WHERE node_id = ?").run("worker-a@team", a);
    s.db.prepare("UPDATE sessions SET session_name = ? WHERE node_id = ?").run("worker-b@team", b);
    s.row("qitem-mixed", "dev-worker@team", "pending", "worker-a@team");
    const report = routingDependencies(s.db, { rigId: "rig-a", configuredReceiver: unset, now: NOW });
    expect(report.findings.some((f) => f.code === "return-routes" && f.seat === "dev-worker@team")).toBe(false);
    expect(report.findings.filter((f) => f.kind === "dependency")).toEqual([]);
    expect(report.unavailable.some((u) => u.includes('ambiguous seat reference "dev-worker@team"') && u.includes(a) && u.includes(b))).toBe(true);

    // Control: a unique destination other than A still leaves A's unique return route counted.
    s.seat("rig-a", "other.seat", "running");
    s.row("qitem-control", "other-seat@team", "pending", "worker-a@team");
    const control = routingDependencies(s.db, { rigId: "rig-a", configuredReceiver: unset, now: NOW });
    expect(control.findings.filter((f) => f.code === "return-routes")).toEqual([
      expect.objectContaining({ kind: "dependency", seat: "dev-worker@team", rows: ["qitem-control"], count: 1 }),
    ]);
  });

  it("keeps a known return route when no candidate of an ambiguous destination is the route's seat", () => {
    // Two rigs named other give both dev.worker seats the address dev-worker@other; neither is in this rig down's scope.
    const s = store();
    s.rig("rig-team", "team");
    s.rig("rig-b", "other");
    s.rig("rig-c", "other");
    s.seat("rig-team", "orch.lead", "running");
    s.seat("rig-b", "dev.worker", "running");
    s.seat("rig-c", "dev.worker", "running");
    s.row("qitem-known-route", "dev-worker@other", "pending", "orch-lead@team");
    const report = routingDependencies(s.db, { rigId: "rig-team", configuredReceiver: unset, now: NOW });
    expect(report.findings.filter((f) => f.code === "return-routes")).toEqual([
      expect.objectContaining({ kind: "dependency", seat: "orch-lead@team", rows: ["qitem-known-route"], count: 1 }),
    ]);
    // Neither candidate is in scope, so the ambiguity can't change this report: it isn't noted.
    expect(report.unavailable).toEqual([]);
    expect(report.findings.some((f) => f.code === "addressed-rows")).toBe(false);
  });

  it("notes an ambiguous reference only when one of its candidates is in the report's scope", () => {
    const s = store();
    s.rig("rig-team", "team");
    s.rig("rig-b", "other");
    s.rig("rig-c", "other");
    s.seat("rig-team", "orch.lead", "running");
    const b = s.seat("rig-b", "dev.worker", "running");
    const c = s.seat("rig-c", "dev.worker", "running");
    s.row("qitem-unrelated", "dev-worker@other", "pending", null);
    // A rig down of an unrelated rig, and the host with both candidates running: nothing in scope is affected.
    expect(routingDependencies(s.db, { rigId: "rig-team", configuredReceiver: unset, now: NOW }).unavailable).toEqual([]);
    expect(routingDependencies(s.db, { configuredReceiver: unset, now: NOW }).unavailable).toEqual([]);
    // A rig down of one candidate's rig: the row may be addressed to a seat it stops, so the ambiguity is named.
    const own = routingDependencies(s.db, { rigId: "rig-b", configuredReceiver: unset, now: NOW });
    expect(own.unavailable).toEqual([expect.stringContaining('ambiguous seat reference "dev-worker@other"')]);
    expect(own.unavailable[0]).toContain(b);
    expect(own.unavailable[0]).toContain(c);
    expect(own.findings.some((f) => f.code === "addressed-rows")).toBe(false);
  });

  it("keeps a handed-on row's route when no candidate of its ambiguous holder is the route's seat", () => {
    const s = store();
    withKernel(s, "exited", true);
    s.rig("rig-b", "other");
    s.rig("rig-c", "other");
    s.seat("rig-b", "dev.build", "running");
    s.seat("rig-c", "dev.build", "running");
    s.row("qitem-handed", "dev-build@other", "handed-off", KERNEL_OPERATOR_SESSION, minutesAgo(10));
    const report = routingDependencies(s.db, { configuredReceiver: () => "dev-build@other", now: NOW });
    expect(report.findings.find((f) => f.code === "handed-on")).toMatchObject({ seat: KERNEL_OPERATOR_SESSION, rows: ["qitem-handed"] });
    expect(report.unavailable).toEqual([]);
  });

  it("resolves an exact session name before a derived address", () => {
    const s = store();
    s.rig("rig-team", "team");
    s.rig("rig-other", "other");
    const byAddress = s.seat("rig-team", "named", "exited", true);
    const bySession = s.seat("rig-other", "worker", "running");
    s.db.prepare("UPDATE sessions SET session_name = ? WHERE node_id = ?").run("older-name@team", byAddress);
    s.db.prepare("UPDATE sessions SET session_name = ? WHERE node_id = ?").run("named@team", bySession);
    s.row("qitem-exact-session", "named@team", "pending", null);
    const report = routingDependencies(s.db, { configuredReceiver: unset, now: NOW });
    // The exact session name resolves outside the host scope; it is not ambiguous with the seat whose derived address is named@team.
    expect(report.unavailable).toEqual([]);
    expect(report.findings.filter((f) => f.kind === "dependency")).toEqual([]);
    expect(byAddress).not.toBe(bySession);
  });

  it("reads each seat's latest session by session id, as the escalation resolver does, not by insertion order", () => {
    const s = store();
    s.rig("rig-team", "team");
    // The higher id says running; a lower-id exited row inserted later is not the latest session.
    const worker = s.seat("rig-team", "dev.worker", "running");
    s.db.prepare("INSERT INTO sessions (id, node_id, session_name, status, intentionally_stopped) VALUES (?, ?, ?, ?, ?)")
      .run("session-0000", worker, "dev-worker@team", "exited", 0);
    s.row("qitem-waiting", "dev-worker@team", "pending", null);
    const report = routingDependencies(s.db, { configuredReceiver: unset, now: NOW });
    expect(report.findings.filter((f) => f.kind === "dependency")).toEqual([]);
    expect(report.findings.some((f) => f.code === "stopped" || f.code === "stopped-on-purpose")).toBe(false);
  });

  it("the report and the escalation resolver read the same latest session for a seat", () => {
    const s = store();
    s.rig("rig-team", "team");
    s.rig("rig-other", "other");
    const lead = s.seat("rig-team", "orch.lead", "running");
    // A lower-id exited row for the same seat, inserted after its running session.
    s.db.prepare("INSERT INTO sessions (id, node_id, session_name, status, intentionally_stopped) VALUES (?, ?, ?, ?, ?)")
      .run("session-0000", lead, "orch-lead@team", "exited", 0);
    const worker = s.seat("rig-other", "dev.worker", "running");
    s.edgeTo("rig-other", worker, "orch-lead@team");
    expect(resolveEscalationOwnerOfNode(s.db, worker, "dev-worker@other")).toMatchObject({ outcome: "routed", owner: "orch-lead@team" });
    // The report agrees the lead is running: on the host it is no stopped seat, and nothing is said to wait for it.
    const report = routingDependencies(s.db, { configuredReceiver: unset, now: NOW });
    expect(report.findings.filter((f) => f.kind === "dependency")).toEqual([]);
    expect(report.findings.some((f) => (f.code === "stopped" || f.code === "stopped-on-purpose")
      && (f.seats ?? [f.seat]).includes("orch-lead@team"))).toBe(false);
  });

  it("a deliberately stopped seat something still depends on gets its state line and the dependency line", () => {
    const s = store();
    withKernel(s, "exited", true);
    const report = routingDependencies(s.db, { configuredReceiver: unset, now: NOW });
    expect(codes(report.findings)).toEqual([
      `state:stopped-on-purpose:${KERNEL_OPERATOR_SESSION}`,
      `dependency:receiver:${KERNEL_OPERATOR_SESSION}`,
      // The kernel seat has no parent and no escalates_to: the host's grouped top-level line, informational.
      `state:top-level:${KERNEL_OPERATOR_SESSION}`,
    ]);
    // A chosen receiver elsewhere: the kernel seat no longer receives, so nothing depends on it.
    s.rig("rig-team", "team");
    s.seat("rig-team", "orch.lead", "running");
    const chosen = routingDependencies(s.db, { configuredReceiver: () => "orch-lead@team", now: NOW });
    expect(chosen.findings.some((f) => f.code === "receiver")).toBe(false);
  });

  it("counts open rows routed to a stopped seat, with no command, and offers fallback for rows addressed to it", () => {
    const s = store();
    withKernel(s, "exited", true);
    s.rig("rig-team", "team");
    s.seat("rig-team", "orch.lead", "running");
    for (let i = 0; i < 7; i++) s.row(`qitem-routed-${i}`, "orch-lead@team", i % 2 ? "blocked" : "pending", KERNEL_OPERATOR_SESSION, minutesAgo(i));
    s.row("qitem-closed", "orch-lead@team", "done", KERNEL_OPERATOR_SESSION);
    s.row("qitem-to-kernel", KERNEL_OPERATOR_SESSION, "pending", null);
    const report = routingDependencies(s.db, { configuredReceiver: () => "orch-lead@team", now: NOW });
    const routed = report.findings.find((f) => f.code === "return-routes")!;
    expect(routed).toMatchObject({ seat: KERNEL_OPERATOR_SESSION, count: 7 });
    expect(routed.rows).toEqual(["qitem-routed-0", "qitem-routed-1", "qitem-routed-2", "qitem-routed-3", "qitem-routed-4"]);
    expect(routed.message).toContain("7 open rows carry a return route to operator-agent@kernel");
    // No command changes a route, so none is offered.
    expect(routed.action).not.toMatch(/`rig /);
    expect(routed.action).toContain("No command changes a row's return route");
    const addressed = report.findings.find((f) => f.code === "addressed-rows")!;
    expect(addressed).toMatchObject({ count: 1, rows: ["qitem-to-kernel"] });
    expect(addressed.action).toContain("rig queue fallback <id> --destination <seat>");
  });

  it("lists a row handed on 10 minutes ago with a route to the stopped seat, and not one handed on 61 minutes ago", () => {
    const s = store();
    withKernel(s, "exited", true);
    s.rig("rig-team", "team");
    s.seat("rig-team", "dev.build", "running");
    s.seat("rig-team", "dev.qa", "running");
    s.row("qitem-recent", "dev-build@team", "handed-off", KERNEL_OPERATOR_SESSION, minutesAgo(10));
    s.row("qitem-old", "dev-qa@team", "handed-off", KERNEL_OPERATOR_SESSION, minutesAgo(61));
    const report = routingDependencies(s.db, { configuredReceiver: () => "dev-build@team", now: NOW });
    const handedOn = report.findings.find((f) => f.code === "handed-on")!;
    expect(handedOn).toMatchObject({ seat: KERNEL_OPERATOR_SESSION, count: 1, rows: ["qitem-recent"] });
    expect(handedOn.message).toContain("last 60 minutes");
    expect(handedOn.action).not.toMatch(/`rig /);
    // At 61 minutes the first is out of the window too.
    const later = routingDependencies(s.db, { configuredReceiver: () => "dev-build@team", now: NOW + 51 * 60_000 });
    expect(later.findings.some((f) => f.code === "handed-on")).toBe(false);
    // A seat that has taken other work since sends its prompts about that work instead (the delivery rule itself).
    s.row("qitem-new-work", "dev-build@team", "in-progress", null);
    const busy = routingDependencies(s.db, { configuredReceiver: () => "dev-build@team", now: NOW });
    expect(busy.findings.some((f) => f.code === "handed-on")).toBe(false);
  });

  it("a deliberately stopped seat nothing depends on gets its state line and nothing else", () => {
    const s = store();
    s.rig("rig-side", "side");
    const lead = s.seat("rig-side", "orch.lead", "exited", true);
    const worker = s.seat("rig-side", "dev.worker", "exited", true);
    s.edge("rig-side", lead, worker, "delegates_to");
    s.rig("rig-team", "team");
    s.seat("rig-team", "orch.lead", "running");
    const host = routingDependencies(s.db, { configuredReceiver: () => "orch-lead@team", now: NOW });
    expect(host.findings.filter((f) => f.kind === "dependency")).toEqual([]);
    expect(host.findings.find((f) => f.code === "stopped-on-purpose")).toMatchObject({ seats: ["dev-worker@side", "orch-lead@side"] });
    // At rig down of an already stopped rig: per seat, a state line, and the top-level line for the root.
    const rig = routingDependencies(s.db, { rigId: "rig-side", configuredReceiver: () => "orch-lead@team", now: NOW });
    expect(codes(rig.findings)).toEqual([
      "state:stopped-on-purpose:dev-worker@side",
      "state:stopped-on-purpose:orch-lead@side",
      "state:top-level:orch-lead@side",
    ]);
  });

  it("separates a stop that wasn't deliberate from one that was", () => {
    const s = store();
    s.rig("rig-team", "team");
    s.seat("rig-team", "orch.lead", "running");
    s.seat("rig-team", "dev.crashed", "exited", false);
    s.row("qitem-waiting", "dev-crashed@team", "pending", null);
    const report = routingDependencies(s.db, { configuredReceiver: () => "orch-lead@team", now: NOW });
    expect(codes(report.findings)).toEqual([
      "state:stopped:dev-crashed@team", "dependency:addressed-rows:dev-crashed@team", "state:top-level:dev-crashed@team"]);
    expect(report.findings[2]).toMatchObject({ seats: ["dev-crashed@team", "orch-lead@team"] });
    expect(report.findings[0]!.message).toContain("recorded as exited, not as a deliberate stop");
  });

  describe("escalation outcomes, by the resolver the queue routes with", () => {
    function team() {
      const s = store();
      s.rig("rig-team", "team");
      const lead = s.seat("rig-team", "orch.lead", "running");
      return { s, lead };
    }

    it("zero parents and no escalates_to: a top-level state line only", () => {
      const { s } = team();
      const report = routingDependencies(s.db, { rigId: "rig-team", configuredReceiver: unset, now: NOW });
      expect(codes(report.findings)).toEqual(["state:top-level:orch-lead@team"]);
    });

    it("zero parents with a valid escalates_to: no escalation line at all", () => {
      const { s, lead } = team();
      s.rig("rig-coord", "coord");
      s.seat("rig-coord", "advisor.lead", "running");
      s.edgeTo("rig-team", lead, "advisor-lead@coord");
      const report = routingDependencies(s.db, { rigId: "rig-team", configuredReceiver: unset, now: NOW });
      expect(report.findings).toEqual([]);
    });

    it("an escalates_to to an absent seat is an unavailable dependency line, with no command", () => {
      const { s, lead } = team();
      s.edgeTo("rig-team", lead, "ghost-seat@nowhere");
      const report = routingDependencies(s.db, { rigId: "rig-team", configuredReceiver: unset, now: NOW });
      const line = report.findings.find((f) => f.code === "escalation-outcome")!;
      expect(line).toMatchObject({ kind: "dependency", seat: "orch-lead@team" });
      expect(line.message).toContain("(unavailable)");
      expect(line.action).not.toMatch(/`rig /);
      expect(report.findings.some((f) => f.code === "top-level")).toBe(false);
    });

    it("two parents and no edge: ambiguous with the rig edge add action, gone once the edge is added", () => {
      const { s, lead } = team();
      const second = s.seat("rig-team", "orch.second", "running");
      const qa = s.seat("rig-team", "dev.qa", "running");
      s.edge("rig-team", lead, qa, "delegates_to");
      s.edge("rig-team", second, qa, "delegates_to");
      const before = routingDependencies(s.db, { rigId: "rig-team", configuredReceiver: unset, now: NOW });
      const line = before.findings.find((f) => f.code === "escalation-outcome")!;
      expect(line).toMatchObject({ seat: "dev-qa@team" });
      expect(line.message).toContain("2 declared parents");
      expect(line.action).toContain("rig edge add team dev.qa <seat> --kind escalates_to");
      s.edge("rig-team", qa, lead, "escalates_to");
      const after = routingDependencies(s.db, { rigId: "rig-team", configuredReceiver: unset, now: NOW });
      expect(after.findings.some((f) => f.seat === "dev-qa@team")).toBe(false);
    });

    it("a seat in another rig whose escalations go to a seat this rig down stops is named, with the seat", () => {
      const { s } = team();
      s.rig("rig-other", "other");
      const worker = s.seat("rig-other", "dev.worker", "running");
      s.edgeTo("rig-other", worker, "orch-lead@team");
      const report = routingDependencies(s.db, { rigId: "rig-team", configuredReceiver: unset, now: NOW });
      const line = report.findings.find((f) => f.code === "escalation-target")!;
      expect(line).toMatchObject({ kind: "dependency", seat: "orch-lead@team" });
      expect(line.message).toBe("Escalations about dev-worker@other go to orch-lead@team, which this rig down stops (its escalates_to edge).");
      expect(line.action).toContain("remove or replace the existing escalates_to edge");
      expect(line.action).toContain("rig edge add other dev.worker <seat> --kind escalates_to");
      expect(line.action).toContain("exactly one escalates_to destination");
      expect(line.action).not.toContain("declare another owner");
      // Stopping the other rig instead: its own seat's escalation goes to a running seat, so nothing depends on it.
      const other = routingDependencies(s.db, { rigId: "rig-other", configuredReceiver: unset, now: NOW });
      expect(other.findings).toEqual([]);
    });

    it("on the host, a running seat whose delegation parent was stopped on purpose is named under that parent", () => {
      const { s, lead } = team();
      s.db.prepare("UPDATE sessions SET status = 'exited', intentionally_stopped = 1 WHERE node_id = ?").run(lead);
      const worker = s.seat("rig-team", "dev.worker", "running");
      s.edge("rig-team", lead, worker, "delegates_to");
      const report = routingDependencies(s.db, { configuredReceiver: unset, now: NOW });
      expect(codes(report.findings)).toEqual([
        "state:stopped-on-purpose:orch-lead@team", "dependency:escalation-target:orch-lead@team", "state:top-level:orch-lead@team"]);
      expect(report.findings[1]!.message).toBe("Escalations about dev-worker@team go to orch-lead@team, which is stopped (its delegation parent).");
    });

    it("a worker whose escalation follows its delegation parent is not told to add an escalation edge", () => {
      const { s, lead } = team();
      s.db.prepare("UPDATE sessions SET status = 'exited', intentionally_stopped = 1 WHERE node_id = ?").run(lead);
      const worker = s.seat("rig-team", "dev.worker", "running");
      s.edge("rig-team", lead, worker, "delegates_to");
      const report = routingDependencies(s.db, { configuredReceiver: unset, now: NOW });
      const line = report.findings.find((f) => f.code === "escalation-target")!;
      expect(line.seat).toBe("orch-lead@team");
      expect(line.action).toContain("deliberately change dev-worker@team's delegation parent");
      expect(line.action).not.toMatch(/rig edge add|--kind escalates_to|escalation edge/);
    });

    it("with one delegation parent and an escalates_to edge, the parent stays the owner and the edge isn't offered", () => {
      const { s, lead } = team();
      s.db.prepare("UPDATE sessions SET status = 'exited', intentionally_stopped = 1 WHERE node_id = ?").run(lead);
      const other = s.seat("rig-team", "orch.other", "running");
      const worker = s.seat("rig-team", "dev.worker", "running");
      s.edge("rig-team", lead, worker, "delegates_to");
      s.edge("rig-team", worker, other, "escalates_to");
      expect(resolveEscalationOwnerOfNode(s.db, worker, "dev-worker@team")).toMatchObject({ outcome: "parent", owner: "orch-lead@team" });
      const line = routingDependencies(s.db, { configuredReceiver: unset, now: NOW }).findings.find((f) => f.code === "escalation-target")!;
      expect(line.seat).toBe("orch-lead@team");
      expect(line.message).toContain("(its delegation parent)");
      expect(line.action).not.toMatch(/rig edge add|--kind escalates_to/);
    });

    it("two escalates_to edges are ambiguous with no add-edge action; after replacing them with one, its line says replace", () => {
      const s = store();
      s.rig("rig-team", "team");
      s.rig("rig-other", "other");
      s.seat("rig-team", "orch.lead", "running");
      s.seat("rig-team", "orch.second", "running");
      const worker = s.seat("rig-other", "dev.worker", "running");
      s.edgeTo("rig-other", worker, "orch-lead@team");
      s.edgeTo("rig-other", worker, "orch-second@team");
      expect(resolveEscalationOwnerOfNode(s.db, worker, "dev-worker@other")).toMatchObject({ outcome: "ambiguous" });
      const ambiguous = routingDependencies(s.db, { configuredReceiver: unset, now: NOW }).findings
        .find((f) => f.code === "escalation-outcome" && f.seat === "dev-worker@other")!;
      expect(ambiguous.message).toContain("multiple declared destinations");
      expect(ambiguous.action).not.toContain("rig edge add");
      // The replacement leaves exactly one declared destination, which the resolver then routes to.
      s.db.prepare("DELETE FROM edges WHERE source_id = ? AND target_ref = ?").run(worker, "orch-second@team");
      expect(resolveEscalationOwnerOfNode(s.db, worker, "dev-worker@other")).toMatchObject({ outcome: "routed", owner: "orch-lead@team" });
      const line = routingDependencies(s.db, { rigId: "rig-team", configuredReceiver: unset, now: NOW }).findings
        .find((f) => f.code === "escalation-target")!;
      expect(line.seat).toBe("orch-lead@team");
      expect(line.action).toContain("remove or replace the existing escalates_to edge");
      expect(line.action).toContain("exactly one escalates_to destination");
    });

    it("a declared delegation parent with no recorded session is reported, not taken as an owner", () => {
      const s = store();
      s.rig("rig-team", "team");
      const lead = s.seat("rig-team", "orch.lead", null);
      const worker = s.seat("rig-team", "dev.worker", "running");
      s.edge("rig-team", lead, worker, "delegates_to");
      // The resolver keeps the declared parent with no session to deliver to.
      expect(resolveEscalationOwnerOfNode(s.db, worker, "dev-worker@team")).toMatchObject({ outcome: "parent", owner: null });
      const report = routingDependencies(s.db, { configuredReceiver: unset, now: NOW });
      const line = report.findings.find((f) => f.code === "escalation-outcome" && f.seat === "dev-worker@team")!;
      expect(line.kind).toBe("dependency");
      expect(line.message).toBe("Escalations about dev-worker@team go to its delegation parent, which has no recorded session to receive them.");
      expect(line.action).not.toMatch(/rig edge add|--kind escalates_to/);
      // Not top-level: it has a parent.
      expect(report.findings.some((f) => f.code === "top-level" && (f.seats ?? []).includes("dev-worker@team"))).toBe(false);
    });

    it("on the host, a running seat whose escalation has no single owner is reported, and top-level seats are one line", () => {
      const { s, lead } = team();
      const second = s.seat("rig-team", "orch.second", "running");
      const qa = s.seat("rig-team", "dev.qa", "running");
      s.edge("rig-team", lead, qa, "delegates_to");
      s.edge("rig-team", second, qa, "delegates_to");
      const report = routingDependencies(s.db, { configuredReceiver: () => "orch-lead@team", now: NOW });
      expect(codes(report.findings)).toEqual(["dependency:escalation-outcome:dev-qa@team", "state:top-level:orch-lead@team"]);
      expect(report.findings[1]).toMatchObject({ seats: ["orch-lead@team", "orch-second@team"] });
    });
  });

  it("stopping an unrelated rig produces no dependency lines", () => {
    const s = store();
    withKernel(s, "running");
    s.rig("rig-team", "team");
    const lead = s.seat("rig-team", "orch.lead", "running");
    const build = s.seat("rig-team", "dev.build", "running");
    s.edge("rig-team", lead, build, "delegates_to");
    s.row("qitem-team", "dev-build@team", "pending", KERNEL_OPERATOR_SESSION);
    s.row("qitem-handed", "orch-lead@team", "handed-off", KERNEL_OPERATOR_SESSION, minutesAgo(3));
    s.rig("rig-solo", "solo");
    s.seat("rig-solo", "solo.worker", "running");
    s.seat("rig-solo", "solo.helper", "exited", true);
    const report = routingDependencies(s.db, { rigId: "rig-solo", configuredReceiver: unset, now: NOW });
    expect(report.findings.filter((f) => f.kind === "dependency")).toEqual([]);
    expect(report.findings.every((f) => f.seat.endsWith("@solo"))).toBe(true);
  });

  it("writes nothing: the whole database is byte-identical before and after", () => {
    const s = store();
    withKernel(s, "exited", true);
    s.rig("rig-team", "team");
    const lead = s.seat("rig-team", "orch.lead", "running");
    const second = s.seat("rig-team", "orch.second", "running");
    const qa = s.seat("rig-team", "dev.qa", "running");
    s.edge("rig-team", lead, qa, "delegates_to");
    s.edge("rig-team", second, qa, "delegates_to");
    s.row("qitem-a", "orch-lead@team", "blocked", KERNEL_OPERATOR_SESSION);
    s.row("qitem-b", "dev-qa@team", "handed-off", KERNEL_OPERATOR_SESSION, minutesAgo(2));
    const before = s.db.serialize();
    const changesBefore = (s.db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
    for (const rigId of [undefined, "rig-team", "rig-kernel"]) {
      const report = routingDependencies(s.db, { ...(rigId ? { rigId } : {}), configuredReceiver: unset, now: NOW });
      expect(report.findings.length).toBeGreaterThan(0);
    }
    expect((s.db.prepare("SELECT total_changes() AS n").get() as { n: number }).n).toBe(changesBefore);
    expect(Buffer.compare(s.db.serialize(), before)).toBe(0);
  });

  it("a part that can't be read is named as unavailable, and the rest of the report stands", () => {
    const s = store();
    withKernel(s, "exited", true);
    s.rig("rig-team", "team");
    s.seat("rig-team", "orch.lead", "running");
    s.row("qitem-a", "orch-lead@team", "blocked", KERNEL_OPERATOR_SESSION);
    const prepare = s.db.prepare.bind(s.db);
    vi.spyOn(s.db, "prepare").mockImplementation(((sql: string) => {
      if (sql.includes("state IN ('pending', 'in-progress', 'blocked') ORDER BY")) throw new Error("database disk image is malformed");
      return prepare(sql);
    }) as typeof s.db.prepare);
    const report = routingDependencies(s.db, { configuredReceiver: unset, now: NOW });
    expect(report.unavailable).toEqual(["open rows"]);
    expect(report.findings.some((f) => f.code === "receiver")).toBe(true);
    expect(report.findings.some((f) => f.code === "return-routes")).toBe(false);
  });

  it("with no readable seats it says so and reports nothing else, never throwing", () => {
    const s = store();
    vi.spyOn(s.db, "prepare").mockImplementation(() => { throw new Error("unreadable"); });
    expect(routingDependencies(s.db, { configuredReceiver: unset, now: NOW })).toEqual({ scope: "host", findings: [], unavailable: ["seats"] });
  });
});

describe("GET /api/routing-dependencies", () => {
  function app(db: unknown) {
    const a = new Hono();
    a.use("*", async (c, next) => { c.set("queueRepo" as never, db ? { db } as never : undefined as never); await next(); });
    a.route("/api/routing-dependencies", routingDependenciesRoutes);
    return a;
  }

  it("answers with the host report, or one rig's, and 404 for a rig it doesn't know", async () => {
    const s = store();
    withKernel(s, "exited", true);
    const host = await app(s.db).request("/api/routing-dependencies");
    expect(host.status).toBe(200);
    expect(await host.json()).toMatchObject({ scope: "host", unavailable: [] });
    const rig = await app(s.db).request("/api/routing-dependencies?rigId=rig-kernel");
    expect(await rig.json()).toMatchObject({ scope: "rig", rigId: "rig-kernel" });
    expect((await app(s.db).request("/api/routing-dependencies?rigId=nope")).status).toBe(404);
    expect((await app(s.db).request("/api/routing-dependencies?rigId=")).status).toBe(400);
  });

  it("says an archived rig is archived instead of returning an empty complete report, while host scope still excludes it", async () => {
    const s = store();
    s.rig("rig-old", "old");
    s.seat("rig-old", "dev.worker", "exited", true);
    s.db.prepare("UPDATE rigs SET archived_at = datetime('now') WHERE id = ?").run("rig-old");
    const response = await app(s.db).request("/api/routing-dependencies?rigId=rig-old");
    expect(response.status).toBe(200);
    const body = await response.json() as { scope: string; rigId: string; findings: unknown[]; unavailable: string[] };
    expect(body).toMatchObject({ scope: "rig", rigId: "rig-old", findings: [] });
    expect(body.unavailable).toHaveLength(1);
    expect(body.unavailable[0]).toMatch(/archived/);
    const host = await (await app(s.db).request("/api/routing-dependencies")).json() as { findings: unknown[]; unavailable: string[] };
    expect(host).toEqual({ scope: "host", findings: [], unavailable: [] });
  });

  it("is 503 without a queue store", async () => {
    expect((await app(null).request("/api/routing-dependencies")).status).toBe(503);
  });
});
