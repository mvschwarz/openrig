// Core lets a project declare aliases (/api/scopes/projects). A queue row tagged with one is that project's work, so Work reads it
// as the project's: its tag is read as the project's id, and a read of the project's rows also reads each alias's. Core's rows are
// never written; this changes only what Work makes of what it read.

/** alias -> project id. A name that is itself a project's id, or that two projects claim, is left alone.
 *  @param {{ id: string, aliases: string[] }[]} entries @returns {Map<string, string>} */
export function aliasMap(entries) {
  const ids = new Set(entries.map((e) => e.id)), claims = new Map();
  for (const e of entries) for (const a of e.aliases) if (!ids.has(a)) claims.set(a, claims.has(a) && claims.get(a) !== e.id ? null : e.id);
  return new Map([...claims].filter(([, id]) => id !== null));
}

const TAG = "project:";
function asRecorded(row, map) {
  if (!Array.isArray(row?.tags)) return row;
  const tags = row.tags.map((t) => (typeof t === "string" && t.startsWith(TAG) && map.has(t.slice(TAG.length)) ? TAG + map.get(t.slice(TAG.length)) : t));
  // The tags as written ride along: a workstream may cover the alias tag itself.
  return tags.some((t, i) => t !== row.tags[i]) ? { ...row, tags: [...new Set(tags)], tagsAsWritten: row.tags } : row;
}

/** The daemon reader, with queue reads folded by alias. `aliases` answers the current map.
 *  @param {any} daemon @param {() => Promise<Map<string, string>>} aliases */
export function foldingAliases(daemon, aliases) {
  const read = async (/** @type {string} */ path, /** @type {any[]} */ ...rest) => {
    if (!path.startsWith("/api/queue/")) return daemon(path, ...rest);
    // Another machine's rows (?host=): these aliases are this machine's, so that read is left as recorded.
    if (new URL(path, "http://core").searchParams.has("host")) return daemon(path, ...rest);
    const map = await aliases();
    if (!map.size) return daemon(path, ...rest);
    const url = new URL(path, "http://core"), asked = url.searchParams.getAll("tag");
    const project = url.pathname === "/api/queue/list" ? asked.find((t) => t.startsWith(TAG))?.slice(TAG.length) : undefined;
    const names = project === undefined ? [] : [...map].filter(([, id]) => id === project).map(([a]) => a);
    const paths = [path, ...names.map((a) => {
      const q = new URLSearchParams(url.searchParams);
      q.delete("tag"); for (const t of asked) q.append("tag", t === TAG + project ? TAG + a : t);
      return `${url.pathname}?${q}`;
    })];
    const answers = await Promise.all(paths.map((p) => daemon(p, ...rest)));
    // One read that failed leaves the whole read failed: never part of a project's work shown as all of it.
    const bad = answers.find((r) => r?.status !== 200);
    if (bad) return bad;
    if (paths.length === 1) {
      const body = answers[0].body;
      return { ...answers[0], body: Array.isArray(body) ? body.map((r) => asRecorded(r, map)) : asRecorded(body, map) };
    }
    if (answers.some((r) => !Array.isArray(r.body))) return { status: 502, body: null };
    const seen = new Map();
    // The reads run side by side, so a row changed between them can come back twice: keep the newest copy.
    for (const r of answers.flatMap((a) => a.body)) {
      const key = r?.qitemId ?? r, held = seen.get(key);
      if (!held || String(r?.tsUpdated ?? "") > String(held.tsUpdated ?? "")) seen.set(key, r);
    }
    const limit = Number(url.searchParams.get("limit")) || Infinity;
    const body = [...seen.values()].sort((a, b) => String(b?.tsUpdated ?? "").localeCompare(String(a?.tsUpdated ?? ""))).slice(0, limit);
    return { ...answers[0], body: body.map((r) => asRecorded(r, map)) };
  };
  return Object.assign(read, { post: daemon.post });
}
