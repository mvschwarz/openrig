// the CLI's registry twin takes a machine that dials in (transport: reverse) exactly as the daemon's does, keeps it through a
// rewrite, and resolves it to this machine's own daemon's relay for it (/api/hosts/<id>/via), so every --host verb reaches it with no
// address of its own and no parallel transport.
import { afterEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { hostCommand } from "../src/commands/host.js";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addHostEntry, loadHostRegistry, resolveHost, reverseViaLocalDaemon, validateHostRegistry, isReverseEntry, allRegistryEntries } from "../src/host-registry.js";

const dirs: string[] = [];
const prevHome = process.env.OPENRIG_HOME;
const prevUrl = process.env.OPENRIG_URL, prevToken = process.env.OPENRIG_AUTH_BEARER_TOKEN, prevTerminal = process.env.OPENRIG_TERMINAL_BEARER_TOKEN;
afterEach(() => {
  if (prevTerminal === undefined) delete process.env.OPENRIG_TERMINAL_BEARER_TOKEN; else process.env.OPENRIG_TERMINAL_BEARER_TOKEN = prevTerminal;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  if (prevHome === undefined) delete process.env.OPENRIG_HOME; else process.env.OPENRIG_HOME = prevHome;
  if (prevUrl === undefined) delete process.env.OPENRIG_URL; else process.env.OPENRIG_URL = prevUrl;
  if (prevToken === undefined) delete process.env.OPENRIG_AUTH_BEARER_TOKEN; else process.env.OPENRIG_AUTH_BEARER_TOKEN = prevToken;
});

