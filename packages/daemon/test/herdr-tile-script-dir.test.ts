// Herdr's saved restart command names each tile's attach script: the folder is absolute, so a pane Herdr restores in any
// working directory still finds it.
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createHerdrProviders } from "../src/domain/terminal/herdr-sessions.js";

afterEach(() => vi.unstubAllEnvs());

it("a relative OPENRIG_HOME still gives an absolute tile script folder", () => {
  vi.stubEnv("OPENRIG_HOME", "state");
  const providers = createHerdrProviders({ ...process.env, OPENRIG_HOME: "state" });
  const dir = (providers.defaultProvider as any).deps.tileScriptDir as string;
  expect(path.isAbsolute(dir)).toBe(true);
  expect(dir).toBe(path.resolve("state", "run", "herdr-tiles"));
});
