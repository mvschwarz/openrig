"use strict";
const { spawnSync } = require("node:child_process");

// The refocus trace needs a Python 3. PYTHON names the interpreter exactly. Otherwise a POSIX
// install provides python3, while a Windows install provides the py launcher (python.org) or
// python/python3 (Microsoft Store and other distributions); only an absent command moves on.
const WINDOWS_PYTHONS = [["py", ["-3"]], ["python3", []], ["python", []]];

function spawnPython(args, options) {
  const candidates = process.env.PYTHON ? [[process.env.PYTHON, []]]
    : process.platform === "win32" ? WINDOWS_PYTHONS : [["python3", []]];
  const deadline = Date.now() + options.timeout;
  let result;
  for (const [command, prefix] of candidates) {
    const timeout = deadline - Date.now();
    if (timeout <= 0) return { error: new Error("no time left in the refocus budget"), status: null, stdout: "", stderr: "" };
    result = spawnSync(command, [...prefix, ...args], { ...options, timeout });
    if (result.error?.code !== "ENOENT") return result;
  }
  return result;
}

module.exports = { spawnPython };
