"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

// Kept inside the skill: native skill-folder copies need project packet selection without the rest of the plugin.
// Reject linked storage at check time and preserve nonempty owner ignore files. Subsequent pathname-based writes
// do not guard against another process replacing a directory after this validation.
function projectCompactionDir(project, { packets = false } = {}) {
  if (!project || !path.isAbsolute(project)) return null;
  try {
    const root = fs.realpathSync(project);
    if (!fs.statSync(root).isDirectory()) return null;
    const dir = path.join(root, ".openrig", "compaction");
    const folders = [path.join(root, ".openrig"), dir, ...(packets ? [path.join(dir, "packets")] : [])];
    const missing = [];
    const ordinaryFolder = folder => fs.lstatSync(folder).isDirectory() && fs.realpathSync(folder) === folder;
    // Inspect the whole existing chain before creating anything. A launch project may itself have a linked spelling,
    // but each storage component must be an ordinary directory at exactly its canonical project-local path.
    for (const folder of folders) {
      try {
        if (!ordinaryFolder(folder)) return null;
      } catch (error) { if (error.code !== "ENOENT") throw error; missing.push(folder); }
    }
    const ignore = path.join(dir, ".gitignore");
    const ordinaryIgnore = () => {
      const stat = fs.lstatSync(ignore);
      return stat.isFile() && stat.size === 2 && fs.readFileSync(ignore, "utf8") === "*\n";
    };
    const emptyOwnIgnore = () => {
      const stat = fs.lstatSync(ignore);
      return stat.isFile() && stat.size === 0 && (typeof process.getuid !== "function"
        || (stat.uid === process.getuid() && fs.statSync(dir).uid === process.getuid()));
    };
    let needsIgnore = false;
    try {
      if (!ordinaryIgnore()) { if (!emptyOwnIgnore()) return null; needsIgnore = true; }
    } catch (error) { if (error.code !== "ENOENT") throw error; needsIgnore = true; }
    for (const folder of missing) {
      try { fs.mkdirSync(folder, { mode: 0o700 }); }
      catch (error) { if (error.code !== "EEXIST" || !ordinaryFolder(folder)) throw error; }
    }
    if (needsIgnore) {
      const staged = path.join(dir, `.${randomUUID()}.gitignore`);
      try {
        fs.writeFileSync(staged, "*\n", { flag: "wx", mode: 0o600 });
        // Recover only an empty ordinary file in our own storage, left by an older interrupted/full-drive write.
        try { if (emptyOwnIgnore()) fs.unlinkSync(ignore); }
        catch (error) { if (error.code !== "ENOENT") throw error; }
        try { fs.linkSync(staged, ignore); }
        catch (error) {
          if (["ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EPERM"].includes(error.code)) {
            // Filesystems without hard links keep the exclusive-write route; remove our own incomplete file on failure.
            try {
              const fd = fs.openSync(ignore, "wx", 0o600);
              try { fs.writeFileSync(fd, "*\n"); }
              catch (writeError) { fs.unlinkSync(ignore); throw writeError; }
              finally { fs.closeSync(fd); }
            } catch (writeError) { if (writeError.code !== "EEXIST" || !ordinaryIgnore()) throw writeError; }
          } else if (error.code !== "EEXIST" || !ordinaryIgnore()) throw error;
        }
      } finally { fs.rmSync(staged, { force: true }); }
    }
    const selected = folders[folders.length - 1];
    if (packets) fs.accessSync(selected, fs.constants.W_OK | fs.constants.X_OK);
    return selected;
  } catch { return null; }
}

function launchProject(env = process.env) {
  return env.OPENRIG_SEAT_PROJECT_DIR || env.CLAUDE_PROJECT_DIR;
}

module.exports = { projectCompactionDir, launchProject };
