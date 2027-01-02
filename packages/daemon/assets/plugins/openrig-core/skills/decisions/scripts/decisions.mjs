#!/usr/bin/env node
// decisions: the decisions that apply to your work, as one-line pointers, and how to cite one. Reads only `rig` (no other dependency).
//   node decisions.mjs                    decisions for each of your in-progress rows: this work's own, then the area's Standing ones
//   node decisions.mjs show <id>          one decision in full: what was decided, why, who, when, from where, its status
//   node decisions.mjs cite <id> <row>    record that <row> acts on it (rig stream act <id> --work <row>)
//   add --json for machine output: { work: [per row], asked: [answers to your own asks no row shows], incomplete: [what couldn't be read] }
// Every read that stops short says so (incomplete): a short list is never shown as the whole one.
// A decision is a stream item tagged `decision` whose body is JSON with schema openrig.decision/v1 (Studio writes it when a person decides
// in Needs you). Status is derived as Studio derives it: changed when a newer decision replaces it, retired when archived with no
// successor, else active. Only active decisions are listed for your work.
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SCHEMA = "openrig.decision/v1";
const RIG = process.env.RIG_BIN || "rig";
const rig = (args) => JSON.parse(execFileSync(RIG, args, { encoding: "utf8", maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "pipe"] }));

const PAGES = 50, PAGE = 200, ROWS = 500, HOPS = 8, CITE_READS = 40;

/** Every decision record in the stream, archived ones included, each with its status. Past PAGES pages the read stops, and
 *  `incomplete` (when given) says so, as Studio's reader marks such a read partial. */
export function readAll(run = rig, incomplete = null) {
  const items = []; let after = null, full = false;
  for (let page = 0; page < PAGES; page++) {
    const got = run(["stream", "list", "--tag", "decision", "--include-archived", "--limit", "200", "--json", ...(after ? ["--after", after] : [])]);
    const list = Array.isArray(got) ? got : got?.items ?? [];
    for (const it of list) {
      let j = null; try { j = JSON.parse(it.body); } catch { /* not a record */ }
      if (j?.schema === SCHEMA && j.id === it.streamItemId && j.title && j.decision) items.push({ ...j, archivedAt: it.archivedAt ?? null });
    }
    if (list.length < PAGE) { full = true; break; }
    after = list.at(-1)?.streamSortKey; if (!after) { full = true; break; }
  }
  if (!full) incomplete?.push(`Only the first ${PAGES * PAGE} decision records were read; newer ones aren't listed here (Studio's Work › Decisions has them all).`);
  // The first replacement written stands, as Studio's writer decides it: two Changes at once each write one, and the later rival is
  // archived again. So a later record replacing the same decision is never its successor.
  const replacedBy = new Map();
  for (const d of items) if (d.replaces && !replacedBy.has(d.replaces)) replacedBy.set(d.replaces, d.id);
  return items.map((d) => ({ ...d, status: replacedBy.has(d.id) ? "changed" : d.archivedAt ? "retired" : "active", ...(replacedBy.has(d.id) ? { replacedBy: replacedBy.get(d.id) } : {}) }));
}

/** A decision covers its work node and everything under it; a rig-only one covers that rig's work. A mission with no project (a
 *  kernel's) covers that mission in any rig, never a project's mission of the same id: unknown never reads wider. A network's decision
 *  covers only the work that network sent (rows tagged network:<id>). Studio's covers keeps the same rule. */
export function covers(scope = {}, work = {}) {
  if (scope.network) {
    if (scope.network !== work.network) return false;
    const { network, ...rest } = scope;
    // A rig named beside it holds too, even with a work node (which, without a network, decides alone).
    if (rest.rig && rest.rig !== work.rig) return false;
    return ["project", "mission", "slice", "rig"].some((k) => rest[k]) ? covers(rest, work) : true;
  }
  const node = ["project", "mission", "slice"];
  if (node.some((k) => scope[k])) return node.every((k) => !scope[k] || scope[k] === work[k]) && !(!scope.project && work.project);
  return !!scope.rig && scope.rig === work.rig;
}

const tag = (tags, p) => (tags ?? []).find((t) => typeof t === "string" && t.startsWith(p + ":"))?.slice(p.length + 1);

