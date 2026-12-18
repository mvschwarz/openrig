#!/usr/bin/env node
// Generate scripts/check-abi.mjs with npm run build:abi-check.

// Postinstall native-SQLite check for @openrig/cli.
// OpenRig supports Node.js 22 and 24. better-sqlite3 13 requires Node 22 or
// newer; on Node 20 it installs and loads, then crashes (SIGSEGV) the first
// time a database is opened. This check refuses unsupported majors BEFORE any
// native code runs, then proves the binding can actually open a database.
// The open runs in a child process so a native crash is reported, not silent.

import type { SpawnSyncOptionsWithStringEncoding, SpawnSyncReturns } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";


const MINIMUM_MAJOR = 22;
const SUPPORTED_MAJORS = [MINIMUM_MAJOR, 24];

const box = (lines: string[]) =>
  [
    "",
    "  ╔══════════════════════════════════════════════════════════════╗",
    ...lines.map((line) => `  ║  ${line.padEnd(60)}║`),
    "  ╚══════════════════════════════════════════════════════════════╝",
    "",
  ].join("\n");

const FIX_INSTALL = "Fix:  nvm install 22 && npm install -g @openrig/cli";

type DatabaseProbeResult = { ok: true } | { ok: false; detail: string; notRun?: boolean };
type AbiResult = { ok: true; warning?: string } | { ok: false; message: string };

interface AbiDependencies {
  nodeVersion: string;
  loadNativeAddon: () => void;
  openNativeDatabase?: () => DatabaseProbeResult;
}

export function checkAbi({ nodeVersion, loadNativeAddon, openNativeDatabase }: AbiDependencies): AbiResult {
  // Phase 1: version-range check. Runs before any native code is loaded.
  const match = nodeVersion.match(/^v?(\d+)/);
  const major = match?.[1] ? parseInt(match[1], 10) : 0;

  const minorMatch = nodeVersion.match(/^v?22\.(\d+)/);
  if (major === 22 && minorMatch && Number(minorMatch[1]) < 14) {
    return {
      ok: false,
      message: box([
        "Node 22.14.0 or newer is required in the Node 22 line.",
        `Current: ${nodeVersion}`,
        "",
        "The SQLite binding requires Node-API 10.",
        "",
        FIX_INSTALL,
      ]),
    };
  }

  if (major < MINIMUM_MAJOR) {
    return {
      ok: false,
      message: box([
        "@openrig/cli requires Node.js 22 or 24 (LTS).",
        `Current: ${nodeVersion}`,
        "",
        "Node 20 is no longer supported: the SQLite binding",
        "(better-sqlite3 13) crashes when it opens a database there.",
        "",
        FIX_INSTALL,
      ]),
    };
  }

  if (major % 2 !== 0) {
    return {
      ok: false,
      message: box([
        "@openrig/cli does not support odd-numbered Node releases.",
        `Current: ${nodeVersion}`,
        "",
        "Supported: Node.js 22 and 24 (LTS).",
        "",
        FIX_INSTALL,
      ]),
    };
  }

  // Even majors above the supported range are untested, not refused.
  const warning = SUPPORTED_MAJORS.includes(major)
    ? undefined
    : box([
        `Node ${major} is untested with @openrig/cli.`,
        `Current: ${nodeVersion}`,
        "",
        "Supported: Node.js 22 and 24 (LTS). The SQLite check below",
        "passed, but other behavior on this Node is unverified.",
      ]);

  // Phase 2: load the native addon (ABI / packaging / permission problems).
  try {
    loadNativeAddon();
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    const isAbiMismatch = detail.includes("NODE_MODULE_VERSION");

    return {
      ok: false,
      message:
        box(
          isAbiMismatch
            ? [
                "better-sqlite3 native binary does not match this Node.",
                `Current: ${nodeVersion}`,
                "",
                "Fix:  npm rebuild better-sqlite3",
                " or:  nvm install 22 && npm install -g @openrig/cli",
              ]
            : [
                "better-sqlite3 native addon failed to load.",
                `Current: ${nodeVersion}`,
                "",
                "Fix:  npm rebuild better-sqlite3",
                "If that fails, reinstall with a supported Node version:",
                "      nvm install 22 && npm install -g @openrig/cli",
              ],
        ) + `  Detail: ${detail}\n`,
    };
  }

  // Phase 3: open an in-memory database. Loading alone does not prove the
  // binding works (Node 20 + better-sqlite3 13 loads, then segfaults here).
  if (openNativeDatabase) {
    const opened = openNativeDatabase();
    // The check's own child process couldn't start (a sandbox can refuse it). That says nothing about the binding,
    // which loaded, so it isn't a rebuild: say the open wasn't checked.
    if (!opened.ok && opened.notRun) {
      const lines = [
        "better-sqlite3 loaded, but the database check couldn't run:",
        "it couldn't start a Node process here, which a sandbox can",
        "block. Opening a database was not checked.",
      ];
      if (warning) lines.push("", `Node ${major} is also untested with @openrig/cli.`);
      return { ok: true, warning: box(lines) + `  Detail: ${opened.detail}\n` };
    }
    if (!opened.ok) {
      return {
        ok: false,
        message:
          box([
            "better-sqlite3 loaded but could not open a database.",
            `Current: ${nodeVersion}`,
            "",
            "Fix:  npm rebuild better-sqlite3",
            "If that fails, reinstall with Node 22 or 24:",
            "      nvm install 22 && npm install -g @openrig/cli",
          ]) + `  Detail: ${opened.detail}\n`,
      };
    }
  }

  return warning ? { ok: true, warning } : { ok: true };
}

