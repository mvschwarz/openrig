import { defineConfig } from "vitest/config";
import base from "./vitest.config.js";
import { PilotSequencer } from "../../scripts/shard-balancing/sequencer.mjs";

// This config is never selected by the regular daemon jobs. The experiment
// replaces only membership; BaseSequencer.sort and the project groups stay.
export default defineConfig({
  ...base,
  test: { ...base.test, sequence: { ...base.test?.sequence, sequencer: PilotSequencer } },
});