/** Your in-progress rows, each as a piece of work: its scope and the rows it was handed on from (its own decisions are this work's).
 *  The rows come from the whole in-progress list, not whoami's short recent list, so none is missed however many you hold. A list
 *  that couldn't be read, one at its limit, and a handoff chain cut short each say so in `incomplete` (when given). */
export function myWork(run = rig, me = run(["queue", "whoami", "--json"]), incomplete = null) {
  const session = String(me?.session ?? "");
  let rows = [];
  try {
    const got = session ? run(["queue", "list", "--destination", session, "--state", "in-progress", "--limit", String(ROWS), "--full", "--json"]) : [];
    rows = Array.isArray(got) ? got : got?.items ?? [];
    if (rows.length >= ROWS) incomplete?.push(`You hold ${ROWS} or more rows in progress; only the first ${ROWS} are listed here.`);
  } catch {
    // An older CLI without these filters, or a failed read: the recent list whoami gives, which can miss rows.
    rows = (me?.asDestination?.recent ?? []).filter((r) => r?.state === "in-progress");
    incomplete?.push("Your in-progress rows couldn't be listed; only the recent ones `rig queue whoami` reports are here, and others may be missing.");
  }
  const rigName = session.split("@")[1];
  return rows.map((r) => {
    const chain = [r.qitemId]; let from = r.handedOffFrom;
    for (let hop = 0; from; hop++) {
      if (hop >= HOPS) { incomplete?.push(`${r.qitemId}: its handoff history goes back more than ${HOPS} rows; only the newest ${HOPS} were read.`); break; }
      chain.push(from);
      try { from = run(["queue", "show", from, "--json"])?.handedOffFrom ?? null; }
      catch { incomplete?.push(`${r.qitemId}: the row it was handed on from (${from}) couldn't be read, so rows before it aren't checked.`); from = null; }
    }
    return { row: r.qitemId, summary: r.summary ?? "", chain, asker: session || null, scope: { project: tag(r.tags, "project"), mission: tag(r.tags, "mission"), slice: tag(r.tags, "slice"), rig: rigName,
      ...(tag(r.tags, "network") ? { network: tag(r.tags, "network") } : {}) } };
  });
}

/** Where a Standing decision applies, after its title: "(all of <mission>)", "(only <slice>)" or "(all of <project>)". */
export const reachWords = (s = {}) => s.network && !s.project && !s.mission ? " (this network's work)" : s.slice ? ` (only ${s.slice})` : s.mission ? ` (all of ${s.mission})` : s.project ? ` (all of ${s.project})` : "";
/** Where a Standing decision applies, in words for `show`: a rig-only one is the whole rig's. */
export const appliesTo = (s = {}) => s.network && !s.project && !s.mission ? "the work this network sends" : s.slice ? `only ${s.slice}` : s.mission ? `all of ${s.mission}` : s.project ? `all of ${s.project}` : s.rig ? `all of the ${s.rig} rig's work` : "nowhere named";
/** `show <id>` as text: what was decided, why, where it applies (Standing), who and when, and its status. */
export function showText(d) {
  const out = [`${d.title}  [${d.status}${d.kind === "one-time" ? ", one-time" : ""}]`, `${d.decision}${d.reason ? " " + d.reason : ""}`];
  if (d.kind === "standing") out.push(`Applies to: ${appliesTo(d.scope)}. Work outside that isn't settled by it.`);
  out.push(`Decided by ${d.decidedBy?.name} at ${d.at}${d.askedBy ? `; asked by ${d.askedBy}` : ""}${d.source?.qitemId ? `; from ${d.source.qitemId}` : ""}`);
  if (d.words) out.push(`Their words: ${d.words}`);
  if (d.status === "changed") out.push(`Changed: follow ${d.replacedBy} instead, where it applies.`);
  if (d.status === "retired") out.push("Retired: agents no longer follow it.");
  return out.join("\n");
}
const line = (d) => `- ${d.id} · ${d.title}${d.kind === "standing" ? reachWords(d.scope) : ""} · decided by ${d.decidedBy?.name ?? "?"}, ${String(d.at).slice(0, 16).replace("T", " ")}Z${d.kind === "one-time" ? " · one-time" : ""}`;