describe("the CLI registry twin: reverse entries", () => {
  it("validates them as the daemon does: no address, exactly one bearer", () => {
    const ok = validateHostRegistry({ hosts: [{ id: "mini", transport: "reverse", bearer_file: "/h/secrets/host-mini.token" }, { id: "vps", transport: "http", url: "http://vps:7433" }] }, "t");
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;
    expect(ok.registry.hosts.map((h) => h.id)).toEqual(["vps"]);
    expect(ok.registry.reverseHosts).toEqual([{ id: "mini", transport: "reverse", bearer_file: "/h/secrets/host-mini.token" }]);
    expect(allRegistryEntries(ok.registry).filter(isReverseEntry).map((e) => e.id)).toEqual(["mini"]);
    const bad = [
      { id: "m", transport: "reverse", bearer_env: "T", url: "http://m" },
      { id: "m", transport: "reverse", bearer_env: "T", target: "m" },
      { id: "m", transport: "reverse", bearer_env: "T", headers_file: "/h/headers/m.json" },   // never called: no extra request headers
      { id: "m", transport: "reverse" },
      { id: "m", transport: "reverse", bearer_env: "T", bearer_file: "/f" },
      { id: "m", transport: "reverse", bearer_env: "" },
    ];
    for (const entry of bad) expect(validateHostRegistry({ hosts: [entry] }, "t").ok, JSON.stringify(entry)).toBe(false);
  });

  it("resolves one to this machine's daemon relay, with this daemon's own bearer when it has one", () => {
    const home = mkdtempSync(join(tmpdir(), "reverse-resolve-")); dirs.push(home); process.env.OPENRIG_HOME = home;
    process.env.OPENRIG_URL = "http://127.0.0.1:7433";
    delete process.env.OPENRIG_AUTH_BEARER_TOKEN; delete process.env.OPENRIG_TERMINAL_BEARER_TOKEN;
    const v = validateHostRegistry({ hosts: [{ id: "mini", hostId: "host-abc12345", transport: "reverse", bearer_file: "/h/secrets/host-mini.token" }] }, "t");
    if (!v.ok) throw new Error(v.error);
    expect(resolveHost(v.registry, "mini")).toEqual({ ok: true, host: { id: "mini", hostId: "host-abc12345", transport: "http", url: "http://127.0.0.1:7433/api/hosts/mini/via" } });
    expect(resolveHost(v.registry, "host-abc12345")).toMatchObject({ ok: true, host: { id: "mini" } });
    process.env.OPENRIG_AUTH_BEARER_TOKEN = "home-operator";
    expect(reverseViaLocalDaemon({ id: "mini", transport: "reverse", bearer_file: "/f" }, "http://127.0.0.1:9/")).toEqual({
      id: "mini", transport: "http", url: "http://127.0.0.1:9/api/hosts/mini/via", bearer_env: "OPENRIG_AUTH_BEARER_TOKEN" });
    expect(resolveHost(v.registry, "nope")).toMatchObject({ ok: false });
    expect((resolveHost(v.registry, "nope") as { error: string }).error).toContain("mini");
  });

  it("looks an id up across both collections before any join key, and learned bindings reach reverse entries", () => {
    const home = mkdtempSync(join(tmpdir(), "reverse-order-")); dirs.push(home); process.env.OPENRIG_HOME = home;
    process.env.OPENRIG_URL = "http://127.0.0.1:7433";
    delete process.env.OPENRIG_AUTH_BEARER_TOKEN; delete process.env.OPENRIG_TERMINAL_BEARER_TOKEN;
    const v = validateHostRegistry({ hosts: [{ id: "vps", hostId: "mini", transport: "http", url: "http://vps:7433" }, { id: "mini", transport: "reverse", bearer_file: "/f" }] }, "t");
    if (!v.ok) throw new Error(v.error);
    expect(resolveHost(v.registry, "mini")).toMatchObject({ ok: true, host: { id: "mini", url: "http://127.0.0.1:7433/api/hosts/mini/via" } });
    expect(resolveHost(v.registry, "host-learned1", { mini: { hostId: "host-learned1" } })).toMatchObject({ ok: true, host: { id: "mini" } });
    expect(resolveHost(v.registry, "host-learned1", { vps: { hostId: "host-learned1" }, mini: { hostId: "host-learned1" } })).toMatchObject({ ok: true, host: { id: "vps" } });
  });

  it("lists a machine that dials in, in JSON and as text, without probing it", async () => {
    const home = mkdtempSync(join(tmpdir(), "reverse-list-")); dirs.push(home); process.env.OPENRIG_HOME = home;
    writeFileSync(join(home, "hosts.yaml"), "hosts:\n  - id: mini\n    transport: reverse\n    bearer_file: /h/secrets/host-mini.token\n");
    process.env.OPENRIG_URL = "http://127.0.0.1:9";   // no daemon answers: the channel's state reads "unknown"
    const out = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const run = async (...argv: string[]) => { const p = new Command(); p.addCommand(hostCommand()); await p.parseAsync(["node", "rig", "host", "list", ...argv]); };
      await run("--json");
      expect(JSON.parse(String(out.mock.calls[0]?.[0]))).toEqual([expect.objectContaining({ id: "mini", transport: "reverse", status: "unknown", hostId: null })]);
      out.mockClear();
      await run();
      const text = out.mock.calls.map((c) => String(c[0])).join("\n");
      expect(text).not.toContain("No hosts registered");
      expect(text).toMatch(/mini\s.*reverse\s.*\(dials in\)\s.*unknown\s.*file:\/h\/secrets\//);
    } finally { out.mockRestore(); }
  });

  it("keeps a reverse entry through a rewrite (rig host add), and its id stays taken", () => {
    const dir = mkdtempSync(join(tmpdir(), "cli-reverse-")); dirs.push(dir);
    const path = join(dir, "hosts.yaml");
    writeFileSync(path, "hosts:\n  - id: mini\n    transport: reverse\n    bearer_file: /h/secrets/host-mini.token\n");
    expect(addHostEntry({ id: "vps", transport: "http", url: "http://vps:7433" }, path).ok).toBe(true);
    expect(readFileSync(path, "utf8")).toContain("transport: reverse");
    expect(addHostEntry({ id: "mini", transport: "http", url: "http://x" }, path).ok).toBe(false);
    const loaded = loadHostRegistry(path);
    expect(loaded.ok && loaded.registry.reverseHosts?.map((r) => r.id)).toEqual(["mini"]);
  });
});
