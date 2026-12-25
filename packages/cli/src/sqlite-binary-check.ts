// rig doctor's sqlite_binary row: does the CLI's own better-sqlite3 open a database? The daemon keeps its state in SQLite,
// so without a working binary `rig up` fails. npm 11, pnpm and bun can skip the install-time check (scripts/check-abi.mjs),
// so this is the check that still runs. It opens an in-memory database in a child process, with check-abi.mjs's own probe,
// so a native crash is reported rather than ending doctor, and names the case the way check-abi.mjs does.
import { createRequire } from "node:module";
import { spawn } from "node:child_process";

export type SqliteOpenResult = { ok: true } | { ok: false; detail: string; code?: string; notRun?: boolean };
export interface SqliteBinaryCheck { name: "sqlite_binary"; status: "pass" | "fail" | "skipped"; message: string; reason?: string; fix?: string }

// As in scripts/check-abi.mjs: better-sqlite3 13 ships a binary for these platforms and CPUs.
const PREBUILT_PLATFORMS = ["linux", "darwin", "win32"];
const PREBUILT_ARCHS = ["x64", "arm64"];
const REINSTALL = "Reinstall @openrig/cli with the tool you installed it with (for npm: npm install -g @openrig/cli).";
const REASON = "The daemon keeps its state in SQLite, so rig up can't start without a working better-sqlite3 binary.";

/** Opens ":memory:" with the CLI's own better-sqlite3, through check-abi.mjs's probe, which ships in the package's scripts/
 *  folder (two levels above this module, in src/ and in dist/ alike). That probe waits for its child with spawnSync, so it
 *  runs here in a child of its own: doctor's other rows, reading the daemon meanwhile, aren't held up while it opens. */
export async function openCliSqlite(): Promise<SqliteOpenResult & { missingPackage?: true; unchecked?: string }> {
  let addon: string;
  try {
    addon = createRequire(import.meta.url).resolve("better-sqlite3");
  } catch (error) {
    return { ok: false, missingPackage: true, code: "MODULE_NOT_FOUND", detail: (error as Error).message.split("\n")[0]! };
  }
  const probe = new URL("../scripts/check-abi.mjs", import.meta.url).href;
  const script = `import(${JSON.stringify(probe)}).then(async ({ openInChildProcess }) => {
    const { spawnSync } = await import("node:child_process");
    process.stdout.write(JSON.stringify(openInChildProcess(${JSON.stringify(addon)}, spawnSync)));
  }, (e) => { process.stdout.write(JSON.stringify({ ok: false, notRun: true, unchecked: "its probe (scripts/check-abi.mjs) couldn't be loaded", detail: String(e && e.message || e).split("\\n")[0] })); });`;
  return new Promise((resolve) => {
    let out = "";
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "ignore"] });
    } catch (error) {
      resolve({ ok: false, notRun: true, detail: (error as Error).message });
      return;
    }
    child.stdout!.on("data", (d) => { out += d; });
    child.once("error", (error) => resolve({ ok: false, ...(/EPERM|EACCES/.test((error as NodeJS.ErrnoException).code ?? "") ? { notRun: true } : {}), detail: error.message }));
    child.once("close", (code, signal) => {
      try { resolve(JSON.parse(out)); } catch { resolve({ ok: false, detail: `the check's own process ended (${signal ?? `exit ${code}`}) without an answer` }); }
    });
  });
}

export async function sqliteBinaryCheck(
  open: () => Promise<SqliteOpenResult & { missingPackage?: true; unchecked?: string }> = openCliSqlite,
  platform: string = process.platform,
  arch: string = process.arch,
): Promise<SqliteBinaryCheck> {
  const name = "sqlite_binary";
  const target = `${platform}-${arch}`;
  let opened: SqliteOpenResult & { missingPackage?: true; unchecked?: string };
  try {
    opened = await open();
  } catch (error) {
    opened = { ok: false, detail: (error as Error).message };
  }
  if (opened.ok) return { name, status: "pass", message: `better-sqlite3 opens a database (${target}, Node ${process.version}).` };
  if (opened.notRun) {
    return { name, status: "skipped", message: `Opening a database wasn't checked: ${opened.unchecked ?? "a Node process couldn't be started here, which a sandbox can block"}. Detail: ${opened.detail}` };
  }
  if (opened.missingPackage) {
    return { name, status: "fail", message: `better-sqlite3 isn't installed with @openrig/cli, so the install is incomplete. Detail: ${opened.detail}`, reason: REASON, fix: REINSTALL };
  }
  if (opened.code === "MODULE_NOT_FOUND" && opened.detail.includes("better_sqlite3.node")) {
    if (PREBUILT_PLATFORMS.includes(platform) && PREBUILT_ARCHS.includes(arch)) {
      return { name, status: "fail", message: `The native binary for ${target} is missing from better-sqlite3, so the install is incomplete. Detail: ${opened.detail}`, reason: REASON, fix: REINSTALL };
    }
    return { name, status: "fail", message: `better-sqlite3 13 has no binary for ${target}: it ships them for Linux, macOS and Windows on x64 and arm64. Detail: ${opened.detail}`, reason: REASON, fix: "Run OpenRig on Linux, macOS or Windows, on x64 or arm64." };
  }
  if (opened.code === "ERR_DLOPEN_FAILED") {
    return { name, status: "fail", message: `The native binary for ${target} in better-sqlite3 couldn't be loaded (damaged, or built for another system). Detail: ${opened.detail}`, reason: REASON, fix: REINSTALL };
  }
  return { name, status: "fail", message: `better-sqlite3 couldn't open a database. Detail: ${opened.detail}`, reason: REASON, fix: `${REINSTALL} If that fails, use Node 22 or 24.` };
}
