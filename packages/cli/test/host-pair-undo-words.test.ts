// rig host pair's failure lines say what its undo did: the token file it wrote was removed, or it was left because by then it held
// another writer's bytes. Here another writer replaces the file between pairing's write and its undo, so the undo keeps it, and the
// line must not say the file was removed.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { Command } from "commander";

const OTHER = "another writer's token\n";
const fail = vi.hoisted(() => ({ at: "" as "" | "marker" | "registry" }));
vi.mock("../src/host-registry.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/host-registry.js")>();
  return {
    ...real,
    recordPairingTokenFile: (f: string, b: Buffer) => {
      if (fail.at === "marker") { fs.writeFileSync(f, OTHER); throw new Error("marker blocked"); }
      return real.recordPairingTokenFile(f, b);
    },
    addHostEntry: (e: Parameters<typeof real.addHostEntry>[0]) => {
      if (fail.at === "registry") { fs.writeFileSync(e.bearer_file as string, OTHER); return { ok: false as const, error: "registry blocked" }; }
      return real.addHostEntry(e);
    },
  };
});
const { hostCommand } = await import("../src/commands/host.js");

const approved = () => ({
  run: async () => ({ ok: true, stdout: "", stderr: "", exitCode: 0 }) as never,
  httpGet: async () => ({ status: 200, body: JSON.stringify({ status: "approved", token: "issued-bearer" }) }),
  httpPost: async () => ({ status: 200, body: JSON.stringify({ pairId: "p-1", code: "424242", approvalQitemId: "qitem-1" }) }),
  tcpProbe: async () => "open" as const,
});
async function pair() {
  const err: string[] = [], oe = console.error, ol = console.log, oc = process.exitCode;
  process.exitCode = undefined; console.error = (...a: unknown[]) => err.push(a.join(" ")); console.log = () => {};
  try { const p = new Command(); p.exitOverride(); p.addCommand(hostCommand(approved() as never)); await p.parseAsync(["node", "rig", "host", "pair", "vps-a:7433", "--id", "vps-a", "--timeout", "10"]); }
  finally { console.error = oe; console.log = ol; }
  const exitCode = process.exitCode as number | undefined; process.exitCode = oc;
  return { err: err.join("\n"), exitCode };
}

describe("rig host pair's failure lines say what the undo did", () => {
  let dir: string, saved: string | undefined;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "pair-undo-words-")); saved = process.env.OPENRIG_HOME; process.env.OPENRIG_HOME = dir; });
  afterEach(() => { fail.at = ""; if (saved === undefined) delete process.env.OPENRIG_HOME; else process.env.OPENRIG_HOME = saved; fs.rmSync(dir, { recursive: true, force: true }); });
  const token = () => path.join(dir, "secrets", "host-vps-a.token");

  it.each(["marker", "registry"] as const)("%s failure with another writer's file in place: kept, and never said to be removed", async (at) => {
    fail.at = at;
    const r = await pair();
    expect(r.exitCode).toBe(1);
    expect(r.err).toContain(`The token file at ${token()} no longer holds this request's token`);
    expect(r.err).toContain("so it was left as it is");
    expect(r.err).not.toContain("was removed");
    expect(fs.readFileSync(token(), "utf8")).toBe(OTHER);
  });

  it("a marker failure with pairing's own file still there: removed, and said so", async () => {
    fs.mkdirSync(`${token()}.paired/blocker`, { recursive: true });   // the real marker write fails on a non-empty folder
    const r = await pair();
    expect(r.exitCode).toBe(1);
    expect(r.err).toContain("The token file (created by this request) was removed, so nothing persisted; pair again.");
    expect(fs.existsSync(token())).toBe(false);
  });
});