/**
 * Open an in-memory database in a child process, so a native crash
 * (e.g. SIGSEGV) is observed as a signal instead of killing this script.
 */
export function openInChildProcess(
  addonPath: string,
  spawnSync: (
    command: string,
    args: string[],
    options: SpawnSyncOptionsWithStringEncoding,
  ) => Pick<SpawnSyncReturns<string>, "error" | "signal" | "status" | "stderr">,
): DatabaseProbeResult {
  const probe =
    `const Database = require(${JSON.stringify(addonPath)});` +
    `const db = new Database(":memory:");` +
    `db.prepare("select sqlite_version() as v").get();` +
    `db.close();`;
  const result = spawnSync(process.execPath, ["-e", probe], {
    encoding: "utf8",
    timeout: 30_000,
  });
  // The child was refused permission to start (EPERM or EACCES, as in a sandbox): nothing was opened, so nothing
  // failed to open. Any other error, such as a timeout, still counts as a failed open.
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    return { ok: false, ...(code === "EPERM" || code === "EACCES" ? { notRun: true } : {}), detail: result.error.message };
  }
  if (result.signal) return { ok: false, detail: `database open was killed by ${result.signal}` };
  if (result.status !== 0) {
    const stderr = (result.stderr || "").trim().split("\n").slice(-3).join(" ");
    return { ok: false, detail: `database open exited ${result.status}${stderr ? `: ${stderr}` : ""}` };
  }
  return { ok: true };
}

// --- Run when executed as postinstall script ---
let isMain = false;
try {
  const entry = process.argv[1];
  isMain = Boolean(entry && realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url)));
} catch { /* Imported without an existing entry file. */ }

if (isMain) {
  const { createRequire } = await import("node:module");
  const { spawnSync } = await import("node:child_process");
  const require = createRequire(import.meta.url);

  const result = checkAbi({
    nodeVersion: process.version,
    loadNativeAddon: () => require("better-sqlite3"),
    openNativeDatabase: () => openInChildProcess(require.resolve("better-sqlite3"), spawnSync),
  });

  if (!result.ok) {
    console.error(result.message);
    process.exitCode = 1;
  } else if (result.warning) {
    console.error(result.warning);
  }
}
