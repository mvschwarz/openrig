// #3269 — queue delivery by pull, the registry half. A host that receives queue rows by pulling them
// is declared in hosts.yaml two ways: an address-less pull receiver (`queue_delivery: pull`, no
// transport), validated into `pullReceivers` so no transport consumer ever sees it, or
// `queue_delivery: pull` on an ordinary ssh/http entry. The pulling side opts in on an ssh entry
// with `queue_pull: true` (+ optional `queue_pull_as`).
//
// The daemon twins mirror the validator and writers; parity is pinned in
// packages/daemon/test/hosts-registry-parity.test.ts.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { Command } from "commander";
import { parse as parseYaml } from "yaml";
import { hostCommand } from "../src/commands/host.js";
import {
  addHostEntry,
  loadHostRegistry,
  removeHostEntry,
  resolvePullReceiver,
  updateHostEntry,
  validateHostRegistry,
  type HostRegistry,
} from "../src/host-registry.js";

const SRC = "/fixture/hosts.yaml";

describe("validateHostRegistry: queue delivery by pull", () => {
  it("parses an address-less pull receiver into pullReceivers, never into hosts", () => {
    const r = validateHostRegistry({ hosts: [
      { id: "vm-a", transport: "ssh", target: "vm-a.local" },
      { id: "laptop", hostId: "host-1234abcd", queue_delivery: "pull", notes: "my laptop" },
      { id: "phone", queue_delivery: "pull" },
    ] }, SRC);
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error(r.error);
    expect(r.registry.hosts.map((h) => h.id)).toEqual(["vm-a"]);
    expect(r.registry.pullReceivers).toEqual([
      { id: "laptop", hostId: "host-1234abcd", queue_delivery: "pull", notes: "my laptop" },
      { id: "phone", queue_delivery: "pull" },
    ]);
  });

  it("always returns pullReceivers, empty when the file declares none", () => {
    const r = validateHostRegistry({ hosts: [{ id: "vm-a", transport: "ssh", target: "a" }] }, SRC);
    expect(r.ok && r.registry.pullReceivers).toEqual([]);
  });

  it("keeps queue_delivery on ssh and http entries, and queue_pull/queue_pull_as on ssh", () => {
    const r = validateHostRegistry({ hosts: [
      { id: "vps", transport: "http", url: "http://vps:7433", queue_delivery: "pull" },
      { id: "sender", transport: "ssh", target: "sender.local", queue_pull: true, queue_pull_as: "laptop" },
      { id: "both", transport: "ssh", target: "b", queue_delivery: "pull", queue_pull: true },
    ] }, SRC);
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error(r.error);
    expect(r.registry.hosts).toEqual([
      { id: "vps", transport: "http", url: "http://vps:7433", queue_delivery: "pull" },
      { id: "sender", transport: "ssh", target: "sender.local", queue_pull: true, queue_pull_as: "laptop" },
      { id: "both", transport: "ssh", target: "b", queue_delivery: "pull", queue_pull: true },
    ]);
  });

  it("drops queue_pull: false, which says the same as no key", () => {
    const r = validateHostRegistry({ hosts: [{ id: "s", transport: "ssh", target: "s", queue_pull: false }] }, SRC);
    expect(r.ok && r.registry.hosts[0]).toEqual({ id: "s", transport: "ssh", target: "s" });
  });

  it("an http entry may pull too (over its url, with its bearer): queue_pull and queue_pull_as are kept", () => {
    const r = validateHostRegistry({ hosts: [{ id: "h", transport: "http", url: "http://h", bearer_env: "H_TOKEN", queue_pull: true, queue_pull_as: "me" }] }, SRC);
    expect(r.ok && r.registry.hosts[0]).toEqual({ id: "h", transport: "http", url: "http://h", bearer_env: "H_TOKEN", queue_pull: true, queue_pull_as: "me" });
  });

  const REFUSALS: Array<{ label: string; entry: Record<string, unknown>; error: string }> = [
    ...["target", "url", "user", "bearer_env", "bearer_file"].map((key) => ({
      label: `pull receiver with an address field (${key})`,
      entry: { id: "laptop", queue_delivery: "pull", [key]: "x" },
      error: `hosts[0].${key}: a pull receiver (queue_delivery: pull, no transport) has no address, because it is never called. An address belongs on an ssh or http entry.`,
    })),
    { label: "queue_pull on a pull receiver", entry: { id: "laptop", queue_delivery: "pull", queue_pull: true },
      error: "hosts[0].queue_pull: only an ssh or http entry can pull queue rows from its host (the pull runs over ssh, or over http with the entry's bearer)" },
    { label: "queue_pull_as on a pull receiver", entry: { id: "laptop", queue_delivery: "pull", queue_pull_as: "me" },
      error: "hosts[0].queue_pull_as: only an ssh or http entry can pull queue rows from its host (the pull runs over ssh, or over http with the entry's bearer)" },
    { label: "queue_pull_as without queue_pull", entry: { id: "s", transport: "ssh", target: "s", queue_pull_as: "me" },
      error: "hosts[0].queue_pull_as: needs queue_pull: true (it names this host on that host for the pull)" },
    { label: "queue_pull_as with queue_pull: false", entry: { id: "s", transport: "ssh", target: "s", queue_pull: false, queue_pull_as: "me" },
      error: "hosts[0].queue_pull_as: needs queue_pull: true" },
    { label: "non-boolean queue_pull", entry: { id: "s", transport: "ssh", target: "s", queue_pull: "yes" },
      error: "hosts[0].queue_pull: optional, but if present must be true or false" },
    { label: "empty queue_pull_as", entry: { id: "s", transport: "ssh", target: "s", queue_pull: true, queue_pull_as: " " },
      error: "hosts[0].queue_pull_as: optional, but if present must be a non-empty string" },
    { label: "reserved queue_pull_as", entry: { id: "s", transport: "ssh", target: "s", queue_pull: true, queue_pull_as: "local" },
      error: "hosts[0].queue_pull_as: 'local' is a reserved host id" },
    { label: "path-bearing queue_pull_as", entry: { id: "s", transport: "ssh", target: "s", queue_pull: true, queue_pull_as: "a/b" },
      error: "hosts[0].queue_pull_as: 'a/b' is not a valid host id" },
    { label: "queue_delivery other than pull", entry: { id: "h", transport: "http", url: "http://h", queue_delivery: "push" },
      error: `hosts[0].queue_delivery: optional, but if present must be "pull" (got "push")` },
    { label: "no transport and no queue_delivery names both forms", entry: { id: "x", target: "x" },
      error: "hosts[0].transport: must be one of http, ssh (got undefined); a host that receives queue rows by pull has no transport and sets queue_delivery: pull instead" },
    { label: "reserved pull receiver id", entry: { id: "kernel", queue_delivery: "pull" },
      error: "hosts[0].id: 'kernel' is a reserved host id" },
    { label: "path-bearing pull receiver hostId", entry: { id: "laptop", hostId: "a/b", queue_delivery: "pull" },
      error: "hosts[0].hostId: 'a/b' is not a valid host id" },
  ];
  for (const f of REFUSALS) {
    it(`refuses ${f.label}`, () => {
      const r = validateHostRegistry({ hosts: [f.entry] }, SRC);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toContain(f.error);
    });
  }

  it("keeps a present-but-unknown transport's error free of the pull hint", () => {
    const r = validateHostRegistry({ hosts: [{ id: "x", transport: "carrier-pigeon" }] }, SRC);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe(`host registry at ${SRC}: hosts[0].transport: must be one of http, ssh (got "carrier-pigeon")`);
  });

  it("refuses an id shared by a transport entry and a pull receiver, in either order", () => {
    for (const hosts of [
      [{ id: "laptop", transport: "ssh", target: "a" }, { id: "laptop", queue_delivery: "pull" }],
      [{ id: "laptop", queue_delivery: "pull" }, { id: "laptop", transport: "ssh", target: "a" }],
    ]) {
      const r = validateHostRegistry({ hosts }, SRC);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toContain("hosts[1].id: duplicate host id 'laptop'");
    }
  });
});

