// A Studio environment file (studio.environment_file) puts a door in front of the managed Studio: a server hooks module the UI and
// the SDK both load. Without one, the composition is 0.8.0's byte for byte. A file that can't be read or fails a check keeps Studio
// off with the reason. All data here is invented.
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentAppsSocket, localStudioComposition, studioAgentApps, type LocalStudioCompositionOptions } from "../src/domain/studio-local-composition.js";
import { agentPortRefusal, LOCAL_SOCKET_MAX_BYTES, localSocketPath, readStudioEnvironment, type StudioEnvironment } from "../src/domain/studio-environment.js";
import { helperPorts, serverHooksRefusal, startManagedStudio, StudioStaysOff } from "../src/domain/studio-startup.js";

const options = (): LocalStudioCompositionOptions => ({
  uiEntry: "/payload/ui/server/host.mjs", uiConfigFile: "/studio/ui.json", uiPort: 24440, sdkPort: 25550,
  sdkRoot: "/payload/sdk", appsRoot: "/studio/apps", studioDir: "/studio", daemonUrl: "http://127.0.0.1:7433",
  workspaceName: "machine", ownerName: "owner", ownerTimeZone: "Europe/Paris", lead: "lead@team", roots: { project: "/work" },
  served: { origins: ["https://machine.example.ts.net"], publicOrigins: [] },
  bearerToken: "synthetic-operator", terminalBearerToken: "synthetic-terminal", environment: { PATH: "/usr/bin" },
  signIn: { home: "/studio/data/signin", box: "core-x", agentHome: "/home/owner", codexHome: "/home/owner/.codex",
    claudeConfigDir: "/home/owner/.claude", tmuxSocket: "openrig-signin-core-x", claude: "/bin/claude", codex: "/bin/codex",
    gh: "/bin/gh", vercel: "/bin/vercel", ghConfigDir: "/home/owner/.config/gh", vercelDir: "/home/owner/.vercel", agentEnvTokens: [] },
  onError: () => {},
});
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

describe("no environment file: the composition is 0.8.0's", () => {
  it("studio-ui.json, byte for byte, and the processes' environments", () => {
    const { uiConfig, runtime } = localStudioComposition(options());
    // Hashes of v0.8.0's output for these exact options (its studio-ui.json text as Core writes it, and the runtime options as JSON).
    expect(sha(JSON.stringify(uiConfig, null, 2) + "\n")).toBe("26acb2f64795ebebf8e24cc592b69af7dbe213efc6edb353f23e06db73d27dd2");
    // One field added since 0.8.0, on purpose: the apps' marks are kept in a file in Studio's own data (OPENRIG_STUDIO_ANNOTATIONS), so a
    // person's and an agent's marks survive a restart. Everything else is 0.8.0's, byte for byte.
    const { OPENRIG_STUDIO_ANNOTATIONS: marks, ...sdk080 } = runtime.sdkEnvironment!;
    expect(marks).toBe("/studio/data/annotations.json");
    expect(sha(JSON.stringify({ ...runtime, sdkEnvironment: sdk080 }))).toBe("a58d7079b0c222aa75542a0f1fdaf3f6700e9cfe4284701699d8ae423606c57c");
    expect(uiConfig).not.toHaveProperty("door");
    expect(runtime.sdkEnvironment).not.toHaveProperty("STUDIO_SERVER_HOOKS");
  });
});

describe("with an environment file", () => {
  const env: StudioEnvironment = { file: "/etc/studio-environment.json", door: "/opt/door/door.mjs", port: 24440,
    origins: ["https://studio.example.test"], account: { url: "https://account.example.test/a" },
    machinePage: { studio: "https://studio.example.test/" }, network: false };
  it("the UI gets the door and settings; the SDK gets the same door as its server hooks", () => {
    const { uiConfig, runtime } = localStudioComposition({ ...options(), environmentFile: env });
    expect(uiConfig).toMatchObject({ door: "/opt/door/door.mjs", noShell: true, account: env.account, machinePage: env.machinePage, network: false, port: 24440, frontDoor: "desk" });
    expect(uiConfig.origins).toEqual(["https://machine.example.ts.net", "https://studio.example.test", "http://127.0.0.1:24440", "http://localhost:24440"]);
    expect(runtime.sdkEnvironment!.STUDIO_SERVER_HOOKS).toBe("/opt/door/door.mjs");
    expect(runtime.sdkEnvironment!.STUDIO_ALLOWED_ORIGINS).toContain("https://studio.example.test");
    expect(runtime.sdkEnvironment!.STUDIO_LOCAL_SERVE_ORIGINS).toBe("https://machine.example.ts.net,https://studio.example.test");
    // The Apps' sign-in provider takes only loopback here while STUDIO_LOCAL_OWNER=1; it stays as it was.
    expect(runtime.sdkEnvironment!.SIGNIN_ORIGINS).toBe("http://127.0.0.1:24440,http://localhost:24440");
  });
  it("only the keys it names are added, plus noShell: behind a door the shell Terminal is always off", () => {
    const { uiConfig } = localStudioComposition({ ...options(), environmentFile: { file: "/e.json", door: "/d.mjs", origins: [] } });
    const base = localStudioComposition(options()).uiConfig as Record<string, unknown>;
    expect(Object.keys(uiConfig).filter((k) => !(k in base))).toEqual(["door", "noShell"]);
    expect(uiConfig).toMatchObject({ noShell: true });
  });
  it("its previews are the UI's preview slot ports, each with its loopback origin and the owner's Serve address for it", () => {
    const served = { origins: ["https://machine.example.ts.net"], publicOrigins: [],
      slots: { 24482: { origins: ["https://machine.example.ts.net:24482"], publicOrigins: [] } } };
    const { uiConfig } = localStudioComposition({ ...options(), served, environmentFile: { file: "/e.json", door: "/d.mjs", origins: [], previews: [{ port: 24481 }, { port: 24482 }] } });
    expect((uiConfig as { previews: unknown }).previews).toEqual({ slots: [
      { port: 24481, origin: "http://127.0.0.1:24481", origins: ["http://127.0.0.1:24481"] },
      { port: 24482, origin: "http://127.0.0.1:24482", origins: ["http://127.0.0.1:24482", "https://machine.example.ts.net:24482"] }] });
    // Without the key, the slots are Core's own beside the UI port, as without a file.
    const plain = localStudioComposition({ ...options(), environmentFile: { file: "/e.json", door: "/d.mjs", origins: [] } }).uiConfig as { previews: { slots: Array<{ port: number }> } };
    expect(plain.previews.slots.map((x) => x.port)).toEqual([24481, 24482, 24483, 24484]);
  });
});

