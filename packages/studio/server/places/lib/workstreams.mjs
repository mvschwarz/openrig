// Workstreams: themes of work a person follows across missions, services, rigs and teams (a virtual container, never a mission or a team).
// The one rule for which workstream a piece of work is in. Needs you and Work read it through context.mjs; the digests skill imports
// this module from the installed Studio (as it imports press.mjs), so a post's lines and a card land in the same workstream. Pure: no
// host imports, nothing runs when imported.
//
// THE REGISTRY (the Studio store's workstreams.json, openrig.studio-workstreams.v1): { streams: [...], retiredCodes: [...] }. One workstream:
//   id           lowercase letters, digits and - (at most 40)
//   name         a short name, at most 80
//   code         2 to 4 capital letters for its Needs you numbers (GEN is reserved; a retired code is never reused)
//   coordinator  its lead, member@rig: writes its journal
//   about        optional, one or two sentences, at most 400
//   slices, missions, services, teams, rigs, tags   what it covers, each a list (at most 200 each). teams are <pod>@<rig>.
//   createdAt, editedAt, editedBy
// What a workstream covers may overlap another's: a row in two is in both, the most specific first (below).
//
// WHICH WORKSTREAM (streamsOf): a row's own workstream:<id> tags first, in their order (a tag always wins, registered or not), then each
// registered workstream that covers it, the most specific match first: one of its tags, its slice, its mission, its service, its team,
// its rig. The first is the row's workstream; the rest are where else it's shown (alsoIn).

export const STREAM = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const COVERS = Object.freeze(["slices", "missions", "services", "teams", "rigs", "tags"]);
export const LIMITS = Object.freeze({ id: 40, name: 80, about: 400, cover: 200, item: 80 });
export const SEAT = /^[A-Za-z0-9][\w.-]*@[A-Za-z0-9][\w.-]*$/;
const ITEM = Object.freeze({
  slices: /^[A-Za-z0-9][\w.-]{0,79}$/, missions: /^[A-Za-z0-9][\w.-]{0,79}$/, services: /^[A-Za-z0-9][\w.-]{0,79}$/,
  teams: /^[A-Za-z0-9][\w.-]{0,63}@[A-Za-z0-9][\w.-]{0,63}$/, rigs: /^[A-Za-z0-9][\w.-]{0,63}$/, tags: /^[A-Za-z0-9][\w.:/-]{0,79}$/,
});
const WORDS = Object.freeze({ slices: "slice id", missions: "mission id", services: "service id", teams: "team (pod@rig)", rigs: "rig name", tags: "tag" });

/** The tag values for one key (key:value), in order. @param {string[]} tags @param {string} key */
const valuesOf = (tags, key) => tags.filter((t) => t.startsWith(`${key}:`)).map((t) => t.slice(key.length + 1)).filter(Boolean);

/**
 * What the rule reads from a queue row: its tags, slice, mission, service, and the team and rig of the seat doing the work.
 * @param {any} row a Core queue row
 * @param {string | null} [session] the seat whose work it is (default: the row's destination; for a row addressed to a person, a Needs
 *   you card, the seat that asked, as the digests skill reads a row its team sent)
 */
export function factsOf(row, session = undefined) {
  // A row read under a project alias also carries its tags as written (lib/project-alias.mjs); both are matched.
  const tags = [...new Set([row?.tags, row?.tagsAsWritten].flatMap((t) => (Array.isArray(t) ? t : [])).filter((t) => typeof t === "string"))];
  const dest = typeof row?.destinationSession === "string" ? row.destinationSession : "", src = typeof row?.sourceSession === "string" ? row.sourceSession : "";
  // The seat whose work it is: the one doing it (the destination); for a row addressed to a person (a Needs you card: <name>@external, or
  // the unattributed terminal person, human@<host>), the seat that asked. Studio and the digests skill both read it this way.
  const toPerson = /@external$/.test(dest) || /^human@/.test(dest);
  const s = session !== undefined ? (typeof session === "string" ? session : "") : toPerson && src ? src : dest;
  const at = s.lastIndexOf("@"), member = at > 0 ? s.slice(0, at) : "", rig = at > 0 ? s.slice(at + 1) : "";
  // A seat is <pod>-<member>@<rig> (no dash inside a pod's name); a seat with no dash is its own pod.
  const pod = member ? member.split("-")[0] : "";
  return {
    tags, workstreams: valuesOf(tags, "workstream").filter((x) => STREAM.test(x) && x.length <= LIMITS.id),
    slice: valuesOf(tags, "slice")[0] ?? null, mission: valuesOf(tags, "mission")[0] ?? null, service: valuesOf(tags, "service")[0] ?? null,
    team: pod && rig ? `${pod}@${rig}` : null, rig: rig || null,
  };
}

