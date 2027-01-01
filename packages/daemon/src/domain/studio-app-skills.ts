// An app's own agent skills (Studio app contract: app.json `skills`, provisional). An app may ship skill folders, each a SKILL.md folder
// (its scripts included); the agent a person picks for the app gets them, through the seat's managed loadout with the app as one more owner
// (`app:<id>` in skill-loadout.json's topologySelections), so the seat's other skills are untouched and a removal or a refresh is exact.
// The skills are the app author's text: installing an app the person chose is what authorizes them, and nothing in a skill widens the
// agent's network or any other access. Core never runs an app's files; a skill's scripts run only when the agent runs them.
import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import { inspectSkillDirectory, type CatalogSkill } from "./skill-catalog.js";

/** Whether an app's record names this seat (its rig and logical id) as the app's agent. A daemon without the record table yet has no
 *  record to check, so it says yes and the seat's copies stay as recorded. */
export function appAssignedTo(db: Database.Database, rigId: string, logicalId: string): (appId: string) => boolean {
  return (appId) => {
    try { const a = new AppAgentStore(db).get(appId); return !!a && a.rigId === rigId && a.logicalId === logicalId; }
    catch { return true; }
  };
}

/** The owner key an app's skills are recorded under in a seat's loadout. */
export const appSkillOwner = (appId: string) => `app:${appId}`;
/** The app an owner key names, or null for any other owner. */
export const appOfOwner = (owner: string): string | null => /^app:([a-z0-9][a-z0-9._-]{0,63})$/i.exec(owner)?.[1] ?? null;
/** The revision an app's skill is recorded with, so a reconcile can tell it's an app's (never a catalog or plugin skill). */
export const appSkillRevision = (appId: string, version: string) => `app:${appId}@${version || "0"}`;
export const isAppRevision = (revision: unknown) => typeof revision === "string" && revision.startsWith("app:");

const APP_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const SKILL_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

