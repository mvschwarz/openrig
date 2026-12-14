// Generated from packages/daemon/asset-sources. Do not edit.
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
// Shared by installed daemon consumers and the standalone plugin distribution.
const fs = require("node:fs");
const path = require("node:path");
function readPlatformEnv(env, name, platform = process.platform) {
    if (platform !== "win32")
        return env[name];
    const key = Object.keys(env).sort().find(key => key.toUpperCase() === name.toUpperCase());
    return key === undefined ? undefined : env[key];
}
/** Windows helper runtime, independent of the interactive pane shell and PATH. */
function windowsPowerShell(env = process.env, lookup = "native") {
    // A bootstrap entered through either Git Bash or PowerShell must remain a bare command.
    // It executes in the target shell's PATH, unlike the daemon's native helper processes.
    if (lookup === "shell-bootstrap")
        return "powershell.exe";
    return path.win32.join(readPlatformEnv(env, "SystemRoot", "win32") || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}
const regular = (file) => { try {
    return fs.statSync(file).isFile();
}
catch {
    return false;
} };
function findWindowsExecutable(program, searchPath, pathExt = ".COM;.EXE;.BAT;.CMD", cwd) {
    const seatCwd = cwd && (path.win32.isAbsolute(cwd) || path.isAbsolute(cwd)) ? cwd : undefined;
    const directories = searchPath.split(path.delimiter).map(dir => dir.replace(/^"(.*)"$/, "$1"))
        .map(dir => path.win32.isAbsolute(dir) || !seatCwd ? dir : path.resolve(seatCwd, dir));
    const configuredExtensions = pathExt.split(";").filter(Boolean);
    const extensionIsExplicit = [".exe", ".com", ".bat", ".cmd", ...configuredExtensions.map(ext => ext.toLowerCase())].includes(path.win32.extname(program).toLowerCase());
    const extensions = extensionIsExplicit ? [""] : configuredExtensions;
    const candidates = [];
    if (path.win32.isAbsolute(program))
        candidates.push(...extensions.map(ext => program + ext));
    else {
        if (/[\\/]/.test(program)) {
            if (!seatCwd)
                return { directories };
            candidates.push(...extensions.map(ext => path.resolve(seatCwd, program + ext)));
        }
        else
            for (const dir of directories) {
                if (!path.win32.isAbsolute(dir))
                    return { directories };
                candidates.push(...extensions.map(ext => path.join(dir, program + ext)));
                if (candidates.some(regular))
                    break;
            }
    }
    const selected = candidates.find(regular);
    return { directories, selected };
}
/** Select standard Node npm entries without evaluating a batch launcher.
 * Relative entries are resolved only against the supplied seat directory,
 * never implicitly against the daemon's directory. */
function resolveWindowsCommand(words, searchPath, pathExt = ".COM;.EXE;.BAT;.CMD", cwd, policy = {}) {
    const [program, ...args] = words;
    if (!program)
        return words;
    const { directories, selected } = findWindowsExecutable(program, searchPath, pathExt, cwd);
    if (!selected)
        return words;
    const extension = path.extname(selected).toLowerCase();
    if (extension === ".exe" || extension === ".com")
        return [fs.realpathSync.native(selected), ...args];
    if (extension === ".bat")
        throw new Error("Windows launch requires a native executable or a standard Node npm entry");
    if (extension !== ".cmd")
        return [fs.realpathSync.native(selected), ...args];
    const source = fs.readFileSync(selected, "utf8");
    const invocation = /"(node(?:\.exe)?|%dp0%\\node\.exe|%_prog%)"\s+"(%dp0%[\\/][^"]+)"\s+%\*/i.exec(source)
        ?? (() => { const entry = /"(%dp0%[\\/][^"]+)"\s+%\*/i.exec(source); return entry ? [entry[0], "node", entry[1]] : null; })();
    if (!invocation) {
        throw new Error("Unrecognized Windows Node npm shim");
    }
    const directory = path.dirname(selected);
    const parts = invocation[2].slice("%dp0%".length).split(/[\\/]/).filter(Boolean);
    const local = path.basename(directory).toLowerCase() === ".bin";
    if (parts.shift()?.toLowerCase() !== (local ? ".." : "node_modules"))
        throw new Error("Unrecognized Windows npm layout");
    if (parts.some(part => part === "." || part === ".."))
        throw new Error("Windows npm entry escapes its package");
    const packageParts = parts.splice(0, parts[0]?.startsWith("@") ? 2 : 1);
    const packageRoot = path.join(local ? path.dirname(directory) : path.join(directory, "node_modules"), ...packageParts);
    const manifest = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8"));
    const name = path.basename(selected, path.extname(selected)).toLowerCase();
    const entries = typeof manifest.bin === "string"
        ? (String(manifest.name).split("/").at(-1)?.toLowerCase() === name ? [manifest.bin] : [])
        : Object.entries(manifest.bin ?? {}).filter(([key]) => key.toLowerCase() === name).map(([, value]) => value);
    if (manifest.name !== packageParts.join("/") || entries.length !== 1 || typeof entries[0] !== "string" || path.isAbsolute(entries[0]))
        throw new Error("Windows npm entry does not match its package");
    if (policy.packageName && manifest.name !== policy.packageName)
        throw new Error("Windows npm package differs from the selected runtime");
    const entry = path.resolve(packageRoot, entries[0]);
    const relative = path.relative(packageRoot, entry);
    if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative))
        throw new Error("Windows npm entry escapes its package");
    if (!regular(entry)
        || fs.realpathSync.native(entry) !== fs.realpathSync.native(path.join(packageRoot, ...parts)))
        throw new Error("Windows npm entry does not match its shim");
    const siblingNode = path.join(directory, "node.exe");
    let node = policy.nodeExecutable ?? (regular(siblingNode) ? siblingNode : undefined);
    if (!node)
        for (const dir of directories) {
            if (!path.win32.isAbsolute(dir))
                return words;
            const candidate = path.join(dir, "node.exe");
            if (regular(candidate)) {
                node = candidate;
                break;
            }
        }
    if (!node)
        throw new Error("Windows npm entry requires Node on its launch PATH");
    return [fs.realpathSync.native(node), fs.realpathSync.native(entry), ...args];
}
function parseWindowsProcesses(output) {
    const rows = JSON.parse(output.replace(/^\uFEFF/, ""));
    if (!Array.isArray(rows))
        throw new Error("Windows process census was not an array");
    return rows.flatMap((value) => {
        const row = value;
        if (row?.ProcessId === 0)
            return []; // The system idle pseudo-process is never a launch PID.
        if (!row || !Number.isSafeInteger(row.ProcessId) || Number(row.ProcessId) <= 0
            || !Number.isSafeInteger(row.ParentProcessId) || Number(row.ParentProcessId) < 0) {
            throw new Error("Windows process census has an unreadable PID or parent; absence is unproven");
        }
        const identityReadable = typeof row.Name === "string" && row.Name.length > 0
            && typeof row.ExecutablePath === "string" && row.ExecutablePath.length > 0
            && typeof row.CommandLine === "string" && row.CommandLine.length > 0 && typeof row.StartedAt === "string"
            && Number.isFinite(Date.parse(row.StartedAt));
        return [{ platform: "win32", pid: Number(row.ProcessId), ppid: Number(row.ParentProcessId),
                executableName: typeof row.Name === "string" ? row.Name : "",
                executablePath: typeof row.ExecutablePath === "string" ? row.ExecutablePath : "",
                command: typeof row.CommandLine === "string" ? row.CommandLine : "",
                startedAt: typeof row.StartedAt === "string" ? row.StartedAt : "",
                ...(!identityReadable ? { identityReadable: false } : {}) }];
    });
}
function windowsCensusArgs() {
    const script = "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new(); @(Get-CimInstance Win32_Process -ErrorAction Stop | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine,@{n='StartedAt';e={if($_.CreationDate){$_.CreationDate.ToUniversalTime().ToString('o')}}}) | ConvertTo-Json -Compress";
    return ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")];
}
module.exports = { findWindowsExecutable, readPlatformEnv, windowsPowerShell, resolveWindowsCommand, parseWindowsProcesses, windowsCensusArgs };
