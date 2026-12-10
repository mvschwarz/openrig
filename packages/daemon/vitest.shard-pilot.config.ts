import { defineConfig } from "vitest/config";
import { version } from "vitest/node";
import base from "./vitest.config.js";
import { pilotVitestVersion, requirePilot } from "../../scripts/shard-balancing/pilot-contract.mjs";
import { PilotSequencer } from "../../scripts/shard-balancing/sequencer.mjs";

// Keep the version pin on the actual weighted runner, not the shared slicer
// that the PR smoke fixture exercises against the installed Vitest.
requirePilot(version === pilotVitestVersion, "unsupported pilot Vitest version");

// This config is never selected by the regular daemon jobs. The experiment
// replaces only membership; BaseSequencer.sort and the project groups stay.
export default defineConfig({
  ...base,
  test: { ...base.test, sequence: { ...base.test?.sequence, sequencer: PilotSequencer } },
});
