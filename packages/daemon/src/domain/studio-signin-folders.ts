import fs from "node:fs";
import path from "node:path";

// The folders GitHub's and Vercel's own CLIs read, for Studio's sign-in to log the agents in where their CLIs look.
// Studio's sign-in never guesses a folder: a login written anywhere else is a second, unused login. A local Core's
// agents run as the owner, with the owner's environment, so each folder follows that CLI's own rule.

/** gh's config folder (go-gh pkg/config ConfigDir): GH_CONFIG_DIR, else $XDG_CONFIG_HOME/gh, else ~/.config/gh. */
export function ghConfigDir(env: NodeJS.ProcessEnv, home: string): string {
  if (env.GH_CONFIG_DIR) return env.GH_CONFIG_DIR;
  if (env.XDG_CONFIG_HOME) return path.join(env.XDG_CONFIG_HOME, "gh");
  return path.join(home, ".config", "gh");
}

/** Vercel's global config folder (@vercel/cli-config getGlobalPathConfig): the first existing folder among its data
 *  folders (xdg-app-paths "com.vercel.cli": $XDG_DATA_HOME, else ~/.local/share on Linux or ~/Library/Application
 *  Support on macOS, then each $XDG_DATA_DIRS entry), the legacy ~/.now, and the legacy "now" data folders; else the
 *  first data folder. */
export function vercelGlobalDir(env: NodeJS.ProcessEnv, home: string, platform: NodeJS.Platform = process.platform,
  isDirectory: (folder: string) => boolean = (folder) => { try { return fs.lstatSync(folder).isDirectory(); } catch { return false; } }): string {
  const data = env.XDG_DATA_HOME || (platform === "darwin" ? path.join(home, "Library", "Application Support") : path.join(home, ".local", "share"));
  const dataDirs = [data, ...(env.XDG_DATA_DIRS ? env.XDG_DATA_DIRS.split(path.delimiter) : [])];
  const vercel = dataDirs.map((dir) => path.join(dir, "com.vercel.cli"));
  const candidates = [...vercel, path.join(home, ".now"), ...dataDirs.map((dir) => path.join(dir, "now"))];
  return candidates.find(isDirectory) ?? vercel[0]!;
}