const readJson = (file: string): Record<string, unknown> | null => {
  try {
    const v = JSON.parse(fs.readFileSync(file, "utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null;
  } catch { return null; }
};

/** An app's installed folder in this Studio (its workspace): one a person added (extensions/apps/<id>), else one its release ships
 *  (.studio-release/current/studioApps/apps/<folder>, matched by app.json's id). null when the app isn't here. */
export function appFolder(workspace: string, appId: string): string | null {
  if (!APP_ID.test(appId)) return null;
  const added = path.join(workspace, "extensions", "apps", appId);
  if (readJson(path.join(added, "app.json"))?.["id"] === appId) return added;
  const shipped = path.join(workspace, ".studio-release", "current", "studioApps", "apps");
  let folders: string[] = [];
  try { folders = fs.readdirSync(shipped); } catch { return null; }
  for (const folder of folders) {
    const dir = path.join(shipped, folder);
    if (readJson(path.join(dir, "app.json"))?.["id"] === appId) return dir;
  }
  return null;
}

export interface AppSkills {
  appId: string;
  folder: string;
  version: string;
  /** The skills, ready for the seat's loadout (selectedBy topology, under the app's owner). */
  entries: CatalogSkill[];
  /** Skills the manifest names that couldn't be used, each with why (never fatal to the others). */
  refused: Array<{ path: string; why: string }>;
}

/** The skills an installed app declares (app.json `skills`: folders relative to the app's own folder), each a real folder with a
 *  SKILL.md inside the app's folder (no symlink, no path outside it). null when the app isn't installed here. */
export function appSkillsOf(workspace: string, appId: string): AppSkills | null {
  const folder = appFolder(workspace, appId);
  if (!folder) return null;
  const manifest = readJson(path.join(folder, "app.json")) ?? {};
  const version = typeof manifest["version"] === "string" ? manifest["version"] : "";
  // Every skill the app declares is read: no count refuses one (each is still checked below).
  const declared = Array.isArray(manifest["skills"]) ? manifest["skills"] : [];
  const entries: CatalogSkill[] = [], refused: AppSkills["refused"] = [];
  let real: string;
  try { real = fs.realpathSync(folder); } catch { return { appId, folder, version, entries, refused }; }
  for (const raw of declared) {
    const rel = typeof raw === "string" ? raw : "";
    // Said as JSON text: a value from app.json is never asked to describe itself (an object's own toString can be anything).
    if (!rel || path.isAbsolute(rel) || rel.includes("\0")) { refused.push({ path: typeof raw === "string" ? raw : (JSON.stringify(raw) ?? "").slice(0, 200), why: "not a path inside the app's folder" }); continue; }
    const dir = path.resolve(folder, rel), id = path.basename(dir);
    if (dir === path.resolve(folder) || !(dir + path.sep).startsWith(path.resolve(folder) + path.sep)) { refused.push({ path: rel, why: "not a folder inside the app's folder" }); continue; }
    if (!SKILL_ID.test(id)) { refused.push({ path: rel, why: "its folder name isn't a skill name (letters, digits, . _ -)" }); continue; }
    try {
      const st = fs.lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) { refused.push({ path: rel, why: "not a real folder" }); continue; }
      if (!(fs.realpathSync(dir) + path.sep).startsWith(real + path.sep)) { refused.push({ path: rel, why: "outside the app's folder" }); continue; }
      if (!fs.statSync(path.join(dir, "SKILL.md"), { throwIfNoEntry: false })?.isFile()) { refused.push({ path: rel, why: "it has no SKILL.md" }); continue; }
      if (entries.some((e) => e.id === id)) { refused.push({ path: rel, why: "a second skill with the same name" }); continue; }
      entries.push({ id, sourceDir: dir, sourceRoot: folder, revision: appSkillRevision(appId, version), ...inspectSkillDirectory(dir), selectedBy: ["topology"] });
    } catch (e) {
      refused.push({ path: rel, why: (e as Error).message });
    }
  }
  return { appId, folder, version, entries, refused };
}

/** A seat, as the record keeps it: its rig and logical id, so a resume, a handover or a runtime switch keeps the pick. */
export interface AppAgent { appId: string; rigId: string; logicalId: string; setAt: string; setBy: string }

/** Which seat each app's agent is (studio_app_agents): any admitted person may pick or change it; `set_by` is attribution only. */
export class AppAgentStore {
  constructor(private readonly db: Database.Database, private readonly now: () => Date = () => new Date()) {}
  get(appId: string): AppAgent | null {
    const r = this.db.prepare("SELECT app_id, rig_id, logical_id, set_at, set_by FROM studio_app_agents WHERE app_id = ?").get(appId) as
      { app_id: string; rig_id: string; logical_id: string; set_at: string; set_by: string } | undefined;
    return r ? { appId: r.app_id, rigId: r.rig_id, logicalId: r.logical_id, setAt: r.set_at, setBy: r.set_by } : null;
  }
  list(): AppAgent[] {
    return (this.db.prepare("SELECT app_id, rig_id, logical_id, set_at, set_by FROM studio_app_agents ORDER BY app_id").all() as
      Array<{ app_id: string; rig_id: string; logical_id: string; set_at: string; set_by: string }>)
      .map((r) => ({ appId: r.app_id, rigId: r.rig_id, logicalId: r.logical_id, setAt: r.set_at, setBy: r.set_by }));
  }
  /** Set (seat) or clear (null) an app's agent; the record before, so the caller moves the skill from it. */
  set(appId: string, seat: { rigId: string; logicalId: string } | null, by: string): AppAgent | null {
    if (!APP_ID.test(appId)) throw new Error(`not an app id: ${appId}`);
    const before = this.get(appId);
    if (!seat) this.db.prepare("DELETE FROM studio_app_agents WHERE app_id = ?").run(appId);
    else this.db.prepare(`INSERT INTO studio_app_agents (app_id, rig_id, logical_id, set_at, set_by) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(app_id) DO UPDATE SET rig_id = excluded.rig_id, logical_id = excluded.logical_id, set_at = excluded.set_at, set_by = excluded.set_by`)
      .run(appId, seat.rigId, seat.logicalId, this.now().toISOString(), String(by).slice(0, 200));
    return before;
  }
}
