import { describe, expect, it } from "vitest";
import { ghConfigDir, vercelGlobalDir } from "../src/domain/studio-signin-folders.js";

describe("the folders GitHub's and Vercel's CLIs read", () => {
  it("follows gh's own rule: GH_CONFIG_DIR, else XDG_CONFIG_HOME/gh, else ~/.config/gh", () => {
    expect(ghConfigDir({ GH_CONFIG_DIR: "/cfg/gh-own", XDG_CONFIG_HOME: "/xdg" }, "/home/owner")).toBe("/cfg/gh-own");
    expect(ghConfigDir({ XDG_CONFIG_HOME: "/xdg" }, "/home/owner")).toBe("/xdg/gh");
    expect(ghConfigDir({}, "/home/owner")).toBe("/home/owner/.config/gh");
  });

  it("follows Vercel's own rule when none of its folders exists yet: the first data folder, per platform", () => {
    const none = () => false;
    expect(vercelGlobalDir({}, "/home/owner", "linux", none)).toBe("/home/owner/.local/share/com.vercel.cli");
    expect(vercelGlobalDir({}, "/Users/owner", "darwin", none)).toBe("/Users/owner/Library/Application Support/com.vercel.cli");
    expect(vercelGlobalDir({ XDG_DATA_HOME: "/data" }, "/Users/owner", "darwin", none)).toBe("/data/com.vercel.cli");
  });

  it("uses the folder the CLI already uses: the current one first, then the legacy ~/.now, then legacy now data", () => {
    const only = (folder: string) => (candidate: string) => candidate === folder;
    expect(vercelGlobalDir({}, "/home/owner", "linux", only("/home/owner/.now"))).toBe("/home/owner/.now");
    expect(vercelGlobalDir({}, "/home/owner", "linux", only("/home/owner/.local/share/now"))).toBe("/home/owner/.local/share/now");
    expect(vercelGlobalDir({ XDG_DATA_DIRS: "/usr/local/share:/usr/share" }, "/home/owner", "linux", only("/usr/share/com.vercel.cli")))
      .toBe("/usr/share/com.vercel.cli");
    const both = (candidate: string) => candidate === "/home/owner/.now" || candidate === "/home/owner/.local/share/com.vercel.cli";
    expect(vercelGlobalDir({}, "/home/owner", "linux", both)).toBe("/home/owner/.local/share/com.vercel.cli");
  });
});
