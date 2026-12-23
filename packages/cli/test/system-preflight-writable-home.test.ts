import { describe, expect, it } from "vitest";
import type { RiggedConfig } from "../src/config-store.js";
import { buildWritableHomeCheck } from "../src/system-preflight.js";

// Which folders the writable-home check looks at, by platform. The check is recorded instead of run, so each platform's
// rule is tested on any host.
const home = "/home/person/.openrig";
const config = (db: string, transcripts: string, enabled = true) => ({ db: { path: db }, transcripts: { enabled, path: transcripts } }) as unknown as RiggedConfig;

function run(platform: NodeJS.Platform, db: string, transcripts: string, unwritable: string[], enabled = true) {
  const seen: string[] = [];
  const created: string[] = [];
  const result = buildWritableHomeCheck(config(db, transcripts, enabled), home, {
    platform,
    mkdirp: (dirPath) => { created.push(dirPath); },
    checkWritable: (dirPath) => { seen.push(dirPath); if (unwritable.includes(dirPath)) throw new Error("EACCES"); },
  });
  return { seen, created, result };
}

describe("writable_home: the database and transcript folders", () => {
  it.each(["darwin", "linux", "win32"] as const)("on %s, disabled capture neither creates nor checks the transcript folder", (platform) => {
    const { seen, created, result } = run(platform, "/srv/openrig/openrig.sqlite", "/srv/openrig/transcripts", ["/srv/openrig/transcripts"], false);
    expect(result.ok).toBe(true);
    expect(seen).toEqual([home, "/srv/openrig"]);
    expect(created).toEqual([home, "/srv/openrig"]);
  });

  it.each(["darwin", "linux"] as const)("on %s, a folder inside OpenRig home is covered by the home's own check", (platform) => {
    const { seen, result } = run(platform, `${home}/data/openrig.sqlite`, `${home}/transcripts`, [`${home}/data`, `${home}/transcripts`]);
    expect(seen).toEqual([home]);
    expect(result.ok).toBe(true);
  });

  it("on Windows, each folder inside OpenRig home is still checked", () => {
    const { seen, result } = run("win32", `${home}/data/openrig.sqlite`, `${home}/transcripts`, [`${home}/data`]);
    expect(seen).toEqual([home, `${home}/data`, `${home}/transcripts`]);
    expect(result).toMatchObject({ ok: false, error: `Cannot write to ${home}/data (Database directory).` });
  });

  it.each(["darwin", "linux", "win32"] as const)("on %s, a folder outside OpenRig home is checked", (platform) => {
    const { seen, result } = run(platform, "/srv/openrig/openrig.sqlite", "/srv/transcripts", ["/srv/openrig"]);
    expect(seen).toEqual([home, "/srv/openrig", "/srv/transcripts"]);
    expect(result).toMatchObject({ ok: false, error: "Cannot write to /srv/openrig (Database directory)." });
  });
});
