// The daily reminder that keeps each person's Needs you notes up to date (Core's packaged needs-notes skill): this Studio makes sure it's
// registered with Core's watchdog, for the Operator, when it starts listening, and again every hour until it is. The skill's own setup
// does the work and never registers it twice (it looks for its own job first), and leaves it off when a person stopped the last one
// (operator_stopped). The config's needsNotes: false stops Studio registering it; one already registered stays as it is.
// Like Press duties, it only starts with the listening server, so a test's host never runs it.
//
// The skill: Core's own plugin copy, OPENRIG_CORE_PLUGIN_DIR/skills/needs-notes/scripts/needs-notes.mjs, else $OPENRIG_HOME (default
// ~/.openrig)/plugins/openrig-core/skills/needs-notes/scripts/needs-notes.mjs. Core copies that plugin at every daemon start. An older Core
// without the skill: nothing is registered, and the next check tries again.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { REGISTRAR, skillCli } from "./press-duties.mjs";

export const RETRY_MS = 60 * 60_000;

/** The needs-notes skill this Studio registers with, as above. @returns {string | null} */
export function findNotesSkill(env = process.env, exists = (/** @type {string} */ f) => fs.existsSync(f), home = os.homedir()) {
  const rel = path.join("skills", "needs-notes", "scripts", "needs-notes.mjs");
  const cands = [env.OPENRIG_CORE_PLUGIN_DIR && path.isAbsolute(env.OPENRIG_CORE_PLUGIN_DIR) ? path.join(env.OPENRIG_CORE_PLUGIN_DIR, rel) : null,
    path.join(env.OPENRIG_HOME || path.join(home, ".openrig"), "plugins", "openrig-core", rel)];
  return cands.find((f) => f && exists(f)) ?? null;
}

/** @param {{ cfg?: any, env?: NodeJS.ProcessEnv, skill?: ReturnType<typeof skillCli>, findSkill?: () => string | null, everyMs?: number,
 *   log?: (line: string) => void }} [o] */
export function needsNotesReminder({ cfg = {}, env = process.env, skill = skillCli(), findSkill = () => findNotesSkill(env), everyMs = RETRY_MS, log = () => {} } = {}) {
  /** @type {{ state: "off" | "opted-out" | "unknown" | "registered" | "present" | "no-skill" | "failed", jobId?: string, why?: string }} */
  let last = { state: cfg?.needsNotes === false ? "off" : "unknown" };
  /** @type {ReturnType<typeof setInterval> | null} */ let timer = null;
  /** @type {Promise<void> | null} */ let flight = null;
  const done = () => last.state === "registered" || last.state === "present" || last.state === "off" || last.state === "opted-out";
  async function check() {
    if (cfg?.needsNotes === false) { last = { state: "off" }; return last; }
    if (flight) { await flight; return last; }
    flight = (async () => {
      const file = findSkill();
      if (!file) { last = { state: "no-skill" }; return; }
      // --unless-stopped: a reminder a person stopped stays off, even after a restart (as Press duties keep a stopped duty off). Last, so an
      // older Core skill, whose unknown flags take the next word, ignores it and registers as it always did.
      const r = await skill(file, ["setup", "--register", "--registered-by", REGISTRAR, "--json", "--unless-stopped"], { env });
      let got = null; try { got = JSON.parse(r.out); } catch { got = null; }
      if (r.code === 0 && got?.ok) last = { state: got.optedOut ? "opted-out" : got.existing ? "present" : "registered", ...(typeof got.jobId === "string" ? { jobId: got.jobId } : {}) };
      else { last = { state: "failed", why: String(got?.why || r.err || "the skill didn't answer").slice(0, 300) }; log(`needs-notes reminder: ${last.why}`); }
    })().finally(() => { flight = null; });
    await flight;
    return last;
  }
  return {
    check, status: () => last,
    start() {
      if (cfg?.needsNotes === false || timer) return;
      void check();
      timer = setInterval(() => { if (!done()) void check(); }, everyMs);
      timer.unref?.();
    },
    stop() { if (timer) clearInterval(timer); timer = null; },
  };
}
