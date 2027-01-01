// #5222: a pane respawned with only its default shell (a handover's successor, a relaunch in place) starts that shell as a
// login shell, as a fresh pane's is, so it reads the same startup files. On a host whose interactive startup file resets
// PATH and whose login profile restores it, a non-login successor shell couldn't find `node` for the Pi/OMP runner.
//
// Synthetic only: the tmux calls and the private files they source are recorded, nothing reaches a real server.
import { afterEach, describe, expect, it } from "vitest";
import { TmuxAdapter } from "../src/adapters/tmux.js";

const reset = 'exec /usr/bin/env -i -- TMUX="$TMUX" TMUX_PANE="$TMUX_PANE" TERM="$TERM" TERM_PROGRAM="${TERM_PROGRAM-}" ' +
  'TERM_PROGRAM_VERSION="${TERM_PROGRAM_VERSION-}" SHELL="$SHELL" /bin/sh "$@"';
const SEAT = { OPENRIG_NODE_ID: "node-a" };

function adapterFor(opts: { scoped: boolean }) {
  const argvCalls: string[][] = [];
  // Commands with an environment to pass reach tmux as a file it sources: the file's text is what tmux runs.
  const writes: string[] = [];
  let n = 0;
  const respond = async (args: string[]) => {
    argvCalls.push(args);
    if (args.some(arg => arg.includes("default-shell"))) return "/bin/bash";
    return args.includes("source-file") ? "%1" : "";
  };
  const files = { writeFile: async (_p: string, content: string) => { writes.push(content); }, unlink: async () => {},
    tmpName: () => `/tmp/synthetic-env-${++n}`, bufferName: () => "unused" };
  const adapter = new TmuxAdapter(command => respond([command]), files, respond);
  // A daemon that has already checked its server's bus once.
  (adapter as unknown as { sessionBusRestorePending: boolean }).sessionBusRestorePending = false;
  if (opts.scoped) adapter.launchEnvironment = () => ({ inheritTmuxEnvironment: false, env: { PATH: "/bin" } });
  const sourced = (verb: string) => writes.filter(text => text.startsWith(verb));
  const respawns = () => argvCalls.filter(args => args[1] === "respawn-pane");
  return { adapter, sourced, respawns };
}

/** The pane's command in a sourced launch: everything from the scoped wrapper on, with its private file named alike. */
const paneCommand = (line: string) => line.slice(line.indexOf("'/bin/sh' '-c'")).replace(/synthetic-env-\d+/, "F");

/** A fresh pane's command, as createSession launches a seat. */
async function freshPaneCommand(): Promise<string> {
  const fresh = adapterFor({ scoped: true });
  expect(await fresh.adapter.createSession("impl-a@demo", undefined, SEAT)).toMatchObject({ ok: true });
  return paneCommand(fresh.sourced("new-session")[0]!);
}

describe("a default-shell respawn starts a login shell, as a fresh pane does (#5222)", () => {
  it("a fresh launch is unchanged: its shell starts with -l", async () => {
    expect(await freshPaneCommand()).toBe(`'/bin/sh' '-c' '${reset}' 'sh' '/tmp/F' '/bin/bash' '-l'\n`);
  });

  it("through the scoped launch wrapper, its pane command is a fresh pane's: `<shell> -l`", async () => {
    const login = adapterFor({ scoped: true });
    expect(await login.adapter.respawnPane("%1", "/bin/bash", { env: SEAT, processLimitsMode: "recovery", loginShell: true }))
      .toMatchObject({ ok: true });
    const [line] = login.sourced("respawn-pane");
    // tmux still gets an explicit argv: the respawn's command is never left to the pane's creation command (KI-14).
    expect(line).toBe(`respawn-pane -t '%1' -e 'OPENRIG_NODE_ID=node-a' '/bin/sh' '-c' '${reset}' 'sh' '/tmp/synthetic-env-1' '/bin/bash' '-l'\n`);
    expect(paneCommand(line!)).toBe(await freshPaneCommand());
  });

  it("without the scoped wrapper, the explicit shell starts with -l", async () => {
    // A seat with no launch policy: the respawn passes its environment with -e and runs the shell itself.
    const unscoped = adapterFor({ scoped: false });
    await unscoped.adapter.respawnPane("%1", "/bin/bash", { env: SEAT, loginShell: true });
    expect(unscoped.sourced("respawn-pane")).toEqual(["respawn-pane -t '%1' -e 'OPENRIG_NODE_ID=node-a' '/bin/bash' '-l'\n"]);
    // A bare respawn (no environment) reaches tmux as argv.
    const bare = adapterFor({ scoped: false });
    await bare.adapter.respawnPane("%1", "/bin/bash", { loginShell: true });
    expect(bare.respawns()).toEqual([["tmux", "respawn-pane", "-t", "%1", "/bin/bash", "-l"]]);
  });

  it("without the option, an explicit command is unchanged: a shell or an agent's command runs with -c", async () => {
    const scoped = adapterFor({ scoped: true });
    await scoped.adapter.respawnPane("%1", "/bin/bash", { env: SEAT });
    await scoped.adapter.respawnPane("%1", "codex resume tok", { env: SEAT });
    expect(scoped.sourced("respawn-pane").map(paneCommand)).toEqual([
      `'/bin/sh' '-c' '${reset}' 'sh' '/tmp/F' '/bin/bash' '-c' '/bin/bash'\n`,
      `'/bin/sh' '-c' '${reset}' 'sh' '/tmp/F' '/bin/bash' '-c' 'codex resume tok'\n`,
    ]);
    const bare = adapterFor({ scoped: false });
    await bare.adapter.respawnPane("%1", "/bin/bash");
    expect(bare.respawns()).toEqual([["tmux", "respawn-pane", "-t", "%1", "/bin/bash"]]);
  });

  describe("on Windows", () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    afterEach(() => { Object.defineProperty(process, "platform", platform); });

    it("keeps the explicit shell: `-l` is a POSIX shell's option", async () => {
      Object.defineProperty(process, "platform", { ...platform, value: "win32" });
      const bare = adapterFor({ scoped: false });
      await bare.adapter.respawnPane("%1", "pwsh.exe", { loginShell: true });
      expect(bare.respawns()).toEqual([["tmux", "respawn-pane", "-t", "%1", "pwsh.exe"]]);
    });
  });
});
