import { describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { PsmuxAdapter } from "../src/adapters/psmux.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import { seatDeliveryGuardSchema } from "../src/db/migrations/087_seat_delivery_guard.js";
import { SeatDeliveryGuard, type GuardTarget } from "../src/domain/seat-delivery-guard.js";

// A guarded psmux stop must hold the tmux server it was read from (pid and start time), not only the session id:
// a replacement server reuses `$N` ids, so the id alone can name another terminal.

/** Evaluates the format shapes a stop emits: `#{var}`, `#{==:a,b}` and `#{&&:a,b}`, against `vars`. */
function evalFormat(format: string, vars: Record<string, string>): string {
  let pos = 0;
  const parseExpr = (): string => {
    pos += 2; // "#{"
    const end = format.slice(pos).search(/[:}]/);
    const name = format.slice(pos, pos + end);
    pos += end;
    if (format[pos] === "}") { pos++; return vars[name] ?? ""; }
    pos++; // ":"
    const args: string[] = [];
    do {
      if (format[pos] === ",") pos++;
      if (format.startsWith("#{", pos)) { args.push(parseExpr()); continue; }
      const literal = format.slice(pos).search(/[,}]/);
      args.push(format.slice(pos, pos + literal));
      pos += literal;
    } while (format[pos] === ",");
    pos++; // "}"
    if (name === "==") return args[0] === args[1] ? "1" : "0";
    if (name === "&&") return args[0] === "1" && args[1] === "1" ? "1" : "0";
    throw new Error(`unsupported format operator ${name}`);
  };
  return parseExpr();
}

function fixture(pane: string) {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE nodes(id TEXT PRIMARY KEY); INSERT INTO nodes VALUES ('a');");
  db.exec(outboxEntriesSchema.sql); db.exec(seatDeliveryGuardSchema.sql);
  const targets: Record<string, GuardTarget> = { a: { nodeId: "a", session: "a", occupant: "g1", pane } };
  const guard = new SeatDeliveryGuard(db, name => Object.values(targets).find(t => t.nodeId === name || t.session === name || t.pane === name) ?? null);
  return { db, guard };
}

/** A psmux adapter whose stop was read on the captured server (pid 4242, started 1700000000). `current` is the server the
 *  stop finds when it acts: the captured one, unless the test replaced it. */
function psmuxStop(current: { pid: string; start: string }, pane = "%1") {
  const { db, guard } = fixture(pane);
  const argvCalls: string[][] = [];
  const killed: string[] = [];
  const tmux = new PsmuxAdapter(async () => "", undefined, async argv => {
    argvCalls.push(argv);
    if (argv.includes("display-message") && argv.includes("#{session_id}")) return "$7\n";
    if (argv.includes("if-shell")) {
      // tmux runs the `then` command only when the condition holds on the server that is there now.
      const format = argv[argv.indexOf("-F") + 1]!;
      // psmux prints its own native pane id, never the scoped address OpenRig routes by.
      const vars = { session_id: "$7", pid: current.pid, start_time: current.start, pane_id: "%1", session_windows: "1", window_panes: "1" };
      if (evalFormat(format, vars) !== "1") return "kept\n";
      killed.push("kill-session");
      return "";
    }
    return "";
  }, []);
  tmux.deliveryGuard = guard;
  vi.spyOn(tmux as never as { readPaneTerminal: () => Promise<unknown> }, "readPaneTerminal")
    .mockResolvedValue({ sessionId: "$7", sessionName: "a", server: { pid: "4242", start: "1700000000" } });
  vi.spyOn(tmux as never as { unprovenSeatSession: () => Promise<null> }, "unprovenSeatSession").mockResolvedValue(null);
  vi.spyOn(tmux, "probeSession").mockResolvedValue({ state: "absent" } as never);
  vi.spyOn(tmux, "listPanes").mockResolvedValue([{ id: pane } as never]);
  return { db, tmux, argvCalls, killed };
}

describe("psmux guarded stop holds the server it was read from", () => {
  it("names the captured pid and start time in the stop's own condition", async () => {
    const { db, tmux, argvCalls, killed } = psmuxStop({ pid: "4242", start: "1700000000" });
    try {
      expect(await tmux.killSession("a")).toMatchObject({ ok: true });
      expect(killed).toEqual(["kill-session"]);
      const stop = argvCalls.find(argv => argv.includes("if-shell"))!;
      const condition = stop[stop.indexOf("-F") + 1]!;
      expect(condition).toContain("#{==:#{pid},4242}");
      expect(condition).toContain("#{==:#{start_time},1700000000}");
    } finally { db.close(); }
  });

  it("kills nothing when the server was replaced between the read and the stop", async () => {
    // The replacement under the same name runs as pid 5151, started later; the captured server was 4242.
    const { db, tmux, killed } = psmuxStop({ pid: "5151", start: "1700000999" });
    try {
      const result = await tmux.killSession("a");
      expect(result).toMatchObject({ ok: false, code: "guard_target_changed" });
      expect(killed).toEqual([]);
    } finally { db.close(); }
  });

  it("stops the sole pane selected by its scoped address, comparing the native pane id psmux prints", async () => {
    const scoped = `psmux:${Buffer.from("a").toString("base64url")}:%1`;
    const { db, tmux, argvCalls, killed } = psmuxStop({ pid: "4242", start: "1700000000" }, scoped);
    try {
      expect(await tmux.killSession("a", undefined, { onlyPane: scoped })).toMatchObject({ ok: true });
      expect(killed).toEqual(["kill-session"]);
      const stop = argvCalls.find(argv => argv.includes("if-shell"))!;
      expect(stop[stop.indexOf("-F") + 1]).toContain("#{==:#{pane_id},%1}");
    } finally { db.close(); }
  });
});
