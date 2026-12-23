import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { studioSeatEnvironment } from "../src/domain/studio-startup.js";
import { publicSeatEnvironment } from "../src/domain/seat-launch-environment.js";

// The Press's digests skill checks a post with Studio's own rules, and finds Studio from its flags, then OPENRIG_STUDIO_UI_DIR and
// OPENRIG_STUDIO_UI_CONFIG, then a scan of the process list, which a sandboxed seat may not see.
// When Core runs Studio, every seat's launch environment carries the two paths Core starts the UI with.
describe("the Studio paths in a seat's launch environment", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
  const payload = () => {
    const root = mkdtempSync(join(tmpdir(), "studio-payload-")); dirs.push(root);
    mkdirSync(join(root, "ui", "server"), { recursive: true });
    writeFileSync(join(root, "payload.json"), JSON.stringify({ sdkRoot: "sdk", uiEntry: "ui/server/host.mjs", releaseDescriptor: "release.json" }));
    return root;
  };

  it("names the UI folder (the one holding server/host.mjs) and the config file the UI is started with", async () => {
    const root = payload();
    expect(await studioSeatEnvironment(true, "/h/.openrig", root, {})).toEqual({
      OPENRIG_STUDIO_UI_DIR: join(root, "ui"), OPENRIG_STUDIO_UI_CONFIG: "/h/.openrig/studio/.runtime/core/studio-ui.json",
    });
    expect((await studioSeatEnvironment(true, "/h/.openrig", root, { OPENRIG_STUDIO_DIR: "/s" })).OPENRIG_STUDIO_UI_CONFIG)
      .toBe("/s/.runtime/core/studio-ui.json");
  });

  it("is empty with Studio off or no packaged Studio, so nothing points at a Studio that doesn't run", async () => {
    expect(await studioSeatEnvironment(false, "/h/.openrig", payload(), {})).toEqual({});
    const empty = mkdtempSync(join(tmpdir(), "studio-none-")); dirs.push(empty);
    expect(await studioSeatEnvironment(true, "/h/.openrig", empty, {})).toEqual({});
  });

  it("reaches the seat: both names are among the variables a seat's launch passes on", () => {
    expect(publicSeatEnvironment({ OPENRIG_STUDIO_UI_DIR: "/p/ui", OPENRIG_STUDIO_UI_CONFIG: "/c.json", UNRELATED: "x" }))
      .toEqual({ OPENRIG_STUDIO_UI_DIR: "/p/ui", OPENRIG_STUDIO_UI_CONFIG: "/c.json" });
  });
});
