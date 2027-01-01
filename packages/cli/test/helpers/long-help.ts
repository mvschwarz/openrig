import { Command } from "commander";
import { runProgram } from "../../src/cli-error.js";

// A command whose help is written in many chunks, so a reader that closes after the first leaves writes still to come.
const program = new Command("rig").description("fixture");
const long = program.command("long").description("fixture with a long help");
long.setMaxListeners(0);
for (let i = 0; i < 300; i++) long.addHelpText("after", `help line ${i} ${"x".repeat(200)}`);
process.exitCode = await runProgram(program, ["node", "rig", ...process.argv.slice(2)]);
