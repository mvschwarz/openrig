// What OpenRig wrote to a Codex config is held for the person's conversation and said once, in plain words and by kind: only
// the keys OpenRig's writes changed, MCP servers with their endpoints, the activity hooks and a plugin's hooks each with their
// own trust, and nothing a later write put back.
import { describe, expect, it } from "vitest";
import { CodexConfigChanges } from "../src/domain/codex-config-changes.js";
import { codexCorePluginNotice } from "../src/adapters/codex-runtime-adapter.js";

const CONFIG = "/home/sam/.codex/config.toml";
const LEAD = "OpenRig changed Codex config while starting its Codex seats. Tell the person in your next message to them, naming each change: ";
const SCOPE = `${CONFIG}, which every Codex session using that Codex home reads`;
const USER = 'model = "fixture"\n';
const told = (changes: CodexConfigChanges) => changes.take()?.replace(LEAD, "");

describe("CodexConfigChanges", () => {
  // A plugin step that only skipped or waited changed nothing: it is reported, never called a change.
  const NOTED = "While starting its Codex seats, OpenRig reported on its team plugin. Tell the person in your next message to them: ";
  const skipped = codexCorePluginNotice({ outcome: "skipped", reason: "OpenRig's Codex hooks are turned off" } as never, CONFIG, false)!;
  const deferred = codexCorePluginNotice({ outcome: "deferred", reason: "openrig-core 0.1.44 waits to install in /home/sam/.codex: replacing openrig-core 0.1.43 under a running Codex turns off its hooks (refocus and compaction context) until that Codex restarts." } as never, CONFIG, false)!;

  it.each([["skipped", skipped], ["deferred", deferred]])("a %s plugin step alone is reported under a neutral heading, not as a change", (_kind, line) => {
    const changes = new CodexConfigChanges();
    changes.note(line);
    expect(changes.take()).toBe(NOTED + line);
  });

  it("a real write with a plugin step's line keeps the changed heading, and names both", () => {
    const changes = new CodexConfigChanges();
    changes.record(CONFIG, USER, `${USER}\n[features]\nhooks = true\n`);
    changes.note(skipped);
    const said = changes.take()!;
    expect(said.startsWith(LEAD)).toBe(true);
    expect(said).toContain("turned Codex hooks on (features.hooks = true)");
    expect(said.endsWith(skipped)).toBe(true);
  });

  it("an already-current plugin and an unchanged write say nothing", () => {
    expect(codexCorePluginNotice({ outcome: "current" } as never, CONFIG, false)).toBeUndefined();
    const changes = new CodexConfigChanges();
    changes.record(CONFIG, USER, USER);
    expect(changes.hasPending()).toBe(false);
    expect(changes.take()).toBeNull();
  });

  it("names a launch's writes by kind: the MCP servers and their endpoints, the hooks feature, each hook set and its own trust, once", () => {
    const changes = new CodexConfigChanges();
    const mcp = `${USER}\n[mcp_servers.exa]\nurl = "https://mcp.exa.ai/mcp"\n\n[mcp_servers.context7]\nurl = "https://mcp.context7.com/mcp"\n`;
    changes.record(CONFIG, USER, mcp);
    const hooks = `${mcp}\n[features]\nhooks = true\n\n[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "node relay.cjs"\n\n`
      + `[hooks.state."/home/sam/.codex/config.toml:stop:0:0"]\ntrusted_hash = "sha256:1"\n`
      + `[hooks.state."openrig-core@openrig:hooks/codex.json:stop:0:0"]\ntrusted_hash = "sha256:2"\n`;
    changes.record(CONFIG, mcp, hooks);
    expect(changes.hasPending()).toBe(true);
    expect(told(changes)).toBe(`OpenRig changed ${SCOPE}: added the MCP servers exa (https://mcp.exa.ai/mcp) and context7 `
      + "(https://mcp.context7.com/mcp), which those sessions can call (configured, not a record of any call); turned Codex hooks on "
      + "(features.hooks = true); added OpenRig's activity hooks for Stop; added trust for 1 activity hook; added trust for 1 hook of openrig-core@openrig.");
    expect(changes.hasPending()).toBe(false);
    expect(changes.take()).toBeNull();
  });

  it("a team plugin's install: its marketplace, the plugin enabled and the trust for its hooks", () => {
    const changes = new CodexConfigChanges();
    const trusts = [0, 1, 2].map((i) => `[hooks.state."openrig-core@openrig:hooks/codex.json:session_start:${i}:0"]\ntrusted_hash = "h${i}"\n`).join("");
    changes.record(CONFIG, USER, `${USER}\n[marketplaces.openrig]\nsource = "/opt/plugins"\n\n[plugins."openrig-core@openrig"]\nenabled = true\n\n${trusts}`);
    expect(told(changes)).toBe(`OpenRig changed ${SCOPE}: added the plugin marketplace openrig; enabled the plugin openrig-core@openrig; `
      + "added trust for 3 hooks of openrig-core@openrig.");
  });

  it("a plugin entry that was already there is named by what changed in it", () => {
    const changes = new CodexConfigChanges();
    const before = `${USER}\n[plugins."openrig-core@openrig"]\nenabled = false\n`;
    changes.record(CONFIG, before, before.replace("enabled = false", "enabled = true"));
    expect(told(changes)).toBe(`OpenRig changed ${SCOPE}: enabled the plugin openrig-core@openrig.`);
  });

  it("a workspace trusted, and anything else by its key", () => {
    const changes = new CodexConfigChanges();
    changes.record(CONFIG, USER, `${USER}\n[projects."/home/sam/kernel"]\ntrust_level = "trusted"\n\n[profiles.team]\nmodel = "m"\n`);
    expect(told(changes)).toBe(`OpenRig changed ${SCOPE}: trusted the folder /home/sam/kernel as a Codex workspace; added [profiles.team].`);
  });

  it("hooks turned off: the activity hooks and their trust removed, by name", () => {
    const changes = new CodexConfigChanges();
    const on = `${USER}\n[[hooks.SessionStart]]\n[[hooks.SessionStart.hooks]]\ncommand = "node relay.cjs"\n\n[[hooks.Stop]]\n[[hooks.Stop.hooks]]\n`
      + `command = "node relay.cjs"\n\n[hooks.state."/home/sam/.codex/config.toml:session_start:0:0"]\ntrusted_hash = "a"\n`
      + `[hooks.state."/home/sam/.codex/config.toml:stop:0:0"]\ntrusted_hash = "b"\n`;
    changes.record(CONFIG, on, USER);
    expect(told(changes)).toBe(`OpenRig changed ${SCOPE}: removed OpenRig's activity hooks for SessionStart and Stop; removed the trust for 2 activity hooks.`);
  });

  it("says nothing for a write that changed nothing, or one a later write put back", () => {
    const changes = new CodexConfigChanges();
    changes.record(CONFIG, USER, USER);
    expect(changes.hasPending()).toBe(false);
    const added = `${USER}\n[projects."/home/sam/kernel"]\ntrust_level = "trusted"\n`;
    changes.record(CONFIG, USER, added);
    changes.record(CONFIG, added, USER);
    expect(changes.take()).toBeNull();
  });

  it("keeps only the keys an install owns, never what another session wrote meanwhile", () => {
    const changes = new CodexConfigChanges();
    const owns = (key: string[]) => key[0] === "marketplaces" && key[1] === "openrig";
    changes.record(CONFIG, USER, `${USER}\n[notice]\nmodel_migration_count = 1\n\n[marketplaces.openrig]\nsource = "/opt/plugins"\n`, owns);
    expect(told(changes)).toBe(`OpenRig changed ${SCOPE}: added the plugin marketplace openrig.`);
    changes.record(CONFIG, USER, `${USER}\n[notice]\nmodel_migration_count = 1\n`, owns);
    expect(changes.take()).toBeNull();
  });

  it("a file it couldn't read is reported as changed, never itemized; with an owner's keys it isn't claimed", () => {
    const changes = new CodexConfigChanges();
    changes.record(CONFIG, null, USER);
    expect(told(changes)).toBe(`OpenRig changed ${SCOPE}.`);
    changes.record(CONFIG, "[broken", USER);
    expect(told(changes)).toBe(`OpenRig changed ${SCOPE}.`);
    changes.record(CONFIG, null, USER, () => true);
    expect(changes.take()).toBeNull();
  });

  it("a hooks.json is read as JSON, each event's hooks one change", () => {
    const changes = new CodexConfigChanges();
    const path = "/home/sam/.codex/hooks.json";
    changes.record(path, '{"hooks":{"Stop":[]}}', '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"node relay.cjs"}]}]}}');
    expect(told(changes)).toBe(`OpenRig changed ${path}, which every Codex session using that Codex home reads: changed the hooks for Stop.`);
  });

  it("the team plugin step's own lines follow the files, each once", () => {
    const changes = new CodexConfigChanges();
    changes.note("OpenRig's team plugin openrig-core@openrig wasn't installed in the Codex config at /x: it's disabled there.");
    changes.note("OpenRig's team plugin openrig-core@openrig wasn't installed in the Codex config at /x: it's disabled there.");
    changes.record(CONFIG, USER, `${USER}\n[features]\nhooks = true\n`);
    expect(changes.take()).toBe(`${LEAD}OpenRig changed ${SCOPE}: turned Codex hooks on (features.hooks = true). `
      + "OpenRig's team plugin openrig-core@openrig wasn't installed in the Codex config at /x: it's disabled there.");
  });

  it("a hook turned off or back on is named as that, not as renewed trust; a new hash is still renewed trust", () => {
    const changes = new CodexConfigChanges();
    const key = '"openrig-core@openrig:hooks/codex.json:stop:0:0"';
    const trusted = `${USER}\n[hooks.state.${key}]\ntrusted_hash = "sha256:aaa"\n`;
    const off = `${USER}\n[hooks.state.${key}]\ntrusted_hash = "sha256:aaa"\nenabled = false\n`;
    changes.record(CONFIG, trusted, off);
    expect(told(changes)).toBe(`OpenRig changed ${SCOPE}: turned off 1 hook of openrig-core@openrig.`);
    changes.record(CONFIG, off, trusted);
    expect(told(changes)).toBe(`OpenRig changed ${SCOPE}: turned back on 1 hook of openrig-core@openrig.`);
    changes.record(CONFIG, trusted, trusted.replace("sha256:aaa", "sha256:bbb"));
    expect(told(changes)).toBe(`OpenRig changed ${SCOPE}: renewed the trust for 1 hook of openrig-core@openrig.`);
  });

  it("lists a changed config.toml with no conversation-plugin choice in it now, read when the reply is made", () => {
    const disk = new Map<string, string>();
    const changes = new CodexConfigChanges((path) => disk.get(path) ?? null);
    const other = "/home/sam/other-codex/config.toml";
    const written = `${USER}\n[features]\nhooks = true\n`;
    changes.record(CONFIG, USER, written); disk.set(CONFIG, written);
    changes.record(other, USER, written); disk.set(other, `${written}\n[plugins."openrig@openrig-app"]\nenabled = false\n`);
    changes.record("/home/sam/.codex/hooks.json", '{"hooks":{}}', '{"hooks":{"Stop":[]}}');
    expect(changes.conversationPluginUnanswered()).toEqual([CONFIG]);
    // The person chose after OpenRig wrote (a yes with the writes, the plugin installed after the launch).
    disk.set(CONFIG, `${written}\n[plugins."openrig@openrig-app"]\nenabled = true\n`);
    expect(changes.conversationPluginUnanswered()).toEqual([]);
    // A file that can't be read now claims nothing.
    disk.delete(CONFIG);
    expect(changes.conversationPluginUnanswered()).toEqual([]);
    disk.set(CONFIG, written);
    changes.take();
    expect(changes.conversationPluginUnanswered()).toEqual([]);
  });

  it("a config OpenRig wrote and then put back isn't listed, even when another file's change is said", () => {
    const disk = new Map<string, string>([[CONFIG, USER]]);
    const changes = new CodexConfigChanges((path) => disk.get(path) ?? null);
    const added = `${USER}\n[features]\nhooks = true\n`;
    changes.record(CONFIG, USER, added);
    changes.record(CONFIG, added, USER);
    changes.record("/home/sam/.codex/hooks.json", '{"hooks":{}}', '{"hooks":{"Stop":[]}}');
    expect(changes.conversationPluginUnanswered()).toEqual([]);
    expect(changes.take()).not.toContain(CONFIG);
  });

  it("a wait held under a key gives way: a newer wait replaces it, clearNote withdraws it, and file changes stay", () => {
    const changes = new CodexConfigChanges();
    changes.record(CONFIG, USER, `${USER}\n[features]\nhooks = true\n`);
    changes.note(deferred, "wait /home/sam");
    changes.note(deferred.replace("0.1.44", "0.1.45"), "wait /home/sam");
    changes.note(skipped);
    expect(changes.take()).toBe(`${LEAD}OpenRig changed ${SCOPE}: turned Codex hooks on (features.hooks = true). `
      + `${deferred.replace("0.1.44", "0.1.45")} ${skipped}`);
    changes.record(CONFIG, USER, `${USER}\n[features]\nhooks = true\n`);
    changes.note(deferred, "wait /home/sam");
    changes.clearNote("wait /home/sam");
    expect(changes.take()).toBe(`${LEAD}OpenRig changed ${SCOPE}: turned Codex hooks on (features.hooks = true).`);
  });
});
