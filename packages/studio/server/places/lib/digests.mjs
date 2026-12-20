// Team digests and workstream editions for one day, read from the editions folder's subfolders: teams/<team>/ and workstreams/<id>/.
// Each subfolder holds that team's (or workstream's) edition files, read by the same readEditions as the daily (the newest revision per
// day). A file that breaks a rule, or sits in another team's folder, is listed as unreadable with its reasons, never hidden or half-shown.
// Every digest has a stable id, teams/<team>/<file id>, which a page uses to open it (the drawer's { kind: "digest", ref: id }).
import fs from "node:fs";
import path from "node:path";
import { readEditions } from "./briefing.mjs";

export const TEAMS_MAX = 40, STREAMS_MAX = 40;
const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function subfolders(dir, readdir) {
  let names;
  try { names = readdir(dir, { withFileTypes: true }); } catch (e) { return e.code === "ENOENT" ? { names: [] } : { names: [], why: `${path.basename(dir)}/ can't be read (${e.code ?? e.message})` }; }
  const all = names.filter((d) => (typeof d === "string" ? true : d.isDirectory())).map((d) => (typeof d === "string" ? d : d.name))
    .filter((n) => NAME.test(n) && n.length <= 40).sort();
  return { names: all.slice(0, TEAMS_MAX), bounded: all.length > TEAMS_MAX };
}

// The one edition of `kind` for `date` in a folder: the newest readable revision, else an unreadable one, else none.
// Only that day's files (<date>-r<n>.json) are read: a team's whole history is never read to show one day (40 teams ×
// 120 days was ~1 s of blocking reads per Home open, and it grew with time). The listing is filtered by name before any file is opened.
function forDay(folder, date, kind, owner, field, io) {
  const dayIo = { ...io, readdir: (d) => io.readdir(d).filter((n) => typeof n === "string" && n.startsWith(`${date}-r`)) };
  const { editions, why } = readEditions(folder, dayIo);
  if (why) return { invalid: [why] };
  const day = editions.filter((e) => e.date === date);
  const ok = day.filter((e) => !e.invalid).sort((a, b) => b.revision - a.revision)[0];
  if (ok) {
    if (ok.kind !== kind) return { id: ok.id, invalid: [`only "${kind}" editions belong in this folder (this one is "${ok.kind}")`] };
    if (ok[field] !== owner) return { id: ok.id, invalid: [`its ${field} (${ok[field]}) isn't its folder (${owner})`] };
    // A newer revision of the same day that can't be read is said beside the one shown, as Home does for the daily.
    const newer = day.find((e) => e.invalid && (e.n ?? 0) > ok.revision);
    return { edition: ok, ...(newer ? { newerInvalid: { id: newer.id, invalid: newer.invalid } } : {}) };
  }
  const bad = day.find((e) => e.invalid);
  return bad ? { id: bad.id, invalid: bad.invalid } : null;
}

/**
 * The day's team digests and workstream editions under `dir` (the editions folder).
 * Returns { teamDigests: [...], workstreamEditions: { <id>: edition }, why?: [...] }.
 */
export function readDigests(dir, date, { readdir = (d, o) => fs.readdirSync(d, o), readFile, onReadError = null } = {}) {
  const io = { readdir: (d) => readdir(d), ...(readFile ? { readFile } : {}), ...(onReadError ? { onReadError } : {}) };
  const why = [];
  const list = (d, o) => { try { return readdir(d, o); } catch (e) { if (e.code !== "ENOENT") onReadError?.({ file: d, error: e }); throw e; } };
  const teams = subfolders(path.join(dir, "teams"), list);
  if (teams.why) why.push(teams.why);
  if (teams.bounded) why.push(`showing the first ${TEAMS_MAX} teams`);
  const teamDigests = [];
  for (const team of teams.names) {
    const r = forDay(path.join(dir, "teams", team), date, "team", team, "team", io);
    if (!r) continue;
    if (r.invalid) { teamDigests.push({ id: `teams/${team}/${r.id ?? date}`, team, date, invalid: r.invalid }); continue; }
    const e = r.edition;
    teamDigests.push({
      id: `teams/${team}/${e.id}`, team, label: e.label ?? null, date: e.date, revision: e.revision, title: e.title, by: e.author, at: e.writtenAt, fixture: e.fixture,
      ...(r.newerInvalid ? { newerInvalid: r.newerInvalid } : {}),
      workstreams: [...new Set(e.lines.map((l) => l.workstream).filter(Boolean))],
      lines: e.lines.map((l) => ({ who: l.who, at: l.at, what: l.what, workstream: l.workstream, links: l.links })),
    });
  }
  const streams = subfolders(path.join(dir, "workstreams"), list);
  if (streams.why) why.push(streams.why);
  if (streams.bounded) why.push(`showing the first ${STREAMS_MAX} workstreams`);
  const workstreamEditions = {};
  for (const ws of streams.names) {
    const r = forDay(path.join(dir, "workstreams", ws), date, "workstream", ws, "workstream", io);
    if (!r) continue;
    workstreamEditions[ws] = r.invalid ? { id: `workstreams/${ws}/${r.id ?? date}`, workstream: ws, date, invalid: r.invalid }
      : { ...r.edition, id: `workstreams/${ws}/${r.edition.id}`, by: r.edition.author, at: r.edition.writtenAt, ...(r.newerInvalid ? { newerInvalid: r.newerInvalid } : {}) };
  }
  return { teamDigests, workstreamEditions, ...(why.length ? { why } : {}) };
}
