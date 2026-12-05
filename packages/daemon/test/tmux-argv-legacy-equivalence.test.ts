import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import ts from "typescript";
import { TmuxAdapter, type TmuxFileOps } from "../src/adapters/tmux.js";
import type { SeatDeliveryGuard } from "../src/domain/seat-delivery-guard.js";
import { TMUX_SERVER_SESSION_BUS } from "../src/tmux-server-start.js";

// The daemon runs every `run(argv, legacy)` call as argv on POSIX. A legacy string that a shell would split
// differently from its argv means the shell path and the argv path hand tmux different arguments. A real
// /bin/sh is the oracle: it unquotes each legacy string exactly as `exec` did.

const runFile = promisify(execFile);
const SOURCE = fileURLToPath(new URL("../src/adapters/tmux.ts", import.meta.url));

/** One /bin/sh run unquotes every command: each prints its words NUL-terminated, then a lone SOH record. */
async function shellWords(cmds: string[]): Promise<string[][]> {
  const script = cmds.map((cmd) => `printf '%s\\0' ${cmd}; printf '\\001\\0'`).join("\n");
  const { stdout } = await runFile("/bin/sh", ["-c", script], { maxBuffer: 16 * 1024 * 1024 });
  const out: string[][] = [[]];
  for (const word of stdout.split("\0").slice(0, -1)) {
    if (word === "\u0001") out.push([]);
    else out.at(-1)!.push(word);
  }
  out.pop();
  return out;
}