describe("agents open the apps: the SDK gets Core's agent hooks only with a door, a local socket and an agent port", () => {
  const hooks = "/payload/ui/server/agent-hooks.mjs";
  const env: StudioEnvironment = { file: "/e.json", door: "/opt/door/door.mjs", origins: [], localSocket: "/home/owner/.studio-ui/local.sock", agentPort: 24450 };
  it("all three, and Core's hooks there: the SDK loads the hooks with the door inside, and the UI learns the agent socket", () => {
    const { uiConfig, runtime } = localStudioComposition({ ...options(), environmentFile: env, agentHooksModule: hooks });
    expect(runtime.sdkEnvironment!.STUDIO_SERVER_HOOKS).toBe(hooks);
    expect(runtime.sdkEnvironment!.OPENRIG_STUDIO_DOOR).toBe("/opt/door/door.mjs");
    expect(runtime.sdkEnvironment!.OPENRIG_STUDIO_AGENT_APPS_SOCKET).toBe("/home/owner/.studio-ui/apps-agent.sock");
    expect(uiConfig).toMatchObject({ door: "/opt/door/door.mjs", localSocket: env.localSocket, agentPort: 24450, agentAppsSocket: "/home/owner/.studio-ui/apps-agent.sock" });
    // The UI itself still loads the bare door: people's admission is the door's, in both processes.
    expect((uiConfig as Record<string, unknown>).door).toBe("/opt/door/door.mjs");
  });
  it("any one missing: the SDK gets the bare door, as before, and nothing about agent apps is written", () => {
    const cases: Array<[StudioEnvironment, string | undefined]> = [
      [env, undefined],                                     // Core's hooks not given (not there, or studio.json names its own)
      [{ ...env, agentPort: undefined }, hooks],            // no agent port
      [{ ...env, localSocket: undefined, agentPort: undefined }, hooks],   // no local socket
    ];
    for (const [e, h] of cases) {
      const plain = localStudioComposition({ ...options(), environmentFile: e });
      const { uiConfig, runtime } = localStudioComposition({ ...options(), environmentFile: e, ...(h ? { agentHooksModule: h } : {}) });
      expect(runtime.sdkEnvironment!.STUDIO_SERVER_HOOKS).toBe("/opt/door/door.mjs");
      expect(runtime.sdkEnvironment).not.toHaveProperty("OPENRIG_STUDIO_DOOR");
      expect(runtime.sdkEnvironment).not.toHaveProperty("OPENRIG_STUDIO_AGENT_APPS_SOCKET");
      expect(uiConfig).not.toHaveProperty("agentAppsSocket");
      expect(JSON.stringify({ uiConfig, runtime })).toBe(JSON.stringify({ uiConfig: plain.uiConfig, runtime: plain.runtime }));
    }
  });
  it("no environment file: Core's hooks are never given, and the composition is 0.8.0's byte for byte", () => {
    const { uiConfig, runtime } = localStudioComposition({ ...options(), agentHooksModule: hooks });
    expect(sha(JSON.stringify(uiConfig, null, 2) + "\n")).toBe("26acb2f64795ebebf8e24cc592b69af7dbe213efc6edb353f23e06db73d27dd2");
    // 0.8.0's, but for the marks file the apps keep since (OPENRIG_STUDIO_ANNOTATIONS), as the first case reads it.
    const { OPENRIG_STUDIO_ANNOTATIONS: _marks, ...sdk080 } = runtime.sdkEnvironment!;
    expect(sha(JSON.stringify({ ...runtime, sdkEnvironment: sdk080 }))).toBe("a58d7079b0c222aa75542a0f1fdaf3f6700e9cfe4284701699d8ae423606c57c");
    expect(studioAgentApps(undefined, hooks)).toBeUndefined();
  });
  it("the agent socket: in the local socket's folder, never its name or Files', and none when the path can't be a socket", () => {
    expect(agentAppsSocket("/home/owner/.studio-ui/local.sock")).toBe("/home/owner/.studio-ui/apps-agent.sock");
    expect(agentAppsSocket("/home/owner/.studio-ui/apps-agent.sock")).toBe("/home/owner/.studio-ui/apps-agent-2.sock");
    expect(agentAppsSocket("/home/owner/s/files.sock")).toBe("/home/owner/s/apps-agent.sock");
    // A local socket within the limit whose folder leaves no room for the agent socket's name: none, and the SDK keeps the bare door.
    const deep = `/home/owner/${"d".repeat(LOCAL_SOCKET_MAX_BYTES - "/home/owner/".length - 3)}/s`;
    expect(localSocketPath(deep)).toBe(deep);
    expect(agentAppsSocket(deep)).toBeUndefined();
    const { runtime, uiConfig } = localStudioComposition({ ...options(), environmentFile: { ...env, localSocket: deep }, agentHooksModule: hooks });
    expect(runtime.sdkEnvironment!.STUDIO_SERVER_HOOKS).toBe("/opt/door/door.mjs");
    expect(uiConfig).not.toHaveProperty("agentAppsSocket");
  });
});

