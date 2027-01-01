import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { KERNEL_OPERATOR_SESSION } from "../src/domain/default-receiver.js";
import { routingDependencies, type RoutingFinding } from "../src/domain/routing-dependencies.js";
import { resolveEscalationOwnerOfNode } from "../src/domain/escalation-owner.js";
import { createRoutingDependenciesRoutes } from "../src/routes/routing-dependencies.js";
import { readRoutingRequest, ROUTING_LIMITS } from "../src/domain/routing-dependencies.js";
import { getSelfHostId, setSelfHostId } from "../src/domain/hosts/fanout-contract.js";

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

    // A lead on another host is what the idle lead notice routes to; doctor and down don't call it a broken edge to fix.
    it("an escalates_to lead on another host: said as on another host, not unavailable, with nothing to fix", () => {
      const { s, lead } = team();
      s.edgeTo("rig-team", lead, "advisor-lead@coord@host-elsewhere");
      const report = routingDependencies(s.db, { rigId: "rig-team", configuredReceiver: unset, now: NOW });
      const line = report.findings.find((f) => f.code === "escalation-outcome")!;
      expect(line).toMatchObject({ kind: "dependency", seat: "orch-lead@team" });
      expect(line.message).toContain("lead is on another host");
      expect(line.message).not.toContain("unavailable");
      expect(line.action).not.toMatch(/fixing or replacing/);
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

    // #5129 CodeRabbit F1: the escalation resolver names a delegation parent's session by creation time, the report reads a
    // seat's session by id. With the two orders inverted they name different sessions, and an owner no seat answers to was
    // skipped silently, so a stopped parent could look like nothing depended on it.
    describe("a named owner no seat answers to (the two session orders disagree)", () => {
      function invertedParent() {
        const s = store();
        s.rig("rig-team", "team");
        // The parent has two sessions: the newer by id was created earlier. The report reads orch-lead-old; the resolver names orch-lead-new.
        const lead = s.seat("rig-team", "orch.lead", null);
        const add = (id: string, name: string, createdAt: string) => s.db.prepare(
          "INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES (?, ?, ?, 'exited', ?)").run(id, lead, name, createdAt);
        add("session-9001", "orch-lead-new@team", "2026-12-18T07:00:00.000Z");
        add("session-9002", "orch-lead-old@team", "2026-12-18T06:00:00.000Z");
        const worker = s.seat("rig-team", "dev.worker", "running");
        s.edge("rig-team", lead, worker, "delegates_to");
        return { s, lead, worker };
      }

      it("is named unavailable, so the report is partial and no quiet line says nothing depends on the stopped parent", () => {
        const { s, worker } = invertedParent();
        expect(resolveEscalationOwnerOfNode(s.db, worker, "dev-worker@team")).toMatchObject({ outcome: "parent", owner: "orch-lead-new@team" });
        const report = routingDependencies(s.db, { configuredReceiver: unset, now: NOW });
        expect(report.unavailable).toEqual(["escalation owner of dev-worker@team (orch-lead-new@team) matches no seat's current session"]);
        expect(report.findings.some((f) => f.code === "escalation-target")).toBe(false);
        const stopped = report.findings.find((f) => f.code === "stopped")!;
        expect(stopped.message).toContain("no dependency on them was found in the parts that could be read");
        expect(stopped.message).not.toContain("nothing here depends on them");
      });

      it("the delivery resolver is unchanged: it still names the same owner", () => {
        const { s, worker } = invertedParent();
        const before = resolveEscalationOwnerOfNode(s.db, worker, "dev-worker@team");
        routingDependencies(s.db, { configuredReceiver: unset, now: NOW });
        expect(resolveEscalationOwnerOfNode(s.db, worker, "dev-worker@team")).toEqual(before);
      });

      it("a valid seat outside the scope names nothing unavailable", () => {
        const { s, lead } = team();
        const worker = s.seat("rig-team", "dev.worker", "running");
        s.edge("rig-team", lead, worker, "delegates_to");
        s.rig("rig-other", "other");
        s.seat("rig-other", "dev.other", "running");
        const report = routingDependencies(s.db, { rigId: "rig-other", configuredReceiver: unset, now: NOW });
        expect(report.unavailable).toEqual([]);
      });

      // #5129 maintainer scope fix: the unresolved owner is only uncertainty for the report when one of the seats it could
      // belong to is in the scope. A parent and child that both sit in an unrelated rig can name a parent session (by creation
      // time) that differs from the report's id-latest one; that must not make another rig's report partial.
      it("an inverted parent outside the inspected scope names nothing unavailable", () => {
        const { s } = invertedParent();
        s.rig("rig-other", "other");
        s.seat("rig-other", "dev.other", "running");
        const report = routingDependencies(s.db, { rigId: "rig-other", configuredReceiver: unset, now: NOW });
        expect(report.unavailable).toEqual([]);
        expect(report.findings.some((f) => f.seat.endsWith("@team"))).toBe(false);
      });

      it("an inverted parent outside the scope stays out of a host report where every candidate is live", () => {
        const { s, lead } = invertedParent();
        s.db.prepare("UPDATE sessions SET status = 'running' WHERE node_id = ?").run(lead);
        const report = routingDependencies(s.db, { configuredReceiver: unset, now: NOW });
        expect(report.unavailable).toEqual([]);
      });

      it("an inverted parent that is in the scope is still named unavailable when its child is outside it", () => {
        const { s, worker } = invertedParent();
        // An external-CLI seat is left running by an ordinary rig down, so it is outside the scope while its parent is in it.
        s.binding(worker, "external_cli");
        const report = routingDependencies(s.db, { rigId: "rig-team", configuredReceiver: unset, now: NOW });
        expect(report.unavailable).toEqual(["escalation owner of dev-worker@team (orch-lead-new@team) matches no seat's current session"]);
      });

      it("the same owner in order is attributed as before, with nothing unavailable", () => {
        const { s, lead } = team();
        s.db.prepare("UPDATE sessions SET status = 'exited', intentionally_stopped = 1 WHERE node_id = ?").run(lead);
        const worker = s.seat("rig-team", "dev.worker", "running");
        s.edge("rig-team", lead, worker, "delegates_to");
        const report = routingDependencies(s.db, { configuredReceiver: unset, now: NOW });
        expect(report.unavailable).toEqual([]);
        expect(report.findings.some((f) => f.code === "escalation-target" && f.seat === "orch-lead@team")).toBe(true);
      });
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
    // The report runs in an isolated worker in the daemon; here it runs in-process on the test's store.
    a.route("/api/routing-dependencies", createRoutingDependenciesRoutes({
      run: async (store, request) => readRoutingRequest(store, { ...request, now: NOW, configuredReceiver: unset }),
    }));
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

// ---------------------------------------------------------------------------------------------------------------------
// #5129 combined round: every read has three outcomes (data, unavailable, ambiguous), and only a complete read supports
// a negative statement. Failures are injected one source at a time; a second, independent source must still stand.

/** Make one prepared statement fail, for the rows its arguments name (all of them when `when` is absent). */
function failStatement(db: ReturnType<typeof store>["db"], sqlIncludes: string, when?: (args: unknown[]) => boolean) {
  const prepare = db.prepare.bind(db);
  vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
    const statement = prepare(sql);
    if (!sql.includes(sqlIncludes)) return statement;
    const fail = (method: "get" | "all" | "iterate") => (...args: unknown[]) => {
      if (!when || when(args)) throw new Error("SQLITE_IOERR: injected");
      return (statement[method] as (...a: unknown[]) => unknown)(...args);
    };
    return new Proxy(statement, { get: (target, key) => key === "get" || key === "all" || key === "iterate"
      ? fail(key) : Reflect.get(target, key, target) });
  }) as typeof db.prepare);
}

/** A team rig with a stopped lead, and one row handed on by each holder, routed to the lead. */
function handedOnStore(holders: Array<[string, string]>) {
  const s = store();
  s.rig("rig-team", "team");
  s.seat("rig-team", "orch.lead", "exited");
  for (const [holder, updated] of holders) {
    s.seat("rig-team", holder.split("@")[0]!.replace("-", "."), "running");
    s.row(`qitem-${holder}`, holder, "handed-off", "orch-lead@team", updated);
  }
  return s;
}

/** Every seat a stopped or stopped-on-purpose line names. */
const stoppedSeats = (findings: RoutingFinding[]) =>
  findings.filter((f) => f.code === "stopped" || f.code === "stopped-on-purpose").flatMap((f) => f.seats ?? [f.seat]);

describe("routing dependencies: read outcomes per source (#5129 combined)", () => {
  it("a failed per-holder busy check is unavailable for that holder only; the other holder's route stands", () => {
    const s = handedOnStore([["dev-a@team", minutesAgo(3)], ["dev-b@team", minutesAgo(4)]]);
    failStatement(s.db, "OR (state IN ('pending','blocked') AND return_route IS NOT NULL)) LIMIT 1", (args) => args[0] === "dev-a@team");
    const report = routingDependencies(s.db, { rigId: "rig-team", configuredReceiver: unset, now: NOW });
    expect(report.unavailable).toContain("handed-on rows from dev-a@team");
    const handed = report.findings.find((f) => f.code === "handed-on");
    expect(handed?.rows).toEqual(["qitem-dev-b@team"]);
  });

  it("a failed per-holder latest-row read is unavailable for that holder only, never absence", () => {
    const s = handedOnStore([["dev-a@team", minutesAgo(3)], ["dev-b@team", minutesAgo(4)]]);
    failStatement(s.db, "ORDER BY ts_updated DESC, rowid DESC LIMIT 1", (args) => args[0] === "dev-b@team");
    const report = routingDependencies(s.db, { rigId: "rig-team", configuredReceiver: unset, now: NOW });
    expect(report.unavailable).toContain("handed-on rows from dev-b@team");
    expect(report.findings.find((f) => f.code === "handed-on")?.rows).toEqual(["qitem-dev-a@team"]);
  });

  it("a failed holder enumeration makes the handed-on section unavailable while open rows still count", () => {
    const s = handedOnStore([["dev-a@team", minutesAgo(3)]]);
    s.row("qitem-open", "dev-a@team", "pending", "orch-lead@team");
    failStatement(s.db, "SELECT DISTINCT destination_session");
    const report = routingDependencies(s.db, { rigId: "rig-team", configuredReceiver: unset, now: NOW });
    expect(report.unavailable).toContain("handed-on rows");
    expect(report.findings.some((f) => f.code === "handed-on")).toBe(false);
    expect(report.findings.find((f) => f.code === "return-routes")?.rows).toEqual(["qitem-open"]);
  });

  it("samples handed-on rows newest first across holders, ties by rowid, and counts them all", () => {
    // Insertion order deliberately differs from time order; dev-c and dev-d tie on time.
    const s = handedOnStore([
      ["dev-a@team", minutesAgo(30)], ["dev-b@team", minutesAgo(2)], ["dev-c@team", minutesAgo(10)],
      ["dev-d@team", minutesAgo(10)], ["dev-e@team", minutesAgo(50)], ["dev-f@team", minutesAgo(1)], ["dev-g@team", minutesAgo(20)],
    ]);
    const report = routingDependencies(s.db, { rigId: "rig-team", configuredReceiver: unset, now: NOW });
    const handed = report.findings.find((f) => f.code === "handed-on")!;
    expect(handed.count).toBe(7);
    expect(handed.rows).toEqual(["qitem-dev-f@team", "qitem-dev-b@team", "qitem-dev-d@team", "qitem-dev-c@team", "qitem-dev-g@team"]);
    expect(report.unavailable).toEqual([]);
  });

  it("an unreadable receiver status is named as unavailable, never as a complete report with nothing on the receiver", () => {
    const s = store();
    s.rig("rig-team", "team");
    s.seat("rig-team", "orch.lead", "exited");
    failStatement(s.db, "SELECT status FROM sessions WHERE session_name = ?");
    const report = routingDependencies(s.db, { configuredReceiver: unset, now: NOW });
    expect(report.unavailable).toContain("receiver status");
  });

  it("a receiver setting that can't be used is named, and its raw value never reaches the report", () => {
    const s = store();
    withKernel(s, "exited", true);
    const raw = `agents.operator_session is "RAW-SECRET-ISH-VALUE", which isn't an agent's session, so it's ignored`;
    const report = routingDependencies(s.db, { configuredReceiver: () => ({ session: null, problem: raw }), now: NOW });
    expect(report.unavailable).toContain("receiver setting (agents.operator_session couldn't be used)");
    expect(JSON.stringify(report)).not.toContain("RAW-SECRET-ISH-VALUE");
    // The real fallback is still shown as the fallback, with a fixed reason in place of the raw text.
    expect(report.findings.find((f) => f.code === "receiver")?.message).toContain("couldn't be used: not an agent's session");
  });

  it("the setting's reason is one of a fixed set of phrases; error text never passes through", () => {
    const reason = (problem: string) => {
      const s = store();
      withKernel(s, "exited", true);
      const report = routingDependencies(s.db, { configuredReceiver: () => ({ session: null, problem }), now: NOW });
      return { message: report.findings.find((f) => f.code === "receiver")?.message ?? "", json: JSON.stringify(report) };
    };
    const unreadable = reason("agents.operator_session couldn't be read (EACCES: permission denied, open '/private/path/settings.json')");
    expect(unreadable.message).toContain("couldn't be used: the setting couldn't be read");
    expect(unreadable.json).not.toContain("/private/path");
    expect(unreadable.json).not.toContain("EACCES");
    const odd = reason("something new went wrong with token-like-text-123");
    expect(odd.message).toContain("couldn't be used: the setting isn't usable");
    expect(odd.json).not.toContain("token-like-text-123");
  });

  it("one seat's failed escalation read is unavailable for that seat; the seats before and after keep their results", () => {
    const s = store();
    s.rig("rig-team", "team");
    const a = s.seat("rig-team", "dev.a", "exited");
    const b = s.seat("rig-team", "dev.b", "exited");
    const c = s.seat("rig-team", "dev.c", "exited");
    const report = routingDependencies(s.db, {
      rigId: "rig-team", configuredReceiver: unset, now: NOW,
      resolveEscalation: (db, nodeId, session) => {
        if (nodeId === b) throw new Error("SQLITE_IOERR: injected");
        return resolveEscalationOwnerOfNode(db, nodeId, session);
      },
    });
    expect(report.unavailable).toEqual(["escalation for dev-b@team"]);
    const topLevel = report.findings.filter((f) => f.code === "top-level").map((f) => f.seat);
    expect(topLevel).toEqual(["dev-a@team", "dev-c@team"]);
    expect([a, c]).toHaveLength(2);
  });

  it("with any part unavailable, quiet stopped seats are not said to have nothing depending on them", () => {
    const s = store();
    s.rig("rig-team", "team");
    s.seat("rig-team", "dev.quiet", "exited", true);
    failStatement(s.db, "state IN ('pending', 'in-progress', 'blocked') ORDER BY");
    const report = routingDependencies(s.db, { configuredReceiver: unset, now: NOW });
    expect(report.unavailable).toContain("open rows");
    const grouped = report.findings.find((f) => f.code === "stopped-on-purpose")!;
    expect(grouped.message).not.toContain("nothing here depends on them");
    expect(grouped.message).toContain("in the parts that could be read");
  });

  it("a complete read keeps the plain wording and names nothing unavailable", () => {
    const s = store();
    s.rig("rig-team", "team");
    s.seat("rig-team", "dev.quiet", "exited", true);
    const report = routingDependencies(s.db, { configuredReceiver: unset, now: NOW });
    expect(report.unavailable).toEqual([]);
    expect(report.findings.find((f) => f.code === "stopped-on-purpose")!.message).toContain("nothing here depends on them");
  });

  describe("stops before the first start", () => {
    const hold = (s: ReturnType<typeof store>, nodeId: string) =>
      s.db.prepare("INSERT INTO seat_stops_before_start (node_id, reason) VALUES (?, 'person stop')").run(nodeId);

    it("a held seat that never started is stopped on purpose, at host and rig scope", () => {
      const s = store();
      s.rig("rig-team", "team");
      hold(s, s.seat("rig-team", "dev.held", null));
      s.seat("rig-team", "dev.never", null);
      const host = routingDependencies(s.db, { configuredReceiver: unset, now: NOW });
      expect(host.findings.find((f) => f.code === "stopped-on-purpose")?.seats).toEqual(["dev-held@team"]);
      expect(stoppedSeats(host.findings)).toEqual(["dev-held@team"]);
      const rig = routingDependencies(s.db, { rigId: "rig-team", configuredReceiver: unset, now: NOW });
      const line = rig.findings.find((f) => f.code === "stopped-on-purpose" && f.seat === "dev-held@team");
      expect(line?.message).toContain("before its first start");
      expect(rig.findings.some((f) => f.code === "stopped-on-purpose" && f.seat === "dev-never@team")).toBe(false);
    });

    it("a failed first launch keeps the hold: it reads as on purpose, not as an accidental stop", () => {
      const s = store();
      s.rig("rig-team", "team");
      const node = s.seat("rig-team", "dev.held", "superseded");
      hold(s, node);
      const report = routingDependencies(s.db, { rigId: "rig-team", configuredReceiver: unset, now: NOW });
      expect(report.findings.some((f) => f.code === "stopped-on-purpose" && f.seat === "dev-held@team")).toBe(true);
      expect(report.findings.some((f) => f.code === "stopped" && f.seat === "dev-held@team")).toBe(false);
    });

    it("a ready start removes the hold (migration 206), and the seat is then read from its session", () => {
      const s = store();
      s.rig("rig-team", "team");
      const node = s.seat("rig-team", "dev.held", null);
      hold(s, node);
      s.db.prepare(`INSERT INTO sessions (id, node_id, session_name, status, startup_status) VALUES ('session-ready', ?, 'dev-held@team', 'running', 'ready')`).run(node);
      expect(s.db.prepare("SELECT COUNT(*) AS n FROM seat_stops_before_start").get()).toEqual({ n: 0 });
      const report = routingDependencies(s.db, { configuredReceiver: unset, now: NOW });
      expect(stoppedSeats(report.findings)).toEqual([]);
    });

    it("an unreadable stop record is unavailable, not 'not held', and the seats still stand", () => {
      const s = store();
      s.rig("rig-team", "team");
      hold(s, s.seat("rig-team", "dev.held", null));
      s.seat("rig-team", "dev.stopped", "exited", true);
      failStatement(s.db, "FROM seat_stops_before_start");
      const report = routingDependencies(s.db, { configuredReceiver: unset, now: NOW });
      expect(report.unavailable).toContain("stops before first start");
      expect(report.findings.find((f) => f.code === "stopped-on-purpose")?.seats).toEqual(["dev-stopped@team"]);
    });

    it("a held seat whose first launch failed, with the stop record unreadable, is never called not deliberate", () => {
      for (const scope of ["rig", "host"] as const) {
        const s = store();
        s.rig("rig-team", "team");
        hold(s, s.seat("rig-team", "dev.held", "superseded"));
        failStatement(s.db, "FROM seat_stops_before_start");
        const report = routingDependencies(s.db, { ...(scope === "rig" ? { rigId: "rig-team" } : {}), configuredReceiver: unset, now: NOW });
        expect(report.unavailable, scope).toContain("stops before first start");
        const about = report.findings.filter((f) => f.seat === "dev-held@team" || f.seats?.includes("dev-held@team"));
        expect(about.some((f) => f.code === "stopped"), scope).toBe(false);
        expect(about.some((f) => /not (recorded )?as a deliberate stop/.test(f.message)), scope).toBe(false);
        expect(about.find((f) => f.code === "stopped-unverified")?.message, scope).toContain("couldn't be checked");
      }
    });

    it("a store without the table (an older schema) has no holds and names nothing unavailable", () => {
      const s = store();
      s.rig("rig-team", "team");
      s.seat("rig-team", "dev.stopped", "exited", true);
      s.db.exec("DROP TABLE seat_stops_before_start");
      expect(routingDependencies(s.db, { configuredReceiver: unset, now: NOW }).unavailable).toEqual([]);
    });
  });

  describe("locality of host-qualified routes", () => {
    let saved: string | null = null;
    afterEach(() => setSelfHostId(saved));

    it("with this daemon's host id unknown, a host-qualified route is unproven locality; unqualified routes still count", () => {
      saved = getSelfHostId();
      setSelfHostId(null);
      const s = store();
      s.rig("rig-team", "team");
      s.seat("rig-team", "orch.lead", "exited");
      s.seat("rig-team", "dev.a", "running");
      s.row("qitem-plain", "dev-a@team", "pending", "orch-lead@team");
      s.row("qitem-qualified", "dev-a@team", "blocked", "orch-lead@team@host-unknown");
      const report = routingDependencies(s.db, { rigId: "rig-team", configuredReceiver: unset, now: NOW });
      expect(report.unavailable).toContain("locality of host-qualified routes (this daemon's host id isn't known)");
      expect(report.findings.find((f) => f.code === "return-routes")?.rows).toEqual(["qitem-plain"]);
    });

    it("with the host id known, a route qualified with another host is foreign and named nowhere", () => {
      saved = getSelfHostId();
      setSelfHostId("host-here");
      const s = store();
      s.rig("rig-team", "team");
      s.seat("rig-team", "orch.lead", "exited");
      s.seat("rig-team", "dev.a", "running");
      s.row("qitem-foreign", "dev-a@team", "blocked", "orch-lead@team@host-elsewhere");
      s.row("qitem-local", "dev-a@team", "blocked", "orch-lead@team@host-here");
      const report = routingDependencies(s.db, { rigId: "rig-team", configuredReceiver: unset, now: NOW });
      expect(report.unavailable).toEqual([]);
      expect(report.findings.find((f) => f.code === "return-routes")?.rows).toEqual(["qitem-local"]);
    });
  });

  describe("work caps and the time budget", () => {
    it("over the open-row cap the section is unavailable, never a truncated count", () => {
      const s = store();
      s.rig("rig-team", "team");
      s.seat("rig-team", "orch.lead", "exited");
      s.seat("rig-team", "dev.a", "running");
      for (let i = 0; i < 4; i += 1) s.row(`qitem-${i}`, "dev-a@team", "pending", "orch-lead@team");
      const report = routingDependencies(s.db, { rigId: "rig-team", configuredReceiver: unset, now: NOW,
        limits: { ...ROUTING_LIMITS, openRows: 3 } });
      expect(report.unavailable).toContain("open rows (more than 3; not counted)");
      expect(report.findings.some((f) => f.code === "return-routes")).toBe(false);
    });

    it("over the seat cap the report has no seats to stand on", () => {
      const s = store();
      s.rig("rig-team", "team");
      for (const id of ["dev.a", "dev.b", "dev.c"]) s.seat("rig-team", id, "exited");
      const report = routingDependencies(s.db, { configuredReceiver: unset, now: NOW, limits: { ...ROUTING_LIMITS, seats: 2 } });
      expect(report).toEqual({ scope: "host", findings: [], unavailable: ["seats (more than 2; not read)"] });
    });

    it("over the holder cap the handed-on section is unavailable", () => {
      const s = handedOnStore([["dev-a@team", minutesAgo(3)], ["dev-b@team", minutesAgo(4)], ["dev-c@team", minutesAgo(5)]]);
      const report = routingDependencies(s.db, { rigId: "rig-team", configuredReceiver: unset, now: NOW,
        limits: { ...ROUTING_LIMITS, holders: 2 } });
      expect(report.unavailable).toContain("handed-on rows (more than 2 holders; not counted)");
      expect(report.findings.some((f) => f.code === "handed-on")).toBe(false);
    });

    it("when the work budget runs out, every part not yet read is unavailable and what was read stands", () => {
      const s = store();
      withKernel(s, "exited", true);
      s.rig("rig-team", "team");
      s.seat("rig-team", "orch.lead", "running");
      s.row("qitem-a", "orch-lead@team", "blocked", KERNEL_OPERATOR_SESSION);
      let checks = 0;
      const report = routingDependencies(s.db, { configuredReceiver: unset, now: NOW,
        // Seats and the receiver are read; the budget is spent before the open rows.
        budget: () => { checks += 1; if (checks > 2) throw new Error("budget"); } });
      expect(report.findings.some((f) => f.code === "receiver")).toBe(true);
      expect(report.unavailable).toEqual(expect.arrayContaining(["open rows", "handed-on rows", "escalation", "time budget (200 ms) ran out"]));
    });
  });

  it("unavailable labels are deduplicated and sorted, so the same failure reads the same every time", () => {
    const s = handedOnStore([["dev-b@team", minutesAgo(3)], ["dev-a@team", minutesAgo(4)]]);
    failStatement(s.db, "ORDER BY ts_updated DESC, rowid DESC LIMIT 1");
    const report = routingDependencies(s.db, { rigId: "rig-team", configuredReceiver: unset, now: NOW });
    expect(report.unavailable).toEqual(["handed-on rows from dev-a@team", "handed-on rows from dev-b@team"]);
  });
});

describe("readRoutingRequest: the worker's whole read, rig lookup included", () => {
  it("is not-found for an unknown rig, a report for a known one, and archived is named", () => {
    const s = store();
    s.rig("rig-team", "team");
    s.seat("rig-team", "orch.lead", "exited");
    expect(readRoutingRequest(s.db, { rigId: "nope", configuredReceiver: unset, now: NOW })).toEqual({ kind: "not-found" });
    expect(readRoutingRequest(s.db, { rigId: "rig-team", configuredReceiver: unset, now: NOW }))
      .toMatchObject({ kind: "report", report: { scope: "rig", rigId: "rig-team" } });
    s.db.prepare("UPDATE rigs SET archived_at = datetime('now') WHERE id = 'rig-team'").run();
    const archived = readRoutingRequest(s.db, { rigId: "rig-team", configuredReceiver: unset, now: NOW });
    expect(archived).toMatchObject({ kind: "report", report: { findings: [] } });
  });

  it("an unreadable rig lookup is unavailable, not not-found", () => {
    const s = store();
    failStatement(s.db, "SELECT archived_at FROM rigs");
    expect(readRoutingRequest(s.db, { rigId: "rig-team", configuredReceiver: unset, now: NOW }))
      .toEqual({ kind: "unavailable", why: "rigs-unreadable" });
  });
});
