// OPR.0.4.6.MH1 FR-1 extension (issue #2128) — the `rig host edit` and
// `rig host remove` COMMANDS themselves: flag→field mapping, the id+transport
// fixed rule surfacing as loud CLI errors, empty-string clearing, plain
// selection notices (never a silent switch), and the --json shape.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { Command } from "commander";
import { hostCommand, stagedRowsFromDaemon, type DoctorDeps } from "../src/commands/host.js";
import { addHostEntry, loadHostRegistry } from "../src/host-registry.js";

describe("rig host edit / rig host remove (issue #2128 command path)", () => {
  let dir: string;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "hostedit-"));
    savedEnv = {};
    for (const k of ["OPENRIG_HOME", "RIGGED_HOME", "OPENRIG_URL", "RIGGED_URL", "OPENRIG_HOST_SELECTED"]) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    process.env.OPENRIG_HOME = dir;
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  async function capture(fn: () => Promise<void>): Promise<{ out: string[]; err: string[]; exitCode: number | undefined }> {
    const out: string[] = []; const err: string[] = [];
    const ol = console.log; const oe = console.error; const oc = process.exitCode;
    process.exitCode = undefined;
    console.log = (...a: unknown[]) => out.push(a.join(" "));
    console.error = (...a: unknown[]) => err.push(a.join(" "));
    let exitCode: number | undefined;
    try {
      await fn();
      exitCode = process.exitCode as number | undefined;
    } finally {
      console.log = ol;
      console.error = oe;
      process.exitCode = oc;
    }
    return { out, err, exitCode };
  }

  function run(argv: string[], deps?: Partial<DoctorDeps>) {
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(hostCommand(deps as DoctorDeps | undefined));
    return prog.parseAsync(["node", "rig", "host", ...argv]);
  }

  function seed() {
    expect(addHostEntry({ id: "vm-a", transport: "ssh", target: "vm-a.local", user: "admin", notes: "old" }).ok).toBe(true);
    expect(addHostEntry({ id: "h1", transport: "http", url: "http://h1:7433", bearer_env: "H1_TOKEN" }).ok).toBe(true);
  }

  it("edit changes fields through the writer; id+transport stay fixed", async () => {
    seed();
    const { out, exitCode } = await capture(() => run(["edit", "vm-a", "--target", "vm-b.local", "--user", "bob"]));
    expect(exitCode).toBeUndefined();
    const loaded = loadHostRegistry();
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) throw new Error(loaded.error);
    const entry = loaded.registry.hosts.find(h => h.id === "vm-a");
    expect(entry).toMatchObject({ id: "vm-a", transport: "ssh", target: "vm-b.local", user: "bob" });
    expect(out.join("\n")).toContain("Updated host 'vm-a'");
  });

  it("edit clears an optional field with an empty string", async () => {
    seed();
    const { exitCode } = await capture(() => run(["edit", "vm-a", "--user", ""]));
    expect(exitCode).toBeUndefined();
    const loaded = loadHostRegistry();
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) throw new Error(loaded.error);
    const entry = loaded.registry.hosts.find(h => h.id === "vm-a")!;
    expect(entry.user).toBeUndefined();
    expect(entry.notes).toBe("old");
  });

  it("add and edit set a headers file on an http host, and an empty string clears it", async () => {
    seed();
    const added = await capture(() => run(["add", "--id", "gw", "--transport", "http", "--url", "https://gw.example", "--headers-file", "/secrets/gw.headers"]));
    expect(added.exitCode).toBeUndefined();
    const read = (id: string) => { const loaded = loadHostRegistry(); if (!loaded.ok) throw new Error(loaded.error); return loaded.registry.hosts.find(h => h.id === id) as Record<string, unknown>; };
    expect(read("gw")).toMatchObject({ transport: "http", url: "https://gw.example", headers_file: "/secrets/gw.headers" });
    expect((await capture(() => run(["edit", "h1", "--headers-file", "/secrets/h1.headers"]))).exitCode).toBeUndefined();
    expect(read("h1")).toMatchObject({ headers_file: "/secrets/h1.headers", bearer_env: "H1_TOKEN" });
    expect((await capture(() => run(["edit", "h1", "--headers-file", ""]))).exitCode).toBeUndefined();
    expect(read("h1")).not.toHaveProperty("headers_file");
  });

  it("edit sets typing_off on an http host from a comma list, keeps it through another edit, and an empty string clears it", async () => {
    seed();
    const read = (id: string) => { const loaded = loadHostRegistry(); if (!loaded.ok) throw new Error(loaded.error); return loaded.registry.hosts.find(h => h.id === id) as Record<string, unknown>; };
    expect((await capture(() => run(["edit", "h1", "--typing-off", "lead-desk@team, infra-admin@team"]))).exitCode).toBeUndefined();
    expect(read("h1")).toMatchObject({ typing_off: ["lead-desk@team", "infra-admin@team"], bearer_env: "H1_TOKEN" });
    expect((await capture(() => run(["edit", "h1", "--notes", "the main machine"]))).exitCode).toBeUndefined();
    expect(read("h1")).toMatchObject({ typing_off: ["lead-desk@team", "infra-admin@team"], notes: "the main machine" });
    const listed = await capture(() => run(["list", "--json"], { tcpProbe: async () => false }));
    expect((JSON.parse(listed.out.join("\n")) as Array<Record<string, unknown>>).find((h) => h.id === "h1")).toMatchObject({ typing_off: ["lead-desk@team", "infra-admin@team"] });
    expect((await capture(() => run(["edit", "h1", "--typing-off", ""]))).exitCode).toBeUndefined();
    expect(read("h1")).not.toHaveProperty("typing_off");
    // An ssh host relays no input, so it doesn't take the field.
    const refused = await capture(() => run(["edit", "vm-a", "--typing-off", "lead-desk@team"]));
    expect(refused.exitCode).toBe(1);
    expect(refused.err.join(" ")).toContain("typing_off");
  });

  // Red before: the help said only "whose input this machine's daemon doesn't relay", and a direct rig send --host to an
  // http entry, which isn't relayed, delivered while the seat was listed with nothing telling the person why.
  it("--typing-off's help names the relay it covers and the direct rig send --host it doesn't", () => {
    const edit = hostCommand().commands.find((c) => c.name() === "edit")!;
    const help = edit.options.find((o) => o.long === "--typing-off")!.description;
    expect(help).toContain("It covers what goes through this daemon's relay: typing and sends from Studio, and every --host verb to a machine that dials in.");
    expect(help).toContain("A rig send --host (or rig_send with a host) from here to an http entry goes from the CLI straight to that machine's daemon, outside the relay, so this list doesn't stop it");
  });

  it("edit on an unknown id is exit 1 naming the known ids", async () => {
    seed();
    const { err, exitCode } = await capture(() => run(["edit", "nope", "--target", "x"]));
    expect(exitCode).toBe(1);
    expect(err.join("\n")).toContain("unknown host id 'nope'");
    expect(err.join("\n")).toContain("vm-a");
  });

  it("edit with NO flags is refused (nothing to change)", async () => {
    seed();
    const { err, exitCode } = await capture(() => run(["edit", "vm-a"]));
    expect(exitCode).toBe(1);
    expect(err.join("\n")).toMatch(/no changes/i);
  });

  it("edit refuses a field that is not editable for the transport", async () => {
    seed();
    const { err, exitCode } = await capture(() => run(["edit", "vm-a", "--url", "http://x"]));
    expect(exitCode).toBe(1);
    expect(err.join("\n")).toContain("not editable");
    const { err: err2, exitCode: code2 } = await capture(() => run(["edit", "h1", "--target", "somewhere"]));
    expect(code2).toBe(1);
    expect(err2.join("\n")).toContain("not editable");
  });

  it("edit of the SELECTED host says so plainly (selection unchanged)", async () => {
    seed();
    process.env.OPENRIG_HOST_SELECTED = "vm-a";
    const { out, exitCode } = await capture(() => run(["edit", "vm-a", "--notes", "moved"]));
    expect(exitCode).toBeUndefined();
    const joined = out.join("\n");
    expect(joined).toContain("selected host");
    expect(joined).toContain("selection");
    expect(process.env.OPENRIG_HOST_SELECTED).toBe("vm-a"); // never a silent switch
  });

  it("remove deletes only the entry and reports it plainly", async () => {
    seed();
    const { out, exitCode } = await capture(() => run(["remove", "vm-a"]));
    expect(exitCode).toBeUndefined();
    const loaded = loadHostRegistry();
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) throw new Error(loaded.error);
    expect(loaded.registry.hosts.map(h => h.id)).toEqual(["h1"]);
    expect(out.join("\n")).toContain("Removed host 'vm-a'");
  });

  it("remove of an unknown id is exit 1 naming known ids", async () => {
    seed();
    const { err, exitCode } = await capture(() => run(["remove", "nope"]));
    expect(exitCode).toBe(1);
    expect(err.join("\n")).toContain("unknown host id 'nope'");
  });

  it("remove of the SELECTED host shows the dangling selection plainly — never a silent switch", async () => {
    seed();
    process.env.OPENRIG_HOST_SELECTED = "vm-a";
    const { out, exitCode } = await capture(() => run(["remove", "vm-a"]));
    expect(exitCode).toBeUndefined();
    const joined = out.join("\n");
    expect(joined).toContain("was the selected host");
    expect(joined).toContain("rig host select");
    expect(process.env.OPENRIG_HOST_SELECTED).toBe("vm-a"); // selection untouched
    expect(fs.existsSync(path.join(dir, "secrets"))).toBe(false); // no credential state touched
  });

  it("--json emits one parseable object with ok + entry", async () => {
    seed();
    const { out, exitCode } = await capture(() => run(["edit", "h1", "--notes", "n", "--json"]));
    expect(exitCode).toBeUndefined();
    const parsed = JSON.parse(out.join("\n")) as { ok: boolean; entry: { id: string; notes: string } };
    expect(parsed.ok).toBe(true);
    expect(parsed.entry).toMatchObject({ id: "h1", notes: "n" });
    const { out: out2, exitCode: code2 } = await capture(() => run(["remove", "h1", "--json"]));
    expect(code2).toBeUndefined();
    const parsed2 = JSON.parse(out2.join("\n")) as { ok: boolean; entry: { id: string } };
    expect(parsed2.ok).toBe(true);
    expect(parsed2.entry.id).toBe("h1");
  });

  it("edit on a MISSING registry is exit 1 with the loader's message", async () => {
    const { err, exitCode } = await capture(() => run(["edit", "vm-a", "--target", "x"]));
    expect(exitCode).toBe(1);
    expect(err.join("\n")).toContain("host registry not found");
  });
  // #4345: ending pull delivery warns when rows still wait for the receiver. It never stops the edit.
  describe("edit that ends pull delivery", () => {
    const pullEntry = () => expect(addHostEntry({ id: "vm-p", transport: "ssh", target: "vm-p.local", queue_delivery: "pull" }).ok).toBe(true);
    const entryOf = (id: string) => {
      const loaded = loadHostRegistry();
      if (!loaded.ok) throw new Error(loaded.error);
      return loaded.registry.hosts.find(h => h.id === id) as { queue_delivery?: string } | undefined;
    };

    it("warns with the count while rows wait, applies the edit, and names the command that restores it", async () => {
      pullEntry();
      const asked: string[] = [];
      const { out, exitCode } = await capture(() => run(["edit", "vm-p", "--queue-delivery", ""], { stagedRowsFor: async (r) => { asked.push(r); return 3; } }));
      expect(exitCode).toBeUndefined();
      expect(asked).toEqual(["vm-p"]);
      expect(entryOf("vm-p")?.queue_delivery).toBeUndefined();
      const text = out.join("\n");
      expect(text).toContain("Updated host 'vm-p'");
      expect(text).toContain("warning: 3 staged rows still wait for 'vm-p' to pull. They stay staged here");
      expect(text).toContain("rig host edit vm-p --queue-delivery pull");
    });

    it("says 'row' for one row", async () => {
      pullEntry();
      const { out } = await capture(() => run(["edit", "vm-p", "--queue-delivery", ""], { stagedRowsFor: async () => 1 }));
      expect(out.join("\n")).toContain("warning: 1 staged row still waits for 'vm-p' to pull. It stays staged here");
    });

    it("prints no warning when nothing waits", async () => {
      pullEntry();
      const { out, exitCode } = await capture(() => run(["edit", "vm-p", "--queue-delivery", ""], { stagedRowsFor: async () => 0 }));
      expect(exitCode).toBeUndefined();
      expect(entryOf("vm-p")?.queue_delivery).toBeUndefined();
      expect(out.join("\n")).not.toContain("warning");
    });

    it("a count that can't be read doesn't stop the edit, and says so", async () => {
      pullEntry();
      const { out, exitCode } = await capture(() => run(["edit", "vm-p", "--queue-delivery", ""], { stagedRowsFor: async () => null }));
      expect(exitCode).toBeUndefined();
      expect(entryOf("vm-p")?.queue_delivery).toBeUndefined();
      expect(out.join("\n")).toContain("warning: couldn't check whether rows are still staged for 'vm-p'");
    });

    it("counts only for an edit that ends pull delivery", async () => {
      pullEntry();
      expect(addHostEntry({ id: "vm-q", transport: "ssh", target: "vm-q.local" }).ok).toBe(true);
      const asked: string[] = [];
      const stagedRowsFor = async (r: string) => { asked.push(r); return 2; };
      await capture(() => run(["edit", "vm-p", "--notes", "still pulling"], { stagedRowsFor }));
      await capture(() => run(["edit", "vm-q", "--notes", "never pulled"], { stagedRowsFor }));
      const { out } = await capture(() => run(["edit", "vm-p", "--queue-delivery", "pull"], { stagedRowsFor }));
      expect(asked).toEqual([]);
      expect(out.join("\n")).not.toContain("warning");
    });

    it("--json carries the count and the warning in the one object", async () => {
      pullEntry();
      const { out } = await capture(() => run(["edit", "vm-p", "--queue-delivery", "", "--json"], { stagedRowsFor: async () => 2 }));
      const parsed = JSON.parse(out.join("\n")) as { ok: boolean; stagedRows: number; warning: string };
      expect(parsed).toMatchObject({ ok: true, stagedRows: 2 });
      expect(parsed.warning).toContain("2 staged rows still wait for 'vm-p'");
    });
  });

  describe("the staged-row count read from the daemon (#4345)", () => {
    const page = (items: string[], nextAfter: string | null) => ({ status: 200, data: { items: items.map((receiver) => ({ receiver })), nextAfter } });
    const client = (replies: Array<{ status: number; data: unknown }>, local = true) => {
      const paths: string[] = [];
      return { paths, isLocalInstance: async () => local, get: (async (p: string) => { paths.push(p); const r = replies.shift(); if (!r) throw new Error("no reply"); return r; }) as never };
    };

    it("counts the awaiting rows for the receiver across pages, ignoring other receivers", async () => {
      const c = client([page(["vm-p", "other", "vm-p"], "qitem-3"), page(["vm-p"], null)]);
      expect(await stagedRowsFromDaemon("vm-p", c)).toBe(3);
      expect(c.paths[0]).toContain("/api/queue/pull/staged?");
      expect(c.paths[0]).toContain("state=awaiting-pull");
      expect(c.paths[0]).not.toContain("for=");
      expect(c.paths[1]).toContain("after=qitem-3");
    });

    it.each([
      ["a row without a receiver", client([{ status: 200, data: { items: [{ receiver: "vm-p" }, {}], nextAfter: null } }])],
      ["a row that isn't an object", client([{ status: 200, data: { items: [null], nextAfter: null } }])],
      ["a cursor that isn't text", client([{ status: 200, data: { items: [{ receiver: "vm-p" }], nextAfter: 5 } }])],
      ["an empty cursor, which would read the first page again", client([page(["vm-p"], ""), page(["vm-p"], null)])],
      ["a cursor that is blank once trimmed, which the daemon reads as none", client([page(["vm-p"], "  "), page(["vm-p"], null)])],
      ["a full page that names no cursor", client([page(Array.from({ length: 1000 }, () => "other"), null), page(["vm-p"], null)])],
      ["a full page that has no cursor field", client([{ status: 200, data: { items: Array.from({ length: 1000 }, () => ({ receiver: "other" })) } }])],
    ])("is unknown (null) for %s, not a partial total", async (_case, c) => {
      expect(await stagedRowsFromDaemon("vm-p", c)).toBeNull();
    });

    it("a short last page without a cursor ends the count, and a field-less short page does too", async () => {
      expect(await stagedRowsFromDaemon("vm-p", client([{ status: 200, data: { items: [{ receiver: "vm-p" }] } }]))).toBe(1);
    });

    it("is unknown (null) when the client can't even be built, so an applied edit still reports", async () => {
      fs.writeFileSync(path.join(dir, "config.json"), "{ not json");
      expect(await stagedRowsFromDaemon("vm-p")).toBeNull();
    });

    it.each([
      ["a daemon that isn't this home's own", client([page(["vm-p"], null)], false)],
      ["a refused listing", client([{ status: 404, data: { error: "pull_staging_unsupported" } }])],
      ["an unreadable answer", client([{ status: 200, data: {} }])],
      ["a daemon that doesn't answer", client([])],
    ])("is unknown (null) for %s", async (_case, c) => {
      expect(await stagedRowsFromDaemon("vm-p", c)).toBeNull();
    });
  });
});