/** Active decisions answering this seat's own asks that no listed row already shows as its own. */
export function askedOnly(all, out, session) {
  const listed = new Set(out.flatMap((w) => w.own.map((d) => d.id)));
  return all.filter((d) => d.status === "active" && !!session && d.askedBy === session && !listed.has(d.id));
}

/** The rows each active decision is cited on (`rig stream act <id> --work <row>`), as `rig stream show` reports them: id → Set of rows.
 *  Every citation comes from the stream's whole history (`outcome.citations`): its `readers` keep each seat's newest action only, so a
 *  seat that cited one decision on two rows shows one there. A `rig` that reports no citations is read through its readers, and
 *  `incomplete` says an earlier row may be missing. Read for the active one-time decisions only (a Standing one reaches the work through
 *  its area anyway), at most CITE_READS of them, newest first; past that, or on a failed read, `incomplete` says so. */
export function citesOf(all, run = rig, incomplete = null) {
  const out = new Map();
  let oldCli = false;
  const want = all.filter((d) => d.status === "active" && d.kind === "one-time").sort((a, b) => String(b.at).localeCompare(String(a.at)));
  if (want.length > CITE_READS) incomplete?.push(`Where decisions are cited was read for the newest ${CITE_READS} one-time decisions only.`);
  for (const d of want.slice(0, CITE_READS)) {
    try {
      const outcome = run(["stream", "show", d.id, "--json"])?.outcome;
      if (Array.isArray(outcome?.citations)) { out.set(d.id, new Set(outcome.citations.filter((x) => x?.work).map((x) => String(x.work)))); continue; }
      const readers = outcome?.readers;
      if (!Array.isArray(readers)) { incomplete?.push(`Where ${d.id} is cited couldn't be read.`); continue; }
      out.set(d.id, new Set(readers.filter((x) => x?.action === "act" && x.work).map((x) => String(x.work))));
      if (!oldCli) { oldCli = true; incomplete?.push("This rig reports only each seat's newest citation, so a row a seat cited a decision on earlier may be missing (a newer rig reports them all)."); }
    } catch { incomplete?.push(`Where ${d.id} is cited couldn't be read.`); }
  }
  return out;
}

// This work's own decisions: those made on the row or on a row it was handed on from, and those cited on any of them. The link is the
// record's own (its source row, or a citation), so it travels with the work through handoffs and never reaches unrelated work by area.
// An answer to an ask of yours is listed apart (askedOnly) until you cite it on the row it was for.
// A Standing decision applies to its area, so it's this work's own only where its area covers the work: one changed to apply elsewhere
// isn't listed for a row outside it. A row whose area is unknown (no project, mission or slice tag) keeps it, so unknown never hides it.
const linked = (d, w, cites) => w.chain.includes(d.source?.qitemId) || w.chain.some((row) => cites?.get(d.id)?.has(row));
const known = (s = {}) => !!(s.project || s.mission || s.slice);
// A network's decision is only ever the network's work's (a citation on another row doesn't carry it there).
const ownNetwork = (d, w) => !d.scope?.network || d.scope.network === w.scope?.network;
const mine = (d, w, cites) => ownNetwork(d, w) && linked(d, w, cites) && (d.kind !== "standing" || !known(w.scope) || covers(d.scope, w.scope));

/** For each piece of work: its own active decisions, then the area's active Standing ones that aren't already its own. */
export function forWork(all, work, cites = new Map()) {
  const active = all.filter((d) => d.status === "active");
  return work.map((w) => ({
    ...w,
    own: active.filter((d) => mine(d, w, cites)),
    area: active.filter((d) => d.kind === "standing" && covers(d.scope, w.scope) && !mine(d, w, cites)),
  }));
}

