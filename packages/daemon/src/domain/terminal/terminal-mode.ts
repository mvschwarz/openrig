import * as fs from "node:fs";
import * as path from "node:path";
import { OPENRIG_HOME } from "../../openrig-compat.js";
import { isTerminalMode, type TerminalMode } from "../../terminal/talk-gate.js";

// This machine's agent terminals: Talk (the default) or Full terminal. One setting for everyone admitted (inside the room, no
// per-person rule), recorded with who changed it and when. A missing or unreadable file is Talk.

export interface TerminalModeRecord { mode: TerminalMode; by: string | null; at: string | null }

const BY = /^[^\s\x00-\x1f\x7f]{1,200}$/;
const fileOf = (home: string) => path.join(home, "terminal-mode.json");

let cached: { file: string; mtimeMs: number; size: number; record: TerminalModeRecord } | null = null;

export function readTerminalMode(home: string = OPENRIG_HOME): TerminalModeRecord {
  const file = fileOf(home);
  let st: fs.Stats;
  try { st = fs.statSync(file); } catch { return { mode: "talk", by: null, at: null }; }
  if (cached && cached.file === file && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.record;
  let record: TerminalModeRecord = { mode: "talk", by: null, at: null };
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<TerminalModeRecord> | null;
    if (raw && isTerminalMode(raw.mode)) {
      record = { mode: raw.mode, by: typeof raw.by === "string" && BY.test(raw.by) ? raw.by : null, at: typeof raw.at === "string" ? raw.at : null };
    }
  } catch { /* unreadable: Talk */ }
  cached = { file, mtimeMs: st.mtimeMs, size: st.size, record };
  return record;
}

/** Sets the mode, recording who (an address or a person's id) and when. Written whole, then renamed, so a reader never sees half. */
export function writeTerminalMode(mode: TerminalMode, by: string | null, home: string = OPENRIG_HOME, now: () => Date = () => new Date()): TerminalModeRecord {
  if (!isTerminalMode(mode)) throw Object.assign(new Error("mode must be talk or full"), { code: "bad_mode" });
  const record: TerminalModeRecord = { mode, by: typeof by === "string" && BY.test(by) ? by : null, at: now().toISOString() };
  const file = fileOf(home), tmp = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(tmp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  cached = null;
  return record;
}
