"use strict";
const fs = require("node:fs");
const path = require("node:path");

// Kept inside the skill: native skill-folder copies need project packet selection without the rest of the plugin.
// Return null for unavailable project storage; never replace the owner's ignore file or follow storage outside it.
function projectCompactionDir(project, { packets = false } = {}) {
  if (!project || !path.isAbsolute(project)) return null;
  try {
    const root = fs.realpathSync(project);
    if (!fs.statSync(root).isDirectory()) return null;
    const dir = path.join(root, ".openrig", "compaction");
    const folders = [path.join(root, ".openrig"), dir, ...(packets ? [path.join(dir, "packets")] : [])];
    const missing = [];
    // Inspect the whole existing chain before creating anything. A launch project may itself have a linked spelling,
    // but each storage component must be an ordinary directory at exactly its canonical project-local path.
    for (const folder of folders) {
      try {
        if (!fs.lstatSync(folder).isDirectory() || fs.realpathSync(folder) !== folder) return null;
      } catch (error) { if (error.code !== "ENOENT") throw error; missing.push(folder); }
    }
    const ignore = path.join(dir, ".gitignore");
    let needsIgnore = false;
    try {
      const stat = fs.lstatSync(ignore);
      if (!stat.isFile() || stat.size !== 2 || fs.readFileSync(ignore, "utf8") !== "*\n") return null;
    } catch (error) { if (error.code !== "ENOENT") throw error; needsIgnore = true; }
    for (const folder of missing) fs.mkdirSync(folder, { mode: 0o700 });
    if (needsIgnore) fs.writeFileSync(ignore, "*\n", { flag: "wx", mode: 0o600 });
    const selected = folders[folders.length - 1];
    if (packets) fs.accessSync(selected, fs.constants.W_OK | fs.constants.X_OK);
    return selected;
  } catch { return null; }
}

function launchProject(env = process.env) {
  return env.OPENRIG_SEAT_PROJECT_DIR || env.CLAUDE_PROJECT_DIR;
}

module.exports = { projectCompactionDir, launchProject };
