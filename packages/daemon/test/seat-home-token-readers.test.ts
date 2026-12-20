// The provider read model lists every seat with its runtime home and Claude token reference, and the wake ladder reads
// it each tick. The batch readers read those for all the seats at once and must give exactly what the per-seat readers
// give, seat by seat, including the error an invalid stored account home raises.
import { afterEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { seatRuntimeHome, seatRuntimeHomeReader, type HomeRuntime } from "../src/domain/seat-runtime-home.js";
import { claudeSeatTokenRefReader, readClaudeSeatTokenRef } from "../src/domain/claude-seat-token.js";
import { ProviderServiceImpl } from "../src/domain/provider/provider-service-impl.js";

const dbs: Database.Database[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });

function seeded() {
  const db = cloneAllMigrationsTestDb(); dbs.push(db);
  db.prepare("INSERT INTO rigs(id,name,env_json) VALUES('r','team',?)").run(JSON.stringify({ CODEX_HOME: "/rig/codex" }));
  db.prepare("INSERT INTO rigs(id,name) VALUES('q','other')").run();
  const node = db.prepare("INSERT INTO nodes(id,rig_id,logical_id,runtime,env_json,account_home,claude_token_ref) VALUES(?,?,?,?,?,?,?)");
  const token = (label: string, tokenFile: string) => JSON.stringify({ label, tokenFile });
  node.run("a", "r", "pod.a", "claude-code", JSON.stringify({ CLAUDE_CONFIG_DIR: "/member/claude" }), null, token("work", "/tokens/work"));
  node.run("b", "r", "pod.b", "claude-code", null, "/accounts/b", token("bad label!", "relative/file"));
  node.run("c", "r", "pod.c", "codex", JSON.stringify({ CODEX_HOME: "not/absolute" }), null, null);
  node.run("d", "r", "pod.d", "codex", null, "/accounts/d-claude", null);
  node.run("e", "q", "pod.e", "claude-code", "{not json", null, "{also not json");
  node.run("f", "q", "pod.f", "pi", null, null, null);
  return db;
}

describe("batch seat home and token readers", () => {
  it("give each seat exactly what the per-seat readers give", () => {
    const db = seeded();
    const ids = ["a", "b", "c", "d", "e", "f", "missing"];
    const homeOf = seatRuntimeHomeReader(db, ids), tokenOf = claudeSeatTokenRefReader(db, ids);
    for (const id of ids) {
      for (const runtime of ["claude-code", "codex", "pi"] as HomeRuntime[]) {
        expect(homeOf(id, runtime), `${id} ${runtime}`).toEqual(seatRuntimeHome(db, id, runtime));
      }
      expect(tokenOf(id), id).toEqual(readClaudeSeatTokenRef(db, id));
    }
    // The fixture covers each kind of answer.
    expect(homeOf("a", "claude-code")).toEqual({ home: "/member/claude", source: "member" });
    expect(homeOf("b", "claude-code")).toEqual({ home: "/accounts/b", source: "account-switch" });
    expect(homeOf("c", "codex")).toEqual({ ignored: { source: "member", value: "not/absolute" } });
    expect(homeOf("d", "codex")).toEqual({ home: "/accounts/d-claude", source: "account-switch" });
    expect(tokenOf("a")).toEqual({ label: "work", tokenFile: "/tokens/work" });
    expect(tokenOf("b")).toBeNull();
  });

  it("raise the per-seat reader's error for an invalid stored account home, when that seat is asked for", () => {
    const db = seeded();
    db.prepare("UPDATE nodes SET account_home = 'relative/home' WHERE id = 'a'").run();
    const homeOf = seatRuntimeHomeReader(db, ["a", "c"]);
    expect(homeOf("c", "codex")).toEqual(seatRuntimeHome(db, "c", "codex"));
    expect(() => seatRuntimeHome(db, "a", "claude-code")).toThrow(/account-home selection is invalid/);
    expect(() => homeOf("a", "claude-code")).toThrow(/account-home selection is invalid/);
  });

  it("read the provider model's seat homes and tokens in statements that don't grow with the seats", async () => {
    const pragmas = async (extraSeats: number) => {
      const db = seeded();
      const node = db.prepare("INSERT INTO nodes(id,rig_id,logical_id,runtime) VALUES(?,?,?,'claude-code')");
      const session = db.prepare("INSERT INTO sessions(id,node_id,session_name,status,created_at) VALUES(?,?,?,'running','2026-01-01')");
      const binding = db.prepare("INSERT INTO bindings(id,node_id,tmux_session,attachment_type) VALUES(?,?,?,'tmux')");
      for (const id of ["a", "b", "c", "d", "e", "f"]) {
        const name = `pod-${id}@${id === "e" || id === "f" ? "other" : "team"}`;
        session.run(`s-${id}`, id, name); binding.run(`b-${id}`, id, name);
      }
      for (let i = 0; i < extraSeats; i++) {
        node.run(`x${i}`, "r", `pod.x${i}`); session.run(`s-x${i}`, `x${i}`, `pod-x${i}@team`); binding.run(`b-x${i}`, `x${i}`, `pod-x${i}@team`);
      }
      const service = new ProviderServiceImpl({ db, listRigs: () => [{ id: "r" }, { id: "q" }] } as never);
      const prepare = db.prepare;
      let count = 0;
      db.prepare = function (sql: string) { if (sql === "PRAGMA table_info(nodes)") count++; return prepare.call(this, sql); } as typeof db.prepare;
      try { await service.getReadModel(); } finally { db.prepare = prepare; }
      return count;
    };
    expect(await pragmas(20)).toBe(await pragmas(0));
  });
});