describe("reading the environment file", () => {
  const setup = (door = "export default () => ({ admission: { http() {}, upgrade() {} } });\n") => {
    const dir = mkdtempSync(join(tmpdir(), "studio-env-"));
    const doorFile = join(dir, "door.mjs");
    writeFileSync(doorFile, door); chmodSync(doorFile, 0o644);
    const write = (value: unknown) => { const f = join(dir, "env.json"); writeFileSync(f, typeof value === "string" ? value : JSON.stringify(value)); return f; };
    return { dir, doorFile, write };
  };
  const quiet = { log: () => {} };
  const refused = async (file: string, says: string, opts: { uid?: number; home?: string } = {}) => {
    const error = await readStudioEnvironment(file, { ...quiet, ...opts }).then(() => null, (e) => e);
    expect(error).toBeInstanceOf(StudioStaysOff);
    expect(error.message).toContain(says);
    expect(error.message).toContain("Studio stays off");
    expect(error.command).toBe('rig config set studio.environment_file ""');
  };

  it("a good file: its door (real path), port, origins and settings; unknown keys are logged and ignored", async () => {
    const { dir, doorFile, write } = setup();
    const link = join(dir, "door-link.mjs"); symlinkSync(doorFile, link);
    const lines: string[] = [];
    const env = await readStudioEnvironment(write({ door: link, port: 24440, origins: ["https://studio.example.test", "https://studio.example.test:8443"], extra: 1 }), { log: (l) => lines.push(l) });
    expect(env).toMatchObject({ door: realpathSync(doorFile), port: 24440, origins: ["https://studio.example.test", "https://studio.example.test:8443"] });
    expect(lines).toEqual([expect.stringContaining('ignoring unknown key "extra"')]);
  });

  it("previews: a list of 1 to 8 distinct ports from 1024 to 65535, never the UI's own; read from the file into the UI's config", async () => {
    const { doorFile, write } = setup();
    const env = await readStudioEnvironment(write({ door: doorFile, port: 24440, previews: [24491, 24492] }), quiet);
    expect(env.previews).toEqual([{ port: 24491 }, { port: 24492 }]);
    expect((await readStudioEnvironment(write({ door: doorFile }), quiet)).previews).toBeUndefined();
    const { uiConfig } = localStudioComposition({ ...options(), environmentFile: env });
    expect((uiConfig as { previews: { slots: Array<{ port: number; origin: string }> } }).previews.slots.map((x) => [x.port, x.origin]))
      .toEqual([[24491, "http://127.0.0.1:24491"], [24492, "http://127.0.0.1:24492"]]);
    for (const previews of [[], [80], [65536], [24491.5], ["24491"], 24491, [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => 24490 + n)])
      await refused(write({ door: doorFile, previews }), "previews that aren't a list of 1 to 8 slots");
    // A slot with the https origin a preview on it is reached at (a door's own name for it, through its tunnel) opens there first.
    const named = await readStudioEnvironment(write({ door: doorFile, previews: [{ port: 24524, origin: "https://preview-1.example.test" }, 24525] }), quiet);
    expect(named.previews).toEqual([{ port: 24524, origin: "https://preview-1.example.test" }, { port: 24525 }]);
    const slots = (localStudioComposition({ ...options(), environmentFile: named }).uiConfig as { previews: { slots: Array<{ port: number; origin: string; origins: string[] }> } }).previews.slots;
    expect(slots[0]).toEqual({ port: 24524, origin: "https://preview-1.example.test", origins: ["https://preview-1.example.test", "http://127.0.0.1:24524"] });
    expect(slots[1]!.origin).toBe("http://127.0.0.1:24525");
    for (const previews of [[{ port: 24524, origin: "http://preview-1.example.test" }], [{ port: 24524, origin: "https://preview-1.example.test/x" }], [{ origin: "https://p.example.test" }]])
      await refused(write({ door: doorFile, previews }), "previews that aren't a list of 1 to 8 slots");
    await refused(write({ door: doorFile, previews: [24491, 24491] }), "more than once");
    await refused(write({ door: doorFile, port: 24440, previews: [24440] }), "the UI's own port 24440");
  });

  it("a malformed or unreadable file", async () => {
    const { dir, write } = setup();
    await refused(write("{ not json"), "isn't valid JSON");
    await refused(write("[1]"), "isn't a JSON object");
    await refused(join(dir, "missing.json"), "can't be read");
    await refused("relative.json", "isn't an absolute path");
  });

  it("no door, or a door that can't be used", async () => {
    const { dir, doorFile, write } = setup();
    await refused(write({ port: 24440 }), "names no door");
    await refused(write({ door: "door.mjs" }), "door must be an absolute path");
    await refused(write({ door: join(dir, "absent.mjs") }), "can't be read");
    await refused(write({ door: dir }), "isn't a regular file");
  });

  // The shared table of door-module file cases (test/fixtures/door-file-cases.json): Core's check and Studio's agree on every one.
  // What can't be used keeps Studio off; an owner or mode only warns, once, and Studio runs.
  it("the door file cases: what can't be used stops it, and an owner or mode only warns", async () => {
    const { cases } = JSON.parse(readFileSync(join(__dirname, "fixtures", "door-file-cases.json"), "utf8")) as { cases: Array<{
      name: string; file?: string; dir?: string; owner?: string; missing?: boolean; directory?: boolean; link?: boolean; unreadable?: boolean; ok: boolean; why?: string; warnings?: string[] }> };
    for (const c of cases) {
      const d = mkdtempSync(join(tmpdir(), "door-case-")), folder = join(d, "door"); mkdirSync(folder);
      let file = join(folder, "door.mjs");
      if (c.directory) mkdirSync(file);
      else if (!c.missing) { writeFileSync(file, "export default () => ({});\n"); chmodSync(file, parseInt(c.file!, 8)); }
      if (c.dir) chmodSync(folder, parseInt(c.dir, 8));
      if (c.link) { const l = join(d, "link.mjs"); symlinkSync(file, l); file = l; }
      const owner = c.missing || c.directory ? 0 : statSync(file).uid;
      if (c.owner === "other" && owner === 0) continue;   // root's file is always accepted
      if (c.unreadable && process.getuid?.() === 0) continue;   // root reads any file
      const env = join(d, "studio-environment.json"); writeFileSync(env, JSON.stringify({ door: file }));
      const lines: string[] = [];
      const uid = c.owner === "other" ? owner + 1 : owner;
      try {
        if (!c.ok) { await expect(readStudioEnvironment(env, { uid, log: (l) => lines.push(l) }), c.name).rejects.toThrow(c.why!); continue; }
        const got = await readStudioEnvironment(env, { uid, log: (l) => lines.push(l) });
        expect(got.door, c.name).toBe(realpathSync(file));
        const warned = lines.filter((l) => l.includes("warning:"));
        expect(warned, c.name).toHaveLength(c.warnings!.length);
        for (const w of c.warnings!) expect(warned.some((l) => l.includes(w)), `${c.name}: warns ${w}`).toBe(true);
      } finally { if (c.dir) chmodSync(folder, 0o755); }
    }
  });

  it("a bad port, origin or passed-through setting", async () => {
    const { doorFile, write } = setup();
    for (const port of [80, 65536, 24440.5, "24440"]) await refused(write({ door: doorFile, port }), "port");
    for (const origin of ["http://studio.example.test", "https://studio.example.test/", "https://studio.example.test/path", "https://user@studio.example.test", "studio.example.test"])
      await refused(write({ door: doorFile, origins: [origin] }), "origin");
    await refused(write({ door: doorFile, origins: "https://studio.example.test" }), "origins that aren't a list");
    await refused(write({ door: doorFile, machinePage: { studio: "http://studio.example.test" } }), "machinePage");
    await refused(write({ door: doorFile, account: { url: "javascript:alert(1)" } }), "account");
    await refused(write({ door: doorFile, network: { module: "../x.mjs" } }), "network");
  });

  it("signOut and invite: a same-origin path or an https URL, read into the env and on into the UI's config", async () => {
    const { doorFile, write } = setup();
    const env = await readStudioEnvironment(write({ door: doorFile, signOut: "/door/sign-out", invite: "https://people.example.test/invite?for=studio" }), quiet);
    expect(env).toMatchObject({ signOut: "/door/sign-out", invite: "https://people.example.test/invite?for=studio" });
    const { uiConfig } = localStudioComposition({ ...options(), environmentFile: env });
    expect(uiConfig).toMatchObject({ signOut: "/door/sign-out", invite: "https://people.example.test/invite?for=studio" });
    // The other way round is fine too: an https sign-out, a path to invite.
    expect(await readStudioEnvironment(write({ door: doorFile, signOut: "https://studio.example.test/out", invite: "/people" }), quiet))
      .toMatchObject({ signOut: "https://studio.example.test/out", invite: "/people" });
    // Unset: neither is read, and the UI's config carries neither.
    const plain = await readStudioEnvironment(write({ door: doorFile }), quiet);
    expect(plain.signOut).toBeUndefined(); expect(plain.invite).toBeUndefined();
    const base = localStudioComposition({ ...options(), environmentFile: plain }).uiConfig as Record<string, unknown>;
    expect(base).not.toHaveProperty("signOut"); expect(base).not.toHaveProperty("invite");
  });

  it("a dropped link's warning never carries its user name or password: they're masked", async () => {
    const { doorFile, write } = setup();
    for (const bad of ["https://user:pass@studio.example.test/out", "https:user:pass@studio.example.test/out", "http://ada:s3cret@people.example.test/i", "https://user:pa@ss@studio.example.test/out",
      "//user:pass@studio.example.test/out", " https://user:pass@studio.example.test/out"]) {
      const lines: string[] = [];
      await readStudioEnvironment(write({ door: doorFile, signOut: bad }), { log: (line: string) => lines.push(line) });
      const said = lines.find((l) => l.includes("warning: the signOut")) ?? "";
      expect(said, bad).toContain("dropped");
      for (const secret of ["pass", "pa@ss", "s3cret", "user:", "ada:"]) expect(said, bad).not.toContain(secret);
      expect(said, bad).toContain("***@");
    }
    // An "@" inside a query or fragment: nothing from the "?" on shows, so neither the part before it nor after it is read.
    for (const bad of ["http://studio.example.test/out?t=1@2&secret=x", "relative/out#a@b&key=y"]) {
      const lines: string[] = [];
      await readStudioEnvironment(write({ door: doorFile, signOut: bad }), { log: (line: string) => lines.push(line) });
      const shown = / the signOut (.*) isn't a path /.exec(lines.find((l) => l.includes("warning: the signOut")) ?? "")?.[1] ?? "";
      expect(shown, bad).toBe('"***@…"');
    }
    // A user name or password with a character a link can't hold (a space, a slash, "?", "#", a quote): nothing before the last "@"
    // is shown, whatever it holds.
    for (const bad of ["https://user:pa ss@studio.example.test/out", "https://user:p/ss@studio.example.test/out", "https://user:pa?ss@studio.example.test/out",
      "https://user:pa#ss@studio.example.test/out", 'https://user:pa"ss@studio.example.test/out', "https://us er:pass@studio.example.test/out"]) {
      const lines: string[] = [];
      await readStudioEnvironment(write({ door: doorFile, signOut: bad }), { log: (line: string) => lines.push(line) });
      const said = lines.find((l) => l.includes("warning: the signOut")) ?? "";
      expect(said, bad).toContain("dropped");
      // The value as shown (the file's own path, in the same line, isn't the link).
      const shown = / the signOut (.*) isn't a path /.exec(said)?.[1] ?? "";
      // A "?" or "#" before the last "@": which part holds the secret isn't clear, so nothing of the value is shown.
      expect(shown, bad).toBe(/\?|#/.test(bad.split("@")[0].slice(8)) ? '"***@…"' : '"***@studio.example.test/out"');
    }
    // A query or fragment can carry a secret too (a token, a key, a signature): it isn't shown.
    // (Dropped ones: a valid https link with a query is kept, and nothing is logged for it.)
    for (const bad of ["http://studio.example.test/out?token=abc123", "relative/out#sig=abc123"]) {
      const lines: string[] = [];
      await readStudioEnvironment(write({ door: doorFile, invite: bad }), { log: (line: string) => lines.push(line) });
      const said = lines.find((l) => l.includes("warning: the invite")) ?? "";
      expect(said, bad).toContain("dropped");
      expect(said, bad).not.toContain("abc123");
      expect(said, bad).not.toContain("token=");
    }
  });

  it("a signOut or invite the page can't use is dropped with a warning naming the field and the rule, and Studio still starts", async () => {
    // The page and the host leave a bad door link out, so an optional link is never a reason to keep a whole Studio off behind its door.
    const { doorFile, write } = setup();
    for (const key of ["signOut", "invite"]) {
      for (const bad of ["", "//elsewhere.example.test/out", "http://studio.example.test/out", "javascript:alert(1)", "relative/out", "/a b",
        "/a\\b", "https://user:pass@studio.example.test/out", "/x\u0000", 42, null, { url: "/out" }, `/${"x".repeat(2048)}`]) {
        const lines: string[] = [];
        const env = await readStudioEnvironment(write({ door: doorFile, [key]: bad }), { log: (line: string) => lines.push(line) });
        expect(env, JSON.stringify(bad)).not.toHaveProperty(key);
        expect(lines.some((l) => l.includes(`warning: the ${key}`) && l.includes("https://") && l.includes("dropped")), JSON.stringify(bad)).toBe(true);
      }
    }
  });

  it("an https link written without its // ('https:host/...'): dropped with a warning naming the field, and Studio still starts", async () => {
    const { doorFile, write } = setup();
    // It parses as https, yet a browser reads it as a path on the Studio's own address: the page and the host drop it. A file that
    // has one started Studio before (with a link that went nowhere), so it isn't a reason to keep Studio off now.
    for (const key of ["signOut", "invite"]) {
      for (const bad of ["https:people.example.test/out", "https:/people.example.test/out"]) {
        const lines: string[] = [];
        const env = await readStudioEnvironment(write({ door: doorFile, [key]: bad }), { log: (line: string) => lines.push(line) });
        expect(env).not.toHaveProperty(key);
        expect(lines.some((l) => l.includes(`warning: the ${key}`) && l.includes("https://") && l.includes("dropped"))).toBe(true);
      }
    }
  });

  it("doorTimeoutMs: a whole number of milliseconds from 500 to 30000, read into the env and on into the UI's config", async () => {
    const { doorFile, write } = setup();
    for (const ms of [500, 8000, 30000]) {
      const env = await readStudioEnvironment(write({ door: doorFile, doorTimeoutMs: ms }), quiet);
      expect(env.doorTimeoutMs).toBe(ms);
      expect(localStudioComposition({ ...options(), environmentFile: env }).uiConfig).toMatchObject({ doorTimeoutMs: ms });
    }
    // Unset: the UI's config carries none, so the UI keeps its own bound.
    const plain = await readStudioEnvironment(write({ door: doorFile }), quiet);
    expect(plain.doorTimeoutMs).toBeUndefined();
    expect(localStudioComposition({ ...options(), environmentFile: plain }).uiConfig).not.toHaveProperty("doorTimeoutMs");
    // One it can't use is dropped with a warning naming the setting and its rule (never its value), and Studio starts with the UI's own bound.
    for (const bad of [0, 499, 30001, 1500.5, -1, "2000", null, true, [2000]]) {
      const lines: string[] = [];
      const env = await readStudioEnvironment(write({ door: doorFile, doorTimeoutMs: bad }), { log: (line: string) => lines.push(line) });
      expect(env.doorTimeoutMs, String(bad)).toBeUndefined();
      expect(env.door, String(bad)).toBeTruthy();
      expect(lines.join("\n"), String(bad)).toMatch(/warning: the doorTimeoutMs isn't a whole number of milliseconds from 500 to 30000, so it's left out/);
    }
  });

  it("pressDuties: true or false, read into the env and on into the UI's config; unset, the UI's default", async () => {
    const { doorFile, write } = setup();
    for (const on of [false, true]) {
      const env = await readStudioEnvironment(write({ door: doorFile, pressDuties: on }), quiet);
      expect(env.pressDuties).toBe(on);
      expect(localStudioComposition({ ...options(), environmentFile: env }).uiConfig).toMatchObject({ pressDuties: on });
    }
    const plain = await readStudioEnvironment(write({ door: doorFile }), quiet);
    expect(plain.pressDuties).toBeUndefined();
    expect(localStudioComposition({ ...options(), environmentFile: plain }).uiConfig).not.toHaveProperty("pressDuties");
    for (const bad of ["false", 0, null, {}, []]) {
      const lines: string[] = [];
      const env = await readStudioEnvironment(write({ door: doorFile, pressDuties: bad }), { log: (line: string) => lines.push(line) });
      expect(env.pressDuties, JSON.stringify(bad)).toBeUndefined();
      expect(lines.join("\n"), JSON.stringify(bad)).toMatch(/warning: the pressDuties isn't true or false, so it's left out/);
    }
  });
});

describe("the local socket and the agent port", () => {
  const setup = () => {
    const dir = mkdtempSync(join(tmpdir(), "studio-env-"));
    const doorFile = join(dir, "door.mjs");
    writeFileSync(doorFile, "export default () => ({ admission: { http() {}, upgrade() {} } });\n"); chmodSync(doorFile, 0o644);
    const write = (value: unknown) => { const f = join(dir, "env.json"); writeFileSync(f, JSON.stringify(value)); return f; };
    return { doorFile, write };
  };
  const home = "/home/owner";
  const read = (file: string) => readStudioEnvironment(file, { log: () => {}, home });
  const refused = async (file: string, says: string) => {
    const error = await read(file).then(() => null, (e) => e);
    expect(error).toBeInstanceOf(StudioStaysOff);
    expect(error.message).toContain(says);
    expect(error.message).toContain("so Studio stays off. Fix the file");
  };

  it("localSocket and agentPort are read into the env and on into the UI's config; unset, the UI's config carries neither", async () => {
    const { doorFile, write } = setup();
    const env = await read(write({ door: doorFile, localSocket: "/home/owner/.studio-ui/local.sock", agentPort: 24450 }));
    expect(env).toMatchObject({ localSocket: "/home/owner/.studio-ui/local.sock", agentPort: 24450 });
    expect(localStudioComposition({ ...options(), environmentFile: env }).uiConfig).toMatchObject({ door: env.door, localSocket: "/home/owner/.studio-ui/local.sock", agentPort: 24450 });
    // A local socket alone is fine: the agent port needs the socket, not the other way round.
    const alone = await read(write({ door: doorFile, localSocket: "/home/owner/s/l.sock" }));
    expect(alone.agentPort).toBeUndefined();
    expect(localStudioComposition({ ...options(), environmentFile: alone }).uiConfig).not.toHaveProperty("agentPort");
    const plain = await read(write({ door: doorFile }));
    const base = localStudioComposition({ ...options(), environmentFile: plain }).uiConfig as Record<string, unknown>;
    expect(base).not.toHaveProperty("localSocket"); expect(base).not.toHaveProperty("agentPort");
    // Without an environment file the UI's config has neither (and is 0.8.0's, above).
    expect(localStudioComposition(options()).uiConfig).not.toHaveProperty("localSocket");
  });

  it("a localSocket that isn't an absolute path inside the home folder, short enough for a socket, with no control characters", async () => {
    const { doorFile, write } = setup();
    for (const bad of ["", "relative/local.sock", "~/.studio-ui/local.sock", "/home/owner/../owner/l.sock", "/home/owner//l.sock", "/home/owner/s/",
      "/home/owner/a\u0000b", "/home/owner/a\nb", "/home/owner/a\u007fb", `/home/owner/${"x".repeat(LOCAL_SOCKET_MAX_BYTES)}`, "/", 42, null, true, { path: "/home/owner/l.sock" }])
      await refused(write({ door: doorFile, localSocket: bad }), "has a localSocket that isn't an absolute path of at most 103 bytes");
    // Exactly at the limit is fine; one byte over isn't (a multi-byte character counts its bytes).
    const at = `/home/owner/${"x".repeat(LOCAL_SOCKET_MAX_BYTES - "/home/owner/".length)}`;
    expect(localSocketPath(at)).toBe(at);
    expect(localSocketPath(`${at.slice(0, -1)}\u00e9`)).toBeNull();
    for (const outside of ["/tmp/studio/local.sock", "/home/ownerx/local.sock", "/home/local.sock"])
      await refused(write({ door: doorFile, localSocket: outside }), "has a localSocket outside the home folder of the user Studio runs as (/home/owner)");
  });

  it("an agentPort that isn't a whole number from 1024 to 65535, or is one of the UI's own ports", async () => {
    const { doorFile, write } = setup();
    const sock = "/home/owner/.studio-ui/local.sock";
    for (const bad of [0, 1023, 65536, 24450.5, -1, "24450", null, true, [24450]])
      await refused(write({ door: doorFile, localSocket: sock, agentPort: bad }), "has an agentPort that isn't a whole number from 1024 to 65535");
    await refused(write({ door: doorFile, localSocket: sock, port: 24440, agentPort: 24440 }), "has an agentPort that is the UI's own port 24440");
    await refused(write({ door: doorFile, localSocket: sock, port: 24440, previews: [24491, 24492], agentPort: 24492 }), "has an agentPort that is one of its preview ports (24492)");
    expect((await read(write({ door: doorFile, localSocket: sock, port: 24440, previews: [24491], agentPort: 24441 }))).agentPort).toBe(24441);
  });

  it("the combinations: an agentPort needs a localSocket, and neither is read without a door", async () => {
    const { doorFile, write } = setup();
    await refused(write({ door: doorFile, agentPort: 24450 }), "has an agentPort without a localSocket");
    await refused(write({ localSocket: "/home/owner/.studio-ui/local.sock" }), "names no door");
    await refused(write({ localSocket: "/home/owner/.studio-ui/local.sock", agentPort: 24450 }), "names no door");
  });

  it("at start, an agentPort that one of Studio's chosen ports or a declared port's default preview slots would take keeps Studio off", () => {
    const env: StudioEnvironment = { file: "/e.json", door: "/d.mjs", origins: [], localSocket: "/home/owner/l.sock", agentPort: 24481 };
    const own = { ui: 24440, sdk: 25550, previews: [24481, 24482, 24483, 24484] };
    const said = (e: StudioEnvironment) => agentPortRefusal(e, own)?.message ?? null;
    expect(said(env)).toBe("Studio's environment file (/e.json) has an agentPort that is one of the UI's preview ports (24481, beside its port 24440), so Studio stays off. Fix the file, or unset it to run the local Studio");
    expect(said({ ...env, agentPort: 24440 })).toContain("has an agentPort that is the UI's own port 24440");
    expect(said({ ...env, agentPort: 25551 })).toContain("has an agentPort that is one of the SDK's ports (25551)");
    expect(said({ ...env, agentPort: 24450 })).toBeNull();
    expect(said({ ...env, agentPort: undefined })).toBeNull();
  });

  it("Core chooses Studio's ports around the agent port: a pick near it is passed over, and a saved port near it moves once", async () => {
    const free = async (port: number) => ({ port, close: async () => {} });
    const picks = (...ports: number[]) => { let i = 0; return () => ports[i++ % ports.length]!; };
    expect(await helperPorts(undefined, free, picks(25000, 25020, 26000, 27000), undefined, 25030)).toEqual({ ui: 26000, sdk: 27000 });
    expect(await helperPorts(25000, free, picks(26000, 27000), undefined, 25041)).toEqual({ ui: 26000, sdk: 27000, moved: 25000 });
    // A saved port with the agent port below it or past its children stays.
    expect(await helperPorts(25000, free, picks(26000), undefined, 24999)).toEqual({ ui: 25000, sdk: 26000 });
    expect(await helperPorts(25000, free, picks(26000), undefined, 25064)).toEqual({ ui: 25000, sdk: 26000 });
  });
});

describe("a declared port", () => {
  it("is used when free, and never moved when taken: Studio stays off saying so", async () => {
    const probe = net.createServer(); await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
    const port = (probe.address() as net.AddressInfo).port;
    await expect(helperPorts(undefined, undefined, undefined, port)).rejects.toBeInstanceOf(StudioStaysOff);
    await expect(helperPorts(undefined, undefined, undefined, port)).rejects.toThrow(`port ${port}`);
    await new Promise<void>((r) => probe.close(() => r()));
    const ports = await helperPorts(undefined, undefined, undefined, port);
    expect(ports.ui).toBe(port); expect(ports.moved).toBeUndefined(); expect(Math.abs(ports.sdk - port)).toBeGreaterThanOrEqual(64);
  });
});

describe("a studio.json that names server hooks", () => {
  it("is accepted only when it is the environment file's door", async () => {
    const dir = mkdtempSync(join(tmpdir(), "studio-hooks-"));
    const door = join(dir, "door.mjs"); writeFileSync(door, "");
    const real = realpathSync(door);
    const studioJson = join(dir, "studio.json");
    expect(await serverHooksRefusal(studioJson, undefined, real)).toBeUndefined();
    expect(await serverHooksRefusal(studioJson, "door.mjs", real)).toBeUndefined();
    expect(await serverHooksRefusal(studioJson, door, real)).toBeUndefined();
    expect(await serverHooksRefusal(studioJson, "other.mjs", real)).toBeInstanceOf(StudioStaysOff);
    // Behind a door, an empty or false value would put the SDK on local-owner admission (it reads studio.json's before Core's): refused.
    for (const v of ["", "  ", false, 0]) expect(await serverHooksRefusal(studioJson, v, real), JSON.stringify(v)).toBeInstanceOf(StudioStaysOff);
    expect(await serverHooksRefusal(studioJson, null, real)).toBeUndefined();
    // With no door, an empty value changes nothing, as before.
    for (const v of ["", false, 0]) expect(await serverHooksRefusal(studioJson, v), JSON.stringify(v)).toBeUndefined();
    expect((await serverHooksRefusal(studioJson, "door.mjs"))?.message).toContain("isn't the door in studio.environment_file");
  });
});

describe("a saved UI port beside a declared one", () => {
  // A declared port of 65535, saved by the last start, failed the saved pair's check on the next one (its partner would be 65536) and kept
  // Studio off for good. A declared port wins, so the saved one isn't read; with the declaration gone, a saved 65535 is no saved port.
  const start = (studioDir: string, environmentFile?: Partial<StudioEnvironment>) => startManagedStudio({
    payload: { sdkRoot: join(studioDir, "no-sdk"), uiEntry: join(studioDir, "unused"), releaseDescriptor: join(studioDir, "none.json") },
    studioDir, roots: {}, coreVersion: "0.0.0", environment: {}, ...(environmentFile ? { environmentFile } : {}),
  } as unknown as Parameters<typeof startManagedStudio>[0]).then(() => null, (e: unknown) => e as Error);
  const saved = (port: number) => { const d = mkdtempSync(join(tmpdir(), "studio-saved-")); mkdirSync(join(d, ".runtime/core"), { recursive: true });
    writeFileSync(join(d, ".runtime/core/studio-ui.json"), JSON.stringify({ port })); return d; };
  it("a declared port starts past a saved 65535; with none declared, a saved 65535 is no saved port, and an impossible one is refused", async () => {
    expect((await start(saved(65535), { port: 65535, door: "/x/door.mjs" } as Partial<StudioEnvironment>))?.message ?? "").not.toMatch(/Saved Studio UI port is not usable/);
    // With the declaration gone, a saved 65535 is no saved port: Studio isn't kept off by it.
    expect((await start(saved(65535)))?.message ?? "").not.toMatch(/Saved Studio UI port is not usable/);
    expect((await start(saved(70000)))?.message).toMatch(/Saved Studio UI port is not usable/);
  });
});