/**
 * The workstreams a row is in, by the rule above: { workstream, alsoIn }.
 * @param {{ tags?: string[], workstreams?: string[], slice?: string | null, mission?: string | null, service?: string | null, team?: string | null, rig?: string | null }} f
 * @param {any[]} streams the registry's workstreams
 */
export function streamsOf(f, streams) {
  const out = [...(f.workstreams ?? [])];
  const list = (Array.isArray(streams) ? streams : []).filter((s) => s && typeof s.id === "string" && STREAM.test(s.id));
  const has = (s, k, v) => !!v && Array.isArray(s[k]) && s[k].includes(v);
  const tests = [(s) => (f.tags ?? []).some((t) => has(s, "tags", t)), (s) => has(s, "slices", f.slice), (s) => has(s, "missions", f.mission),
    (s) => has(s, "services", f.service), (s) => has(s, "teams", f.team), (s) => has(s, "rigs", f.rig)];
  for (const t of tests) for (const s of list) if (!out.includes(s.id) && t(s)) out.push(s.id);
  return { workstream: out[0] ?? null, alsoIn: out.slice(1) };
}

/**
 * What a workstream covers, from a request body: each list given is checked and kept in order without repeats. Returns { covers } (only
 * the lists given) or { why }.
 * @param {Record<string, unknown>} body
 */
export function coversOf(body) {
  /** @type {Record<string, string[]>} */ const covers = {};
  for (const k of COVERS) {
    const v = body?.[k];
    if (v === undefined || v === null) continue;
    if (!Array.isArray(v)) return { why: `${k} is a list.` };
    const got = [];
    for (const x of v) {
      const s = typeof x === "string" ? x.trim() : "";
      if (!ITEM[k].test(s)) return { why: `${JSON.stringify(String(x)).slice(0, 90)} isn't a ${WORDS[k]}.` };
      if (!got.includes(s)) got.push(s);
    }
    if (got.length > LIMITS.cover) return { why: `A workstream lists at most ${LIMITS.cover} ${k}.` };
    covers[k] = got;
  }
  return { covers };
}

/** A workstream's name, lead and about from a request body, each only when given: { fields } or { why }. @param {Record<string, unknown>} body */
export function fieldsOf(body) {
  /** @type {Record<string, string | null>} */ const fields = {};
  if (body?.name !== undefined) {
    if (!(typeof body.name === "string" && body.name.trim() && body.name.trim().length <= LIMITS.name && !/[\r\n]/.test(body.name))) return { why: "A workstream needs a short name, one line." };
    fields.name = body.name.trim();
  }
  if (body?.coordinator !== undefined) {
    if (body.coordinator !== null && body.coordinator !== "" && !(typeof body.coordinator === "string" && SEAT.test(body.coordinator.trim()))) return { why: "The lead is an agent's address, member@rig." };
    fields.coordinator = typeof body.coordinator === "string" && body.coordinator.trim() ? body.coordinator.trim() : null;
  }
  if (body?.about !== undefined) {
    if (body.about !== null && !(typeof body.about === "string" && body.about.length <= LIMITS.about)) return { why: `What it's about is at most ${LIMITS.about} characters.` };
    fields.about = typeof body.about === "string" && body.about.trim() ? body.about.trim() : null;
  }
  return { fields };
}

/** Does a workstream cover anything? (A workstream that covers nothing still has its own tag: rows tagged workstream:<id>.) */
export const coversAny = (/** @type {any} */ s) => COVERS.some((k) => Array.isArray(s?.[k]) && s[k].length > 0);
