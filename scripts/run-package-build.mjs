// Generated from run-package-build.mts by npm run generate:script-entries.
import { existsSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
export function packageBuildShell(platform, env, exists = existsSync) {
    if (platform !== 'win32')
        return 'bash';
    for (const root of [env.ProgramFiles, env.ProgramW6432, 'C:\\Program Files'].filter((root) => Boolean(root))) {
        const candidate = path.win32.join(root, 'Git', 'bin', 'bash.exe');
        if (exists(candidate))
            return candidate;
    }
    // Git for Windows installed elsewhere (for example D:\Git): the bash beside the git.exe on PATH.
    for (const dir of (env.PATH ?? env.Path ?? '').split(path.win32.delimiter).filter(Boolean)) {
        if (!exists(path.win32.join(dir, 'git.exe')))
            continue;
        // git.exe sits in <root>\cmd or <root>\mingw64\bin; Git Bash is <root>\bin\bash.exe.
        const root = path.win32.basename(dir).toLowerCase() === 'bin' && path.win32.basename(path.win32.dirname(dir)).toLowerCase() === 'mingw64'
            ? path.win32.join(dir, '..', '..') : path.win32.join(dir, '..');
        const candidate = path.win32.join(root, 'bin', 'bash.exe');
        if (exists(candidate))
            return candidate;
    }
    throw new Error('Native Windows packaging requires Git for Windows (Git Bash); WSL bash is not a native build shell.');
}
let invokedDirectly = false;
try {
    invokedDirectly = Boolean(process.argv[1]) && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
}
catch { /* Imported without an existing entry file. */ }
if (invokedDirectly) {
    const result = spawnSync(packageBuildShell(process.platform, process.env), ['scripts/build-package.sh'], { cwd: path.resolve(import.meta.dirname, '..'), stdio: 'inherit', windowsHide: true });
    if (result.error)
        throw new Error('Package build shell could not be started.');
    process.exitCode = result.status ?? 1;
}