describe("resolvePullReceiver: the pull entry a queue destination host token names", () => {
  const registry: HostRegistry = {
    hosts: [
      { id: "vm-a", hostId: "host-aaaa", transport: "ssh", target: "vm-a.local" },
      { id: "vps", hostId: "host-vvvv", transport: "http", url: "http://vps:7433", queue_delivery: "pull" },
      // A pushing entry whose id is another entry's hostId: the id match wins, as in resolveHost.
      { id: "host-llll", transport: "ssh", target: "x" },
    ],
    pullReceivers: [
      { id: "laptop", hostId: "host-llll", queue_delivery: "pull" },
      { id: "phone", hostId: "host-aaaa", queue_delivery: "pull" },
      { id: "tablet", hostId: "host-tttt", queue_delivery: "pull" },
    ],
  };

  it("matches a pull receiver by id and by hostId", () => {
    expect(resolvePullReceiver(registry, "laptop")).toEqual({ id: "laptop", hostId: "host-llll", entry: registry.pullReceivers![0] });
    expect(resolvePullReceiver(registry, "host-tttt")).toEqual({ id: "tablet", hostId: "host-tttt", entry: registry.pullReceivers![2] });
  });

  it("matches a transport entry that declares queue_delivery: pull, by id and by hostId", () => {
    expect(resolvePullReceiver(registry, "vps")?.entry).toBe(registry.hosts[1]);
    expect(resolvePullReceiver(registry, "host-vvvv")?.id).toBe("vps");
  });

  it("returns null for an ordinary entry or an unknown token", () => {
    expect(resolvePullReceiver(registry, "vm-a")).toBeNull();
    expect(resolvePullReceiver(registry, "nope")).toBeNull();
  });

  it("tries an id match across every entry before any hostId, and the first match decides", () => {
    // 'host-llll' is the id of a pushing ssh entry and the hostId of pull receiver 'laptop'.
    expect(resolvePullReceiver(registry, "host-llll")).toBeNull();
    // 'host-aaaa' is the hostId of pushing 'vm-a' (listed first) and of pull receiver 'phone'.
    expect(resolvePullReceiver(registry, "host-aaaa")).toBeNull();
  });

  it("accepts a registry literal with no pullReceivers key", () => {
    expect(resolvePullReceiver({ hosts: registry.hosts }, "vps")?.id).toBe("vps");
    expect(resolvePullReceiver({ hosts: registry.hosts }, "laptop")).toBeNull();
  });
});

