import { writeFileSync } from "node:fs";
import { createProgram } from "../packages/cli/dist/index.js";
import { rootHelpEntries } from "../packages/cli/dist/root-help.js";

const entries = rootHelpEntries(createProgram());
writeFileSync(new URL("../packages/cli/dist/root-help.json", import.meta.url), JSON.stringify(entries) + "\n");
