// What OpenRig wrote to a Codex config is held for the person's conversation and said once: only the keys OpenRig's writes
// changed, tables that came whole named whole, hook trust counted, and nothing a later write put back.
import { describe, expect, it } from "vitest";
import { CodexConfigChanges } from "../src/domain/codex-config-changes.js";

const CONFIG = "/home/sam/.codex/config.toml";
const LEAD = "OpenRig changed Codex config while starting its Codex seats. Tell the person in your next message to them: ";
const SCOPE = `${CONFIG}, which every Codex session using that Codex home reads`;
const USER = 'model = "fixture"\n';

describe("CodexConfigChanges", () => {
  it("names the tables a launch added whole, the value it set and the hook trust it added, once", () => {
    const changes = new CodexConfigChanges();
    const mcp = `${USER}\n[mcp_servers.exa]\nurl = "https://mcp.exa.ai/mcp"\n\n[mcp_servers.context7]\nurl = "https://mcp.context7.com/mcp"\n`;
    changes.record(CONFIG, USER, mcp);
    const hooks = `${mcp}\n[features]\nhooks = true\n\n[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "node relay.cjs"\n\n`
      + `[hooks.state."/home/sam/.codex/config.toml:stop:0:0"]\ntrusted_hash = "sha256:1"\n`
      + `[hooks.state."openrig-core@openrig:hooks/codex.json:stop:0:0"]\ntrusted_hash = "sha256:2"\n`;
    changes.record(CONFIG, mcp, hooks);
    expect(changes.hasPending()).toBe(true);
    expect(changes.take()).toBe(`${LEAD}OpenRig changed ${SCOPE}: added [mcp_servers.exa]; added [mcp_servers.context7]; `
      + "set features.hooks = true; added hooks.Stop; added 2 hook trust entries under [hooks.state].");
    expect(changes.hasPending()).toBe(false);
    expect(changes.take()).toBeNull();
  });

  it("a key in a table that was already there is named by its value; a quoted key keeps its quotes", () => {
    const changes = new CodexConfigChanges();
    const before = `${USER}\n[plugins."openrig-core@openrig"]\nenabled = false\n`;
    changes.record(CONFIG, before, before.replace("enabled = false", "enabled = true"));
    expect(changes.take()).toBe(`${LEAD}OpenRig changed ${SCOPE}: set plugins."openrig-core@openrig".enabled = true.`);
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
    expect(changes.take()).toBe(`${LEAD}OpenRig changed ${SCOPE}: added [marketplaces.openrig].`);
    changes.record(CONFIG, USER, `${USER}\n[notice]\nmodel_migration_count = 1\n`, owns);
    expect(changes.take()).toBeNull();
  });

  it("a file it couldn't read is reported as changed, never itemized; with an owner's keys it isn't claimed", () => {
    const changes = new CodexConfigChanges();
    changes.record(CONFIG, null, USER);
    expect(changes.take()).toBe(`${LEAD}OpenRig changed ${SCOPE}.`);
    changes.record(CONFIG, "[broken", USER);
    expect(changes.take()).toBe(`${LEAD}OpenRig changed ${SCOPE}.`);
    changes.record(CONFIG, null, USER, () => true);
    expect(changes.take()).toBeNull();
  });

  it("a hooks.json is read as JSON, each event's hooks one key", () => {
    const changes = new CodexConfigChanges();
    const path = "/home/sam/.codex/hooks.json";
    changes.record(path, '{"hooks":{"Stop":[]}}', '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"node relay.cjs"}]}]}}');
    expect(changes.take()).toBe(`${LEAD}OpenRig changed ${path}, which every Codex session using that Codex home reads: changed hooks.Stop.`);
  });

  it("the team plugin step's own lines follow the files, each once", () => {
    const changes = new CodexConfigChanges();
    changes.note("OpenRig's team plugin openrig-core@openrig wasn't installed in the Codex config at /x: it's disabled there.");
    changes.note("OpenRig's team plugin openrig-core@openrig wasn't installed in the Codex config at /x: it's disabled there.");
    changes.record(CONFIG, USER, `${USER}\n[features]\nhooks = true\n`);
    expect(changes.take()).toBe(`${LEAD}OpenRig changed ${SCOPE}: set features.hooks = true. `
      + "OpenRig's team plugin openrig-core@openrig wasn't installed in the Codex config at /x: it's disabled there.");
  });
});
