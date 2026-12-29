// Plan → work → proof: reading a mission's and a slice's own files. Pure functions over text
// and items: nothing here reads a disk or writes anything, and nothing is stored. A missing or unreadable source is reported as missing,
// with why; it is never filled in, never inferred from a name, and never turned into "done".

export const VERDICTS = Object.freeze(["Proven", "Not yet", "Changed", "Dropped"]);

export const unquote = (s) => String(s ?? "").trim().replace(/^(["'])(.*)\1$/, "$2");
/** "[a, b]" → ["a","b"]; "[]" → []; "" → null (not recorded). */
function listValue(v) {
  const t = String(v ?? "").trim();
  if (!t) return null;
  if (t.startsWith("[") && t.endsWith("]")) return t.slice(1, -1).split(",").map(unquote).filter(Boolean);
  return [unquote(t)];
}

/** The `---` frontmatter of a Markdown file: flat `key: value` pairs, and `key:` followed by `- item` lines as a list. */
export function frontmatter(md) {
  const s = String(md ?? "");
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(s);
  if (!m) return { fm: {}, body: s, dups: [], raw: null, all: {} };
  const fm = {}, dups = [], all = {}; let listKey = null;
  // A YAML block scalar (`intent: >-` and its indented lines): folded (>) joins its lines with spaces, a blank line a paragraph break;
  // literal (|) keeps its lines. Either way the value is its text, never the indicator itself (a mission page showed ">-").
  let block = /** @type {{ key: string, folded: boolean, lines: string[] } | null} */ (null);
  const endBlock = () => {
    if (!block) return;
    const ls = block.lines, ind = Math.min(...ls.filter((l) => l.trim()).map((l) => /^\s*/.exec(l)?.[0].length ?? 0), Infinity);
    const body = ls.map((l) => (l.trim() ? l.slice(Number.isFinite(ind) ? ind : 0) : ""));
    fm[block.key] = (block.folded ? body.join("\n").split(/\n{2,}/).map((p) => p.split("\n").map((l) => l.trim()).join(" ")).join("\n\n") : body.join("\n")).trim();
    block = null;
  };
  for (const line of m[1].split(/\r?\n/)) {
    if (block) { if (!line.trim() || /^\s+\S/.test(line)) { block.lines.push(line); continue; } endBlock(); }
    const item = /^\s+-\s+(.*)$/.exec(line);
    if (item && listKey) { fm[listKey].push(unquote(item[1])); continue; }
    const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (!kv) { listKey = null; continue; }
    // The anomaly rule: a key recorded twice is never last-wins.
    if (Object.hasOwn(fm, kv[1]) && !dups.includes(kv[1])) dups.push(kv[1]);
    (all[kv[1]] ??= []).push(kv[2].trim());
    const bs = /^([>|])[+-]?$/.exec(kv[2].trim());
    if (bs) { block = { key: kv[1], folded: bs[1] === ">", lines: [] }; fm[kv[1]] = ""; listKey = null; continue; }
    if (kv[2].trim() === "") { fm[kv[1]] = []; listKey = kv[1]; } else { fm[kv[1]] = kv[2].trim(); listKey = null; }
  }
  endBlock();
  return { fm, body: s.slice(m[0].length), dups, raw: m[1], all };
}

/** `## Heading` sections, in order: [{ heading, lines }]. The H1 is returned separately. */
function sections(body) {
  const out = []; let h1 = null, cur = null;
  // Strip real comments before parsing sections, but leave fenced examples literal.
  // Keep whole comment spans so a multiline inline comment still joins its surrounding text.
  const source = String(body), parts = [], tokens = /^ {0,3}(`{3,}|~{3,})(.*)$|<!--/gm;
  let code = null, from = 0, token;
  while ((token = tokens.exec(source))) {
    if (token[1]) {
      if (!code) code = token[1];
      else if (token[1][0] === code[0] && token[1].length >= code.length && !token[2].trim()) code = null;
    } else if (!code) {
      parts.push(source.slice(from, token.index));
      const end = source.indexOf("-->", token.index + 4);
      from = end < 0 ? source.length : end + 3;
      tokens.lastIndex = from;
    }
  }
  parts.push(source.slice(from));
  let fence = null;
  for (const line of parts.join("").split(/\r?\n/)) {
    const f = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) { if (f && f[1][0] === fence[0] && f[1].length >= fence.length && !f[2].trim()) fence = null; continue; }
    if (f) { fence = f[1]; continue; }
    const a = /^#\s+(.+?)\s*#*\s*$/.exec(line);
    if (a && h1 === null && !cur) { h1 = a[1]; continue; }
    const h = /^##\s+(.+?)\s*#*\s*$/.exec(line);
    if (h) { cur = { heading: h[1], lines: [] }; out.push(cur); continue; }
    if (cur) cur.lines.push(line);
  }
  return { h1, sections: out };
}
const plain = (s) => String(s ?? "").replace(/\*\*|__/g, "").replace(/^\*(.*)\*$/, "$1").trim();
const bullets = (lines) => {
  const out = [];
  for (const l of lines) {
    const b = /^\s{0,3}[-*+]\s+(.*)$/.exec(l);
    if (b) out.push(b[1].trim());
    else if (/^\s{2,}\S/.test(l) && out.length) out[out.length - 1] += " " + l.trim();   // a wrapped bullet
  }
  return out;
};

/** SPEC.md → { title, intent, id, requirements, requirementsRaw, outOfScope, dependsOn, planAgreed, problems }. */
export function parseSpec(md, { folder = "" } = {}) {
  const { fm, body, dups, raw, all } = frontmatter(md);
  const anomalies = dups.map((k) => ({ why: `This slice's plan records “${k}” more than once, so Studio can't tell which applies.`, source: raw }));
  const { h1, sections: secs } = sections(body);
  const find = (re) => secs.find((x) => re.test(x.heading));
  const intentSec = find(/^intent\b/i);
  const intent = typeof fm.intent === "string" && fm.intent ? unquote(fm.intent)
    : intentSec ? intentSec.lines.map((l) => l.trim()).filter(Boolean).join(" ") || null : null;
  // A one-word qualifier is still the requirements section ("Mini-requirements",
  // "Key requirements"), so its unnumbered list stays visible As written. Never "Non-requirements".
  const reqSec = find(/^(?!non[\s-])(?:[a-z]+[\s-])?requirements\b/i);
  const requirements = []; let requirementsRaw = null;
  let unnumbered = false;
  if (reqSec) {
    for (const b of bullets(reqSec.lines)) {
      // Remove only the bold wrapper that starts with the R label. Promise contents never go through plain().
      const labelled = b.replace(/^\*\*(R\d+\b(?:[^`*]|`[^`]*`)*?)\*\*/, "$1");
      const m = /^\s*R(\d{1,3})\b[.:)\s-]*(.*)$/.exec(labelled);
      if (!m) { unnumbered = true; continue; }
      const [text, observable] = m[2].split(/\*Observable:\*|\*\*Observable:\*\*|_Observable:_|(?<=[.!?])\s+Observable:/i);
      requirements.push({ id: `R${Number(m[1])}`, text: text.trim(), observable: observable ? observable.trim() : null });
    }
    if (!requirements.length) requirementsRaw = reqSec.lines.join("\n").trim() || null;
  }
  const problems = [];
  if (unnumbered && requirements.length) problems.push("Some requirements aren't numbered yet; the plan cannot be counted as complete.");
  const seen = new Set();
  for (const r of requirements) { if (seen.has(r.id)) problems.push(`${r.id} is listed twice in the plan.`); seen.add(r.id); }
  const oos = find(/^out of scope\b/i);
  let outOfScope = null;
  if (oos) { const b = bullets(oos.lines); outOfScope = b.length ? b.map(plain) : [oos.lines.map((l) => l.trim()).filter(Boolean).join(" ")].filter(Boolean); }
  const dep = "depends_on" in fm ? (Array.isArray(fm.depends_on) ? fm.depends_on : listValue(fm.depends_on) ?? []) : null;
  // Plan basis: a `Record:` citing the already-authorized direction, answered plan decision or existing plan
  // lock, and `Applies to:` its scope. Nothing else counts: not a done item, a tag or the word "agreed" in prose.
  const pb = find(/^plan basis\b/i);
  let planBasis = null;
  if (pb) {
    const val = (re) => { for (const l of pb.lines) { const m = re.exec(l); if (m) return plain(m[1]) || null; } return null; };
    planBasis = { record: val(/^\s*(?:[-*+]\s+)?\**\s*Record\s*:\s*\**\s*(.*)$/i), appliesTo: val(/^\s*(?:[-*+]\s+)?\**\s*Applies to\s*:\s*\**\s*(.*)$/i) };
    if (!planBasis.record) planBasis = null;
  }
  return {
    title: h1 ? plain(h1) : folder || null, intent, id: typeof fm.id === "string" && !dups.includes("id") ? unquote(fm.id) : null,
    requirements, requirementsRaw, reqSection: !!reqSec, outOfScope,
    dependsOn: dep, planBasis, problems, anomalies,
    // The SPEC frontmatter's own 'status: deferred' is the recorded scheduling choice. No other status word is read.
    deferred: typeof fm.status === "string" && unquote(fm.status).toLowerCase() === "deferred" && !dups.includes("status"),
    // 'status: proposed' is the explicit scheduling value for proposed work, with an optional 'proposed_by'. Nothing else
    // (a draft, a mention, a folder) makes a proposal.
    proposed: typeof fm.status === "string" && unquote(fm.status).toLowerCase() === "proposed" && !dups.includes("status"),
    proposedBy: typeof fm.proposed_by === "string" && !dups.includes("proposed_by") ? unquote(fm.proposed_by) || null : null,
    // Every id it records, so work labelled with any of them is shown as possible when they conflict (never assigned).
    recordedIds: (all.id ?? []).map(unquote).filter(Boolean),
    // A service's (or area's) own record of who runs it and who relies
    // on it. Read as written; absent fields stay null (an area without an owner shows its service's, work.mjs).
    service: serviceFields(fm, dups),
    // The tour goal: a staged tour folder says `tour: true` in its SPEC front matter, and Studio labels it.
    tour: typeof fm.tour === "string" && !dups.includes("tour") && unquote(fm.tour).toLowerCase() === "true",
    // A library thread's cited Done / Open / Next lines (citedOf); only on a SPEC that has those sections.
    ...((c) => (c ? { cited: c } : {}))(citedOf(secs)),
  };
}

// ---- A library's cited lines ----
// A person's library (a project the Operator files from their Claude sessions and chats) keeps each thread's work in its SPEC.md as
// `## Done`, `## Open` and `## Next` bullets, each ending with where it came from:
//   - <words> — <chat title> · Claude chat · <date> · <https link>
//   - <words> — Code session in <folder> · <date> · session:<session file>#<byte offset>
//   - <words> — You, in Studio · <date>                 (a correction the person made)
// and optionally " (inferred)" at the end. One line may carry more than one source. Read as written: a line whose ending doesn't read as
// sources keeps its whole words and no source, never a guessed one.
export const CITED = Object.freeze(["done", "open", "next"]);
const URL_RE = /^https?:\/\/[^\s<>"]{1,2000}$/i;
// A session cited at several places reads "#162810, #165596 and #173025" after its file: one source, opened at the first place.
const SESSION_RE = /^session:([^\0#]{1,1000})#(\d{1,15})((?:\s{0,4},\s{0,4}#\d{1,15}){0,30}(?:,?\s{1,4}and\s{1,4}#\d{1,15})?)$/;
/** The sources after a line's dash, or null when any part of it isn't one. @param {string} tail */
// The separators, each bounded so a long run of spaces is never rescanned from every position (linear in the line).
const FIELD_SEP = /\s{1,8}·\s{1,8}|\s{1,8}[—–]\s{1,8}|;\s{1,8}/;
const DASH_SEP = /\s{1,8}[—–]\s{1,8}/g;
const isLinkField = (/** @type {string} */ f) => URL_RE.test(f) || SESSION_RE.test(f);
export function citedSources(tail) {
  const fields = String(tail ?? "").trim().split(FIELD_SEP).map((f) => f.trim()).filter(Boolean);
  if (!fields.length) return null;
  const out = []; let group = [];
  for (const f of fields) {
    group.push(f);
    if (!URL_RE.test(f) && !SESSION_RE.test(f)) continue;
    if (group.length < 2 || group.length > 4 || group.slice(0, -1).some((x) => URL_RE.test(x) || SESSION_RE.test(x))) return null;
    const [label, ...mid] = group.slice(0, -1), s = SESSION_RE.exec(f);
    if (s) {
      if (mid.length > 1) return null;
      out.push({ kind: "session", label, folder: label.replace(/^(?:a\s+)?code session in\s+/i, "") || null, date: mid[0] ?? null, file: s[1], offset: Number(s[2]),
        ...(s[3] ? { offsets: [Number(s[2]), ...[...s[3].matchAll(/#(\d{1,15})/g)].map((m) => Number(m[1]))] } : {}) });
    } else {
      // [title, date, link] or [title, "Claude chat", date, link]; a lone middle word ending in "chat" is the kind, not a date.
      const via = mid.length === 2 ? mid[0] : mid.length === 1 && /\bchat$/i.test(mid[0]) ? mid[0] : null;
      out.push({ kind: "chat", label, via, date: mid.length === 2 ? mid[1] : via ? null : mid[0] ?? null, url: f });
    }
    group = [];
  }
  // A last source without a link (the person's own correction): exactly its label and a date.
  if (group.length) { if (group.length !== 2 || !/\d/.test(group[1])) return null; out.push({ kind: "note", label: group[0], date: group[1] }); }
  return out;
}
/** One cited bullet: { raw, text, sources, sourceText, inferred }. The split is the FIRST " — " whose whole tail reads as sources, so a
 *  dash inside the words stays in the words. @param {string} raw */
export function citedLine(raw) {
  let s = String(raw ?? "").trim(), inferred = false;
  const INF = /\s{0,8}\(inferred\)\s{0,8}$/i;
  if (INF.test(s)) { inferred = true; s = s.replace(INF, ""); }
  // Split once at every dash, and read each part's fields once. Which tails read as sources is worked out from the end in one pass
  // (validFrom), so a line of thousands of dashes costs one read, never one read per dash.
  const dashes = [...s.matchAll(DASH_SEP)];
  if (dashes.length) {
    const fields = [], partStart = [];
    const bounds = [0, ...dashes.map((m) => /** @type {number} */ (m.index) + m[0].length)], ends = [...dashes.map((m) => /** @type {number} */ (m.index)), s.length];
    for (let k = 0; k < bounds.length; k++) {
      partStart.push(fields.length);
      if (k) fields.push(...s.slice(bounds[k], ends[k]).trim().split(FIELD_SEP).map((f) => f.trim()).filter(Boolean));
    }
    const F = fields.length, valid = new Array(F + 1).fill(false); valid[F] = true;
    let nextLink = -1;
    for (let j = F - 1; j >= 0; j--) {
      if (isLinkField(fields[j])) { nextLink = j; valid[j] = false; continue; }   // a source never starts with its link
      if (nextLink < 0) { valid[j] = F - j === 2 && /\d/.test(fields[j + 1]) && !isLinkField(fields[j + 1]); continue; }
      const n = nextLink - j, session = SESSION_RE.test(fields[nextLink]);
      valid[j] = n >= 1 && n <= (session ? 2 : 3) && valid[nextLink + 1];
    }
    for (let k = 1; k < bounds.length; k++) {
      if (partStart[k] >= F || !valid[partStart[k]]) continue;
      const tail = s.slice(bounds[k]), sources = citedSources(tail);
      if (!sources) continue;
      let text = s.slice(0, ends[k - 1]).trim();
      if (/\s{0,8}\(inferred\)[.!]?$/i.test(text)) { inferred = true; text = text.replace(/\s{0,8}\(inferred\)([.!]?)$/i, "$1"); }
      return { raw: String(raw).trim(), text: plain(text), sources, sourceText: tail.trim(), inferred };
    }
  }
  return { raw: String(raw).trim(), text: plain(s), sources: [], sourceText: null, inferred };
}
/** A SPEC's `## Done` / `## Open` / `## Next` bullets, or null when it has none of those sections. */
function citedOf(secs) {
  const have = CITED.filter((k) => secs.some((x) => x.heading.trim().toLowerCase() === k));
  if (!have.length) return null;
  return Object.fromEntries(CITED.map((k) => [k, secs.filter((x) => x.heading.trim().toLowerCase() === k).flatMap((x) => bullets(x.lines)).map(citedLine)]));
}
const STATUS_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** The intake's own stamp under its Status, "Updated Dec 25, 2026, 07:12 UTC." → its ISO time, or null: when the words last changed. */
export function statusUpdatedAt(/** @type {string[]} */ lines) {
  for (const l of lines) {
    const m = /^Updated ([A-Z][a-z]{2}) (\d{1,2}), (\d{4}), (\d{2}):(\d{2}) UTC\.?$/.exec(l.trim());
    const mon = m ? STATUS_MONTHS.indexOf(m[1]) : -1;
    if (m && mon >= 0) return new Date(Date.UTC(Number(m[3]), mon, Number(m[2]), Number(m[4]), Number(m[5]))).toISOString();
  }
  return null;
}
/** SOURCES.md's `## Status`, as the Operator's intake writes it: "12 of 48 sessions read; 3 skipped (…)" → { read, total, reading, line };
 *  "Not started." → { notStarted, line }; any other words → { line } (shown as written, nothing inferred); no Status section → null.
 *  `updatedAt` rides along when the intake's "Updated …" stamp is there (when the words last changed: a finished pass's day). */
export function sourcesStatus(md) {
  const { sections: secs } = sections(frontmatter(md).body);
  const st = secs.find((x) => /^status$/i.test(x.heading.trim()));
  if (!st) return null;
  const line = st.lines.map((l) => l.trim()).find(Boolean) ?? "";
  const at = statusUpdatedAt(st.lines), stamp = at ? { updatedAt: at } : {};
  const m = /(\d[\d,]*)\s+of\s+(\d[\d,]*)\b/.exec(line);
  if (m) { const read = Number(m[1].replace(/,/g, "")), total = Number(m[2].replace(/,/g, "")); return { read, total, reading: read < total, line, ...stamp }; }
  if (/^not started\b/i.test(line)) return { notStarted: true, line, ...stamp };
  return { line, ...stamp };
}

const SERVICE_STATUS = new Set(["proposed", "active", "paused", "retired"]);
/** A flow list whose quoted entries may hold commas: `["a, b", "c"]` → ["a, b", "c"] (e.g. "Sam (money, models)"). */
function flowList(v) {
  const t = String(v ?? "").trim();
  if (!t) return null;
  if (!(t.startsWith("[") && t.endsWith("]"))) return [unquote(t)];
  const out = []; let cur = "", q = null;
  for (const ch of t.slice(1, -1)) {
    if (q) { cur += ch; if (ch === q) q = null; }
    else if (ch === '"' || ch === "'") { q = ch; cur += ch; }
    else if (ch === ",") { out.push(cur); cur = ""; }
    else cur += ch;
  }
  out.push(cur);
  return out.map(unquote).filter(Boolean);
}
function serviceFields(fm, dups) {
  const one = (k) => (typeof fm[k] === "string" && !dups.includes(k) ? unquote(fm[k]) || null : null);
  const many = (k) => (dups.includes(k) ? null : Array.isArray(fm[k]) ? (fm[k].length ? fm[k].map(unquote).filter(Boolean) : null) : typeof fm[k] === "string" ? flowList(fm[k]) : null);
  const status = String(one("status") ?? "").toLowerCase();
  return { owner: one("owner"), standby: one("standby"), reliedOnBy: many("relied_on_by"), roster: one("roster"), status: SERVICE_STATUS.has(status) ? status : null };
}

/** Workshapes, in order:
 *  1. an explicit SPEC.md front matter `workshape: service | sdlc` wins;
 *  2. otherwise a mission is a SERVICE only if it carries a service's own files: a POLICY.md or RUNBOOK.md beside it (`serviceFiles`, the
 *     caller's check), which is what service-sop scaffolds. An `owner:` or `standby:` is never one: owners belong on projects, missions,
 *     slices and services alike, so a mission with an owner is still a mission;
 *  3. everything else is an SDLC mission, a mission.yaml `shape: space` included. Reading every "space" as a service was
 *     wrong where spaces are planned product missions: a product mission misfiled as a service drops out
 *     of Missions unseen, the worse error; a service misfiled as a mission still shows in Missions, where someone notices it.
 *  → { workshape: "service" | "sdlc", source: "spec" | "record" | null, conflict: bool } (conflict: SPEC says sdlc beside service files). */
export function workshapeOf(specText, yamlText, { serviceFiles = false } = {}) {
  const { fm, dups } = frontmatter(specText ?? "");
  const raw = typeof fm.workshape === "string" && !dups.includes("workshape") ? unquote(fm.workshape).toLowerCase() : "";
  const record = serviceFiles === true;
  if (raw === "service" || raw === "sdlc") return { workshape: raw, source: "spec", conflict: raw === "sdlc" && record };   // SPEC wins
  return record ? { workshape: "service", source: "record", conflict: false } : { workshape: "sdlc", source: null, conflict: false };
}

// A Change may carry an optional one-line `summary:`, shown as its "What changed" line.
const KEY = /^\s*(?:[-*+]\s+)?\**\s*(Verdict|Evidence|How|Against|Title|Change|Now|kind|was|to|why|agreed|summary)\s*:\s*\**\s*(.*)$/i;
const verdictOf = (v) => VERDICTS.find((x) => x.toLowerCase() === plain(v).replace(/\.$/, "").toLowerCase()) ?? null;

/** PROOF.md → { sections: { R<n>: { verdict, verdictRaw, evidence[], how, change, now, asWritten[] } }, order[], result[] }. */
export function parseProof(md) {
  const { body } = frontmatter(md);
  const { sections: secs } = sections(body);
  const out = {}; const order = []; let result = null;
  for (const s of secs) {
    const r = /^R(\d{1,3})\b(.*)$/.exec(plain(s.heading));
    if (r) {
      const id = `R${Number(r[1])}`;
      // The heading is exactly `## R<n>` (draft 2): anything after the id makes the section malformed (Not known, with why).
      const sec = { verdict: null, verdictRaw: null, evidence: [], how: null, against: null, title: null, change: null, changes: [], rawChanges: [], now: null, asWritten: [], malformed: r[2].trim() ? `its heading is “${plain(s.heading)}”, not exactly ${id}` : null,
        raw: [`## ${s.heading}`, ...s.lines].join("\n").trim() };
      let inEvidence = false, inChange = false; const once = new Set(); let changeKeys = new Set(), changeField = null, cur = null;
      // The anomaly rule: a field recorded twice, or a value outside its domain, makes the section Not known with its
      // raw source shown. Occurrences are counted, never compared after normalizing.
      const anomaly = (why) => { if (!sec.anomaly) { sec.anomaly = why; sec.conflict = why; } };
      for (const line of s.lines) {
        const k = KEY.exec(line);
        if (k) {
          const key = k[1].toLowerCase(), v = k[2].replace(/\*\*$/, "").trim();
          inEvidence = key === "evidence";
          const scoped = inChange && ["kind", "was", "to", "why", "agreed", "summary"].includes(key);
          if (!scoped && ["verdict", "how", "against", "now"].includes(key)) { if (once.has(key)) anomaly(`${id}'s proof records “${k[1]}” more than once, so Studio can't tell which applies.`); once.add(key); }
          if (key === "verdict") { if (sec.verdictRaw && sec.verdictRaw !== plain(v)) sec.conflict = `${id} has conflicting Verdict fields.`; sec.verdictRaw = plain(v); sec.verdict = verdictOf(v); inChange = false; }
          else if (key === "evidence") { if (v) sec.evidence.push(...v.split(/\s*[,;]\s+/).filter(Boolean)); inChange = false; }
          else if (key === "how") { sec.how = plain(v) || null; inChange = false; }
          else if (key === "against") { sec.against = plain(v) || null; inChange = false; }
          else if (key === "title" && !inChange) { sec.title = plain(v) || null; }
          // Each Change block is read on its own; which ones may stand together is decided after the section.
          else if (key === "change") { cur = { kind: null, was: null, to: null, why: null, agreed: null }; sec.changes.push(cur); sec.rawChanges.push(line); inChange = true; changeKeys = new Set(); changeField = null; if (v) { const ci = changeInline(v); if (!ci.kind) anomaly(`${id}'s change records kind as “${plain(v)}”, which isn't what or how.`); else { Object.assign(cur, ci); changeKeys.add("kind"); } } }
          else if (key === "now") {
            // Now records only Proven or Not yet. Anything else is kept as written and read as Not known.
            const nv = verdictOf(v); sec.nowRaw = plain(v);
            if (!["Proven", "Not yet"].includes(nv)) anomaly(`${id}'s proof says Now: “${plain(v)}”, which isn't Proven or Not yet.`);
            else sec.now = nv;
            inChange = false;
          }
          else if (inChange && cur) {
            sec.rawChanges[sec.rawChanges.length - 1] += "\n" + line;
            if (changeKeys.has(key)) { anomaly(`${id}'s change records “${key}” more than once, so Studio can't tell which applies.`); sec.changeConflict = true; }
            changeKeys.add(key); changeField = key === "kind" ? null : key;
            const val = key === "kind" ? (/^what\b/i.test(v) ? "what" : /^how\b/i.test(v) ? "how" : null) : v || null;
            if (key === "kind" && !val) anomaly(`${id}'s change records kind as “${plain(v)}”, which isn't what or how.`);
            cur[key] = val;
          }
          // Lines the reader doesn't recognise: a field name out of its place (a change field with
          // no Change above it) isn't read; it's kept verbatim, in order, for "As written". Never dropped, never interpreted.
          else sec.asWritten.push(line);
          continue;
        }
        if (inChange) {
          sec.rawChanges[sec.rawChanges.length - 1] += "\n" + line;
          // A wrapped change value (a 'why:' running onto the next line) continues that field; it isn't an
          // unrecognised line. A blank line or a bullet ends the field; what follows is kept As written.
          if (!line.trim() || /^\s*[-*+]\s/.test(line)) changeField = null;
          else if (changeField && cur) { cur[changeField] = [cur[changeField], line.trim()].filter(Boolean).join(" "); continue; }
        }
        const b = /^\s*[-*+]\s+(.*)$/.exec(line);
        if (b && inEvidence) { sec.evidence.push(b[1].trim()); continue; }
        if (line.trim() && !b) inEvidence = false;
        if (line.trim()) sec.asWritten.push(line);   // any other line, e.g. "Original promise evidence (…, kept as recorded): …"
      }
      // Uniqueness applies to kind: what ONLY. One what-change plus any number of how-changes is
      // valid: the what-change is `change`, the how-changes are kept in `howChanges` (shown, never deciding the verdict or applicability).
      // For the rest, two what-changes, or a Change block without its kind among several, is a
      // contradiction (Not known, every record shown), never last-wins. A single block keeps its own checks (requirementRows).
      const cs = sec.changes, whats = cs.filter((c) => c.kind === "what");
      if (cs.length === 1) sec.change = cs[0];
      else if (cs.length > 1) {
        const noKind = cs.some((c) => !c.kind);
        if (noKind || whats.length > 1) {
          sec.conflict = noKind ? `${id} has a Change record that doesn't say whether it changes what or how.` : `${id} has more than one Change record for what you get.`;
          sec.changeConflict = true; sec.anomaly ??= sec.conflict; sec.change = cs[0];
        } else { sec.change = whats[0] ?? cs[0]; sec.howChanges = cs.filter((c) => c !== sec.change); }
      }
      if (out[id]) out[id].duplicate = true; else { out[id] = sec; order.push(id); }
      continue;
    }
    if (/^result\b/i.test(plain(s.heading))) result = bullets(s.lines).length ? bullets(s.lines) : s.lines.map((l) => l.trim()).filter(Boolean);
  }
  return { sections: out, order, result };
}
const changeInline = (v) => { const m = /^(what|how)\b/i.exec(plain(v)); return m ? { kind: m[1].toLowerCase() } : {}; };

/** Markdown links inside a note (How, Against): [{ label, ref }] for each [text](target), in order. */
export function noteLinks(text) {
  return [...String(text ?? "").matchAll(/\[([^\]\n]{1,200})\]\(([^)\s]{1,400})\)/g)].map((m) => ({ label: m[1], ref: m[2] }));
}

/** One evidence entry → a link target: a URL (outside), an item (its home), or a path relative to the slice folder. */
export function evidenceTarget(e) {
  // A line with words around its Markdown link(s) ('See the [assessment](notes.md).', or '[a](x) and [b](y)') is
  // TEXT whose links resolve and render inline (resolveEvidence / noteHtml), never a path named after its first word or its first link.
  // Only a line that is exactly ONE link stays a single target.
  if (noteLinks(String(e)).length && !/^\s*\[[^\]\n]*\]\([^)\s]+\)\s*$/.test(String(e))) return { kind: "text", label: String(e).trim(), ref: null };
  const md = /^\[([^\]]*)\]\(([^)\s]+)\)\s*(.*)$/.exec(String(e).trim());
  const label = md ? md[1] || md[2] : String(e).trim();
  const ref = md ? md[2] : String(e).trim().split(/\s+/)[0].replace(/^`|`$/g, "");
  if (/^https?:\/\//i.test(ref)) return { kind: "url", label, ref };
  if (/^qitem-[\w-]{6,}$/.test(ref)) return { kind: "item", label, ref };
  // '../sibling/…' links are paths too; the Files resolver (resolveFileReference) keeps every target inside a root.
  if (ref && !ref.startsWith("/") && !/^[a-z][a-z0-9+.-]*:/i.test(ref)) return { kind: "path", label, ref: ref.replace(/^\.\//, "") };
  return { kind: "text", label: String(e).trim(), ref: null };
}

const REAL = Object.freeze(["path", "url", "item"]);
/** The targets of the Markdown links inside an Evidence text line, each classified as a standalone link would be. */
export const inlineTargets = (text) => noteLinks(text).map((l) => ({ ...evidenceTarget(`[${l.label}](${l.ref})`), label: l.label, ref: l.ref }));

/** Only top-level composition.slices: { slices: [...] (an explicit [] included) | null (not listed), anomaly: null | the offending line }.
 *  The anomaly rule: an entry that isn't exactly `- ref:` with only order/active fields, a nested
 *  list, or a second slices key makes the list unreadable, with the line shown. Nothing is silently dropped or merged. */
// READ-ONLY compatibility for the explicit OLDER manifest layout: no metadata/composition/
// schema, a nonempty scalar top-level `id`, and a top-level `slices` mapping of names to relative slice-manifest paths (`slices: {}` is a
// known empty map). The id is the mission's recorded id within its project; keys are aliases only; mapping order is not dependency order;
// `active_slice` (and `intent: SPEC.md`) carry no claim and are ignored. Anything else in that layout is unknown, with its line.
function readOlderMission(lines, top) {
  const bad = (i) => ({ slices: null, anomaly: `line ${i + 1}: “${lines[i].trim()}”` });
  const ids = top.filter(([k]) => k === "id"), sl = top.filter(([k]) => k === "slices");
  if (ids.length !== 1 || sl.length !== 1) return bad((ids[1] ?? sl[1] ?? ids[0] ?? sl[0])[2]);
  const id = unquote(ids[0][1].replace(/\s+#.*$/, "").trim());
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) return bad(ids[0][2]);
  const head = sl[0][1].replace(/\s+#.*$/, "").trim();
  if (head === "{}") return { slices: [], anomaly: null, olderId: id };
  if (head) return bad(sl[0][2]);
  const out = [], seen = new Set(); let indent = null;
  for (let i = sl[0][2] + 1; i < lines.length; i++) {
    const l = lines[i];
    if (!l.trim() || /^\s*#/.test(l)) continue;
    if (/^\S/.test(l)) break;
    const m = /^(\s+)([A-Za-z0-9][A-Za-z0-9._-]{0,127}):\s*(.*?)\s*(?:#.*)?$/.exec(l);
    if (!m || (indent !== null && m[1].length !== indent)) return bad(i);
    indent ??= m[1].length;
    const v = unquote(m[3]);
    if (seen.has(m[2]) || !/^(?:\.\/)?[A-Za-z0-9._-][A-Za-z0-9._\/-]*$/.test(v) || v.split("/").includes("..")) return bad(i);
    seen.add(m[2]); out.push({ ref: v.replace(/^(?:\.\/)+/, ""), order: null, active: true, ...(m[2] !== v.split("/").at(-2) ? { alias: m[2] } : {}) });
  }
  return { slices: out, anomaly: null, olderId: id };
}

// A mission whose OWN record says it is
// over is history: shown, never hidden, never as live work. Exact fields and words only; nothing inferred from prose, dates or other keys.
export const ENDED = Object.freeze({
  specStage: { rejected: "rejected", superseded: "superseded", retired: "retired" },   // SPEC frontmatter stage: (maturity exits)
  specStatus: { done: "closed", closed: "closed", rejected: "rejected" },              // SPEC frontmatter status:
  yamlMetadataStatus: { complete: "closed" },                                          // mission.yaml metadata.status:
  yamlTopStatus: { rejected: "rejected", complete: "closed", closed: "closed" },        // mission.yaml top-level status: (unversioned)
});
/** A one-line YAML flow mapping, `{ id: preview-ops, title: Preview }` (values plain, or single- or double-quoted; any order): its
 *  [key, value] pairs in order, a repeated key kept so a caller can refuse it; null for anything else (nested braces or brackets, an open
 *  quote, a pair that isn't key: value), never a guess. @param {string} v the text after `metadata:` */
export function flowMap(v) {
  const m = /^\{(.*)\}\s*(?:#.*)?$/.exec(String(v ?? "").trim()); if (!m) return null;
  const parts = []; let cur = "", q = "";
  for (const ch of m[1]) {
    if (q) { cur += ch; if (ch === q) q = ""; continue; }
    if (ch === '"' || ch === "'") { q = ch; cur += ch; continue; }
    if (ch === ",") { parts.push(cur); cur = ""; continue; }
    if ("{}[]".includes(ch)) return null;
    cur += ch;
  }
  if (q) return null;
  parts.push(cur);
  /** @type {[string, string][]} */ const out = [];
  for (const p of parts) {
    const t = p.trim(); if (!t) continue;
    const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(t); if (!kv) return null;
    out.push([kv[1], unquote(kv[2])]);
  }
  return out;
}
function scalars(text, under = null) {
  // Direct `key: scalar` lines at the top level, or under one top-level block (metadata). A repeated key reads as absent (never a choice).
  const out = {}, dup = new Set(); let inside = under === null, childIndent = null;
  for (const line of String(text ?? "").split(/\r?\n/)) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    if (under !== null) {
      if (new RegExp(`^${under}:\\s*(?:#.*)?$`).test(line)) { inside = true; childIndent = null; continue; }
      // The same block written in flow style on one line (`metadata: { id: x, name: y }`): its pairs, under the same repeat rule.
      const flow = new RegExp(`^${under}:\\s*(\\{.*)$`).exec(line);
      if (flow) { inside = false; for (const [k, v] of flowMap(flow[1]) ?? []) { if (k in out) dup.add(k); out[k] = v; } continue; }
      if (/^\S/.test(line)) { inside = false; continue; }
      if (!inside) continue;
      const indent = /^\s*/.exec(line)[0].length; childIndent ??= indent; if (indent !== childIndent) continue;
    } else if (/^\s/.test(line)) continue;
    const m = /^\s*([A-Za-z_][\w-]*):\s*(.*?)\s*(?:#.*)?$/.exec(line);
    if (!m || !m[2]) continue;
    if (m[1] in out) dup.add(m[1]); out[m[1]] = unquote(m[2]);
  }
  for (const k of dup) delete out[k];
  return out;
}
/** What kind of mission this is, from mission.yaml metadata only (never a name, version or lifecycle):
 *  { shape: 'release' | 'space' | 'unknown' (another value, kept verbatim in shapeRaw) | null (not recorded), order (an integer) | null,
 *    status (verbatim) | null, statusWords, proposed, proposedBy, shippedOn }. A repeated key reads as not recorded. */
const RELEASE_STATUS = Object.freeze({ planned: "Planning", active: "In progress", "release-candidate": "Candidate", "release-ready": "Candidate", shipped: "Shipped" });
export function missionShape(yamlText) {
  const meta = scalars(yamlText, "metadata");
  const raw = meta.shape ?? null, status = meta.status ?? null, low = String(status ?? "").toLowerCase();
  const shape = raw === "release" || raw === "space" ? raw : raw ? "unknown" : null;
  const day = /^\d{4}-\d{2}-\d{2}$/.test(meta.shipped_on ?? "") && !Number.isNaN(Date.parse(`${meta.shipped_on}T00:00:00Z`))
    && new Date(`${meta.shipped_on}T00:00:00Z`).toISOString().slice(0, 10) === meta.shipped_on ? meta.shipped_on : null;
  return { shape, shapeRaw: raw, name: meta.name || null, order: /^-?\d{1,9}$/.test(meta.order ?? "") ? Number(meta.order) : null, status,
    statusWords: status ? RELEASE_STATUS[low] ?? status : null, proposed: low === "proposed" && shape === "release",
    proposedBy: meta.proposed_by || null, shippedOn: low === "shipped" ? day : null };
}
/** A project's recorded display name, the field Core itself reads for it (project.yaml metadata.name;
 *  Core 0.7.16 domain/workspace/project-read.js:58), never a field Studio invents and never a title-cased id. Block or flow style alike. */
export function projectTitle(yamlText) { return scalars(yamlText, "metadata").name || null; }
/** { word, at? } when the mission's own record says it ended, else null. word ∈ rejected | superseded | retired | closed. */
export function missionEnded(specText, yamlText) {
  const { fm, dups } = frontmatter(specText ?? "");
  const f = (k) => typeof fm[k] === "string" && !dups.includes(k) ? unquote(fm[k]) : "";
  const top = scalars(yamlText), meta = scalars(yamlText, "metadata");
  const unversioned = !("schema" in top) && !/^schema:/m.test(String(yamlText ?? ""));
  const calendarDate = (value) => {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
    const d = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value ? value : null;
  };
  const records = [
    ["SPEC.md", "stage", f("stage"), ENDED.specStage, (key) => f(key)],
    ["SPEC.md", "status", f("status"), ENDED.specStatus, (key) => f(key)],
    ["mission.yaml", "metadata.status", meta.status, ENDED.yamlMetadataStatus, (key) => meta[key]],
    ["mission.yaml", "status", top.status, unversioned ? ENDED.yamlTopStatus : {}, (key) => top[key]],
  ].flatMap(([source, field, value, table, date]) => {
    const raw = String(value ?? "").toLowerCase(), word = table[raw];
    if (!word) return [];
    return [{ source, field, value, word, at: calendarDate(date(`${raw}_on`)) }];
  });
  if (!records.length) return null;
  if (new Set(records.map((r) => r.word)).size > 1) {
    // All records say it ended, but no disposition or date wins. Keep every recorded source fact visible.
    return { word: "closed", conflicts: records.map(({ source, field, value }) => ({ source, field, value })) };
  }
  const dates = [...new Set(records.map((r) => r.at).filter(Boolean))];
  return { word: records[0].word, ...(dates.length === 1 ? { at: dates[0] } : {}) };
}

export function readMissionYaml(text) {
  {
    const lines = String(text ?? "").split(/\r?\n/);
    const top = lines.map((l, i) => { const m = /^([A-Za-z_][\w-]*):(.*)$/.exec(l); return m ? [m[1], m[2], i] : null; }).filter(Boolean);
    const has = (k) => top.some(([x]) => x === k);
    if (!has("composition") && !has("metadata") && !has("schema") && has("slices")) return readOlderMission(lines, top);
  }
  const out = []; let cur = null, inComp = false, fieldIndent = null, slicesIndent = null, itemIndent = null, empty = false, keys = 0, compSeen = false, n = 0;
  const bad = (line) => ({ slices: null, anomaly: `line ${n}: “${line.trim()}”` });
  for (const line of String(text ?? "").split(/\r?\n/)) {
    n++;
    if (!line.trim() || /^\s*#/.test(line)) continue;
    if (/^composition:\s*(?:#.*)?$/.test(line)) { if (compSeen) return bad(line); compSeen = true; inComp = true; continue; }
    if (/^\S/.test(line)) { inComp = false; slicesIndent = null; continue; }
    if (!inComp) continue;
    const indent = /^\s*/.exec(line)[0].length;
    fieldIndent ??= indent;
    const isItem = /^\s*-\s/.test(line);
    if (indent === fieldIndent && !(isItem && slicesIndent !== null)) {   // a composition field (a list item may sit at its key's indent)
      slicesIndent = null;
      const f = /^\s+slices:\s*(.*?)\s*(?:#.*)?$/.exec(line);
      if (!f) continue;
      if (++keys > 1) return bad(line);
      if (/^\[\s*\]$/.test(f[1])) { empty = true; continue; }
      if (f[1]) return bad(line);
      slicesIndent = indent; continue;
    }
    if (slicesIndent === null) continue;   // inside another composition field
    if (empty) return bad(line);
    const item = /^(\s*)-\s+(.*?)\s*$/.exec(line);
    if (item && (itemIndent === null || item[1].length === itemIndent)) {
      itemIndent ??= item[1].length;
      const r = /^ref:\s*(.+?)\s*(?:#.*)?$/.exec(item[2]);
      // A slice may also be listed as a bare path, '- ./slices/01-x/slice.yaml', the same ref as a
      // plain string. It's a scalar, so it carries no order/active fields (a field under it stays an anomaly). A leading './' is dropped.
      const bare = r ? null : /^(["']?)((?:\.\/)?[A-Za-z0-9._\/-]+)\1\s*(?:#.*)?$/.exec(item[2]);
      if (!r && !(bare && !bare[2].includes(":"))) return bad(line);
      const ref = (r ? unquote(r[1]) : bare[2]).replace(/^(?:\.\/)+/, "");
      cur = { ref, order: null, active: true, seen: new Set(["ref"]), scalar: !r }; out.push(cur); continue;
    }
    const kv = /^(\s+)([A-Za-z_][\w-]*):\s*(.*?)\s*(?:#.*)?$/.exec(line);
    if (!cur || cur.scalar || !kv || kv[1].length !== itemIndent + 2 || cur.seen.has(kv[2])) return bad(line);
    cur.seen.add(kv[2]);
    if (kv[2] === "order" && /^-?\d+$/.test(kv[3])) cur.order = Number(kv[3]);
    else if (kv[2] === "active" && /^(true|false)$/.test(kv[3])) cur.active = kv[3] === "true";
    else return bad(line);
  }
  if (!keys) return { slices: null, anomaly: null };
  if (!out.length) return { slices: empty ? [] : null, anomaly: null };   // a blank slices: lists nothing (the approved !listed line)
  return { slices: out.map(({ seen, scalar, ...x }, i) => ({ ...x, i })).sort((a, b) => (a.order ?? 1e9) - (b.order ?? 1e9) || a.i - b.i).map(({ i, ...x }) => x), anomaly: null };
}
/** The slices mission.yaml composes, or null (not listed, or unreadable: see readMissionYaml for which). */
export function parseMissionYaml(text) { return readMissionYaml(text).slices; }
/** slice.yaml → { dependsOn } from `execution: depends_on:` (null when not recorded; [] when recorded as none). */
export function parseSliceYaml(text) {
  let inExec = false, listing = false; let dep = null;
  for (const line of String(text ?? "").split(/\r?\n/)) {
    if (/^execution:\s*$/.test(line)) { inExec = true; continue; }
    if (/^\S/.test(line)) { inExec = false; listing = false; continue; }
    if (!inExec) continue;
    const d = /^\s+depends_on:\s*(.*)$/.exec(line);
    if (d) { if (d[1].trim()) { dep = listValue(d[1]) ?? []; listing = false; } else { dep = []; listing = true; } continue; }
    const it = /^\s+-\s+(.+)$/.exec(line);
    if (listing && it) { dep.push(unquote(it[1])); continue; }
    if (/^\s+\S/.test(line)) listing = false;
  }
  return { dependsOn: dep };
}

/** How each requirement stands, joining SPEC's R list to PROOF's sections . Each row keeps the author's verdict
 *  as written and adds `status`, the reader's check of whether it can be counted:
 *  proven | changed-proven | changed-not-yet | dropped | not-yet | incomplete (a Proven claim without its How or evidence) | unknown (why). */
export function requirementRows(spec, proof) {
  const rows = spec.requirements.map((r) => {
    const s = proof?.sections?.[r.id] ?? null;
    if (!s) return { ...r, verdict: null, status: "not-yet", noSection: true, evidence: [], how: null, against: null, change: null, now: null };
    const row = { ...r, verdict: s.verdict, verdictRaw: s.verdictRaw, title: s.title, evidence: s.evidence.map(evidenceTarget), how: s.how, against: s.against,
      change: s.change, changeConflict: s.changeConflict, rawChanges: s.rawChanges, now: s.verdict === "Changed" ? s.now : null, nowRaw: s.nowRaw ?? null,
      ...(s.anomaly ? { anomaly: true, raw: s.raw } : {}), ...(s.asWritten?.length ? { asWritten: s.asWritten } : {}), ...(s.howChanges?.length ? { howChanges: s.howChanges } : {}) };
    const why = s.duplicate ? `${r.id} has two proof sections.` : s.conflict ? s.conflict : s.malformed ? `${r.id}'s proof section is malformed: ${s.malformed}.`
      : !s.verdict ? (s.verdictRaw ? `The proof says “${s.verdictRaw}”, which isn't Proven, Not yet, Changed or Dropped.` : `${r.id}'s proof section has no verdict.`) : null;
    if (why) return { ...row, status: "unknown", why };
    // An Evidence line with words around its link(s) backs the claim through those links, exactly as a
    // standalone link would (a path, URL or item; a path that isn't there makes it Not known in markMissingEvidence).
    row.linked = row.evidence.some((e) => REAL.includes(e.kind) || (e.kind === "text" && inlineTargets(e.label).some((t) => REAL.includes(t.kind))));
    const backed = !!row.how && row.linked;
    // A recorded change is checked whatever the verdict (a Proven section can carry one too) BEFORE anything is counted.
    // No promise-text comparison at all : Studio shows SPEC's current
    // promise beside the change's exact was and to, and the recorded verdict. Whether a what-change's recorded proof applies to the current
    // promise isn't something Studio can establish, so the per-R claim shows as recorded and the slice's count and Done are Not known.
    // With ONE complete what-change, the same section's 'Now:' is the author's recorded claim that the proof covers the CURRENT
    // promise (attributed, not compared), so Verdict: Changed + Now: Proven counts toward Done (as recorded). A what-change without that
    // Now claim (e.g. a bare Proven verdict) shows as recorded, with applicability, the count and Done Not known.
    if (row.change && row.change.kind !== "how" && s.verdict !== "Dropped" && !(s.verdict === "Changed" && row.now)) row.applicabilityUnknown = true;
    if (row.change || ["Changed", "Dropped"].includes(s.verdict)) {
      const kind = row.change?.kind;
      const missing = !row.change?.why ? "its reason" : !kind && s.verdict !== "Dropped" ? "whether it changes what or how"
        : s.verdict !== "Dropped" && kind === "what" && (!row.change.was || !row.change.to) ? "its original and current promises" : null;
      if (missing) return { ...row, status: "unknown", why: `${r.id}'s change is missing ${missing}.` };
    }
    if (s.verdict === "Proven") return { ...row, status: backed ? "proven" : "incomplete" };
    if (s.verdict === "Changed") return { ...row, status: row.now === "Proven" ? (backed ? "changed-proven" : "incomplete") : "changed-not-yet" };
    if (s.verdict === "Dropped") return { ...row, status: "dropped" };
    return { ...row, status: "not-yet" };
  });
  const planned = new Set(spec.requirements.map((r) => r.id));
  const extra = (proof?.order ?? []).filter((id) => !planned.has(id));
  return { rows, extra };
}


/** After the server checks linked files. Evidence rule: a supporting link that can't be reached doesn't
 *  demote the verdict. When at least one of a counted claim's file or item links is reached (linkReach; its How is readable, which the
 *  claim already needs), the recorded verdict stays and `unreachable` lists the links that can't be opened (plan.mjs's quiet amber line).
 *  When its file/item links all fail it's Not known, the claim still readable; a URL beside them is URL_KEEPS_VERDICT's one-line call. */
export function markMissingEvidence(rows) {
  for (const r of rows) {
    // A missing file behind an inline Evidence link counts exactly like a missing standalone one.
    const links = (r.evidence ?? []).flatMap((e) => (e.kind === "text" ? e.links ?? [] : [e])).map((x) => [x, linkReach(x)]);
    // An item Core didn't find is named by its label, never its id.
    const name = (x) => (x.kind === "item" || x.item ? (x.label && x.label !== x.ref ? x.label : "a linked item") : x.ref);
    const gone = links.filter(([, k]) => k === "not-reached").map(([x]) => name(x));
    if (!gone.length || !["proven", "changed-proven"].includes(r.status)) continue;
    const keep = links.some(([, k]) => k === "reached") || (URL_KEEPS_VERDICT && links.some(([, k]) => k === "unchecked"));
    if (keep && r.how) r.unreachable = gone;
    else Object.assign(r, { status: "unknown", why: `A linked file isn't there: ${gone.join(", ")}.` });
  }
  return rows;
}

/** Evidence rule: whether ONE evidence link (a standalone entry or a link
 *  inside an evidence line) is reached. "reached": a file or folder Studio resolved inside a root, or an item Core found; "not-reached": a
 *  missing file, an item Core didn't find (404) or couldn't be asked about now; "unchecked": a URL (Studio never opens it); null: prose. */
export function linkReach(x) {
  if (x.kind === "url" || x.url) return "unchecked";
  if (x.kind === "item" || x.item) return x.missing || x.unchecked ? "not-reached" : "reached";
  if (x.file) return "reached";
  if (x.missing) return "not-reached";
  return null;
}
/** THE DISPUTED CASE: every file/item link failed and a URL is also linked. false = Not known, by the evidence rule:
 *  "When the verdict has file or item links and none of them is reached, it reads
 *  Not known with the reason, even if a URL is also linked: the URL is unchecked, and a proof whose checkable links are all gone is worth a
 *  person's look." Flip to true to keep the verdict with the amber line instead. URL-only evidence keeps its verdict either way. */
export const URL_KEEPS_VERDICT = false;

export const REVIEW_GATES = Object.freeze(["qa", "review", "spec-review"]);   // Core's gate:<role> tag

/** The stage, counts and open work, at read time; never stored. items: this slice's bound items (`open`, `gates`).
 *  ctx: { proofUnreadable, itemsKnown, planBasis: { record, appliesTo, verified? } | null }. */
export function derive(spec, proof, items, ctx = {}, joined = null) {
  const { rows, extra } = joined ?? requirementRows(spec, proof);
  const dropped = rows.filter((r) => r.status === "dropped" && r.change?.agreed).length;
  const current = rows.filter((r) => !(r.status === "dropped" && r.change?.agreed));
  const proven = current.filter((r) => r.status === "proven" || r.status === "changed-proven").length;
  const changed = rows.filter((r) => r.verdict === "Changed").length;
  const counts = { proven, current: current.length, original: rows.length, changed, dropped, allDropped: rows.length > 0 && current.length === 0,
    applicabilityUnknown: rows.some((r) => r.applicabilityUnknown && r.status !== "dropped"),
    provenIds: rows.filter((r) => r.status === "proven" || r.status === "changed-proven").map((r) => r.id),
    unappliedIds: rows.filter((r) => r.applicabilityUnknown && !["dropped", "unknown"].includes(r.status)).map((r) => r.id) };
  const open = items.filter((i) => i.open);
  // A drop or an outcome/scope ("what") change needs its authority recorded; a how-only choice needs only its reason.
  // A drop, or any recorded what-change (whatever the verdict says), needs its authority; a how-only choice needs only its reason.
  const unagreed = rows.filter((r) => ((r.change && r.change.kind !== "how") || r.verdict === "Dropped") && !r.change?.agreed).map((r) => r.id);
  const unknownRows = rows.filter((r) => r.status === "unknown");
  const unapplied = rows.filter((r) => r.applicabilityUnknown && r.status !== "unknown" && r.status !== "dropped").map((r) => r.id);
  const openWork = open.map((i) => ({ id: i.id, title: i.title, state: i.state, stateWords: i.stateWords ?? null, assignee: i.assignee, gates: i.gates ?? [] }));
  const reviews = openWork.filter((i) => i.gates.some((g) => REVIEW_GATES.includes(g)));
  // The anomaly rule: when the records leave any doubt, the count is Not known too, never a number beside it.
  counts.notKnown = unknownRows.length > 0 || !!spec.problems?.length || !!spec.anomalies?.length || !!ctx.proofUnreadable || !!ctx.identityWhy;
  let stage;
  if (!rows.length) stage = { key: "unknown", why: spec.requirementsRaw ? "The requirements aren't numbered yet (R1, R2, …)." : "The plan has no numbered requirements." };
  else if (spec.problems?.length) stage = { key: "unknown", why: spec.problems.join(" ") };
  else if (spec.anomalies?.length) stage = { key: "unknown", why: spec.anomalies.map((a) => a.why).join(" ") };
  else if (ctx.proofUnreadable) stage = { key: "unknown", why: `The proof can't be read (${ctx.proofUnreadable}).` };
  else if (ctx.itemsKnown === false) stage = { key: "unknown", why: ctx.itemsWhy || "The work couldn't be read." };
  else if (ctx.orderConflict) stage = { key: "unknown", why: ctx.orderConflict };
  else if (unknownRows.length) stage = { key: "unknown", why: unknownRows.map((r) => r.why).join(" ") };
  else if (ctx.identityWhy) stage = { key: "unknown", why: ctx.identityWhy };   // any identity doubt, never Done
  // reason: a code for what Studio's pages tell apart (Work's Proven column reads "Changed" from it), so rewording the why changes nothing.
  else if (unapplied.length) stage = { key: "unknown", reason: "changed", why: `Can't count yet: ${unapplied.join(", ")} changed, and ${unapplied.length === 1 ? "its proof isn't" : "their proof isn't"} tied to the new wording.` };
  // A labelling gap in the work join doesn't override a known proof count: when every requirement's proof is known and applicable, the
  // headline is the count, even if a bound work row lacks its project tag; the gap is stated separately and smaller. Done stays
  // unestablished, but the STAGE doesn't read Not known for this alone. So a slice whose recorded proof would make it Done, with unlabelled rows tagged to it, rests at its last step
  // before Done (Prove, nothing owed); the page says why it can't be marked done (ctx.labelGap: how many rows).
  else if (counts.current > 0 && proven === counts.current && !unagreed.length && !open.length) stage = ctx.labelGap ? { key: "prove", owed: [], labelGap: ctx.labelGap, note: null } : { key: "done" };
  else if (reviews.length) stage = { key: "review", reviews, alsoBuilding: openWork.length - reviews.length };
  else if (open.length) stage = { key: "build", states: tally(openWork) };
  else if (items.length) stage = { key: "prove", owed: [...new Set([...current.filter((r) => r.status !== "proven" && r.status !== "changed-proven").map((r) => r.id), ...unagreed])],
    note: counts.allDropped ? "All requirements dropped" : null };
  // Plan agreed only on a record Studio could read; an uncheckable citation is still shown, as not verified.
  else stage = { key: "plan", agreed: ctx.planBasis?.verified === true };
  // A recorded 'status: deferred' replaces the pre-work Planning fallback. If work has started anyway, both facts show (a
  // conflict), never hiding the work. It changes no verdict or count and never establishes Done.
  // Waiting-to-start (or blocked) items alone don't prove work has started, so the slice stays Deferred and its
  // items are still listed. Any other open state (or an unknown one) counts as started: both facts show.
  const started = openWork.some((o) => !["pending", "blocked"].includes(o.state));
  if (spec.deferred && ((!spec.requirements.length && stage.key === "unknown" && !ctx.identityWhy && ctx.itemsKnown !== false && !started && !spec.problems?.length && !ctx.proofUnreadable && !ctx.orderConflict && !spec.anomalies?.length) || stage.key === "plan" || (["build", "review"].includes(stage.key) && !started))) stage = { key: "deferred" };
  else if (spec.deferred && ["build", "review", "prove"].includes(stage.key)) stage.deferredConflict = true;
  return { rows, extra, counts, proven, total: counts.current, stage, unagreed, openWork,
    needsYou: open.filter((i) => i.assignee?.kind === "you" && !i.fyi).map((i) => ({ id: i.id, title: i.title, reference: i.reference ?? null })),
    // A library thread's Done / Open / Next lines with their sources (parseSpec's citedOf), as written; they never change the stage.
    ...(spec.cited ? { cited: spec.cited } : {}) };
}
const tally = (xs) => { const m = {}; for (const x of xs) m[x.state] = (m[x.state] ?? 0) + 1; return m; };

/** The map's columns: each slice's depth = 1 + its deepest recorded dependency inside the mission; no recorded order → column 0. */
export function layout(nodes) {
  const byKey = new Map(nodes.map((n) => [n.key, n]));
  const depth = new Map(); const visiting = new Set();
  const d = (k) => {
    if (depth.has(k)) return depth.get(k);
    if (visiting.has(k)) return 0;   // a cycle in the records: shown, never looped
    visiting.add(k);
    const n = byKey.get(k);
    const v = (n.deps ?? []).filter((x) => byKey.has(x)).reduce((a, x) => Math.max(a, d(x) + 1), 0);
    visiting.delete(k); depth.set(k, v); return v;
  };
  for (const n of nodes) d(n.key);
  return Object.fromEntries(depth);
}

/** The release's own promised-versus-delivered ledger pointer, mission.yaml composition.mission_markdown.delivered (a relative
 *  path), or null. Read exactly at that nesting; a repeated key reads as not recorded. */
export function deliveredRef(yamlText) {
  const want = ["composition", "mission_markdown", "delivered"], stack = []; let found = null, dup = false;
  for (const line of String(yamlText ?? "").split(/\r?\n/)) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const m = /^(\s*)([A-Za-z_][\w-]*):\s*(.*?)\s*(?:#.*)?$/.exec(line); if (!m) continue;
    const ind = m[1].length; while (stack.length && stack.at(-1).ind >= ind) stack.pop();
    const pathNow = [...stack.map((x) => x.key), m[2]];
    if (pathNow.length === 3 && pathNow.every((k, i) => k === want[i]) && m[3]) { if (found !== null) dup = true; found = unquote(m[3]); }
    if (!m[3]) stack.push({ ind, key: m[2] });
  }
  return dup || !found ? null : found;
}
const RESULT_WORDS = Object.freeze({ "met": "Met", "mixed": "Mixed", "not met": "Not met", "not run": "Not run" });
/** DELIVERED.md -> { release, cut, rows: [{ id, promise, result (one of the four words) | null, resultRaw, how, evidence[] ,
 *  notKnown? }], knownIssues[], legacyTable?, unread? }. Met is the author's recorded claim; nothing is inferred from publication. */
export function parseDelivered(md) {
  const { h1, sections: secs } = sections(String(md ?? ""));
  const head = String(md ?? "").split(/\r?\n/);
  const top = (k) => { for (const l of head) { if (/^##\s/.test(l)) break; const m = new RegExp(`^\\s*${k}\\s*:\\s*(.+)$`, "i").exec(l); if (m) return plain(m[1]) || null; } return null; };
  const field = (lines, k) => { for (const l of lines) { const m = new RegExp(`^\\s*(?:[-*+]\\s+)?\\**\\s*${k}\\s*:\\s*\\**\\s*(.*)$`, "i").exec(l); if (m) return plain(m[1]) || null; } return null; };
  const evidenceOf = (lines) => { const i = lines.findIndex((l) => /^\s*evidence\s*:/i.test(l)); if (i < 0) return [];
    const inline = /^\s*evidence\s*:\s*(.+)$/i.exec(lines[i])?.[1]; const out = inline ? [inline.trim()] : [];
    for (const l of lines.slice(i + 1)) { const b = /^\s*[-*+]\s+(.+)$/.exec(l); if (!b) break; out.push(b[1].trim()); } return out; };
  const ps = secs.filter((x) => /^P\d+$/.test(x.heading.trim()));
  const ids = ps.map((x) => x.heading.trim()), twice = new Set(ids.filter((x, i) => ids.indexOf(x) !== i));
  const rows = ps.map((x) => { const raw = field(x.lines, "Result"); const id = x.heading.trim();
    return { id, promise: field(x.lines, "Promise"), resultRaw: raw, result: raw ? RESULT_WORDS[raw.toLowerCase()] ?? null : null, how: field(x.lines, "How"),
      evidence: evidenceOf(x.lines), ...(twice.has(id) ? { notKnown: true } : {}) }; });
  const ki = secs.find((x) => /^known issues\b/i.test(x.heading));
  const knownIssues = ki ? bullets(ki.lines).map(plain).filter(Boolean) : [];
  const out = { title: h1 ? plain(h1) : null, release: top("Release"), cut: top("Cut"), rows, knownIssues };
  if (rows.length) return out;
  // Read-only legacy fallback: ONE Markdown table with explicit Promise and Result headers (optional Note/Evidence/How). Anything else is
  // 'Recorded as a document; rows not read'. No P ids are invented.
  const tables = []; let cur = null;
  for (const l of head) { if (/^\s*\|.*\|\s*$/.test(l)) { (cur ??= []).push(l); } else if (cur) { tables.push(cur); cur = null; } }
  if (cur) tables.push(cur);
  const cells = (l) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => plain(c));
  const usable = tables.filter((t) => t.length >= 2 && /^[\s|:-]+$/.test(t[1]) && (() => { const h = cells(t[0]).map((c) => c.toLowerCase()); return h.includes("promise") && h.includes("result"); })());
  if (usable.length !== 1) return { ...out, unread: true };
  const t = usable[0], h = cells(t[0]).map((c) => c.toLowerCase()), col = (k) => h.indexOf(k);
  out.legacyTable = true;
  out.rows = t.slice(2).map((l) => { const c = cells(l), raw = c[col("result")] || null;
    return { id: null, promise: c[col("promise")] || null, resultRaw: raw, result: raw ? RESULT_WORDS[raw.toLowerCase()] ?? null : null,
      how: (col("how") >= 0 ? c[col("how")] : col("note") >= 0 ? c[col("note")] : "") || null, evidence: col("evidence") >= 0 && c[col("evidence")] ? [c[col("evidence")]] : [] }; });
  return out;
}

/** A bound lifecycle's steps folded into the shipped display catalog for ITS profile only (an unrelated profile
 *  is never classified by similar names). catalog: RELEASE-PHASES {profile, phases[{id, name, source, steps[]}]}. build: the slice-work
 *  join { known, open, total }. Returns { phases[{id, name, state, members[{id, state}]}], unmapped[], notInInstance[], duplicate, now[] }
 *  or { raw: true } when there's no catalog for this profile (raw steps, no phase bar). Phase states: done (every member closed: the steps
 *  finished, not a claim that every check passed) | now (an active or waiting member, its actual words kept) | failed | not-started |
 *  pending; Build and merge from the slice-work join: unreadable | none-linked | now | moved-on | done. */
export function releasePhases(lc, catalog, build) {
  const counts = new Map(); for (const x of lc?.steps ?? []) counts.set(x.id, (counts.get(x.id) ?? 0) + 1);
  const byId = new Map((lc?.steps ?? []).filter((x) => counts.get(x.id) === 1).map((x) => [x.id, x]));
  const frontier = (lc?.frontier ?? []).filter((f) => ["active", "waiting"].includes(byId.get(f.step)?.state))
    .map((f) => ({ ...f, state: byId.get(f.step).state }));
  if (!lc?.steps || lc.graphKnown === false || !catalog || catalog.profile !== lc.profile) return { raw: true, now: frontier };
  const seen = new Map(); let duplicate = false;
  for (const ph of catalog.phases) for (const st of ph.steps) { if (seen.has(st)) duplicate = true; seen.set(st, ph.id); }
  if (duplicate || [...counts.values()].some((n) => n > 1)) return { raw: true, duplicate: true, now: frontier };
  const notInInstance = [...seen.keys()].filter((k) => !byId.has(k));
  const unmapped = lc.steps.filter((x) => !seen.has(x.id));
  const later = (i) => catalog.phases.slice(i + 1).some((ph) => ph.steps.some((k) => ["active", "waiting", "closed"].includes(byId.get(k)?.state)));
  const phases = catalog.phases.map((ph, i) => {
    if (ph.source === "slice-work") {
      // Item counts are never merge or completion evidence. No open build work and nothing later yet is a neutral
      // 'quiet', never Done or a ✓.
      const state = !build?.known ? "unreadable" : !build.total ? "none-linked" : build.open ? "now" : later(i) ? "moved-on" : "quiet";
      return { id: ph.id, name: ph.name, state, members: [], open: build?.open ?? 0, ...(build?.open && later(i) ? { movedOnWithOpen: true } : {}) };
    }
    const members = ph.steps.filter((k) => byId.has(k)).map((k) => { const x = byId.get(k); return { id: k, state: x.state,
      receiptMissing: x.state === "closed" && x.required !== false && x.receipt === "missing",
      receiptUnknown: x.state === "closed" && x.required !== false && !["missing", "recorded"].includes(x.receipt) }; });
    const st = members.map((x) => x.state);
    const state = !members.length || st.some((x) => !["closed", "active", "waiting", "pending", "failed"].includes(x)) || members.some((x) => x.receiptUnknown) ? "unreadable"
      : st.every((x) => x === "closed") ? (members.some((x) => x.receiptMissing) ? "receipt-missing" : "done")
      : st.some((x) => x === "active" || x === "waiting") ? "now" : st.some((x) => x === "failed") ? "failed"
      : st.every((x) => x === "pending") ? "not-started" : "pending";
    return { id: ph.id, name: ph.name, state, members, receiptMissing: members.some((x) => x.receiptMissing) };
  });
  return { phases, unmapped, notInInstance, now: frontier.map((f) => ({ ...f, phase: seen.get(f.step) ?? null })) };
}
