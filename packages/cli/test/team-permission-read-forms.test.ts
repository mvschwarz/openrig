import { expect, it } from "vitest";
import { createRequire } from "node:module";
import type { Command } from "commander";
import { createProgram } from "../src/index.js";
const require = createRequire(import.meta.url);
const { decide } = require("../../daemon/assets/claude-team-permissions.cjs");
const p = require("../../daemon/assets/claude-permission-policies.cjs");
const policy = { allow: p.TEAM_CLAUDE_ALLOW, ask: p.TEAM_CLAUDE_ASK };
async function parse(command: string) {
  const program = createProgram();
  let called = false, options: Record<string, unknown> = {};
  const inert = (cmd: Command) => {
    cmd.exitOverride().configureOutput({ writeOut: () => {}, writeErr: () => {} });
    cmd.action((...args: unknown[]) => { called = true; options = (args.at(-1) as Command).opts(); });
    for (const child of cmd.commands) inert(child);
  };
  inert(program);
  await program.parseAsync(command.split(" "), { from: "user" });
  expect(called).toBe(true);
  return options;
}
it.each([
  ["seat handover fixture@demo --reason --dry-run", false],
  ["seat restart fixture@demo --keep-conversation --reason --plan", false],
  ["up fixture.yaml --name --plan", false],
  ["seat handover fixture@demo --reason=qa --dry-run", true],
  ["seat handover fixture@demo --reason --source --dry-run", true],
  ["seat restart fixture@demo --keep-conversation --reason=qa --plan", true],
  ["up fixture.yaml --name=qa --plan", true],
  // A lone `-` is an operand to commander, not an option, so it takes no value.
  ["seat handover - --reason --dry-run", false],
  ["seat handover - --reason --reason --dry-run", true],
] as const)("read flag agrees with real inert CLI dispatch: %s", async (command, read) => {
  const options = await parse(command);
  expect(!!(options.plan || options.dryRun)).toBe(read);
  expect(decide("rig " + command, policy)).toBe(read ? "allow" : "ask");
});

it.each([
  ["up", "fixture.yaml", "--plan"], ["launch", "fixture", "--plan"], ["bootstrap", "fixture.yaml", "--plan"],
  ["bundle install", "fixture.rigbundle", "--plan"], ["handover", "fixture@demo", "--dry-run"],
  ["seat handover", "fixture@demo", "--dry-run"], ["seat launch", "fixture@demo --fresh", "--plan"],
  ["seat restart", "fixture@demo --keep-conversation", "--plan"], ["setup", "", "--dry-run"], ["compact", "fixture@demo", "--state"],
])("a declared %s boolean does not consume the following read flag", async (prefix, target, readFlag) => {
  let cmd = createProgram();
  for (const part of prefix.split(" ")) cmd = cmd.commands.find(c => c.name() === part)!;
  for (const option of cmd.options.filter(o => !o.required && !o.optional && o.long)) {
    const command = [prefix, target, option.long, readFlag].filter(Boolean).join(" ");
    const options = await parse(command);
    expect(!!(options.plan || options.dryRun || options.state), command).toBe(true);
    expect(decide("rig " + command, policy), command).toBe("allow");
  }
});

// The other direction: every option the table lists as value-free is one the command declares without a value. If one
// later takes a value, it would take the read flag as that value and the command would act while the hook allows it.
it.each(Object.entries(p.LIFECYCLE_READ_FLAGS) as Array<[string, { read: string; flags: string[] }]>)(
  "every option listed for %s takes no value in the CLI", (prefix, form) => {
    let cmd = createProgram();
    for (const part of prefix.split(" ")) cmd = cmd.commands.find(c => c.name() === part)!;
    const valueFree = cmd.options.filter(o => !o.required && !o.optional).map(o => o.long);
    for (const flag of [form.read, ...form.flags]) expect(valueFree, `${prefix} ${flag}`).toContain(flag);
  });

// The walk reads long options only, and gives every option it doesn't list a value. A short alias or an option whose value
// is optional would read differently in commander, so none of the read commands declares either.
it.each(Object.keys(p.LIFECYCLE_READ_FLAGS))("%s declares no short alias and no optional-value option", prefix => {
  let cmd = createProgram();
  for (const part of prefix.split(" ")) cmd = cmd.commands.find(c => c.name() === part)!;
  expect(cmd.options.filter(o => o.short || o.optional).map(o => o.flags)).toEqual([]);
});