function runSites(): number[] {
  const source = ts.createSourceFile(SOURCE, readFileSync(SOURCE, "utf8"), ts.ScriptTarget.Latest, true);
  const sites: number[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && node.expression.expression.kind === ts.SyntaxKind.ThisKeyword && node.expression.name.text === "run"
      && node.arguments.length > 1 && node.arguments[1]!.getText(source) !== "undefined") {
      sites.push(source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return sites;
}

interface RunCall { site: number; argv: string[]; legacy?: string }

const SESSION = "seat'q a";
const TARGET = { nodeId: "node-1", session: SESSION, occupant: "occupant-1", pane: "%1" };

function respond(cmd: string, failing: string[], composer = false): string {
  const sub = cmd.split(" ")[1] ?? "";
  if (failing.includes(sub)) throw new Error(`Command failed: ${cmd}\ncan't find session: missing`);
  // #1072's composer snapshot reads a cursor and a screen before its mode check; other calls keep their replies.
  if (composer && sub === "display-message" && cmd.includes("cursor_x")) return "2|0|80|24\n";
  if (composer && sub === "capture-pane") return "❯ \n";
  if (sub === "new-session" && cmd.includes("session_created")) return "$7 123\n";
  if (sub === "show-options" && cmd.includes("default-shell")) return "/bin/sh\n";
  if (sub === "show-environment" && cmd.endsWith("'OPENRIG_NODE_ID'")) {
    return cmd.includes(" -s ") ? 'OPENRIG_NODE_ID="n1\\r"; export OPENRIG_NODE_ID;\n' : "OPENRIG_NODE_ID=n1\\r\n";
  }
  switch (sub) {
    case "list-sessions": return `${SESSION}\nalpha\n`;
    case "list-panes": return "%1|0|/w|80|24|1\n";
    case "display-message":
      if (cmd.includes("#{window_panes}")) return `$7|4242|1700000000|%1|0|${SESSION}|1|1\n`;
      return cmd.includes("#{pid}") ? "$7|4242|1700000000\n" : cmd.includes("session_id") ? "$7\n" : cmd.includes("pane_pid") ? "4242\n" : "1\n";
    // tmux prints just the variable asked for, or every one when none is named.
    case "show-environment": return cmd.endsWith(" OPENRIG_NODE_ID") ? "OPENRIG_NODE_ID=n1\n" : "OPENRIG_NODE_ID=n1\nCLAUDECODE=1\nHERDR_PANE_ID=p1\n";
    case "new-session": case "source-file": case "start-server": return "%1\n";
    default: return "";
  }
}

/** A shell-path adapter whose every run() call records its caller line, its argv and the string exec received. */
function recordingAdapter(calls: RunCall[], opts: { failing?: string[]; guard?: boolean; composer?: boolean; psmux?: boolean; freshServer?: boolean; nodeId?: string } = {}): TmuxAdapter {
  const execs: string[] = [];
  // #3253: no server until `tmux -D` starts one, whose global environment holds the unusable bus address it was given.
  let serverUp = !opts.freshServer;
  const fileOps: TmuxFileOps = {
    // Commands without environment assignments do not create a private file.
    privateConfig: async () => { throw new Error("Unexpected private config write in legacy oracle"); },
    writeFile: async () => {},
    unlink: async () => {},
    tmpName: () => "/tmp/a b/it's.txt",
    bufferName: () => "openrig_1_buf",
  };
  const adapter = new TmuxAdapter(async (cmd) => {
    execs.push(cmd);
    if (!serverUp) {
      if (/ -D /.test(cmd)) { serverUp = true; return ""; }
      throw new Error(`Command failed: ${cmd}\nno server running on /tmp/tmux-1000/default`);
    }
    if (opts.freshServer && cmd === "tmux show-environment -g") return `DBUS_SESSION_BUS_ADDRESS=${TMUX_SERVER_SESSION_BUS}\nHOME=/h\n`;
    return respond(cmd, opts.failing ?? [], opts.composer);
  }, fileOps, opts.psmux ? async argv => {
    if (argv.includes("display-message")) return "$7\n";
    if (argv.includes("has-session")) throw new Error("can't find session: missing");
    return "";
  } : undefined, opts.psmux ? "psmux" : "tmux");
  if (opts.guard) {
    adapter.deliveryGuard = {
      maybeTarget: () => ({ ...TARGET, nodeId: opts.nodeId ?? TARGET.nodeId }),
      target: () => ({ ...TARGET, nodeId: opts.nodeId ?? TARGET.nodeId }),
      ownsLifecycle: () => false,
      checkInput: () => {},
      input: (_name: string, fn: () => Promise<unknown>) => fn(),
      operation: (_name: string, fn: () => Promise<unknown>) => fn(),
      humanInput: (_name: string, fn: () => Promise<unknown>) => fn(),
      // The draft-aware hooks (#1072); off here, so input takes the same path as without them.
      attachInputInspection: () => {},
      needsInputCheck: () => false,
      beforeInput: async () => {},
      notePasted: async () => {},
    } as unknown as SeatDeliveryGuard;
  }
  const self = adapter as unknown as { run: (argv: string[], legacy?: string, scope?: string) => Promise<string> };
  const original = self.run.bind(adapter);
  self.run = async (argv, legacy, scope) => {
    const frame = /src\/adapters\/tmux\.ts:(\d+):\d+/.exec(new Error().stack ?? "");
    const before = execs.length;
    try {
      return await original(argv, legacy, scope);
    } finally {
      calls.push({ site: Number(frame?.[1]), argv, legacy: execs[before]! });
    }
  };
  return adapter;
}

async function driveEveryMethod(): Promise<RunCall[]> {
  const calls: RunCall[] = [];
  const a = recordingAdapter(calls);
  await a.createProbeSession("probe'q a", "/w x");
  await recordingAdapter(calls, { failing: ["list-panes"] }).createProbeSession("failed'q a", "/w x");
  await a.startServer();
  // #3253: a start that made the server gives its panes the daemon's session bus back (Linux only).
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const saved = { bus: process.env.DBUS_SESSION_BUS_ADDRESS, manager: process.env.MANAGERPID };
  Object.defineProperty(process, "platform", { ...platform, value: "linux" });
  process.env.DBUS_SESSION_BUS_ADDRESS = "unix:path=/run/user/1 0/it's bus";
  delete process.env.MANAGERPID;  // the start in the daemon's cgroup, whatever host runs the test
  try { await recordingAdapter(calls, { freshServer: true }).startServer(); } finally {
    Object.defineProperty(process, "platform", platform);
    if (saved.bus === undefined) delete process.env.DBUS_SESSION_BUS_ADDRESS; else process.env.DBUS_SESSION_BUS_ADDRESS = saved.bus;
    if (saved.manager === undefined) delete process.env.MANAGERPID; else process.env.MANAGERPID = saved.manager;
  }
  await a.listSessions();
  await a.listWindows(SESSION);
  await a.listPanes(SESSION);
  await a.listPanes("=seat:1");
  await a.serverStartTime(SESSION);
  await a.probeSession(SESSION);
  await a.hasSession(SESSION);
  await a.probeTarget("%1");
  await a.probeTarget("%1", { pid: "4242", start: "1700000000" }); // a pane's probe held to its server (if-shell -F)
  await a.createSession(SESSION, "/w x", { PATH: "/a b:$HOME", Q: "it's" });
  await a.sendText(SESSION, "hello");
  await a.sendText(SESSION, "1", undefined, { bracketed: false });
  await a.sendShellCommand(SESSION, "echo 'hi there'", undefined, { sourceInPane: true });
  await a.sendKeys(SESSION, ["Enter; rm -rf /", "C-c"]);
  await a.setWindowOption(SESSION, "@openrig x", "a b'c");
  await a.getWindowLocalOption(SESSION, "window-size");
  await a.readWindow(SESSION, "@openrig-window-size-prior");
  await a.readWindow("@3", "@openrig-window-size-prior");
  await a.restoreWindowOption(SESSION, "window-size", "a b'c");
  await a.restoreWindowOption(SESSION, "window-size", null);
  await a.resizeWindow(SESSION, 120, 40);
  await a.killSession(SESSION);
  await a.respawnPane("%1", "codex resume 'tok en'", { cwd: "/w x", env: { A: "b c", Q: "it's" } });
  await a.respawnPane("%1");
  await a.getPaneLocalOption("%1", "remain-on-exit");
  await a.restorePaneOption("%1", "remain-on-exit", "on");
  await a.restorePaneOption("%1", "remain-on-exit", null);
  await a.capturePaneHistory("%1");
  await a.capturePaneHistoryParts("%1");
  await a.setRemainOnExit("%1", true);
  await a.isPaneDead("%1");
  expect(await a.standbyPaneIdentity({ ...TARGET, nodeId: "n1" }, false)).toBe("$7|4242|1700000000|%1");
  await a.isPaneInMode("%1");
  await a.cancelPaneMode("%1");
  await a.signalPaneProcess("%1", "TERM");
  await a.getPanePid(SESSION);
  await a.getDefaultShell();
  await a.getPaneCommand(SESSION);
  await a.getSessionEnv(SESSION, "OPENRIG_NODE_ID");
  await a.setSessionEnv(SESSION, "SEAT_FLAG", "it's a value");
  await a.unsetSessionEnv(SESSION, "SEAT_FLAG");
  await a.hasSessionEnv(SESSION, "OPENRIG_NODE_ID");
  await a.hasSessionEnvBatch(SESSION, ["OPENRIG_NODE_ID", "OPENRIG_RUNTIME"]);
  await a.startPipePane(SESSION, "/tmp/out dir/it's.log");
  await a.stopPipePane(SESSION);
  await a.stopPipePane("%1", { pid: "4242", start: "1700000000" }); // a pane's stop held to its server (if-shell -F)
  await a.capturePanesContent([SESSION, "alpha", "missing"], 50);
  await a.capturePaneContent(SESSION, 30);
  await a.capturePaneContent(SESSION, 30, { escapeSequences: true });
  await a.capturePaneScreen(SESSION);
  await a.getPaneCursorPosition(SESSION);
  await a.setSessionOption(SESSION, "@openrig-x", "a b'c");
  await a.setServerOption("copy-command", "pbcopy -x 'y'");
  await a.showServerOption("copy-command");
  await a.getSessionOption(SESSION, "@openrig-x");
  await a.readAllSessionWindowActivity();
  await a.readAllSessionWindows();
  await a.readAllPaneProcesses();
  await a.readPaneLastActivity(SESSION);
  await a.listClients();
  await a.listSessionClientTerminals(SESSION);
  await a.lastClientActivity(SESSION);  // #3076: the client activity read right before an automatic paste
  await a.switchClient("/dev/ttys001", SESSION);
  // A runtime switch's exchange: two session-id reads, then the guarded if-shell swap (nested quoting); and its env writes.
  await a.swapRuntimeSwitchPanes({ nodeId: "n1", stagingSession: "staging'q a", canonicalSession: SESSION, canonicalPane: "%1", stagedPane: "%1" });
  await a.setRuntimeSwitchEnvironment(SESSION, "claude-code", "gen 'q 1");
  // A failed paste deletes the loaded buffer. The guarded kill reads the session id and server, then the seat's marker
  // (the session's OPENRIG_NODE_ID, n1 here), and runs each effect held to that id and server.
  await recordingAdapter(calls, { failing: ["paste-buffer"] }).sendText(SESSION, "hello");
  await recordingAdapter(calls, { guard: true, nodeId: "n1" }).killSession(SESSION);
  await recordingAdapter(calls, { composer: true }).captureComposerSnapshot("%1");
  const scoped = recordingAdapter(calls);
  scoped.launchEnvironment = () => ({ inheritTmuxEnvironment: false, env: { PATH: "/a b:$HOME", PRIVATE_SYNTHETIC: "it's a\nvalue" } });
  await scoped.createSession(SESSION, "/w x", { OPENRIG_NODE_ID: "n1", Q: "it's" });
  await scoped.respawnPane("%1", "printf '$HOME'", { env: { OPENRIG_NODE_ID: "n1", A: "b c" } });
  // Native psmux deliberately has no shell-string path. Drive its two kill
  // call sites too, retaining complete coverage without unquoting an absent string.
  expect(await recordingAdapter(calls, { psmux: true }).killSession(SESSION)).toEqual({ ok: true });
  const native = recordingAdapter(calls, { psmux: true });
  expect(await native.setNativeServerOption(SESSION, "exit-empty", "off")).toEqual({ ok: true });
  // The advertised native protocol's no-assignment branch forwards unchanged;
  // it cannot emit a legacy shell invocation, but its override must stay driven.
  await (native as unknown as { runEnvironmentCommand: (argv: string[], legacy: string) => Promise<string> })
    .runEnvironmentCommand(["tmux", "new-session", "-d", "-s", SESSION], `tmux new-session -d -s '${SESSION}'`);
  return calls;
}

// One /bin/sh spawn can take seconds on a loaded host with endpoint scanning.
describe.skipIf(process.platform === "win32")("tmux argv and legacy shell strings", { timeout: 120000 }, () => {
  it("the oracle unquotes the way tmux receives arguments", async () => {
    expect(await shellWords([`tmux 'a b' "#{x}|#{y}" 'it'"'"'s' \\; -S -5`, "tmux -V"]))
      .toEqual([["tmux", "a b", "#{x}|#{y}", "it's", ";", "-S", "-5"], ["tmux", "-V"]]);
  });

  it("every explicit legacy override hands tmux the same arguments on both paths", async () => {
    const calls = await driveEveryMethod();
    // Native-only commands have no legacy override to unquote. Keep exhaustive
    // coverage of actual overrides, including nested probe cleanup commands.
    const required = runSites();
    expect([...new Set(calls.map((c) => c.site))].filter(site => required.includes(site)).sort((x, y) => x - y)).toEqual(required);
    const shellCalls = calls.filter((c): c is RunCall & { legacy: string } => c.legacy !== undefined);
    const words = await shellWords(shellCalls.map((c) => c.legacy));
    expect(words).toHaveLength(shellCalls.length);
    shellCalls.forEach((c, i) => {
      expect(words[i], `tmux.ts:${c.site} ${c.legacy}`).toEqual(c.argv);
    });
  });
});
