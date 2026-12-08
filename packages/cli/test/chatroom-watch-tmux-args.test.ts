import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { chatroomAttachHint, chatroomWatchTmuxArgs } from "../src/commands/chatroom.js";

const sessionArg = (rig: string) => { const args = chatroomWatchTmuxArgs(rig); return args[args.indexOf("-s") + 1]; };

describe("chatroom watch --tmux arguments", () => {
  it("hands tmux the watcher as separate arguments, with the rig name after --, and asks for its stable ID", () => {
    expect(chatroomWatchTmuxArgs("my rig", ["rig"], "linux")).toEqual(["new-session", "-d", "-P", "-F", "#{session_id}", "-s", "chatroom@my rig",
      "rig", "chatroom", "watch", "--", "my rig"]);
  });

  // tmux reads -s as a format: `##` is one `#`, and a run of `#` before `[` is a style it keeps as written.
  it.each([
    ["my-rig", "chatroom@my-rig"],
    ["a#b", "chatroom@a##b"],
    ["a##b", "chatroom@a####b"],
    ["a#", "chatroom@a##"],
    ["a#{b}", "chatroom@a##{b}"],
    ["a#[fg=red]b", "chatroom@a#[fg=red]b"],
    ["a##[b", "chatroom@a##[b"],
  ])("encodes %j for tmux's session-name format as %j", (rig, session) => {
    expect(sessionArg(rig)).toBe(session);
  });

  // tmux ends a command at an argument ending in `;` unless a `\` comes before it.
  it.each([
    ["a;", "chatroom@a\\;", "a\\;"],
    [";", "chatroom@\\;", "\\;"],
    ["a\\;", "chatroom@a\\\\;", "a\\\\;"],
    ["a;b", "chatroom@a;b", "a;b"],
  ])("puts a \\ before a final ; in %j", (rig, session, watcherArg) => {
    const args = chatroomWatchTmuxArgs(rig);
    expect(sessionArg(rig)).toBe(session);
    expect(args[args.length - 1]).toBe(watcherArg);
  });
});

const TMUX_SOCKET = `openrig-chatroom-test-${process.pid}`;
const tmuxAvailable = spawnSync("tmux", ["-V"]).status === 0;
const names = ["my-rig", "my rig", "it's", 'say "hi"', "$(echo pwned)", "`id`", "a;b", "-rig",
  "a#b", "a##b", "a#{b}", "a#[fg=red]b", "a##[b", "a;", ";"];

const hintWord = (session: string) => chatroomAttachHint(session).slice("Attach with: tmux attach -t ".length);

// The attach line is meant to be pasted into a shell, so the shell must hand tmux the session's own target: the name and a
// final `:` (the session alone, so a `.` tmux kept in the name isn't read as a pane, and a final `;` doesn't end the command).
describe("chatroom watch --tmux attach hint", () => {
  it("prints a session that needs no quoting as it is, as a session target", () => {
    const plain = sessionArg("my-rig");
    expect(chatroomAttachHint(plain)).toBe(`Attach with: tmux attach -t ${plain}:`);
  });

  it.each([...names, "release-0.7", "release-0_7", "a\\$HOME"].map((rig) => `chatroom@${rig}`))("a shell hands tmux %j as tmux reads it", (session) => {
    const out = spawnSync("/bin/sh", ["-c", `printf '%s' ${hintWord(session)}`], { encoding: "utf8" });
    expect(out.status).toBe(0);
    expect(out.stdout).toBe(`${session}:`);
  });
});

describe.runIf(tmuxAvailable)("chatroom watch --tmux against a real tmux server (private socket)", () => {
  let dir = "";
  let recorder = "";
  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), "openrig-chatroom-watch-"));
    // Stands in for `rig`: records the arguments the watcher gets, then stays up so the session lives.
    recorder = path.join(dir, "record.cjs");
    writeFileSync(recorder, "require('node:fs').writeFileSync(process.argv[2], JSON.stringify(process.argv.slice(3)));\nsetTimeout(() => {}, 30000);\n");
  });
  afterAll(() => {
    spawnSync("tmux", ["-L", TMUX_SOCKET, "kill-server"]);
    rmSync(dir, { recursive: true, force: true });
  });

  // The exact arguments, with only the `rig` program swapped for the recorder; tmux prints the session it made.
  function start(rig: string, out: string): {id:string; name:string} {
    const args = chatroomWatchTmuxArgs(rig);
    const program = args.indexOf("-s") + 2;
    const id = execFileSync("tmux", ["-L", TMUX_SOCKET, "-f", "/dev/null", ...args.slice(0, program), process.execPath, recorder, out,
      ...args.slice(program + 1)], { encoding: "utf8" }).trim();
    expect(id).toMatch(/^\$\d+$/);
    return {id,name:execFileSync("tmux",["-L",TMUX_SOCKET,"display-message","-p","-t",id,"#{session_name}"],{encoding:"utf8"}).trim()};
  }

  it.each(names.map((rig, i) => [rig, i] as const))("keeps the session chatroom@%s and hands the watcher the name as one argument", async (rig, i) => {
    const out = path.join(dir, `argv-${i}.json`);
    expect(start(rig, out).name).toBe(`chatroom@${rig}`);
    await vi.waitFor(() => expect(JSON.parse(readFileSync(out, "utf8"))).toEqual(["chatroom", "watch", "--", rig]), { timeout: 5000 });
  });

  // The pasted hint, through tmux's own parser, names the session tmux made, with a shorter counterpart present.
  it("the attach hint's target reaches the session tmux reported, not one cut at a final ;", () => {
    const sessions = ["hint", "hint;"].map((rig, i) => start(rig, path.join(dir, `argv-hint-${i}.json`)).name);
    for (const session of sessions) {
      const listed = execFileSync("/bin/sh", ["-c", `tmux -L ${TMUX_SOCKET} list-panes -F '#{session_name}' -t ${hintWord(session)}`], { encoding: "utf8" });
      expect(listed.trim()).toBe(session);
    }
  });

  // tmux versions differ in how they normalize dots and literal dollars in session names, and in how `#{session_name}`
  // prints them: 3.4 keeps `a\$HOME` and prints its backslash escaped (`a\\$HOME`), so an exact `=name:` target misses
  // it. The reported name must still reach the real session the way a person uses it, through the printed attach hint,
  // while the watcher still gets the original rig name.
  it.each([
    ["release-0.7", ["chatroom@release-0.7", "chatroom@release-0_7"]],
    ["a$HOME", ["chatroom@a$HOME", "chatroom@a\\$HOME", "chatroom@a\\\\$HOME"]],
  ] as const)("reports the name tmux used for %s", async (rig, expected) => {
    const out = path.join(dir, `argv-normalized-${rig}.json`);
    const reported = start(rig, out);
    expect(expected).toContain(reported.name);
    expect(execFileSync("tmux", ["-L", TMUX_SOCKET, "list-sessions", "-F", "#{session_name}"], { encoding: "utf8" }).split("\n"))
      .toContain(reported.name);
    expect(spawnSync("tmux", ["-L", TMUX_SOCKET, "has-session", "-t", reported.id]).status).toBe(0);
    const reached = execFileSync("/bin/sh", ["-c", `tmux -L ${TMUX_SOCKET} list-panes -F '#{session_name}' -t ${hintWord(reported.name)}`], { encoding: "utf8" });
    expect(reached.trim()).toBe(reported.name);
    await vi.waitFor(() => expect(JSON.parse(readFileSync(out, "utf8"))).toEqual(["chatroom", "watch", "--", rig]), { timeout: 5000 });
  });
});
