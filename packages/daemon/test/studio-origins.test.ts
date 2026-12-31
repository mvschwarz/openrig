// Studio's Serve addresses come from the owner's actual Tailscale serve config (`tailscale serve status --json`), not from
// a guessed machine name or from Tailscale merely being installed: only a Serve whose root proxies to the UI's own
// loopback port counts.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { NO_SERVED_ORIGINS, funnelPorts, previewSlotPorts, readDaemonVersion, readServeConfig, serveOrigins, serveSlotOrigins, servedChange, serveWatch,
  tailscaleCli } from "../src/domain/studio-origins.js";
import { launchExecutable } from "../src/domain/seat-launch-environment.js";

const HOST = "box.tailnet.example";
// As `tailscale serve --bg --https=<port> 9440` (and a Funnel on 8443) write it.
const CONFIG = {
  TCP: { 443: { HTTPS: true }, 8443: { HTTPS: true }, 10000: { HTTPS: true }, 22: { TCPForward: "127.0.0.1:22" } },
  Web: {
    [`${HOST}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:9440" } } },
    [`${HOST}:8443`]: { Handlers: { "/": { Proxy: "http://localhost:9440" } } },
    [`${HOST}:10000`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } },
  },
  AllowFunnel: { [`${HOST}:8443`]: true },
};
// What CONFIG funnels, as a Studio with no door is told it (uiConfig.funnel): the 8443 address, by Tailscale's HTTP proxy, to the UI.
const FUNNELED = [{ origin: `https://${HOST}:8443`, target: "localhost:9440", handler: "http" as const }];
// What a watch composes from CONFIG: its Serve addresses and its funnel, with tailscaled's version as read.
const SERVED = (tailscaleVersion: string | null) => ({ ...serveOrigins(CONFIG, 9440), funnel: { tailscaleVersion, ports: FUNNELED } });
// `tailscale version --daemon --json`, from a CLI older than the daemon: the daemon's version is the one that counts.
const VERSION = async () => JSON.stringify({ majorMinorPatch: "1.70.0", short: "1.70.0", long: "1.70.0-t1", daemonLong: "1.76.1-t6afffece8-g1234" });

describe("serveOrigins", () => {
  it("lists each Serve address whose root proxies to the UI, with the port only when it isn't 443, and the funneled ones apart", () => {
    expect(serveOrigins(CONFIG, 9440)).toEqual({ origins: [`https://${HOST}`, `https://${HOST}:8443`], publicOrigins: [`https://${HOST}:8443`] });
  });

  it("counts a foreground serve too, a plain-HTTP Serve port as http, and a bare host:port proxy", () => {
    const config = {
      Foreground: { session1: {
        TCP: { 80: { HTTP: true }, 9000: { HTTP: true } },
        Web: { [`${HOST}:80`]: { Handlers: { "/": { Proxy: "127.0.0.1:9440" } } }, [`${HOST}:9000`]: { Handlers: { "/": { Proxy: "http://[::1]:9440" } } } },
      } },
    };
    expect(serveOrigins(config, 9440)).toEqual({ origins: [`http://${HOST}`, `http://${HOST}:9000`], publicOrigins: [] });
  });

  it.each([
    ["a serve of another port", { TCP: { 443: { HTTPS: true } }, Web: { [`${HOST}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } } } }],
    ["the UI under a path, not the root", { TCP: { 443: { HTTPS: true } }, Web: { [`${HOST}:443`]: { Handlers: { "/studio": { Proxy: "http://127.0.0.1:9440" } } } } }],
    ["an HTTPS backend, which isn't the UI's plain loopback page", { TCP: { 443: { HTTPS: true } }, Web: { [`${HOST}:443`]: { Handlers: { "/": { Proxy: "https+insecure://localhost:9440" } } } } }],
    ["a Web entry with no HTTPS or HTTP listener", { TCP: {}, Web: { [`${HOST}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:9440" } } } } }],
    ["no Serve at all", {}],
    ["an answer that isn't a serve config", ["not", "a", "config"]],
    ["nothing", null],
  ])("adds nothing for %s", (_case, config) => {
    expect(serveOrigins(config, 9440)).toEqual(NO_SERVED_ORIGINS);
  });

  it("writes the machine name lowercased, as a browser sends it", () => {
    const config = { TCP: { 443: { HTTPS: true } }, Web: { "Box.Tailnet.EXAMPLE:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:9440" } } } } };
    expect(serveOrigins(config, 9440).origins).toEqual([`https://${HOST}`]);
  });
});

describe("readServeConfig", () => {
  it("reads the owner's serve config through their tailscale CLI", async () => {
    const asked: string[] = [];
    expect(await readServeConfig("/usr/bin/tailscale", async (cli) => { asked.push(cli); return JSON.stringify(CONFIG); })).toEqual({ config: CONFIG });
    expect(asked).toEqual(["/usr/bin/tailscale"]);
  });

  it("an empty answer is a machine with no Serve", async () => {
    expect(await readServeConfig("/usr/bin/tailscale", async () => "\n")).toEqual({ config: {} });
  });

  it.each([
    ["no tailscale CLI", "", async () => JSON.stringify(CONFIG), "no tailscale CLI on Core's PATH"],
    ["a CLI that fails (tailscaled not running)", "/usr/bin/tailscale", async () => { throw new Error("Command failed: tailscale serve status --json\nfailed to connect to local tailscaled"); },
      "tailscale serve status failed: failed to connect to local tailscaled"],
    ["an answer that isn't JSON", "/usr/bin/tailscale", async () => "No serve config", "tailscale serve status didn't print JSON"],
  ] as const)("is unread, with the reason, with %s, never 'no Serve'", async (_case, cli, run, reason) => {
    expect(await readServeConfig(cli, run, "linux")).toEqual({ unread: reason });
  });
});

describe("no tailscale CLI on Core's PATH", () => {
  // Tailscale's CLI docs: the Mac app's binary is its CLI only when started from a terminal. Core starting it opened the app as
  // the user running Core, on a shared Mac, and that user's logout quit the machine's Tailscale. So nothing else is tried.
  it("runs nothing, on a Mac too, and says why", async () => {
    const run = vi.fn(async () => "{}");
    expect(await readServeConfig("", run, "darwin")).toEqual({
      unread: "no tailscale CLI on Core's PATH (the Tailscale app's own binary isn't used: started outside a terminal, it opens the app)" });
    expect(await readServeConfig("", run, "linux")).toEqual({ unread: "no tailscale CLI on Core's PATH" });
    const watch = serveWatch({ findTailscale: () => "", run, platform: "darwin", log: () => {}, now: () => new Date(0) });
    expect(await watch.start(9440)).toEqual(NO_SERVED_ORIGINS);
    expect(await watch.check(NO_SERVED_ORIGINS, 9440)).toBeNull();
    expect(run).not.toHaveBeenCalled();
  });

  it("a PATH entry that links to the Mac app's own binary counts as none; any other CLI on the PATH is used", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tailscale-cli-"));
    try {
      // An older setup links /usr/local/bin/tailscale to the app's binary: the PATH lookup finds it, and it would open the app.
      const app = path.join(root, "Applications", "Tailscale.app", "Contents", "MacOS");
      fs.mkdirSync(app, { recursive: true });
      fs.writeFileSync(path.join(app, "Tailscale"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const linked = path.join(root, "linked-bin"); fs.mkdirSync(linked);
      fs.symlinkSync(path.join(app, "Tailscale"), path.join(linked, "tailscale"));
      const onPath = (dir: string) => () => { try { return launchExecutable("tailscale", dir, process.cwd()); } catch { return ""; } };
      expect(onPath(linked)()).toBe(path.join(linked, "tailscale"));
      expect(tailscaleCli(onPath(linked))).toBe("");
      // A real CLI (Homebrew's, a Linux package's) is used as found.
      const plain = path.join(root, "plain-bin"); fs.mkdirSync(plain);
      fs.writeFileSync(path.join(plain, "tailscale"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      expect(tailscaleCli(onPath(plain))).toBe(path.join(plain, "tailscale"));
      expect(tailscaleCli(() => "")).toBe("");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe("serveWatch", () => {
  const T0 = new Date("2026-12-04T10:00:00.000Z");
  const clock = () => { let t = T0.getTime(); return () => new Date(t += 1_000); };
  const answers = (...list: Array<string | Error>) => async () => {
    const next = list.length > 1 ? list.shift()! : list[0]!;
    if (next instanceof Error) throw next;
    return next;
  };
  const down = new Error("Command failed: tailscale serve status --json\nfailed to connect to local tailscaled");

  it("starts Studio on loopback when the config can't be read, says why once, and clears it when it reads", async () => {
    const logs: string[] = [];
    const watch = serveWatch({ findTailscale: () => "/usr/bin/tailscale", run: answers(down, down, JSON.stringify(CONFIG)), runVersion: VERSION,
      log: (l) => logs.push(l), now: clock() });
    expect(watch.serveConfig()).toBeUndefined(); // not checked yet
    expect(await watch.start(9440)).toEqual(NO_SERVED_ORIGINS);
    const unread = watch.serveConfig();
    expect(unread).toEqual({ state: "unread", reason: "tailscale serve status failed: failed to connect to local tailscaled", since: "2026-12-04T10:00:01.000Z" });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("couldn't read the Tailscale Serve config (tailscale serve status failed");
    // The same failure again: Studio is kept, nothing new is logged, and the time it began stays.
    expect(await watch.check(NO_SERVED_ORIGINS, 9440)).toBeNull();
    expect(watch.serveConfig()).toEqual(unread);
    expect(logs).toHaveLength(1);
    // It reads: the Serve addresses arrive through the ordinary restart, and the report clears.
    expect(await watch.check(NO_SERVED_ORIGINS, 9440)).toEqual(SERVED("1.76.1"));
    expect(watch.serveConfig()).toEqual({ state: "read" });
    expect(logs).toHaveLength(2);
    expect(logs[1]).toContain("reads the Tailscale Serve config again");
  });

  it("after a good read, keeps the last addresses through a failed or malformed read, and reports it as unread, not as no Serve", async () => {
    const logs: string[] = [];
    const watch = serveWatch({ findTailscale: () => "/usr/bin/tailscale", run: answers(JSON.stringify(CONFIG), down, "not json"), runVersion: VERSION,
      log: (l) => logs.push(l), now: clock() });
    const running = await watch.start(9440);
    expect(running).toEqual(SERVED("1.76.1"));
    expect(watch.serveConfig()).toEqual({ state: "read" });
    expect(logs).toEqual([]);
    expect(await watch.check(running, 9440)).toBeNull();
    expect(watch.serveConfig()).toMatchObject({ state: "unread", reason: "tailscale serve status failed: failed to connect to local tailscaled" });
    // A different reason is news once more.
    expect(await watch.check(running, 9440)).toBeNull();
    expect(watch.serveConfig()).toMatchObject({ state: "unread", reason: "tailscale serve status didn't print JSON" });
    expect(logs).toHaveLength(2);
  });

  it("finds a tailscale CLI installed after Core started, at its next check, and composes its real Serve address once", async () => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "serve-watch-"));
    try {
      const find = () => { try { return launchExecutable("tailscale", bin, process.cwd()); } catch { return ""; } };
      const logs: string[] = [];
      const watch = serveWatch({ findTailscale: find, platform: "linux", log: (l) => logs.push(l), now: clock() });
      // No CLI yet: loopback, harmlessly, with the reason.
      expect(await watch.start(9440)).toEqual(NO_SERVED_ORIGINS);
      expect(watch.serveConfig()).toMatchObject({ state: "unread", reason: "no tailscale CLI on Core's PATH" });
      expect(await watch.check(NO_SERVED_ORIGINS, 9440)).toBeNull();
      // The owner installs it in a folder already on the PATH and serves the UI's port.
      fs.writeFileSync(path.join(bin, "tailscale"), `#!/bin/sh\ncat <<'EOF'\n${JSON.stringify(CONFIG)}\nEOF\n`, { mode: 0o755 });
      const next = await watch.check(NO_SERVED_ORIGINS, 9440);
      // This stand-in CLI prints the serve config for any command, so its `version --daemon --json` names no daemon: unknown.
      expect(next).toEqual({ origins: [`https://${HOST}`, `https://${HOST}:8443`], publicOrigins: [`https://${HOST}:8443`],
        funnel: { tailscaleVersion: null, ports: FUNNELED } });
      expect(watch.serveConfig()).toEqual({ state: "read" });
      // Running with those addresses, the same config changes nothing.
      expect(await watch.check(next!, 9440)).toBeNull();
    } finally {
      fs.rmSync(bin, { recursive: true, force: true });
    }
  });
});

describe("servedChange", () => {
  const running = SERVED(null);

  it("keeps a running Studio when nothing changed, or when the config can't be read", () => {
    expect(servedChange(running, CONFIG, 9440)).toBeNull();
    expect(servedChange(running, null, 9440)).toBeNull();
  });

  it("restarts with the new list when an address is added, changed or removed", () => {
    const added = { ...CONFIG, TCP: { ...CONFIG.TCP, 9443: { HTTPS: true } }, Web: { ...CONFIG.Web, [`${HOST}:9443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:9440" } } } } };
    expect(servedChange(running, added, 9440)?.origins).toEqual([`https://${HOST}`, `https://${HOST}:8443`, `https://${HOST}:9443`]);
    // Funnel turned off: the same addresses, no longer public.
    expect(servedChange(running, { ...CONFIG, AllowFunnel: {} }, 9440)).toEqual({ origins: running.origins, publicOrigins: [] });
    // `tailscale serve reset`: Serve is gone, so the old addresses go with it.
    expect(servedChange(running, {}, 9440)).toEqual(NO_SERVED_ORIGINS);
  });
});

// Try the team's app from another device. Studio UI serves each running preview on a loopback slot (the UI port +41..44);
// the owner adds one tailnet Serve entry per slot (`tailscale serve --bg --https=<slot> http://127.0.0.1:<slot>`). Core reads the same
// status it reads for Studio's own addresses, never runs `tailscale serve`, and tells the UI each slot's remote origin.
describe("preview slots' Serve origins", () => {
  const SLOTS = {
    TCP: { ...CONFIG.TCP, 9481: { HTTPS: true }, 9484: { HTTPS: true } },
    Web: { ...CONFIG.Web, [`${HOST}:9481`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:9481" } } },
      [`${HOST}:9484`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:9484" } } } },
    AllowFunnel: { ...CONFIG.AllowFunnel, [`${HOST}:9484`]: true },
  };

  it("the slots are the UI port +41 to +44", () => {
    expect(previewSlotPorts(9440)).toEqual([9481, 9482, 9483, 9484]);
  });

  it("gives each slot its own Serve address, a funneled one apart, and leaves the UI's addresses as they were", () => {
    expect(serveSlotOrigins(SLOTS, previewSlotPorts(9440))).toEqual({
      9481: { origins: [`https://${HOST}:9481`], publicOrigins: [] },
      9484: { origins: [`https://${HOST}:9484`], publicOrigins: [`https://${HOST}:9484`] },
    });
    expect(serveOrigins(SLOTS, 9440)).toEqual(serveOrigins(CONFIG, 9440));
  });

  it("counts localhost and [::1] targets and a foreground serve; the UI's own entries and another port's add nothing", () => {
    const config = { Foreground: { session1: {
      TCP: { 9482: { HTTPS: true }, 9483: { HTTP: true } },
      Web: { [`${HOST}:9482`]: { Handlers: { "/": { Proxy: "http://localhost:9482" } } }, [`${HOST}:9483`]: { Handlers: { "/": { Proxy: "http://[::1]:9483" } } } },
    } } };
    expect(serveSlotOrigins(config, previewSlotPorts(9440))).toEqual({
      9482: { origins: [`https://${HOST}:9482`], publicOrigins: [] },
      9483: { origins: [`http://${HOST}:9483`], publicOrigins: [] },
    });
    expect(serveSlotOrigins(CONFIG, previewSlotPorts(9440))).toEqual({});
  });

  it.each([["no Serve at all", {}], ["an answer that isn't a serve config", ["not", "a", "config"]], ["nothing", null]])("adds nothing for %s", (_case, config) => {
    expect(serveSlotOrigins(config, previewSlotPorts(9440))).toEqual({});
  });

  it("a slot's Serve entry added or removed restarts Studio with it; an unreadable config is no change; no slot entry keeps today's shape", () => {
    const running = SERVED(null);
    expect(servedChange(running, CONFIG, 9440)).toBeNull();
    const added = servedChange(running, SLOTS, 9440);
    // The funneled slot joins the funnel facts too.
    expect(added).toEqual({ ...running, slots: serveSlotOrigins(SLOTS, previewSlotPorts(9440)),
      funnel: { tailscaleVersion: null, ports: [...FUNNELED, { origin: `https://${HOST}:9484`, target: "127.0.0.1:9484", handler: "http" }] } });
    expect(servedChange(added!, SLOTS, 9440)).toBeNull();
    expect(servedChange(added!, CONFIG, 9440)).toEqual(running);
    expect(servedChange(added!, null, 9440)).toBeNull();
  });

  it("Studio starts with its slots' Serve addresses", async () => {
    const watch = serveWatch({ findTailscale: () => "/usr/bin/tailscale", run: async () => JSON.stringify(SLOTS), runVersion: VERSION, log: () => {} });
    expect((await watch.start(9440)).slots?.[9481]?.origins).toEqual([`https://${HOST}:9481`]);
  });
});

// The Funnel door: a Studio with no sign-in door refuses a request carrying
// Tailscale's Funnel marker, and Core tells it, as uiConfig.funnel, where the marker can't be relied on: what's funneled, to which
// local address, by Tailscale's HTTP proxy (which sets the marker) or a TCP forward (which can't), and tailscaled's version.
describe("funnelPorts", () => {
  it("lists every funneled address and what it reaches: each proxying handler, a TCP forward, an unreadable entry; a text handler adds nothing", () => {
    const config = {
      TCP: { 443: { HTTPS: true }, 8443: { HTTPS: true }, 10000: { TCPForward: "127.0.0.1:9440" }, 9000: { HTTPS: true } },
      Web: {
        [`${HOST}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:9440" } } },
        [`${HOST}:8443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" }, "/studio": { Proxy: "http://[::1]:9440" }, "/hello": { Text: "hi" } } },
        [`${HOST}:9000`]: { Handlers: { "/": { Text: "only text" } } },
      },
      AllowFunnel: { [`${HOST}:8443`]: true, [`${HOST}:10000`]: true, [`${HOST}:9000`]: true, "other.tailnet.example:443": true, [`${HOST}:443`]: false },
      Foreground: { session1: { TCP: { 443: { HTTPS: true } }, Web: { "fg.tailnet.example:443": { Handlers: { "/": { Proxy: "localhost:9481" } } } },
        AllowFunnel: { "fg.tailnet.example:443": true } } },
    };
    expect(funnelPorts(config)).toEqual([
      { origin: `https://${HOST}:10000`, target: "127.0.0.1:9440", handler: "tcp" },
      { origin: `https://${HOST}:8443`, target: "127.0.0.1:3000", handler: "http" },
      { origin: `https://${HOST}:8443`, target: "[::1]:9440", handler: "http" },
      { origin: "https://fg.tailnet.example", target: "localhost:9481", handler: "http" },
      // Funneled with no Web entry and no TCP forward: it's public all the same, and nothing says the marker is set there.
      { origin: "https://other.tailnet.example", target: null, handler: "tcp" },
    ]);
  });

  it("lists a funneled key it can't read as it's written, reaching anything, and still leaves an unfunneled one out", () => {
    const config = {
      TCP: { 443: { HTTPS: true } },
      Web: { "Bad_Name.tailnet.example:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } } },
      AllowFunnel: { "Bad_Name.tailnet.example:443": true, "no-port.tailnet.example": true, [`${HOST}:99999`]: true, [`${HOST}:https`]: true,
        "off_too.tailnet.example:443": false },
    };
    expect(funnelPorts(config)).toEqual([
      { origin: "Bad_Name.tailnet.example:443", target: null, handler: "tcp" },
      { origin: `${HOST}:99999`, target: null, handler: "tcp" },
      { origin: `${HOST}:https`, target: null, handler: "tcp" },
      { origin: "no-port.tailnet.example", target: null, handler: "tcp" },
    ]);
  });

  it.each([["Serve with no Funnel", { ...CONFIG, AllowFunnel: {} }], ["no Serve at all", {}], ["an answer that isn't a serve config", ["x"]], ["nothing", null]])(
    "lists nothing for %s", (_case, config) => {
      expect(funnelPorts(config)).toEqual([]);
    });
});

describe("readDaemonVersion", () => {
  it("reads tailscaled's version, not the CLI's, as major.minor.patch", async () => {
    const asked: string[] = [];
    expect(await readDaemonVersion("/usr/bin/tailscale", async (cli) => { asked.push(cli); return VERSION(); })).toBe("1.76.1");
    expect(asked).toEqual(["/usr/bin/tailscale"]);
  });

  it.each([
    ["no daemon in the answer (the CLI's own version only)", async () => JSON.stringify({ majorMinorPatch: "1.80.0", short: "1.80.0" })],
    ["a CLI that fails (tailscaled down, or no --daemon)", async () => { throw new Error("Command failed: tailscale version --daemon --json"); }],
    ["an answer that isn't JSON", async () => "1.76.1"],
    ["a version it can't read", async () => JSON.stringify({ daemonLong: "unknown" })],
  ])("is null, never a guess, with %s", async (_case, run) => {
    expect(await readDaemonVersion("/usr/bin/tailscale", run)).toBeNull();
  });

  it("runs nothing without a CLI", async () => {
    const run = vi.fn(VERSION);
    expect(await readDaemonVersion("", run)).toBeNull();
    expect(run).not.toHaveBeenCalled();
  });
});

describe("serveWatch and Funnel", () => {
  const SERVE_ONLY = { ...CONFIG, AllowFunnel: {} };

  it("reads tailscaled's version only when something is funneled, and composes no funnel facts when nothing is", async () => {
    const runVersion = vi.fn(VERSION);
    const plain = serveWatch({ findTailscale: () => "/usr/bin/tailscale", run: async () => JSON.stringify(SERVE_ONLY), runVersion, log: () => {} });
    expect(await plain.start(9440)).toEqual(serveOrigins(SERVE_ONLY, 9440));
    expect(runVersion).not.toHaveBeenCalled();
    const funneled = serveWatch({ findTailscale: () => "/usr/bin/tailscale", run: async () => JSON.stringify(CONFIG), runVersion, log: () => {} });
    expect(await funneled.start(9440)).toEqual(SERVED("1.76.1"));
    expect(runVersion).toHaveBeenCalledTimes(1);
  });

  it("a Serve address that becomes funneled restarts Studio with it named public and its funnel facts; a version it can't read later is no change", async () => {
    let config: unknown = SERVE_ONLY;
    let version = VERSION;
    const watch = serveWatch({ findTailscale: () => "/usr/bin/tailscale", run: async () => JSON.stringify(config), runVersion: () => version(), log: () => {} });
    const running = await watch.start(9440);
    expect(running.publicOrigins).toEqual([]);
    config = CONFIG; // `tailscale funnel --bg --https=8443 9440`
    const next = await watch.check(running, 9440);
    expect(next).toEqual(SERVED("1.76.1"));
    // tailscaled can't be asked for a moment: Studio keeps what it runs with, rather than restarting to "unknown" and back.
    version = async () => { throw new Error("failed to connect to local tailscaled"); };
    expect(await watch.check(next!, 9440)).toBeNull();
    // An upgraded tailscaled is a change.
    version = async () => JSON.stringify({ daemonLong: "1.78.0-t1" });
    expect((await watch.check(next!, 9440))?.funnel?.tailscaleVersion).toBe("1.78.0");
  });
});


describe("owned preview origins beyond the initial ports", () => {
  it("discovers a configured route only after its listener belongs to the Studio, including later allocations", async () => {
    let ports: number[] = [];
    const config = { TCP: { 12001: { HTTPS: true }, 12002: { HTTPS: true } }, Web: {
      [`${HOST}:12001`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:12001" } } },
      [`${HOST}:12002`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:12002" } } },
    } };
    const watch = serveWatch({ findTailscale: () => "/usr/bin/tailscale", run: async () => JSON.stringify(config),
      previewPorts: () => ports, log: () => {} });
    const initial = await watch.start(9440);
    expect(initial.slots).toBeUndefined();
    ports = [12001];
    const next = await watch.check(initial, 9440);
    expect(next?.slots).toEqual({ 12001: { origins: [`https://${HOST}:12001`], publicOrigins: [] } });
    expect(next?.slots?.[12002]).toBeUndefined();
    expect(await watch.check(next!, 9440)).toBeNull();
  });
});
