// Turning OpenRig's Codex activity hooks off after Codex rewrote config.toml. A person turning a hook off or on in
// Codex's /hooks makes Codex write all of `[hooks.state]` again: the tables lose their place in the file and are printed
// after the last table before them, which can be above OpenRig's block. The `# END` comment is the comment just above
// OpenRig's first trust table, so it goes up with them. The fixtures are config.toml files saved that way (paths made
// neutral, hash values replaced): END sits above BEGIN, with no END after it. `in-order` is the same home before.
import { afterEach, describe, it, expect, vi } from "vitest";
import nodeFs from "node:fs";
import { parse as parseToml } from "smol-toml";
import * as ownedRecords from "../src/domain/codex-owned-plugin-trust.js";
import { CodexRuntimeAdapter, computeCodexHookTrust, upsertCodexHookTrust, type CodexAdapterFsOps } from "../src/adapters/codex-runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";

afterEach(() => vi.restoreAllMocks());

const HOME = "/home/test/.codex";
const CONFIG = `${HOME}/config.toml`;
const DISABLES = `${HOME}/.openrig-activity-hook-disables.json`;
const RELAY = "/home/test/.openrig/runtime/assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs";
const COMMAND = `node "${RELAY}"`;
const BEGIN = "# BEGIN OPENRIG MANAGED ACTIVITY HOOKS";
const END = "# END OPENRIG MANAGED ACTIVITY HOOKS";
const EVENTS = ["SessionStart", "UserPromptSubmit", "Stop", "PermissionRequest"] as const;
const LABEL = { SessionStart: "session_start", UserPromptSubmit: "user_prompt_submit", Stop: "stop", PermissionRequest: "permission_request" };

/** A fixture, with OpenRig's trust for its four hooks as OpenRig computes it for this home. */
function fixture(name: string): string {
  let text = nodeFs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
  for (const event of EVENTS) {
    const { key, hash } = computeCodexHookTrust(event, { keySource: CONFIG, command: COMMAND, timeoutSec: 5, groupIndex: 0 });
    text = upsertCodexHookTrust(text, key, hash);
  }
  return text;
}
const AFTER_DISABLE = fixture("codex-activity-hooks-end-moved-after-disable.toml"); // END line 54, BEGIN line 69
const AFTER_REENABLE = fixture("codex-activity-hooks-end-moved-after-reenable.toml"); // END line 45, BEGIN line 70
const IN_ORDER = fixture("codex-activity-hooks-in-order.toml"); // BEGIN line 53, END line 77

/** `text` without the given 1-based lines (a line number, or an inclusive range). */
function withoutLines(text: string, ...drop: Array<number | [number, number]>): string {
  const gone = (line: number) => drop.some((entry) => typeof entry === "number" ? entry === line : line >= entry[0] && line <= entry[1]);
  return text.split("\n").filter((_, at) => !gone(at + 1)).join("\n");
}

function home(config: string) {
  const store: Record<string, string> = { [RELAY]: "// relay", [CONFIG]: config };
  vi.spyOn(ownedRecords, "readOwnedCodexRecord").mockImplementation((file) => store[file]);
  vi.spyOn(ownedRecords, "writeOwnedCodexRecord").mockImplementation((file, content) => {
    if (content === undefined) delete store[file]; else store[file] = content;
  });
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const fs = {
    readFile: (p: string) => { if (p in store) return store[p]!; throw new Error(`Not found: ${p}`); },
    writeFile: (p: string, c: string) => { store[p] = c; },
    exists: (p: string) => p in store,
    mkdirp: () => {},
    homedir: "/home/test",
  } as CodexAdapterFsOps;
  const adapter = new CodexRuntimeAdapter({ tmux: { sendText: vi.fn() } as unknown as TmuxAdapter, fsOps: fs, activityRelayPath: RELAY });
  return {
    store,
    off: () => { adapter.removeCodexActivityHooks(); return store[CONFIG]!; },
    on: () => { adapter.ensureCodexActivityHooks(); return store[CONFIG]!; },
    errors: () => errors.mock.calls.map((call) => String(call[0])),
  };
}

const markers = (text: string) => text.split("\n").filter((line) => line === BEGIN || line === END);
type Groups = Array<{ hooks: Array<{ command: string }> }>;
/** OpenRig's events that still have a group running OpenRig's relay. */
const relayEvents = (text: string) => {
  const hooks = (parseToml(text) as { hooks?: Record<string, Groups> }).hooks ?? {};
  return EVENTS.filter((event) => (hooks[event] ?? []).some((group) => group.hooks.some((handler) => handler.command === COMMAND)));
};
/** What a config means, with an explicit `enabled = true` on OpenRig's own hook read as the default it is. */
const meaning = (text: string) => {
  const document = parseToml(text) as { hooks?: { state?: Record<string, { enabled?: boolean }> } };
  for (const event of EVENTS) {
    const state = document.hooks?.state?.[`${CONFIG}:${LABEL[event]}:0:0`];
    if (state?.enabled === true) delete state.enabled;
  }
  return document;
};

