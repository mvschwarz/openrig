import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ComposedView } from "./terminal-provider.js";

/**
 * A Rex tile runs `/bin/sh <file>`, where the file holds the tile's composed attach program. Rex's program-resume
 * record (OSC 7577) then names that short command: the attach program itself is several KB, over the 2048 bytes a
 * terminal must accept, so it can't be the record. After a Rex restart, Rex runs the same file again, which attaches
 * exactly as the tile did: the same tmux server and socket, read-only or writable, following a replaced seat.
 */
export const REX_TILE_SHELL = "/bin/sh";

const shellQuote = (s: string) => `'${s.replace(/'/g, `'"'"'`)}'`;

/** The file's script: report the resume record when Rex gave this block a token, then exec the attach program, so the
 *  reported pid stays the tile's own. `printf` is a shell builtin, so the token never shows in the process list. */
export function rexTileScript(file: string, attachArgv: readonly string[]): string {
  return resumeScript([REX_TILE_SHELL, file], attachArgv,
    "# An OpenRig view tile in Rex: tells Rex how to restart it, then attaches to the seat. Written by the OpenRig daemon.");
}

/** A script that reports `resumeArgv` as its program-resume record (OSC 7577) when its terminal host gave it a token,
 *  then execs `program`. Rex and herdr-core read the same record; `resumeArgv` is the short command that runs this
 *  script again. With `pidFile`, each start first writes its own pid there: the program keeps that pid through exec, so
 *  a host that reports its terminal's pid can tell this program from something else in the same terminal. */
export function resumeScript(resumeArgv: readonly string[], program: readonly string[], comment: string, pidFile?: string): string {
  const argv = resumeArgv.map((arg) => Buffer.from(arg, "utf8").toString("base64")).join(",");
  return [
    "#!/bin/sh",
    comment,
    ...(pidFile ? [`{ printf '%s' "$$" > ${shellQuote(pidFile)}; } 2>/dev/null`] : []),
    'if [ -n "$OSC7577_TOKEN" ]; then',
    `  body="pid=$$:time=$(date +%s):argv=${argv}"`,
    '  mac=$(printf \'%s:%s\' "$body" "$OSC7577_TOKEN" | { sha256sum 2>/dev/null || shasum -a 256; } | cut -c1-64)',
    "  { printf '\\033]7577;%s:mac=%s\\033\\\\' \"$body\" \"$mac\" > /dev/tty; } 2>/dev/null",
    "fi",
    "unset OSC7577_TOKEN",
    `exec ${program.map(shellQuote).join(" ")}`,
    "",
  ].join("\n");
}

/** Writes `script` to `file` atomically, leaving a file that already holds it as it is. */
export function writeResumeScript(file: string, script: string): void {
  try {
    if (readFileSync(file, "utf8") === script) return;
  } catch { /* not written yet */ }
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, script, { mode: 0o600 });
  renameSync(tmp, file);
}

/** The folder Rex's trust rule names, with links resolved: Rex checks a resumed path after following them. */
export function rexTileDir(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return realpathSync(dir);
}

/** Which view owns a tile, and where in it: the view's identity (its id and descriptor, never its display name) and the
 *  tile's page and place on that page. */
export function rexTileOwner(view: Pick<ComposedView, "id" | "viewDescriptor">, page: number, index: number): string {
  return JSON.stringify([view.id, view.viewDescriptor?.kind ?? null, view.viewDescriptor?.name ?? null, page, index]);
}

/** Writes the tile's file and returns its path. It's named by the view and place that own it (`rexTileOwner`) and by its
 *  attach program, so a Rex session's resume records say which view it shows and in what arrangement, and a file a
 *  restored tile still runs is never rewritten with other content. */
export function writeRexTileFile(dir: string, attachArgv: readonly string[], owner: string): string {
  const name = createHash("sha256").update(JSON.stringify([owner, attachArgv])).digest("hex").slice(0, 32);
  const file = path.join(dir, `${name}.sh`);
  writeResumeScript(file, rexTileScript(file, attachArgv));
  return file;
}

/** The Rex setting that lets Rex restart OpenRig's tiles, and only those: `/bin/sh` running a file in this folder. */
export function rexTrustRule(dir: string): string {
  return `rex.set("resume.trust.openrig-tiles", { command = { "${REX_TILE_SHELL}", rex.match.under(${JSON.stringify(dir)}) } })`;
}
