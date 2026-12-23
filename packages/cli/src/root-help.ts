import { readFileSync } from "node:fs";
import { Command } from "commander";
import { configureRoot } from "./program-root.js";

type HelpEntry = { term: string; description: string };

export function rootHelpEntries(program: Command): HelpEntry[] {
  const help = program.createHelp();
  return help.visibleCommands(program).map((command) => ({
    term: help.subcommandTerm(command),
    description: help.subcommandDescription(command),
  }));
}

export function createRootHelpProgram(entries: readonly HelpEntry[]): Command {
  const program = configureRoot(new Command()).helpCommand(false);
  // The terms already include aliases, argument names and the implicit help command.
  // Use Commander to retain its normal width, color and help footer handling.
  for (const { term, description } of entries) {
    program.addCommand(new Command().name(term).description(description));
  }
  return program;
}

export function outputRootHelp(error: boolean): void {
  const entries = JSON.parse(readFileSync(new URL("./root-help.json", import.meta.url), "utf8")) as HelpEntry[];
  createRootHelpProgram(entries).outputHelp({ error });
}