const MOVED = [
  { name: "END moved above BEGIN by a person's /hooks disable", config: AFTER_DISABLE, parked: ["UserPromptSubmit"],
    // The END comment (54), OpenRig's four trust tables (56-57, 59-61, 63-64, 66-67), and the blank line, BEGIN and
    // four groups (68-92). The blank lines between the trust tables stay, as they do for an in-order block.
    removed: [54, [56, 57], [59, 61], [63, 64], [66, 92]] as Array<number | [number, number]> },
  { name: "END moved above BEGIN by a person's /hooks re-enable", config: AFTER_REENABLE, parked: undefined,
    removed: [45, [47, 48], [50, 52], [54, 55], [57, 58], [69, 93]] as Array<number | [number, number]> },
  { name: "END missing entirely", config: withoutLines(AFTER_DISABLE, 54), parked: ["UserPromptSubmit"],
    removed: [[55, 56], [58, 60], [62, 63], [65, 91]] as Array<number | [number, number]> },
];

describe("hooks off after Codex moved OpenRig's END marker", () => {
  it.each(MOVED)("$name: removes OpenRig's four hooks and leaves every other line as it was", ({ config, removed, parked }) => {
    const codex = home(config);
    const off = codex.off();
    expect(relayEvents(off)).toEqual([]);
    expect(markers(off)).toEqual([]);
    // Codex's tables (hooks.state for the plugin, with a person's enabled = false, marketplaces, plugins, tui), the
    // projects and the config fragment's block stay byte for byte.
    expect(off).toBe(withoutLines(config, ...removed));
    // The person's off choice for OpenRig's own hook is kept for the next time hooks are on.
    expect(codex.store[DISABLES] === undefined ? undefined : JSON.parse(codex.store[DISABLES]!).disabledEvents).toEqual(parked);
    expect(codex.errors()).toEqual([]);
  });

  it.each(MOVED)("$name: hooks on puts END back after OpenRig's groups, and a later off finds the block", ({ config }) => {
    const codex = home(config);
    const on = codex.on();
    expect(markers(on)).toEqual([BEGIN, END]);
    // The stray END goes; END comes back right after OpenRig's four groups; nothing else changes.
    const stray = config.split("\n").indexOf(END) + 1;
    expect(on).toBe(`${stray > 0 ? withoutLines(config, stray) : config}${END}\n`);
    expect(parseToml(on)).toEqual(parseToml(config));
    const block = parseToml(on.slice(on.indexOf(BEGIN), on.indexOf(END))) as { hooks: Record<string, Groups> };
    expect(Object.keys(block.hooks)).toEqual([...EVENTS]);
    for (const event of EVENTS) expect(block.hooks[event]!.map((group) => group.hooks.map((handler) => handler.command))).toEqual([[COMMAND]]);
    expect(codex.on()).toBe(on);
    const off = codex.off();
    expect(relayEvents(off)).toEqual([]);
    expect(markers(off)).toEqual([]);
    expect(codex.errors()).toEqual([]);
  });

  it.each(MOVED)("$name: off, then on, writes one paired block, and further off and on are stable", ({ config }) => {
    const codex = home(config);
    const off1 = codex.off();
    expect(relayEvents(off1)).toEqual([]);
    const on1 = codex.on();
    expect(markers(on1)).toEqual([BEGIN, END]);
    expect(relayEvents(on1)).toEqual([...EVENTS]);
    expect(relayEvents(on1.slice(0, on1.indexOf(BEGIN)) + on1.slice(on1.indexOf(END)))).toEqual([]);
    // With OpenRig's hooks back, the config means what it did, a person's off choice for one of them included.
    expect(meaning(on1)).toEqual(meaning(config));
    const off2 = codex.off();
    expect(codex.on()).toBe(on1);
    expect(codex.off()).toBe(off2);
    expect(codex.errors()).toEqual([]);
  });

  it("keeps a person's hook that runs a script of the same name from another folder", () => {
    const person = `[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = 'node "/home/test/tools/activity-relay.cjs"'\ntimeout = 5\n`;
    const config = AFTER_DISABLE.replace("[[hooks.PermissionRequest]]\n", `${person}\n[[hooks.PermissionRequest]]\n`);
    const off = home(config).off();
    expect(relayEvents(off)).toEqual([]);
    expect(off).toBe(`${home(AFTER_DISABLE).off()}\n${person}`);
    expect((parseToml(off) as { hooks: Record<string, Groups> }).hooks.Stop!.map((group) => group.hooks[0]!.command))
      .toEqual(['node "/home/test/tools/activity-relay.cjs"']);
  });

  const warning = (events: string) => `[openrig] codex activity hooks are off, but ${CONFIG} still has hooks that run OpenRig's activity relay (${events}): OpenRig left them because they're outside its marked block or also run another command; delete those relay commands from that file to turn them off`;

  it("leaves OpenRig's group that a person added their own command to, and says so", () => {
    const theirs = `[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "/home/test/bin/notify-done"\n`;
    const config = AFTER_DISABLE.replace("[[hooks.PermissionRequest]]\n", `${theirs}\n[[hooks.PermissionRequest]]\n`);
    const codex = home(config);
    const off = codex.off();
    expect(relayEvents(off)).toEqual(["Stop"]);
    expect(markers(off)).toEqual([]);
    const stop = config.slice(config.indexOf("[[hooks.Stop]]"), config.indexOf(theirs) + theirs.length);
    expect(off).toContain(stop);
    expect((parseToml(off) as { hooks: { state: Record<string, unknown> } }).hooks.state[`${CONFIG}:stop:0:0`]).toBeDefined();
    expect(codex.errors()).toEqual([warning("Stop")]);
  });

  it("leaves OpenRig's groups when both markers are gone, and says so", () => {
    const config = withoutLines(AFTER_DISABLE, 54, 69);
    const codex = home(config);
    expect(codex.off()).toBe(config);
    expect(codex.errors()).toEqual([warning("SessionStart, UserPromptSubmit, Stop, PermissionRequest")]);
  });

  const stopCommands = (text: string) => ((parseToml(text) as { hooks: Record<string, Groups> }).hooks.Stop ?? [])
    .map((group) => group.hooks.map((handler) => handler.command));

  // One command string that runs OpenRig's relay and something else is the person's, whichever comes first.
  it.each([
    ["a person's script, then OpenRig's relay", `node "/home/test/notify.cjs" && ${COMMAND}`],
    ["OpenRig's relay, then another command", `${COMMAND} && echo done`],
  ])("leaves a hook whose one command runs %s, and says so", (_name, command) => {
    const config = AFTER_DISABLE.replace(`[[hooks.Stop.hooks]]\ntype = "command"\ncommand = '${COMMAND}'`, `[[hooks.Stop.hooks]]\ntype = "command"\ncommand = '${command}'`);
    expect(config).not.toBe(AFTER_DISABLE);
    const codex = home(config);
    const off = codex.off();
    expect(stopCommands(off)).toEqual([[command]]);
    expect(off).toContain(`[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = '${command}'\ntimeout = 5\n`);
    expect(markers(off)).toEqual([]);
    expect(codex.errors()).toEqual([warning("Stop")]);
  });

  // OpenRig writes one group per event, so a block that held two would lose one on the next launch, and a person's later
  // group would move away from the choices Codex keeps by position.
  it("with a second relay-only group for an event, hooks on leaves every group where it is, and off moves the person's choice with their hook", () => {
    const copy = `[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = '${COMMAND}'\ntimeout = 5\n`;
    const person = `[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "/home/test/bin/notify-done"\n`;
    const config = `${AFTER_DISABLE.replace("[[hooks.PermissionRequest]]\n", `${copy}\n[[hooks.PermissionRequest]]\n`)}\n${person}\n[hooks.state."${CONFIG}:stop:2:0"]\nenabled = false\n`;
    const codex = home(config);
    const on = codex.on();
    expect(stopCommands(on)).toEqual([[COMMAND], [COMMAND], ["/home/test/bin/notify-done"]]);
    expect(on).toBe(config);
    const off = codex.off();
    expect(stopCommands(off)).toEqual([["/home/test/bin/notify-done"]]);
    expect((parseToml(off) as { hooks: { state: Record<string, unknown> } }).hooks.state[`${CONFIG}:stop:0:0`]).toEqual({ enabled: false });
    expect(codex.errors()).toEqual([]);
  });

  // OpenRig writes no comments but its markers, so any other comment is the person's, wherever it sits. After OpenRig's
  // last group it's inside that group's table, which runs to the end of the file.
  const NOTE = "# the relay stays off on this laptop";

  it.each(MOVED)("$name: hooks off keeps a person's comment after OpenRig's last group, at the end of the file", ({ config, removed }) => {
    const noted = `${config}\n${NOTE}\n`;
    const codex = home(noted);
    const off = codex.off();
    expect(off.split("\n").slice(-3)).toEqual(["", NOTE, ""]);
    expect(off).toBe(withoutLines(noted, ...removed));
    expect(relayEvents(off)).toEqual([]);
    expect(markers(off)).toEqual([]);
    expect(codex.errors()).toEqual([]);
  });

  it.each(MOVED)("$name: hooks on puts END back above a person's comment at the end of the file, and a later off keeps it", ({ config }) => {
    const codex = home(`${config}\n${NOTE}\n`);
    const on = codex.on();
    expect(on.split("\n").slice(-4)).toEqual([END, "", NOTE, ""]);
    const stray = config.split("\n").indexOf(END) + 1;
    expect(on).toBe(`${stray > 0 ? withoutLines(config, stray) : config}${END}\n\n${NOTE}\n`);
    expect(codex.on()).toBe(on);
    const off = codex.off();
    expect(off.split("\n").slice(-3)).toEqual(["", NOTE, ""]);
    expect(relayEvents(off)).toEqual([]);
    expect(markers(off)).toEqual([]);
    expect(codex.errors()).toEqual([]);
  });

  // Hooks on writes OpenRig's block again from its own groups, so it leaves the markers as they are rather than take the
  // comment into the block.
  it("keeps a person's comment inside one of OpenRig's groups: hooks on leaves the file as it is, and off removes only OpenRig's lines", () => {
    const config = AFTER_DISABLE.replace("[[hooks.Stop.hooks]]\n", `[[hooks.Stop.hooks]]\n${NOTE}\n`);
    expect(config).not.toBe(AFTER_DISABLE);
    const plain = home(AFTER_DISABLE).off();
    const off = home(config).off();
    expect(off.split("\n").filter((line) => line === NOTE)).toEqual([NOTE]);
    expect(off.replace(`${NOTE}\n`, "")).toBe(plain);
    const codex = home(config);
    expect(codex.on()).toBe(config);
    const later = codex.off();
    expect(later.split("\n").filter((line) => line === NOTE)).toEqual([NOTE]);
    expect(relayEvents(later)).toEqual([]);
    expect(markers(later)).toEqual([]);
    expect(codex.errors()).toEqual([]);
  });

  it("END missing: a person's comment and table after OpenRig's last group stay through off and on", () => {
    const { config, removed } = MOVED[2]!;
    const theirs = `${NOTE}\n[profiles.laptop]\nmodel = "o3"\n`;
    const noted = `${config}\n${theirs}`;
    expect(home(noted).off()).toBe(withoutLines(noted, ...removed));
    const codex = home(noted);
    expect(codex.on()).toBe(`${config}${END}\n\n${theirs}`);
    expect(codex.off().endsWith(`\n\n${theirs}`)).toBe(true);
    expect(codex.errors()).toEqual([]);
  });

  // A home that keeps its hooks in hooks.json gets OpenRig's there too; a block whose END moved is still OpenRig's block.
  it.each([["END moved", AFTER_DISABLE], ["in order", IN_ORDER]])("with a hooks.json (%s), the next launch moves OpenRig's four hooks there", (_name, config) => {
    const codex = home(config);
    codex.store[`${HOME}/hooks.json`] = '{"hooks":{}}';
    const after = codex.on();
    expect(relayEvents(after)).toEqual([]);
    expect(markers(after)).toEqual([]);
    const ours = { hooks: [{ type: "command", command: COMMAND, timeout: 5, statusMessage: "OpenRig activity" }] };
    expect(JSON.parse(codex.store[`${HOME}/hooks.json`]!).hooks).toEqual(Object.fromEntries(EVENTS.map((event) => [event, [ours]])));
    // The person's off choice for OpenRig's UserPromptSubmit hook goes with it.
    const state = (parseToml(after) as { hooks: { state: Record<string, { enabled?: boolean }> } }).hooks.state;
    expect(state[`${HOME}/hooks.json:user_prompt_submit:0:0`]?.enabled).toBe(config === AFTER_DISABLE ? false : undefined);
    expect(codex.errors()).toEqual([]);
  });

  it("the ordinary in-order block: off and on are as before", () => {
    const codex = home(IN_ORDER);
    expect(codex.on()).toBe(IN_ORDER);
    const off = codex.off();
    // The blank line and the block (52-77), and OpenRig's four trust tables (79-80, 82-83, 85-86, 88-89).
    expect(off).toBe(withoutLines(IN_ORDER, [52, 77], [79, 80], [82, 83], [85, 86], [88, 89]));
    expect(markers(codex.on())).toEqual([BEGIN, END]);
    expect(codex.errors()).toEqual([]);
  });
});
