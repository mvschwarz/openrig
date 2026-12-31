// Discussion #5420: a seat's skills compared with what its spec declares today, as `rig skill loadout --seat` and
// `rig skill audit` print them. Declared, resolved, projected and loaded stay four separate states: a file in the seat's
// storage is projected, never loaded.

export interface SeatSkillStatesView {
  spec: { read: true } | { read: false; reason: string };
  skills: Array<{
    id: string;
    declared: "declared" | "not_declared" | "unknown";
    declaredBy?: "agent_spec" | "loadout" | "startup_file";
    resolved: "resolved" | "unresolved" | "not_declared" | "unknown";
    projected: "absent" | "current" | "behind_source" | "edited" | "not_openrigs" | "unreadable" | "unknown";
    loaded: "unknown" | "not_running";
    notes: string[];
  }>;
  declaredNotProjected: string[];
  noLongerDeclared: { openrigs: string[]; kept: Array<{ id: string; why: string }> };
  /** Whether OpenRig's record of the other skill files it wrote here (skill-projections.json) could be read; absent from an older daemon. */
  projections?: { read: true } | { read: false; reason: string };
  /** The seat's stored selection compared with today's spec; absent from an older daemon. */
  storedSelection?: { state: "read"; selected: string[]; notDeclared: string[] } | { state: "none" | "unreadable"; reason: string };
  loadedNote: string;
}

const BY: Record<string, string> = { agent_spec: "agent spec", loadout: "loadout", startup_file: "startup file" };
const PROJECTED: Record<string, string> = {
  absent: "absent", current: "current (OpenRig's copy, as its source is now)", behind_source: "behind its source (OpenRig's copy)",
  edited: "edited", not_openrigs: "not OpenRig's", unreadable: "unreadable", unknown: "unknown (OpenRig's record of it can't be used)",
};

/** Why the comparison couldn't read a record it compares with, one line each: OpenRig's record of the skill files it wrote
 *  here, and the seat's stored selection. Nothing for a record that was read, or an older daemon that doesn't say. */
function recordLines(view: SeatSkillStatesView): string[] {
  const lines: string[] = [];
  if (view.projections && !view.projections.read) {
    lines.push(`record      OpenRig's record of the skill files it wrote here can't be used (${view.projections.reason}); a copy only it could vouch for reads projected unknown`);
  }
  const stored = view.storedSelection;
  if (stored && stored.state !== "read") {
    lines.push(`stored      ${stored.state === "none" ? "the seat has no stored selection" : "the seat's stored selection can't be read"} (${stored.reason}), so it isn't compared with today's spec`);
  }
  return lines;
}

/** The read-only line for OpenRig's unchanged copy of a skill no longer declared, which an apply removes. */
export function wouldRemoveLine(id: string, session: string): string {
  return `would remove ${id} (no longer declared; OpenRig's copy, unchanged): rig skill loadout --seat ${session} --apply removes it`;
}

/** The comparison as `rig skill loadout --seat` prints it. `apply` leaves out what the apply's own lines already say. */
export function seatSkillStatesLines(view: SeatSkillStatesView, session: string, opts: { apply?: boolean } = {}): string[] {
  const lines = ["states      declared, resolved, projected and loaded, per skill (loaded is never read from a file on disk)"];
  if (!view.spec.read) lines.push(`spec        couldn't be read today (${view.spec.reason}); declared and resolved are unknown`);
  lines.push(...recordLines(view));
  for (const skill of view.skills) {
    const declared = skill.declared === "declared" ? `declared (${BY[skill.declaredBy ?? ""] ?? skill.declaredBy})`
      : skill.declared === "not_declared" ? "not declared" : "declared unknown";
    const resolved = skill.resolved === "not_declared" ? [] : [skill.resolved === "unknown" ? "resolved unknown" : skill.resolved];
    lines.push(`  ${skill.id}: ${[declared, ...resolved, `projected ${PROJECTED[skill.projected] ?? skill.projected}`, `loaded ${skill.loaded === "not_running" ? "no (not running)" : "unknown"}`].join(", ")}`);
    for (const note of skill.notes) lines.push(`    ${note}`);
  }
  for (const id of view.declaredNotProjected) {
    lines.push(`not projected ${id}: declared today, but not in this seat's storage${opts.apply ? "" : `; rig skill loadout --seat ${session} --apply copies it in when its source is a skill folder, not a single file`}`);
  }
  for (const id of view.storedSelection?.state === "read" ? view.storedSelection.notDeclared : []) {
    lines.push(`stored      ${id}: the seat's stored selection still selects it, but today's spec doesn't declare it`);
  }
  if (!opts.apply) {
    for (const id of view.noLongerDeclared.openrigs) lines.push(wouldRemoveLine(id, session));
    for (const kept of view.noLongerDeclared.kept) lines.push(`kept        ${kept.id} (no longer declared): ${kept.why}`);
  }
  lines.push(`loaded      ${view.loadedNote}`);
  return lines;
}

/** One line per seat for `rig skill audit`'s seats section. */
export function seatSkillStatesSummary(session: string, runtime: string, view: SeatSkillStatesView): string[] {
  const declared = view.skills.filter((s) => s.declared === "declared");
  const projected = declared.filter((s) => s.projected !== "absent");
  const head = view.spec.read
    ? `${declared.length} declared, ${projected.length} of them projected`
    : `spec couldn't be read today (${view.spec.reason}); ${view.skills.length} skill(s) in storage`;
  const lines = [`  ${session} (${runtime}): ${head}; loaded: ${view.loadedNote}`];
  if (view.declaredNotProjected.length) lines.push(`    declared but not projected: ${view.declaredNotProjected.join(", ")}`);
  for (const line of recordLines(view)) lines.push(`    ${line.slice(12)}`);
  const unknown = view.skills.filter((s) => s.projected === "unknown").map((s) => s.id);
  if (unknown.length) lines.push(`    projected unknown (OpenRig's record of them can't be used): ${unknown.join(", ")}`);
  if (view.storedSelection?.state === "read" && view.storedSelection.notDeclared.length) {
    lines.push(`    in the stored selection, not declared today: ${view.storedSelection.notDeclared.join(", ")}`);
  }
  const unresolved = declared.filter((s) => s.resolved === "unresolved").map((s) => s.id);
  if (unresolved.length) lines.push(`    declared but not resolved: ${unresolved.join(", ")}`);
  const behind = projected.filter((s) => s.projected === "behind_source").map((s) => s.id);
  if (behind.length) lines.push(`    behind their source: ${behind.join(", ")} (rig skill loadout --seat ${session} --apply takes today's copy of each skill folder; a skill installed as a single file isn't brought up that way)`);
  if (view.noLongerDeclared.openrigs.length) lines.push(`    no longer declared (rig skill loadout --seat ${session} --apply removes OpenRig's unchanged copy): ${view.noLongerDeclared.openrigs.join(", ")}`);
  if (view.noLongerDeclared.kept.length) lines.push(`    no longer declared, kept: ${view.noLongerDeclared.kept.map((k) => `${k.id} (${k.why})`).join("; ")}`);
  return lines;
}