describe("registry writers keep pull receivers", () => {
  let dir: string;
  let regPath: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "hostreg-pull-"));
    regPath = path.join(dir, "hosts.yaml");
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  function fileEntries(): Array<Record<string, unknown>> {
    return (parseYaml(fs.readFileSync(regPath, "utf8")) as { hosts: Array<Record<string, unknown>> }).hosts;
  }

  it("add accepts a raw pull receiver and writes it after the transport entries", () => {
    fs.writeFileSync(regPath, "hosts:\n  - id: laptop\n    queue_delivery: pull\n  - id: vm-a\n    transport: ssh\n    target: vm-a.local\n");
    const res = addHostEntry({ id: "phone", queue_delivery: "pull", notes: "pocket" }, regPath);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.error);
    expect(res.entry).toEqual({ id: "phone", queue_delivery: "pull", notes: "pocket" });
    expect(fileEntries()).toEqual([
      { id: "vm-a", transport: "ssh", target: "vm-a.local" },
      { id: "laptop", queue_delivery: "pull" },
      { id: "phone", queue_delivery: "pull", notes: "pocket" },
    ]);
  });

  it("an unrelated add, edit and remove each keep the pull receivers in the file", () => {
    expect(addHostEntry({ id: "laptop", hostId: "host-1234abcd", queue_delivery: "pull" }, regPath).ok).toBe(true);
    const receiver = { id: "laptop", hostId: "host-1234abcd", queue_delivery: "pull" };

    expect(addHostEntry({ id: "vm-a", transport: "ssh", target: "vm-a.local" }, regPath).ok).toBe(true);
    expect(fileEntries()).toEqual([{ id: "vm-a", transport: "ssh", target: "vm-a.local" }, receiver]);

    expect(updateHostEntry("vm-a", { target: "vm-b.local" }, regPath).ok).toBe(true);
    expect(fileEntries()).toEqual([{ id: "vm-a", transport: "ssh", target: "vm-b.local" }, receiver]);

    expect(removeHostEntry("vm-a", regPath).ok).toBe(true);
    expect(fileEntries()).toEqual([receiver]);
  });

  it("add refuses an id that a pull receiver already holds, and writes nothing", () => {
    expect(addHostEntry({ id: "laptop", queue_delivery: "pull" }, regPath).ok).toBe(true);
    const before = fs.readFileSync(regPath, "utf8");
    const res = addHostEntry({ id: "laptop", transport: "ssh", target: "laptop.local" }, regPath);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("duplicate host id 'laptop'");
    expect(fs.readFileSync(regPath, "utf8")).toBe(before);
  });

  it("remove deletes a pull receiver", () => {
    expect(addHostEntry({ id: "vm-a", transport: "ssh", target: "a" }, regPath).ok).toBe(true);
    expect(addHostEntry({ id: "laptop", queue_delivery: "pull" }, regPath).ok).toBe(true);
    const res = removeHostEntry("laptop", regPath);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.entry).toEqual({ id: "laptop", queue_delivery: "pull" });
    expect(fileEntries()).toEqual([{ id: "vm-a", transport: "ssh", target: "a" }]);
  });

  it("edit on a pull receiver changes configuration and keeps queue_delivery and transport fixed", () => {
    expect(addHostEntry({ id: "laptop", queue_delivery: "pull" }, regPath).ok).toBe(true);
    const ok = updateHostEntry("laptop", { notes: "home" }, regPath);
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.entry).toEqual({ id: "laptop", queue_delivery: "pull", notes: "home" });

    const before = fs.readFileSync(regPath, "utf8");
    const cleared = updateHostEntry("laptop", { queue_delivery: "" }, regPath);
    expect(cleared.ok).toBe(false);
    if (!cleared.ok) expect(cleared.error).toBe("field 'queue_delivery' is not editable on a pull receiver (editable fields: hostId, notes)");
    const address = updateHostEntry("laptop", { target: "laptop.local" }, regPath);
    expect(address.ok).toBe(false);
    const transport = updateHostEntry("laptop", { transport: "ssh" }, regPath);
    expect(transport.ok).toBe(false);
    if (!transport.ok) expect(transport.error).toBe("an edit keeps the host's transport fixed — 'laptop' stays 'pull'");
    expect(fs.readFileSync(regPath, "utf8")).toBe(before);
  });

  it("edit sets and clears the queue fields on ssh and http entries", () => {
    expect(addHostEntry({ id: "sender", transport: "ssh", target: "s" }, regPath).ok).toBe(true);
    expect(addHostEntry({ id: "vps", transport: "http", url: "http://vps" }, regPath).ok).toBe(true);

    const set = updateHostEntry("sender", { queue_pull: true, queue_pull_as: "laptop", queue_delivery: "pull" }, regPath);
    expect(set.ok && set.entry).toEqual({ id: "sender", transport: "ssh", target: "s", queue_delivery: "pull", queue_pull: true, queue_pull_as: "laptop" });
    expect(updateHostEntry("vps", { queue_delivery: "pull" }, regPath).ok).toBe(true);

    // Clearing queue_pull while queue_pull_as stays is refused by the validator; clearing both works.
    const half = updateHostEntry("sender", { queue_pull: "" }, regPath);
    expect(half.ok).toBe(false);
    if (!half.ok) expect(half.error).toContain("queue_pull_as: needs queue_pull: true");
    const cleared = updateHostEntry("sender", { queue_pull: "", queue_pull_as: "", queue_delivery: "" }, regPath);
    expect(cleared.ok && cleared.entry).toEqual({ id: "sender", transport: "ssh", target: "s" });

    // An http entry may pull too: over its url, with its bearer (a paired machine's operator token).
    const httpPull = updateHostEntry("vps", { queue_pull: true }, regPath);
    expect(httpPull.ok).toBe(true);

    const loaded = loadHostRegistry(regPath);
    expect(loaded.ok && loaded.registry.hosts).toEqual([
      { id: "sender", transport: "ssh", target: "s" },
      { id: "vps", transport: "http", url: "http://vps", queue_delivery: "pull", queue_pull: true },
    ]);
  });
});

