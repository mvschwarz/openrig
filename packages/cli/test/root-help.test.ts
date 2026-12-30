import { expect, it } from "vitest";
import { createProgram } from "../src/index.js";
import { createRootHelpProgram, rootHelpEntries } from "../src/root-help.js";

it.each([undefined, 40, 140])("renders the full root help at width %s", (width) => {
  const full = createProgram();
  const helpOnly = createRootHelpProgram(rootHelpEntries(full));
  const render = (program: typeof full) => {
    let output = "";
    program.configureOutput({
      getOutHelpWidth: () => width,
      writeOut: (text) => { output += text; },
    });
    program.outputHelp();
    return output;
  };
  expect(render(helpOnly)).toBe(render(full));
});