function main(argv) {
  const json = argv.includes("--json"), args = argv.filter((a) => a !== "--json");
  if (args[0] === "show") {
    const incomplete = [], d = readAll(rig, incomplete).find((x) => x.id === args[1]);
    if (!d && incomplete.length) { console.error(`No decision ${args[1]} among those read. ${incomplete.join(" ")}`); process.exit(1); }
    if (!d) { console.error(`No decision ${args[1]}.`); process.exit(1); }
    // A read that stopped short may have missed the record that changed this one, so its status may be out of date: said, never hidden.
    if (json) { console.log(JSON.stringify({ ...d, incomplete }, null, 2)); return; }
    if (incomplete.length) console.log(`Incomplete: its status may be out of date.\n${incomplete.map((x) => `- ${x}`).join("\n")}\n`);
    console.log(showText(d));
    return;
  }
  if (args[0] === "cite") {
    if (!args[1] || !args[2]) { console.error("cite <decision id> <your queue row>"); process.exit(2); }
    // Cite only a decision that's still in force: one changed or retired meanwhile would be cited after its notice went out, and the
    // row would never hear of it.
    // When its status can't be confirmed (the read failed or stopped short, or it isn't among those read), it's cited as asked and the
    // output says so: an unknown never stops the work.
    let d = null, unsure = "";
    try { const inc = []; d = readAll(rig, inc).find((x) => x.id === args[1]) ?? null; unsure = !d ? "it isn't among the decisions read" : inc.length ? "the decisions read stopped short" : ""; }
    catch (e) { unsure = `the decisions couldn't be read: ${String(e?.stderr || e?.message || e).trim().split("\n")[0]}`; }
    if (d?.status === "changed") { console.error(`${args[1]} was changed: read ${d.replacedBy} (node decisions.mjs show ${d.replacedBy}) and cite that if it applies. Nothing was cited.`); process.exit(1); }
    if (d?.status === "retired") { console.error(`${args[1]} was retired: agents no longer follow it. Nothing was cited.`); process.exit(1); }
    // Many rows cite one decision, so the stream's "other work is already linked" advice doesn't apply: only the outcome is printed.
    try { execFileSync(RIG, ["stream", "act", args[1], "--work", args[2]], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); }
    catch (e) { console.error(`Couldn't cite ${args[1]} on ${args[2]}: ${String(e?.stderr || e?.message || e).trim()}`); process.exit(1); }
    console.log(unsure ? `Cited ${args[1]} on ${args[2]}; its current status couldn't be confirmed (${unsure}), so check \`node decisions.mjs show ${args[1]}\` later.`
      : `Cited ${args[1]} on ${args[2]}.`);
    return;
  }
  let me;
  try { me = rig(["queue", "whoami", "--json"]); }
  catch (e) { console.error(`Your seat couldn't be read (rig queue whoami): ${String(e?.stderr || e?.message || e).trim().split("\n")[0]}. Run this from an agent seat.`); process.exit(1); }
  const incomplete = [];
  const all = readAll(rig, incomplete), work = myWork(rig, me, incomplete);
  const out = forWork(all, work, work.length ? citesOf(all, rig, incomplete) : new Map());
  // Answers to this seat's own asks show even when it has no row in progress.
  const asked = askedOnly(all, out, me?.session ?? null);
  if (json) { console.log(JSON.stringify({ work: out, asked, incomplete }, null, 2)); return; }
  if (incomplete.length) console.log(`Incomplete: this list may be missing decisions.\n${incomplete.map((x) => `- ${x}`).join("\n")}\n`);
  if (!out.length && !asked.length) { console.log(`No work in progress${incomplete.length ? " was found" : ""}, so no decisions to show. \`node decisions.mjs show <id>\` reads one.`); return; }
  for (const w of out) {
    console.log(`${w.row}${w.summary ? ` (${w.summary.slice(0, 80)})` : ""}`);
    console.log(w.own.length ? `Decided for this work:\n${w.own.map(line).join("\n")}` : "Decided for this work: none yet.");
    console.log(w.area.length ? `Standing for this area:\n${w.area.map(line).join("\n")}` : "Standing for this area: none.");
  }
  if (asked.length) console.log(`Answers to your own asks (cite one on the row it was for, so it stays with that work through handoffs):\n${asked.map(line).join("\n")}`);
  console.log('\nActing on one? Say so in your words ("…, per <title>.") and record it: node decisions.mjs cite <id> <your row>.');
}

// Run as a program when this file is the one node was asked to run: compared as real paths, so a space (a %20 in the URL) or a symlinked
// folder still runs it (a URL compare printed nothing there, which reads as "no decisions").
const isMain = (() => { try { return !!process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1]); } catch { return false; } })();
if (isMain) main(process.argv.slice(2));