describe("rig host add / edit / remove / ls with queue delivery by pull", () => {
  let dir: string;
  let savedEnv: Record<string, string | undefined>;
  let probed: string[];

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "hostcmd-pull-"));
    savedEnv = {};
    for (const k of ["OPENRIG_HOME", "RIGGED_HOME", "OPENRIG_URL", "RIGGED_URL", "OPENRIG_HOST_SELECTED"]) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    process.env.OPENRIG_HOME = dir;
    probed = [];
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function capture(argv: string[]): Promise<{ out: string[]; err: string[]; exitCode: number | undefined }> {
    const out: string[] = []; const err: string[] = [];
    const ol = console.log; const oe = console.error; const oc = process.exitCode;
    process.exitCode = undefined;
    console.log = (...a: unknown[]) => out.push(a.join(" "));
    console.error = (...a: unknown[]) => err.push(a.join(" "));
    let exitCode: number | undefined;
    try {
      const prog = new Command();
      prog.exitOverride();
      prog.addCommand(hostCommand({
        run: async () => { throw new Error("unexpected cross-host command"); },
        httpGet: async () => { throw new Error("unexpected HTTP GET"); },
        tcpProbe: async (target) => { probed.push(target); return "open"; },
      }));
      await prog.parseAsync(["node", "rig", "host", ...argv]);
      exitCode = process.exitCode as number | undefined;
    } finally {
      console.log = ol; console.error = oe; process.exitCode = oc;
    }
    return { out, err, exitCode };
  }

  function registryFile(): string {
    return path.join(dir, "hosts.yaml");
  }

  it("add --queue-delivery pull with no --transport adds a pull receiver", async () => {
    const { out, exitCode } = await capture(["add", "--id", "laptop", "--queue-delivery", "pull", "--notes", "home"]);
    expect(exitCode).toBeUndefined();
    expect(out.join("\n")).toContain("Added pull receiver 'laptop'");
    const loaded = loadHostRegistry(registryFile());
    expect(loaded.ok && loaded.registry).toEqual({ hosts: [], pullReceivers: [{ id: "laptop", queue_delivery: "pull", notes: "home" }] });
  });

  it("sets, validates and clears a pull receiver's declared host id through the CLI", async () => {
    const added = await capture(["add", "--id", "laptop", "--queue-delivery", "pull", "--host-id", "host-laptop"]);
    expect(added.exitCode).toBeUndefined();
    let loaded = loadHostRegistry(registryFile());
    expect(loaded.ok && resolvePullReceiver(loaded.registry, "host-laptop")?.id).toBe("laptop");

    const before = fs.readFileSync(registryFile(), "utf8");
    const invalid = await capture(["edit", "laptop", "--host-id", "local"]);
    expect(invalid.exitCode).toBe(1);
    expect(invalid.err.join("\n")).toContain(".hostId: 'local' is a reserved host id");
    expect(fs.readFileSync(registryFile(), "utf8")).toBe(before);

    const edited = await capture(["edit", "laptop", "--host-id", "host-next"]);
    expect(edited.exitCode).toBeUndefined();
    loaded = loadHostRegistry(registryFile());
    expect(loaded.ok && resolvePullReceiver(loaded.registry, "host-next")?.id).toBe("laptop");
    expect(loaded.ok && resolvePullReceiver(loaded.registry, "host-laptop")).toBeNull();

    const cleared = await capture(["edit", "laptop", "--host-id", ""]);
    expect(cleared.exitCode).toBeUndefined();
    loaded = loadHostRegistry(registryFile());
    expect(loaded.ok && loaded.registry.pullReceivers).toEqual([{ id: "laptop", queue_delivery: "pull" }]);
  });

  it("add rejects a reserved pull receiver host id without writing a registry", async () => {
    const added = await capture(["add", "--id", "laptop", "--queue-delivery", "pull", "--host-id", "local"]);
    expect(added.exitCode).toBe(1);
    expect(added.err.join("\n")).toContain(".hostId: 'local' is a reserved host id");
    expect(fs.existsSync(registryFile())).toBe(false);
  });

  it("add refuses --host-id for a transport entry without writing a registry", async () => {
    const added = await capture(["add", "--id", "sender", "--transport", "ssh", "--target", "sender.local", "--host-id", "host-sender"]);
    expect(added.exitCode).toBe(1);
    expect(added.err.join("\n")).toContain("--host-id is for a pull receiver");
    expect(fs.existsSync(registryFile())).toBe(false);
  });

  it("add without --transport and without --queue-delivery pull fails and writes nothing", async () => {
    const { err, exitCode } = await capture(["add", "--id", "laptop", "--target", "laptop.local"]);
    expect(exitCode).toBe(1);
    expect(err.join("\n")).toBe("--transport <ssh|http> is required, or pass --queue-delivery pull with no --transport to add a pull receiver");
    expect(fs.existsSync(registryFile())).toBe(false);
  });

  it("add refuses an address on a pull receiver", async () => {
    const { err, exitCode } = await capture(["add", "--id", "laptop", "--queue-delivery", "pull", "--target", "laptop.local"]);
    expect(exitCode).toBe(1);
    expect(err.join("\n")).toContain("hosts[0].target: a pull receiver (queue_delivery: pull, no transport) has no address");
    expect(fs.existsSync(registryFile())).toBe(false);
  });

  it("add passes --queue-pull and --queue-pull-as to an ssh entry", async () => {
    const { exitCode } = await capture(["add", "--id", "sender", "--transport", "ssh", "--target", "sender.local", "--queue-pull", "--queue-pull-as", "laptop"]);
    expect(exitCode).toBeUndefined();
    const loaded = loadHostRegistry(registryFile());
    expect(loaded.ok && loaded.registry.hosts).toEqual([{ id: "sender", transport: "ssh", target: "sender.local", queue_pull: true, queue_pull_as: "laptop" }]);
  });

  it("edit --queue-pull sets it and --no-queue-pull clears it", async () => {
    expect(addHostEntry({ id: "sender", transport: "ssh", target: "s" }).ok).toBe(true);
    expect((await capture(["edit", "sender", "--queue-pull", "--queue-delivery", "pull"])).exitCode).toBeUndefined();
    let loaded = loadHostRegistry();
    expect(loaded.ok && loaded.registry.hosts[0]).toEqual({ id: "sender", transport: "ssh", target: "s", queue_delivery: "pull", queue_pull: true });

    const { out, exitCode } = await capture(["edit", "sender", "--no-queue-pull", "--queue-delivery", ""]);
    expect(exitCode).toBeUndefined();
    expect(out.join("\n")).toContain("queue_pull: true → (cleared)");
    loaded = loadHostRegistry();
    expect(loaded.ok && loaded.registry.hosts[0]).toEqual({ id: "sender", transport: "ssh", target: "s" });
  });

  it("edit and remove work on a pull receiver and name it as one", async () => {
    expect(addHostEntry({ id: "laptop", queue_delivery: "pull" }).ok).toBe(true);
    const edited = await capture(["edit", "laptop", "--notes", "home"]);
    expect(edited.exitCode).toBeUndefined();
    expect(edited.out.join("\n")).toContain("Updated host 'laptop' (pull)");
    const removed = await capture(["remove", "laptop"]);
    expect(removed.exitCode).toBeUndefined();
    expect(removed.out.join("\n")).toContain("Removed host 'laptop' (pull)");
    const loaded = loadHostRegistry();
    expect(loaded.ok && loaded.registry.pullReceivers).toEqual([]);
  });

  it("ls --json lists pull receivers after the hosts, with transport and status 'pull', never probed", async () => {
    expect(addHostEntry({ id: "laptop", hostId: "host-1234abcd", queue_delivery: "pull", notes: "home" }).ok).toBe(true);
    expect(addHostEntry({ id: "vps", transport: "http", url: "http://vps:7433", queue_delivery: "pull" }).ok).toBe(true);
    const { out, exitCode } = await capture(["ls", "--json"]);
    expect(exitCode).toBeUndefined();
    const rows = JSON.parse(out.join("\n")) as Array<Record<string, unknown>>;
    expect(rows).toEqual([
      { id: "vps", transport: "http", url: "http://vps:7433", queue_delivery: "pull", hostId: null, learnedHostId: null, idChanged: false, selected: false, status: "reachable" },
      { id: "laptop", transport: "pull", hostId: "host-1234abcd", queue_delivery: "pull", notes: "home", learnedHostId: null, idChanged: false, selected: false, status: "pull" },
    ]);
    expect(probed).toEqual(["vps"]);
  });

  it("ls table shows a pull receiver row and the queue settings in the TRANSPORT cell", async () => {
    expect(addHostEntry({ id: "vps", transport: "http", url: "http://vps:7433", queue_delivery: "pull" }).ok).toBe(true);
    expect(addHostEntry({ id: "sender", transport: "ssh", target: "sender.local", queue_pull: true, queue_pull_as: "laptop" }).ok).toBe(true);
    expect(addHostEntry({ id: "laptop", queue_delivery: "pull" }).ok).toBe(true);
    const { out, exitCode } = await capture(["ls"]);
    expect(exitCode).toBeUndefined();
    const lines = out.map((l) => l.replace(/\s+/g, " ").trim());
    expect(lines[0]).toBe("ID HOST-ID TRANSPORT TARGET STATUS AUTH NOTES");
    expect(lines).toContain("vps unbound http (queue: pull) http://vps:7433 reachable — —");
    expect(lines).toContain("sender unbound ssh (pulls queue as laptop) sender.local unknown ssh-key —");
    expect(lines).toContain("laptop unbound pull - pull - —");
  });

  it("ls table keeps today's column widths when no entry sets a queue field", async () => {
    expect(addHostEntry({ id: "vm-a", transport: "ssh", target: "vm-a.local" }).ok).toBe(true);
    const { out } = await capture(["ls"]);
    expect(out[0]).toBe(`  ${"ID".padEnd(20)} ${"HOST-ID".padEnd(18)} ${"TRANSPORT".padEnd(10)} ${"TARGET".padEnd(30)} ${"STATUS".padEnd(12)} ${"AUTH".padEnd(24)} NOTES`);
  });

  it("select and doctor treat a pull receiver id as an unknown host", async () => {
    expect(addHostEntry({ id: "laptop", queue_delivery: "pull" }).ok).toBe(true);
    const doctor = await capture(["doctor", "laptop"]);
    expect(doctor.exitCode).toBe(1);
    expect(doctor.err.join("\n")).toContain("registry: unknown host id 'laptop'");
    const select = await capture(["select", "laptop"]);
    expect(select.exitCode).toBe(1);
    expect(select.err.join("\n")).toContain("cannot select 'laptop': not a registered host id");
  });
});
