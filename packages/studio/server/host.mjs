#!/usr/bin/env node
// OpenRig Studio UI: the host process next to the daemon. It serves web/ (the one app) and answers /api/studio/*:
// who is here, the agents and their real capabilities, a conversation (read and send), an agent's queue items, and Files. Identity and
// capabilities are decided HERE, never by the page. Backends are the existing public providers, loaded from a pinned
// openrig-studio-apps checkout (appsRoot), not copied: studio-collab's box-chat for conversations, studio-host (its own process) for Files.
//
// Usage: node server/host.mjs --config <studio-ui.json>
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { spawn, execFile } from "node:child_process";
import { linkedViewer } from "./bind-people.mjs";
import { SELF_WORDS, nameOf, idOfName, ownFullName } from "./add-self.mjs";
import { REMOVE_WORDS, removeRefusal, refusalError, recordRemoval, removedIds, configGone, configuredCustomer } from "./remove-person.mjs";
import { Readable, pipeline } from "node:stream";
import net from "node:net";
import { homedir, userInfo } from "node:os";
import { openrigHome as resolveOpenRigHome, userHome } from "./openrig-home.mjs";
import { randomUUID, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { stripVTControlCharacters as stripVT } from "node:util";
import { pathToFileURL, fileURLToPath } from "node:url";
import { resolveFileReference, referenceKind } from "./file-reference.mjs";
import { HOST_ID as MACHINE_ID, machineRootOf } from "./places/machinefiles.mjs";   // a paired machine's id and shared-folder id: one rule
import { splitRosterName, listedName } from "../web/places/agents/names.mjs";
import { shownAddress } from "../web/places/agents/address.mjs";
import { isNotSignedInBanner } from "../web/places/agents/signin-banner.mjs";
import { displaySummary } from "./places/lib/items.mjs";
import { inlinePage, INLINE_FILE_MAX, INLINE_PAGE_MAX } from "./places/lib/inline-page.mjs";
import { workBookkeeping, conversationNotice } from "./places/lib/housekeeping.mjs";
import { studioReach, serveReach, REACH_PATH } from "./studio-reach.mjs";
import { pressDuties, coreRoster } from "./press-duties.mjs";
import { needsNotesReminder } from "./needs-notes-reminder.mjs";
import { startNotify, promptsOf, loadMirrored } from "./places/needs-notify.mjs";
import { promptCommandOf, promptProgramOf } from "./places/lib/prompt-command.mjs";
/** Core's person at the terminal, unattributed (human@host), and the view Studio reads Needs you under when no one is registered. */
const UNATTRIBUTED_PERSON = "human@host", UNATTRIBUTED_VIEW = "human";
/** The id Core gives a message an agent's typing guard holds (draft-aware delivery: guard-send-<uuid>). */
const HELD_ID = /^guard-send-[A-Za-z0-9-]{8,80}$/;
import createCoreNetwork, { ADDRESS as NETWORK_ADDRESS, PERSON_SEAT } from "../modules/network/core.mjs";
import { readNetworkMessages } from "./places/lib/network-messages.mjs";   // a network agent's direct messages, for its Conversation
import { readNetworkRequests } from "./places/lib/network-requests.mjs";   // its requests with other agents and people, beside them
import { actorOf as askActorOf, actedByOf, actedByTag, ASK_TAG } from "./places/machineask.mjs";   // attribution shared with held-message queue conversion
import { MARK_FILES, MARK_HEAD, markBytes, markManifest } from "../web/kit/mark.mjs";
import { GROUPS } from "../web/kit/topology.mjs";   // the five groups a network agent can sit in
import { seatSleepOf } from "../web/kit/agent-state.mjs";   // an agent asleep: Core's idle stop and its wake, from Core's own fields only
import { seatKnowledge, seatFile, filesRefOf } from "./places/lib/seatknow.mjs";
import { seatCwdOf, storeFor } from "./places/lib/context.mjs";
import { publishStreams } from "./places/lib/press-streams.mjs";   // at start: the workstreams' copy in this Studio's own Press, for a Studio showing it from another machine
import { mergeBoard } from "../web/places/apps/annotations-host.mjs";
import machinesPlace, { startupOf, agentOf, contextPendingOf, usageLimitOf, nodeState, seatState, standbyOf } from "./places/machines.mjs";
import { ANSWER_HERE } from "./places/machinetalk.mjs";   // the line this Studio adds to a Talk send to another machine (deliveredBlocks)
import { conditionsOf, createConditionHistory, machineRead } from "./places/recovery.mjs";
import { signinEvidence, signinLostWithAccount, NOTES_WORDS } from "../web/places/agents/recovery.mjs";
import { pressDir } from "./places/lib/press.mjs";
import { ownerZoneInfo, ownerZoneRoute } from "./places/lib/owner-zone.mjs";   // the owner's zone: info's teamZone, and a browser's report of it
import { protectedSeats, readProtected, watchFrame } from "./places/lib/protected-seats.mjs";
import { wsInputFilter } from "./places/lib/ws-input-filter.mjs";
import { closeWithFrame, sessionEnd, EXPIRED } from "./places/lib/ws-close.mjs";
import { studioServer } from "./http-server.mjs";
import { kernelMember, kernelNameOf } from "../web/places/agents/kernel-team.mjs";
import { createLiveHub, createLiveReads, serveLive } from "./live.mjs";
import { previewService } from "./preview-service.mjs";
import { slotsOf } from "./preview-gateway.mjs";
import { AGENT_SEAT, prepareLocalSocket } from "./local-socket.mjs";
export { prepareLocalSocket };

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** Saving or typing a picture has one bounded wait at the host. */
const TERMINAL_IMAGE_TIMEOUT_MS = 30_000;
/** A picture sent with a message: what a refusal says. */
export const PICTURE_WORDS = Object.freeze({
  tooBig: "That picture is too big. The limit is 10 MB.", kinds: "Only PNG, JPEG, GIF and WebP pictures can be sent.", notOne: "That isn't a picture this can send.",
  didntReach: (/** @type {string} */ n) => `The picture didn't reach ${n}. Try again.`,
  older: (/** @type {string} */ n) => `${n}'s machine can't take a picture with a message yet. Updating OpenRig there lets it.`,
});
// What this host is, for agents on the box (a read-only, decisive signal: GET /api/studio/info from the box's own shell).
/** An inline Content-Disposition naming the file (RFC 6266): an ASCII fallback plus filename* in UTF-8, so any name is carried exactly. */
// The agent's tmux pane size. Core's terminal socket never says it (no geometry frame), so the host, which runs
// on the box as the tenant, asks tmux itself on Core's socket directory. null when it can't (no tmux here, another socket dir, a timeout, an
// odd answer): the page then says so and uses Core's canonical 90 columns. Read-only: tmux display-message changes nothing.
// The target is `=<session>:`: a bare `=<name>` is read as a target PANE, so tmux looks for a WINDOW by that exact name
// and prints an empty answer with exit 0 (tmux 3.6a, any session name); the colon makes it the session's active pane.
/** Core's fresh-launch preview, as Studio acts on it (Core's convention, #5247): a known blocker is launchable false and refuses; a check
 *  that couldn't finish (a startup source that reads unknown: /dev/null, a pipe, an unreadable file) is launchable null with warnings and
 *  goes ahead, as the CLI does, with those warnings passed to the person (fail open). Anything else (an unreadable preview) refuses.
 *  -> { go: boolean, warnings: string[] } */
export function previewAllows(plan) {
  const lp = plan?.body?.launchable;
  if (lp === true) return { go: true, warnings: [] };
  if (lp === null && plan?.status >= 200 && plan.status < 300) {
    const warnings = (Array.isArray(plan.body.warnings) ? plan.body.warnings : []).filter((w) => typeof w === "string" && w.trim())
      .slice(0, 3).map((w) => w.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 300));
    return { go: true, warnings };
  }
  return { go: false, warnings: [] };
}

export function paneGeometry(seat, { tmpdir = process.env.TMUX_TMPDIR, run = execFile, timeoutMs = 1500 } = {}) {
  return new Promise((ok) => {
    if (typeof seat !== "string" || !/^[^\s:]{1,240}$/.test(seat)) { ok(null); return; }
    // Never $TMUX: inside a tmux pane it names THAT client's server and tmux ignores TMUX_TMPDIR (a host started from an
    // agent's pane read an empty line). Core finds its server by TMUX_TMPDIR or the default socket, and so must this.
    const env = { ...process.env, ...(tmpdir ? { TMUX_TMPDIR: tmpdir } : {}) }; delete env.TMUX;
    try {
      run("tmux", ["display-message", "-p", "-t", `=${seat}:`, "#{pane_width} #{pane_height}"], { timeout: timeoutMs, env }, (err, out) => {
        const m = !err && /^(\d{1,4}) (\d{1,4})\s*$/.exec(String(out ?? ""));
        const cols = m ? Number(m[1]) : 0, rows = m ? Number(m[2]) : 0;
        ok(cols >= 10 && cols <= 1000 && rows >= 3 && rows <= 500 ? { cols, rows } : null);
      });
    } catch { ok(null); }
  });
}
/** The shells Core's own classifier counts as a bare shell in front (packages/daemon/src/domain/shell-classifier.ts
 *  SHELL_FOREGROUND_BASENAMES), a login shell's "-" taken off. */
/** The shells Core's talk gate counts as a shell in front (daemon terminal/talk-gate.ts SHELL), so a return to one reads as the shell it is
 *  (CodeRabbit on #5770: an agent quit into ash or mksh read as still running). A test holds the two lists equal. */
export const SHELL_COMMANDS = Object.freeze(["sh", "bash", "zsh", "fish", "dash", "ksh", "mksh", "tcsh", "csh", "ash", "nu", "pwsh", "powershell", "cmd", "login"]);
export const isShellCommand = (/** @type {unknown} */ command) => SHELL_COMMANDS.includes(String(command ?? "").trim().replace(/^-/, ""));
/** What runs in front in the agent's tmux pane now (tmux's pane_current_command), read the same way as paneGeometry: on Core's socket
 *  directory, never $TMUX, read-only. null when it can't be read.
 *  Only a window with ONE pane is read: Core types into the seat's registered pane, which must be among its session's panes, so a lone
 *  pane is that pane. With more than one, the active pane may not be the registered one, so this reads none and the caller asks Core
 *  (whose check reads the registered pane). @param {string} seat */
export function paneCommand(seat, { tmpdir = process.env.TMUX_TMPDIR, run = execFile, timeoutMs = 1500 } = {}) {
  return new Promise((ok) => {
    if (typeof seat !== "string" || !/^[^\s:]{1,240}$/.test(seat)) { ok(null); return; }
    const env = { ...process.env, ...(tmpdir ? { TMUX_TMPDIR: tmpdir } : {}) }; delete env.TMUX;
    try {
      // The same pane set Core's delivery checks (listSessionPanes: the session's current window, =<session>:).
      run("tmux", ["list-panes", "-t", `=${seat}:`, "-F", "#{pane_current_command}"], { timeout: timeoutMs, env }, (err, out) => {
        const lines = err ? [] : String(out ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
        const c = lines.length === 1 ? lines[0] : "";
        ok(/^-?[\w.+-]{1,64}$/.test(c) ? c : null);
      });
    } catch { ok(null); }
  });
}
/** Whether Core saw a shell in front in an agent's pane, not the agent (node-inventory agentLiveness: not_verified, shell_foreground): its
 *  session runs and the agent doesn't. @param {any} node */
export const shellInFront = (node) => node?.agentLiveness?.state === "not_verified" && node?.agentLiveness?.reason === "shell_foreground";


/** Core's terminal plan for one rig (GET /api/terminal/preview?view=rig:<id>&provider=herdr), as a page may see it: per page, the grid's
 *  split tree (direction right|down, the ratio) with each leaf a seat's pane ({ seat, label, runtime, readOnly, remote }) or a blank
 *  filler. The panes' tmux commands never leave the host. Bounded: 20 pages, a tree depth of 40, seats and labels at 240 characters. */
export function terminalLayout(rig, grids, pages, body = {}) {
  const text = (v) => String(v ?? "").slice(0, 240);
  const out = grids.slice(0, 20).map((g, i) => {
    // Core's grid puts the page's panes in its leaves in order, then the blanks (buildTileGrid): the k-th labelled leaf is the page's k-th
    // pane. Matched by that order, not by label, so two panes with the same label still draw their own seats.
    const panes = (Array.isArray(pages[i]) ? pages[i] : []);
    let k = 0;
    const node = (n, depth) => {
      if (!n || typeof n !== "object" || depth > 40) return { type: "blank" };
      if (n.type === "split") {
        const ratio = Number(n.ratio);
        return { type: "split", direction: n.direction === "right" ? "right" : "down", ratio: Number.isFinite(ratio) && ratio > 0 && ratio < 1 ? ratio : 0.5, first: node(n.first, depth + 1), second: node(n.second, depth + 1) };
      }
      const x = typeof n.label === "string" && n.label ? panes[k++] : null;
      if (x && (typeof x.seat !== "string" || !x.seat)) return { type: "blank" };
      return x ? { type: "pane", seat: text(x.seat), label: text(x.label), runtime: text(x.runtime), readOnly: x.readOnly === true, remote: typeof x.host === "string" && !!x.host } : { type: "blank" };
    };
    return { root: node(g?.root, 0), columns: Number(g?.columns) || 1, rows: Number(g?.rows) || 1 };
  });
  // Not shown: seats Core couldn't tile (no live session), and seats it tiled but couldn't confirm (degraded: an unreachable host).
  const absent = [...(Array.isArray(body?.composed?.absent) ? body.composed.absent : []), ...(Array.isArray(body?.composed?.degraded) ? body.composed.degraded : [])];
  return { rig: text(rig), planId: text(body?.planId), pages: out, absent: absent.slice(0, 100).filter((a) => a && typeof a.seat === "string").map((a) => ({ seat: text(a.seat), why: text(a.reason) })) };
}

export function inlineDisposition(name) {
  const ascii = String(name).replace(/[^\x20-\x7e]|["\\]/g, "_");
  const utf8 = encodeURIComponent(String(name)).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  return `inline; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}
/** A machine page: an ADDED machine's own page, not a second Studio. Config `machinePage: { studio }` names the
 *  account's Studio this machine belongs to (an https address), for 'Back to your Studio'. Absent: an ordinary Studio. Anything else
 *  refuses to start (it would draw a page that links somewhere unchecked). */
export function machinePageOf(v) {
  if (v === undefined || v === null) return null;
  let u = null; try { u = new URL(String(v?.studio ?? "")); } catch { u = null; }
  if (!u || u.protocol !== "https:" || u.username || u.password || u.hash || Object.keys(v).some((k) => k !== "studio")) throw new Error("machinePage must be { studio: \"https://<the account's Studio>\" }: refusing to start");
  return { studio: u.href };
}
/** The account link from config ({url, workspace}), or null: an https page, the workspace id as ?ws= when it's a valid id. */
export function accountLink(a) {
  if (!a || typeof a.url !== "string") return null;
  let u; try { u = new URL(a.url); } catch { return null; }
  if (u.protocol !== "https:" || u.username || u.password) return null;
  if (typeof a.workspace === "string" && /^[a-z2-7]{16}$/.test(a.workspace)) u.searchParams.set("ws", a.workspace);
  return { href: u.href };
}
/** A link a door handles (config `signOut` and `invite`, from the daemon's Studio environment file): a path on this Studio's own origin
 *  ("/…", never "//…"), or an https URL with no user name or password. Anything else (another scheme, a space, a backslash, a control
 *  character, longer than 2048) is null: no link is offered. */
export function doorLinkOf(v) {
  if (typeof v !== "string" || !v || v.length > 2048 || /[\u0000-\u0020\u007f\\]/.test(v)) return null;
  if (v.startsWith("/")) return v.startsWith("//") ? null : v;
  // Written as an https URL ("https://…"): "https:host/…" parses, yet a browser reads it as a path on this Studio.
  if (!/^https:\/\//i.test(v)) return null;
  try { const u = new URL(v); return u.protocol === "https:" && !u.username && !u.password ? v : null; } catch { return null; }
}
/** The own computer's way back: with no account link in config, the openrig.ai this computer is enrolled with is Core's own record, GET /api/network/bindings installations[].site. Exactly one
 *  https site names it, and Studio's Account, Help and All networks lead there; none, or several different ones, name nobody (no guessed
 *  link). @param {any} body @returns {{ href: string } | null} */
export function siteAccountOf(body) {
  const origins = new Set();
  for (const i of Array.isArray(body?.installations) ? body.installations : []) {
    let u; try { u = new URL(String(i?.site ?? "")); } catch { continue; }
    if (u.protocol === "https:" && !u.username && !u.password) origins.add(u.origin);
  }
  return origins.size === 1 ? { href: `${[...origins][0]}/account` } : null;
}
// The UI's commit (an owner-side check couldn't tell which UI a box runs). The packaging step writes the commit into
// server/ui-commit.txt; a source copy still holds the placeholder, and then the commit is "unknown" (no git spawned here).
export const uiCommitOf = (/** @type {string} */ text) => { const t = String(text ?? "").trim(); return /^[0-9a-f]{40}$/.test(t) ? t : "unknown"; };
const UI = { ui: "@openrig/studio-ui", uiVersion: (() => { try { return JSON.parse(fs.readFileSync(path.join(HERE, "..", "package.json"), "utf8")).version; } catch { return "unknown"; } })(),
  uiCommit: (() => { try { return uiCommitOf(fs.readFileSync(path.join(HERE, "ui-commit.txt"), "utf8")); } catch { return "unknown"; } })(), uiSchema: 1,
  // The page's code by its content (webBuildOf, below): it moves whenever the page's code does, commit known or not.
  uiBuild: webBuildOf(path.resolve(HERE, "../web")),
  // This UI puts back what was typed across an update's Reload (web/shell/update.mjs resumeCarry). An open page reads it from the version
  // it would reload into, and promises the words only when that version says so (an older one doesn't).
  carry: 1 };
const WEB = path.resolve(HERE, "../web");
// The page's own code, named by its content (every file under web/, read once at start). A plain checkout's commit is "unknown" and its
// package version doesn't move between builds, so an open page never learned that a server swap under it (a host that updates often moves to each new build)
// had changed its code: it kept drawing the old pages while a refresh drew the new ones. uiBuild moves whenever the page's code does.
export function webBuildOf(/** @type {string} */ dir) {
  try {
    const h = createHash("sha256");
    // A dot-file (.DS_Store, an editor's swap file) isn't the page's code: it never moves the build.
    for (const f of fs.readdirSync(dir, { recursive: true }).map(String).filter((x) => !x.split(path.sep).some((seg) => seg.startsWith("."))).sort()) {
      const p = path.join(dir, f), st = fs.statSync(p, { throwIfNoEntry: false });
      if (st?.isFile()) h.update(f.split(path.sep).join("/")).update("\0").update(fs.readFileSync(p)).update("\0");
    }
    return h.digest("hex").slice(0, 16);
  } catch { return "unknown"; }
}
const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(n); return i > -1 && argv[i + 1] ? argv[i + 1] : d; };

/** The one line a Studio configured for a sign-in stops with. */
export const NO_SIGNIN = "This Studio has no sign-in, so it won't start with one configured. To run it as the local Studio on this computer, remove frontDoor from its config (or set it to \"desk\"), then start it again";
/** A local socket skips the door, so it's only for a Studio behind one: without a door this Studio refuses one (its TCP page is this
 *  computer's own already, and there's no sign-in to skip). */
export const LOCAL_SOCKET_REFUSED = "a local socket is configured, and this Studio has no door to use one with: remove localSocket from its config, or name a door. Refusing to start";
/** The mode: always "desk", the local Studio with no sign-in. frontDoor unset or "desk" is that; any other word refuses to start with
 *  NO_SIGNIN, rather than run without the sign-in it was configured for. */
export function frontDoorOf(v) {
  if (v !== undefined && v !== null && v !== "desk") throw new Error(`${NO_SIGNIN} (frontDoor is ${JSON.stringify(v)})`);
  return "desk";
}

/** The keys this host re-reads from its config file without a restart (capabilities "config-reload:lead" and "config-reload:roots" in
 *  package.json). Core restarts the UI only when the package lacks the capability or when anything else in the file changed.
 *  roots (each team's launch folders are Files roots, recomputed by Core as teams come and
 *  go) are applied by restarting only Files' studio-host with the new list (onRoots); the page and its sockets stay up. */
export const RELOADABLE = Object.freeze(["lead", "customer", "owner", "humanPrincipals"]);
/**
 * A check run at the start of each request: when the config file changed (mtime or size), re-read it and update ONLY the RELOADABLE
 * keys in cfg, in place (every handler reads them from cfg when it needs them, never a copy taken at start). It looks at most once per
 * `everyMs`. A missing, half-written or malformed file keeps the last good values; it says so once per change and tries again next time.
 * roots are re-read too, but only when this host can apply them (onRoots: it restarts Files' studio-host with the new list); without it,
 * roots stay as they started. Everything else in the file (bearers, ports, the mode…) still needs a restart and is never touched here.
 * Returns the check; the check returns true when it applied a change.
 */
export function configReloader(cfg, file, { statSync = fs.statSync, readFileSync = fs.readFileSync, now = Date.now, everyMs = 1000, log = (line) => console.error(line), onRoots = null, env = process.env } = {}) {
  if (!file) return () => false;
  const sig = (s) => `${s.mtimeMs}:${s.size}`;
  let seen = null; try { seen = sig(statSync(file)); } catch { /* read at the next check */ }
  let checkedAt = -Infinity, said = null;
  return () => {
    const t = now(); if (t - checkedAt < everyMs) return false; checkedAt = t;
    let s; try { s = statSync(file); } catch { if (said !== "missing") { log(`studio-ui: ${file} can't be read just now; keeping the lead and people it had`); said = "missing"; } return false; }
    const now_ = sig(s); if (now_ === seen) return false;
    let c = null; try { c = JSON.parse(readFileSync(file, "utf8")); } catch { c = null; }
    if (!c || typeof c !== "object" || Array.isArray(c)) {
      if (said !== now_) { log(`studio-ui: ${file} changed but isn't valid JSON yet; keeping the lead and people it had`); said = now_; }
      return false;   // seen stays: the next check reads it again
    }
    seen = now_; said = null;
    cfg.lead = c.lead ?? null; cfg.customer = c.customer ?? null; cfg.owner = c.owner ?? null;
    if (Object.hasOwn(c, "humanPrincipals")) cfg.humanPrincipals = c.humanPrincipals; else delete cfg.humanPrincipals;
    // A roots value that isn't a plain object (a Core write bug) keeps the roots Files has, as a malformed file keeps the last good
    // values: a log line, never an emptied Files.
    const rootsOk = c.roots === undefined || (c.roots && typeof c.roots === "object" && !Array.isArray(c.roots));
    if (!rootsOk && said !== `roots:${now_}`) { log(`studio-ui: ${file} has roots that aren't a list of named folders; keeping the Files folders it had`); said = `roots:${now_}`; }
    if (typeof onRoots === "function" && rootsOk) {
      const roots = rootsOf(c, env);
      if (JSON.stringify(roots) !== JSON.stringify(cfg.roots)) { cfg.roots = roots; try { onRoots(roots); } catch { /* the next change tries again */ } }
    }
    return true;
  };
}

/** The config's Files roots, each an absolute folder ("~" is the home folder), as loadConfig reads them and a reload re-reads them. */
export function rootsOf(c, env = process.env) {
  const home = userHome(env);
  const abs = (p) => path.resolve(String(p).startsWith("~") ? path.join(home, String(p).slice(1)) : String(p));
  const r = c?.roots;   // a plain object of names to folders; anything else names none, and a non-text folder is left out
  return r && typeof r === "object" && !Array.isArray(r) ? Object.fromEntries(Object.entries(r).filter(([, p]) => typeof p === "string" && p).map(([id, p]) => [id, abs(p)])) : {};
}
/** The config's mirrors of other machines' folders: "m:<machine>:<folder>" -> a folder here (absolute; "~" is the home folder), which
 *  Files serves that machine's same files from (machinefiles raw). Anything that isn't a paired folder id or a folder name is left out.
 *  @param {any} c */
export function mirrorsOf(c, env = process.env) {
  const home = env.HOME ?? "", m = c?.mirrors;
  if (!m || typeof m !== "object" || Array.isArray(m)) return {};
  return Object.fromEntries(Object.entries(m).filter(([id, p]) => /^m:[A-Za-z0-9][A-Za-z0-9._-]{0,63}:[^:\x00-\x1f\x7f]{1,120}$/.test(id) && typeof p === "string" && p)
    .map(([id, p]) => [id, path.resolve(String(p).startsWith("~") ? path.join(home, String(p).slice(1)) : String(p))]));
}
/** studio-host's arguments: its private socket, who made an edit from this host, each Files root, and --versioned <folder> for each
 *  versioned root id that is one of these roots (an id that isn't is skipped, never a folder of its own).
 *  @param {{ socket: string, roots: Record<string, string>, versioned?: string[] }} o */
export function studioHostArgs({ socket, roots, versioned = [] }) {
  const v = versioned.filter((id) => Object.hasOwn(roots, id) && typeof roots[id] === "string" && roots[id]).flatMap((id) => ["--versioned", roots[id]]);
  return ["--socket", socket, "--by-from-parent", ...Object.values(roots).flatMap((r) => ["--root", r]), ...v];
}
export function loadConfig(file, env = process.env, { log = (line) => console.log(line) } = {}) {
  const c = JSON.parse(fs.readFileSync(file, "utf8"));
  const frontDoor = frontDoorOf(c.frontDoor);
  const door = doorOf(c.door);
  const home = userHome(env);
  const abs = (p) => path.resolve(String(p).startsWith("~") ? path.join(home, String(p).slice(1)) : String(p));
  const localSocket = typeof c.localSocket === "string" && c.localSocket ? c.localSocket : null;
  if (localSocket && !door) throw new Error(LOCAL_SOCKET_REFUSED);
  if (localSocket && !localSocket.startsWith("~/") && !path.isAbsolute(localSocket)) throw new Error(`localSocket must be an absolute path, got ${JSON.stringify(localSocket)}`);
  return {
    port: Number(c.port ?? 9440),
    // Always "desk": the TCP port is this computer's own local page, with no sign-in (frontDoorOf).
    frontDoor,
    // localSocket: a local page on a unix socket (made 0600 in a 0700 folder: prepareLocalSocket), for processes on this machine running as
    // this user. Its requests skip the door; agents reach their routes there. Only behind a door (above, and createHost for a host built
    // without loadConfig).
    localSocket: localSocket ? abs(localSocket) : null,
    // The agent listener: a loopback port where an agent seat on this box opens this box's apps, to check what it built through the real
    // routes before it tells the person it's ready. It admits only a single-use link minted over the local socket (loopback isn't a
    // boundary: another user on this machine can reach it), so the link is the gate. Never the ingress. Off unless set.
    agentPort: Number.isInteger(c.agentPort) && c.agentPort >= 1024 && c.agentPort <= 65535 ? c.agentPort : null,
    // agentAppsSocket: where the apps runtime's hooks (agent-hooks.mjs) take an agent's app requests, beside the local socket, when Core
    // gave the runtime those hooks. Checked where it's used (agentAppsSocketOf); off unless set.
    agentAppsSocket: typeof c.agentAppsSocket === "string" && c.agentAppsSocket ? c.agentAppsSocket : null,
    daemon: String(c.daemon ?? env.OPENRIG_URL ?? "http://127.0.0.1:7433").replace(/\/$/, ""),
    bearer: c.bearerEnv ? env[c.bearerEnv] ?? "" : "",
    // The key this machine's OpenRig gives Studio when it starts it, so an agent's app request it carries (rig studio drive|focus|annotate)
    // is told from anyone else's: the daemon's bearer is the wall in front of it. Empty: no agent's app request is taken.
    daemonKey: String(env.OPENRIG_STUDIO_DAEMON_KEY ?? ""),
    workspace: String(c.workspace ?? ""),
    lead: c.lead ?? null,                 // member@rig
    customer: c.customer ?? null,         // the person's own seat address (who sends)
    owner: c.owner ?? null,               // {name}: the primary user's display name (attribution and the top bar; not a gate)
    ...(Object.hasOwn(c, "humanPrincipals") ? { humanPrincipals: c.humanPrincipals } : {}),
    writes: c.writes === true,            // sending to agents
    // Home's "Work shipped" series: counted only when this Studio's config says shipped: true.
    // Carried here AND into the trust place's own cfg in the place router (it hands each place a hand-picked cfg), or trust.mjs never sees
    // it (every Studio set it and still read "isn't counted").
    shipped: c.shipped === true,
    // The Press's standing duties (press-duties.mjs) are made sure of by this host unless the config says pressDuties: false.
    ...(c.pressDuties === false ? { pressDuties: false } : {}),
    // The daily reminder that keeps each person's Needs you notes up to date (needs-notes-reminder.mjs), unless needsNotes: false.
    ...(c.needsNotes === false ? { needsNotes: false } : {}),
    // Needs you's mail to the network owner (needs-notify.mjs) runs unless the config says needsNotify: false.
    ...(c.needsNotify === false ? { needsNotify: false } : {}),
    // The Needs-you mirror to the network (needs-notify mirrorPass) is opt-in: needsMirror: true turns it on; false or absent is off.
    ...(typeof c.needsMirror === "boolean" ? { needsMirror: c.needsMirror } : {}),
    // Desk all-rigs: "all" lists every rig this Studio's Core serves (box-chat's agentRigs, Apps 0.2.58+); off by default.
    ...(c.agentRigs === "all" ? { agentRigs: "all" } : {}),
    appsRoot: c.appsRoot ? abs(c.appsRoot) : null,
    roots: rootsOf(c, env),
    // Mirrors of other machines' folders here ("m:<machine>:<folder>" -> a folder): their same files are served from here (mirrorsOf).
    mirrors: mirrorsOf(c, env),
    // Files roots whose saves are versioned in git by studio-host (Writing): root ids from roots. Each is passed as --versioned <its
    // folder>; none by default, so no flag. An older studio-host ignores the flag and keeps .files-backups, as every other root does.
    versioned: Array.isArray(c.versioned) ? [...new Set(c.versioned.filter((/** @type {unknown} */ id) => typeof id === "string" && id))] : [],
    // The addresses this Studio is reached at (scheme://host:port). Default: its own loopback port. A lease tunnel or proxy adds its own.
    origins: (c.origins ?? []).map(String),
    // Core's mark on the origins it puts on the public internet (Tailscale Funnel; also in origins): never reported to openrig.ai.
    publicOrigins: (c.publicOrigins ?? []).map(String),
    terminalBearer: c.terminalBearerEnv ? env[c.terminalBearerEnv] ?? "" : "",
    // Core's terminal socket (/api/terminal/:session; needs the daemon's ui.enabled). Off: Terminal is Watch through the transcript tail.
    terminalWs: c.terminalWs === true,
    // Where Core's tmux keeps its socket (TMUX_TMPDIR), for reading an agent's pane size; the host's own env when unset.
    tmuxTmpdir: typeof c.tmuxTmpdir === "string" && c.tmuxTmpdir ? abs(c.tmuxTmpdir) : "",
    // Registered apps, as the box owner lists them, until a box-level source exists:
    // [{id, name, sub?, by? (member@rig), folder? ("product" or a folder name), archived?, url? (opens in a new tab), frame? (a same-origin path)}]
    studioDir: c.studioDir ? abs(c.studioDir) : null,
    // The place servers: their data folder, the install's stable id, the Briefing editions folder; the person.
    dataDir: c.dataDir ? abs(c.dataDir) : c.studioDir ? path.join(abs(c.studioDir), "data", "studio-ui") : null,
    // A standalone config also has a durable preview journal, even when its other optional UI state is transient.
    previewDataDir: c.dataDir ? abs(c.dataDir) : c.studioDir ? path.join(abs(c.studioDir), "data", "studio-ui") : path.join(path.dirname(path.resolve(file)), ".runtime", `previews-${path.basename(file)}`),
    daemonId: typeof c.daemonId === "string" && /^[A-Za-z0-9_-]{8,80}$/.test(c.daemonId) ? c.daemonId : null,
    home: { editions: c.home?.editions && typeof c.home.editions.root === "string" ? { root: String(c.home.editions.root), path: String(c.home.editions.path ?? "") } : { root: "", path: "project/briefings/" } },
    person: typeof c.person === "string" && c.person ? c.person : null,
    // Display only: routing entities can remain addressable without appearing in the person's picker.
    hiddenPeople: Array.isArray(c.hiddenPeople) ? c.hiddenPeople.filter((id) => typeof id === "string" && /^[A-Za-z0-9][\w.@:-]{0,160}$/.test(id)) : [],
    // Hosted: the owner's openrig.ai account page, for Studio's "Manage network" link.
    // Built here from config only (https; the workspace id rides along so the account page can keep the person's place). Absent: no link.
    account: accountLink(c.account),
    // An added machine's own page (machinePageOf): only Agents and Accounts, and a way back to the account's Studio.
    machinePage: machinePageOf(c.machinePage),
    // The network module: which module file (under modules/) and which binding. The browser never names either.
    // false is kept as false: this Studio has no network, so it never discovers Core's bindings; anything else not a module is null.
    network: c.network === false ? false : c.network && typeof c.network.module === "string" && /^modules\/[a-z0-9/_-]+\.mjs$/.test(c.network.module) ? { module: c.network.module, binding: c.network.binding ?? null } : null,
    // The door: a server hooks module (the Studio SDK's contract/server-hooks.md, the same module Core gives the SDK) this host loads
    // and asks about every request and upgrade but /healthz (doorOf, loadDoor). Absent: no door, everything as before.
    door,
    // How long the door may take to decide (doorTimeoutOf): a whole number of milliseconds from 500 to 30000; null, DOOR_TIMEOUT_MS.
    doorTimeoutMs: doorTimeoutOf(c.doorTimeoutMs),
    // Behind a door: where the door signs a person out (POSTed from the account menu's Sign out) and where people are invited (the menu's
    // Invite people). Each a same-origin path or an https URL (doorLinkOf); unset or unusable, the menu leaves that item out.
    signOut: doorLinkOf(c.signOut),
    invite: doorLinkOf(c.invite),
    // No shell Terminal on this machine: the person has no terminal here, so the page never offers a command to run in one; the
    // Terminal app is left out of the apps and /terminal/ answers that it isn't available here.
    noShell: c.noShell === true,
    // The SDK runtime serving the registered apps' pages and their providers (an SDK studio on loopback), proxied behind this origin.
    sdkRuntime: typeof c.sdkRuntime === "string" && /^http:\/\/127\.0\.0\.1:\d+$/.test(c.sdkRuntime) ? c.sdkRuntime : null,
    apps: Array.isArray(c.apps) ? c.apps.filter((a) => a && /^[a-z0-9][a-z0-9-]{0,63}$/.test(String(a.id ?? "")) && typeof a.name === "string") : [],
    // Previews (preview-service.mjs): Core's slot list ({ slots: [{ port, origin, origins }] }); a desk Studio without one gets four.
    previews: c.previews && typeof c.previews === "object" && !Array.isArray(c.previews) ? c.previews : null,
    // Core's report of what Tailscale Funnel puts on the public internet (written only when something is funneled): the daemon's
    // Tailscale version and each funnel's public origin, its local target and its handler (funnelOf).
    funnel: funnelOf(c.funnel),
  };
}

/** Core's uiConfig.funnel, checked: { tailscaleVersion: "1.76.1" | null, ports: [{ origin, target: "host:port" | null, handler: "http" | "tcp" }] }
 *  or null. An entry Studio can't read is kept as the unsafe kind (target null, handler tcp), never dropped. */
export function funnelOf(f) {
  if (!f || typeof f !== "object" || !Array.isArray(f.ports)) return null;
  const v = typeof f.tailscaleVersion === "string" && /^\d{1,4}\.\d{1,4}\.\d{1,6}$/.test(f.tailscaleVersion) ? f.tailscaleVersion : null;
  // Every entry is read: one dropped could be the one that reaches Studio. Past FUNNEL_MAX entries the report is marked overflowing,
  // and an overflowing report counts as exposure (fails closed).
  const ports = f.ports.slice(0, FUNNEL_MAX).map((p) => ({
    origin: typeof p?.origin === "string" ? p.origin.slice(0, 300) : "",
    target: typeof p?.target === "string" && /^(?:\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]{1,253}):\d{1,5}$/.test(p.target) ? p.target : null,
    handler: p?.handler === "http" ? "http" : "tcp",
  }));
  return ports.length ? { tailscaleVersion: v, ports, ...(f.ports.length > FUNNEL_MAX ? { overflow: true } : {}) } : null;
}
export const FUNNEL_MAX = 4096;
/** Is "a.b.c" at least min ([major, minor])? An unknown version never is. */
export const tailscaleAtLeast = (v, [maj, min]) => { const m = /^(\d+)\.(\d+)/.exec(String(v ?? "")); return !!m && (Number(m[1]) > maj || (Number(m[1]) === maj && Number(m[2]) >= min)); };
/** A target host that is surely NOT this computer's loopback: an IP literal outside 127.0.0.0/8 and ::1 (an IPv4-mapped IPv6 address is
 *  read as its IPv4; 0.0.0.0 and :: reach this computer too). Any other spelling (a name such as localhost or localhost., a trailing dot, a literal this can't read) may reach a
 *  listener on this computer, so it is never ruled out: the rule fails closed. */
export function surelyElsewhere(host) {
  const h = String(host ?? "").replace(/^\[|\]$/g, "").toLowerCase();
  const kind = net.isIP(h);
  if (kind === 4) return !["127", "0"].includes(h.split(".")[0]);   // 0.0.0.0 reaches this computer's own listeners too
  if (kind !== 6) return false;
  const words = ipv6Words(h);
  if (!words) return false;
  if (words.slice(0, 7).every((w) => w === 0) && words[7] <= 1) return false;                   // ::1, and :: (this computer)
  if (words.slice(0, 5).every((w) => w === 0) && words[5] === 0xffff) return ![127, 0].includes(words[6] >> 8);   // ::ffff:a.b.c.d
  return true;
}
/** An IPv6 literal's eight 16-bit words (a trailing dotted IPv4 included), or null. */
function ipv6Words(h) {
  let s = h.split("%")[0];
  const v4 = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (v4) { const b = v4.slice(1).map(Number); s = `${s.slice(0, v4.index)}${((b[0] << 8) | b[1]).toString(16)}:${((b[2] << 8) | b[3]).toString(16)}`; }
  const parts = s.split("::");
  if (parts.length > 2) return null;
  const head = parts[0] ? parts[0].split(":") : [], rest = parts.length === 2 && parts[1] ? parts[1].split(":") : [];
  const fill = 8 - head.length - rest.length;
  if (parts.length === 1 ? fill !== 0 : fill < 1) return null;
  const words = [...head, ...Array(parts.length === 2 ? fill : 0).fill("0"), ...rest].map((x) => (/^[0-9a-f]{1,4}$/.test(x) ? parseInt(x, 16) : NaN));
  return words.length === 8 && words.every((w) => Number.isInteger(w)) ? words : null;
}
/** The funnels that put one of this Studio's own listeners (`ports`) on the public internet where Tailscale's Funnel marker can't be
 *  relied on: a TCP forward, a Tailscale older than 1.72 or unknown, or a target Core couldn't read. A target on a port that isn't Studio's,
 *  or surely on another computer (surelyElsewhere), is someone else's listener and is left alone; any other spelling of the host counts. An HTTP proxy on 1.72+ is safe here: the marker refuses it. */
export function funnelExposure(funnel, ports) {
  if (!funnel) return [];
  if (funnel.overflow) return [{ origin: "", target: null, handler: "tcp" }];
  const mine = new Set(ports.filter((p) => Number.isInteger(p) && p > 0));
  const markerHolds = tailscaleAtLeast(funnel.tailscaleVersion, [1, 72]);
  return funnel.ports.filter((p) => {
    if (p.target === null) return true;
    const i = p.target.lastIndexOf(":"), host = p.target.slice(0, i), port = Number(p.target.slice(i + 1));
    if (surelyElsewhere(host) || !mine.has(port)) return false;
    return p.handler !== "http" || !markerHolds;
  });
}

// ---- The door ----
// A deployment that admits people another way (a sign-in you run in front of a machine reached through a tunnel or proxy, or an optional sign-in on your own computer)
// names a door: one ES module that follows the Studio SDK's server hooks contract (contract/server-hooks.md), and that Core hands the
// SDK too (STUDIO_SERVER_HOOKS), so one module decides every request and upgrade on both. This host uses its admission seam only:
// `install(ctx)` returns { admission: { http(req, res, next), upgrade(req, socket, head, next) }, close? }, and calls next(principal)
// or answers itself. The rest of what install returns (transformShell, place, onHealth, child) is the SDK's and is ignored here.
// Without a door none of this runs. See server/door.md.

/** How long admission may take before the request is refused with 503 (it never passes on a timeout). */
export const DOOR_TIMEOUT_MS = 2000;
/** The door timeout a config may set (Core's environment file checks the same range): a whole number of milliseconds from 500 to
 *  30000, else null and DOOR_TIMEOUT_MS applies. */
export function doorTimeoutOf(v) {
  return Number.isInteger(v) && v >= 500 && v <= 30000 ? v : null;
}
/** The door's path from config: an absolute path, or null when none is named. Anything else refuses to start. */
export function doorOf(v) {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string" || !path.isAbsolute(v)) throw new Error(`door must be an absolute path to a server hooks module (got ${JSON.stringify(v)}): refusing to start`);
  return v;
}
/** The door's file, checked as Core checks it before start: a readable regular file (links resolved). The operator chose it on purpose,
 *  so its owner and modes never stop the host: one another user owns, or one every user (or every user's folder) can write, is a warning,
 *  said once through `warn`. Answers its real path; a file that can't be used throws. */
export function checkDoorFile(file, { uid = process.getuid?.(), fsi = fs, warn = (/** @type {string} */ line) => console.warn(line) } = {}) {
  const bad = (why) => { throw new Error(`the door ${file} ${why}: refusing to start`); };
  let real; try { real = fsi.realpathSync(file); } catch { bad("can't be read"); }
  const st = fsi.statSync(real);
  if (!st.isFile()) bad("isn't a regular file");
  // A file this process can't read (mode 000, say) would pass the checks above and then fail to load: refused here, as Core refuses it.
  try { fsi.accessSync(real, fs.constants.R_OK); } catch { bad("can't be read"); }
  const say = (why) => warn(`[studio] warning: the door ${file} ${why}`);
  if (st.mode & 0o002) say("is writable by every user on this computer");
  if (uid !== undefined && st.uid !== uid && st.uid !== 0) say("belongs to another user");
  let dir = null; try { dir = fsi.statSync(path.dirname(real)); } catch { dir = null; }
  if (dir && (dir.mode & 0o002) && !(dir.mode & 0o1000)) say("is in a folder every user on this computer can write");
  return real;
}
/** Loads the door once: checks its file, imports it, calls its default export install(ctx) and checks the answer (admission.http and
 *  admission.upgrade are functions, close is one if given). Any failure throws, so the host never runs without the door it was given. */
export async function loadDoor(file, ctx, { check = checkDoorFile } = {}) {
  const real = check(file);
  let mod; try { mod = await import(pathToFileURL(real).href); } catch (e) { throw new Error(`the door ${file} couldn't be loaded (${/** @type {any} */ (e)?.message ?? e}): refusing to start`); }
  if (typeof mod.default !== "function") throw new Error(`the door ${file}: its default export must be install(ctx): refusing to start`);
  const h = await mod.default(ctx);
  if (!h || typeof h !== "object" || typeof h.admission?.http !== "function" || typeof h.admission?.upgrade !== "function") throw new Error(`the door ${file}: install() must return { admission: { http, upgrade } }: refusing to start`);
  if (h.close != null && typeof h.close !== "function") throw new Error(`the door ${file}: close must be a function: refusing to start`);
  // cookies: the names of the door's own sign-in cookies, so a preview on a host name the door shares never gets, sets or claims them.
  const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}$/;
  if (h.cookies != null && (!Array.isArray(h.cookies) || h.cookies.length > 32 || !h.cookies.every((n) => typeof n === "string" && COOKIE_NAME.test(n)))) {
    throw new Error(`the door ${file}: cookies must be a list of up to 32 cookie names: refusing to start`);
  }
  return { file: real, describe: typeof h.describe === "string" && h.describe ? h.describe.slice(0, 200) : real, admission: h.admission, close: h.close ?? (() => {}),
    cookies: h.cookies ? [...h.cookies] : [] };
}
/** A principal is any object (the SDK's isPrincipal): next(), next(null) or a non-object admits no one. */
export const isPrincipal = (p) => p !== null && typeof p === "object";
/** The registered Core person a principal names, for acting as them: its `person` (a Core person id, the people list's entityId shape;
 *  optional), or null. The door maps its own sign-in to a person; this host only checks the id is registered. */
export const principalPerson = (p) => (isPrincipal(p) && typeof p.person === "string" && p.person.length <= 160 && /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/.test(p.person) ? p.person : null);
/** The person a principal names, for acting as them: its email (contract: optional), trimmed and lowercased, or null. */
export const principalEmail = (p) => (isPrincipal(p) && typeof p.email === "string" && /^[^\s@]{1,200}@[^\s@]{1,200}$/.test(p.email.trim()) ? p.email.trim().toLowerCase() : null);
// Keep existing short attribution tags and the display fallback, while admitting the full normalized email shape the door accepts.
const actedByMetadata = (/** @type {unknown} */ tag) => typeof tag === "string" && (
  /^acted-by:[^\s,]{1,200}$/.test(tag) || tag === "acted-by:Someone signed in to this Studio"
  || (tag.startsWith("acted-by:") && principalEmail({ email: tag.slice("acted-by:".length) }) === tag.slice("acted-by:".length)));
const DOOR_WORDS = { 403: "This machine isn't open to you.", 503: "This machine's sign-in isn't answering just now. Try again in a moment." };
const doorRefusal = (req, res, code) => {
  res.setHeader("x-openrig-refused", "door");
  return isPageLoad(req) ? page(res, code, DOOR_WORDS[code]) : json(res, code, { ok: false, why: DOOR_WORDS[code], reason: code === 403 ? "door_refused" : "door_unavailable" });
};
/** Asks the door about one request. Resolves the principal when admission calls next(principal); null when it answered the request
 *  itself (a redirect, a 401...), or when this host refused: next() without a principal is 403; a throw, a rejection or no answer in
 *  `ms` is 503. Never admits on a failure. */
export function admitHttp(door, req, res, ms = DOOR_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (settled) return; settled = true; clearTimeout(timer); res.off("close", gone); resolve(v); };
    const gone = () => done(null);   // admission answered (or the client went away)
    const refuse = (code) => {
      if (settled) return;
      if (!res.headersSent && !res.writableEnded) { try { doorRefusal(req, res, code); } catch { res.destroy(); } }
      done(null);
    };
    // Out of time: refused, unless admission has already begun its own answer, which is then its to finish.
    const timer = setTimeout(() => (res.headersSent ? done(null) : refuse(503)), ms);
    res.once("close", gone);
    Promise.resolve().then(() => door.admission.http(req, res, (p) => (isPrincipal(p) ? done(p) : refuse(403)))).catch(() => refuse(503));
  });
}
const refuseSocket = (socket, status, { door = true } = {}) => { if (socket.destroyed || socket.writableEnded) return; try { socket.end(`HTTP/1.1 ${status}\r\n${door ? "x-openrig-refused: door\r\n" : ""}connection: close\r\ncontent-length: 0\r\n\r\n`); } catch { socket.destroy(); } };
/** The same for a WebSocket upgrade: the principal, or null when admission ended the socket itself or this host refused it (403 for
 *  no principal, 503 for a throw, a rejection or no answer in `ms`). */
export function admitUpgrade(door, req, socket, head, ms = DOOR_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (settled) return; settled = true; clearTimeout(timer); socket.off("close", gone); resolve(v); };
    const gone = () => done(null);
    const refuse = (status) => { if (settled) return; refuseSocket(socket, status); done(null); };
    const timer = setTimeout(() => refuse("503 Service Unavailable"), ms);
    socket.once("close", gone);
    Promise.resolve().then(() => door.admission.upgrade(req, socket, head, (p) => (isPrincipal(p) ? done(p) : refuse("403 Forbidden")))).catch(() => refuse("503 Service Unavailable"));
  });
}
/** Keeps an admitted live connection only while the principal's sign-in lasts, as the contract's tunnels do: closed at `exp` (seconds)
 *  with close code 4001, and when `sessions.register(session, onClose)` calls onClose({ code, reason }) with that code (4000-4999) and
 *  reason (its unregister runs when the connection ends). From that moment the browser's bytes no longer reach the upstream; the close
 *  frame goes in between two of the upstream's frames, then the connection ends (ws-close.mjs); one that ends before its upgrade is
 *  answered is closed outright. False when it may not open at all:
 *  `exp` already past or not a number, or a register that throws. A principal with neither keeps the connection as before. */
export function holdSession(socket, principal, now = Date.now, { graceMs } = {}) {
  return holdWhileSignedIn(principal, now, () => ({ close: closeWithFrame(socket, { graceMs }), ended: (fn) => socket.once("close", fn) }));
}
/** The same hold for a long HTTP answer behind a door (Live's event stream): the response is ended (destroyed) at `exp` or when the
 *  session ends, so nothing more reaches a person whose sign-in is over. The page's EventSource then asks again, and the door answers that.
 *  False when it may not start at all, as for holdSession. */
export function holdResponse(res, principal, now = Date.now) {
  return holdWhileSignedIn(principal, now, () => ({ close: () => res.destroy(), ended: (fn) => res.once("close", fn) }));
}
/** The one rule both holds share: `start()` is called only once the connection may open and is held, and gives close(why) and ended(fn),
 *  which runs fn when the connection goes (its timer cleared, its session unregistered). */
function holdWhileSignedIn(principal, now, start) {
  const hasExp = principal?.exp !== undefined && principal?.exp !== null;
  const sessions = principal?.sessions;
  const holds = sessions && typeof sessions.register === "function";
  const left = hasExp ? Number(principal.exp) * 1000 - now() : 0;
  if (hasExp && (!Number.isFinite(left) || left <= 0)) return false;
  if (!hasExp && !holds) return true;
  const { close, ended } = start();
  if (hasExp) {
    // A timer holds at most 2^31-1 ms (about 24.8 days): a later exp waits in steps, and closes only once exp has passed.
    let t;
    const wait = () => { const rest = Number(principal.exp) * 1000 - now(); if (rest <= 0) { close(EXPIRED); return; } t = setTimeout(wait, Math.min(rest, 2 ** 31 - 1)); };
    t = setTimeout(wait, Math.min(left, 2 ** 31 - 1));
    ended(() => clearTimeout(t));
  }
  if (holds) {
    let unregister;
    try { unregister = sessions.register(principal.session, (why) => close(sessionEnd(why))); } catch { return false; }
    ended(() => { try { if (typeof unregister === "function") unregister(); } catch { /* the session's own bookkeeping */ } });
  }
  return true;
}
/** No shell Terminal on this machine (noShell): what /terminal/ answers. */
export const NO_SHELL = "A shell terminal isn't available on this machine.";

// Who is asking: one trusted boundary. Whoever reaches this host through its allowed Host,
// with writes from Studio's own page, IS the primary user (the primary terminal user); there is no local sign-in.
// The person is for routing and attribution only, never a gate.
// A Studio with no Files host (no roots) says so plainly.
export const NO_FOLDERS = "No folders are shared on this machine.";
/** The kind on a /api/signin* answer from a Studio with no apps runtime (no sdkRuntime): sign-ins aren't set up here. */
export const SIGNIN_UNSET = "signin_unset";
/** The kind on a Sign-ins call when this Studio's studio.json lists apps and "accounts" (the Sign-ins app: /api/signin*, 1Password's
 *  /api/hosts/project-secrets*) isn't one of them: turned off here on purpose, not a failed read. */
export const ACCOUNTS_OFF = "accounts_off";
/** The Sign in app's own sentence when python3 isn't found (Studio Apps providers/studio-signin/signin-server.mjs NO_PYTHON): matched
 *  exactly, so only that answer is read as missing Python. */
export const SIGNIN_APP_NO_PYTHON = "Sign-ins needs Python 3 on this machine, and python3 wasn't found. Install it, then start the Studio again.";
/** The kind on a /api/signin* answer when the Sign in app says Python 3 isn't there. */
export const SIGNIN_NO_PYTHON = "signin_no_python";
export const NO_PYTHON_WHY = "Sign-ins needs Python 3 on this machine.";   // the page says how to install it (accounts W.noPython)
const ACCOUNTS_CALL = /^\/api\/(?:signin|hosts\/project-secrets)(?:\/|$)/;
/** Is app `id` in this Studio's studio.json apps list: true, false (a readable list without it), or null when that isn't known (no
 *  Studio folder, no readable studio.json, no apps list). Only false says the person turned it off. */
export function appListed(cfg, id, readFile = (f) => fs.readFileSync(f, "utf8")) {
  if (!cfg?.studioDir) return null;
  let s; try { s = JSON.parse(String(readFile(path.join(cfg.studioDir, "studio.json")))); } catch { return null; }
  return Array.isArray(s?.apps) ? s.apps.map(String).includes(String(id)) : null;
}
// Everyone this host serves reached it on this computer, and inside there are no walls between people: `admitted`
// is the only fact. `owner: true` is kept beside it, the same fact under the name older Apps' box-chat reads it by; it isn't a role, and
// nothing here reads it.
// Behind a door the viewer is the person it admitted, never this computer's owner: no owner name, and the principal's email as
// admittedEmail. Their name is Core's name for the registered person the door named, which needs the people list, so the info answer
// resolves it (`me`). The owner's name stays only for a Studio with no door.
export function viewerOf(req, cfg) {
  const p = req?.openrigPrincipal;
  if (isPrincipal(p)) { const email = principalEmail(p); return { admitted: true, owner: true, name: null, ...(email ? { admittedEmail: email } : {}) }; }
  return { admitted: true, owner: true, name: cfg.owner?.name ? String(cfg.owner.name) : null };
}

// The box's registered apps: studio.json apps[] names the enabled ids, and each app is a folder with app.json
// (name, summary, category, surface), in <studio>/extensions/apps or studio.json's own appsRoot. cfg.appsRoot pins providers only. The product's local preview is
// <studio>/data/project.json environments.local. Archived, folders beyond category and "built by" don't exist anywhere: they stay empty.
// One https origin (scheme://host[:port]), nothing that could widen or break a CSP source list.
const HTTPS_ORIGIN = /^https:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/;
/** An app's own address, for "Open in a new tab": only an absolute http(s) URL, else null (a registered app's url went
 *  through as any string, so a javascript: or data: one would have been a link; the frame is limited the same way). */
export const webUrl = (u) => { if (typeof u !== "string" || !u) return null; try { const x = new URL(u); return x.protocol === "https:" || x.protocol === "http:" ? u : null; } catch { return null; } };
const originOf = (u) => { try { return new URL(u).origin; } catch { return ""; } };
/** The project app's own origin, when the catalog frames it directly; null otherwise. The page's frame-src admits exactly this. */
export function projectAppOrigin(cfg, readFile) {
  const a = (registeredApps(cfg, readFile) ?? []).find((x) => x.id === "local-preview" && x.own);
  const o = a ? originOf(a.frame) : "";
  return HTTPS_ORIGIN.test(o) ? o : null;
}
// An app's mark in the rail, from its app.json: "icon" (a name in the UI kit's icon registry, web/kit/icons.mjs) beside or instead of the
// older Unicode "glyph", both under "surface" (a top-level "icon" is read too). Only a well-formed name or a short glyph passes; the page
// draws the icon when the registry knows it and falls back to the glyph, so an app that declares only a glyph looks as it did.
export function appMark(m) {
  const s = m && typeof m.surface === "object" && m.surface && !Array.isArray(m.surface) ? m.surface : {};
  const icon = [s.icon, m?.icon].find((v) => typeof v === "string" && /^[a-z][a-z0-9-]{0,39}$/.test(v));
  const g = typeof s.glyph === "string" ? s.glyph.trim() : "";
  const glyph = g && [...g].length <= 2 && !/[\u0000-\u001f\u007f<>&"']/.test(g) ? g : null;
  return { ...(icon ? { icon } : {}), ...(glyph ? { glyph } : {}) };
}
// The shipped apps Set up's own buttons open (Apps apps/setup/app/setup.html: surface "sign-in" and "connections").
const SETUP_OPENS = ["sign-in", "connections"];
/** Where a Studio's apps live, in precedence order: its extensions (a lead's install-app), then studio.json's appsRoot (and its apps/). */
function appFoldersOf(cfg, studio) {
  const declared = typeof studio.appsRoot === "string" ? studio.appsRoot.trim() : "";
  const expanded = declared === "~" ? homedir() : declared.startsWith("~/") ? path.join(homedir(), declared.slice(2)) : declared;
  const catalog = declared ? path.resolve(cfg.studioDir, expanded) : null;
  const extensionRoot = path.join(cfg.studioDir, "extensions", "apps");
  return { catalog, extensionRoot, roots: [extensionRoot, ...(catalog ? [path.join(catalog, "apps"), catalog] : [])] };
}
/** An app's README, as its app.json names it ("readme": "README.md"): a plain Markdown file name in the app's own folder, else null. */
const readmeNameOf = (m) => (m && typeof m.readme === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.(md|markdown)$/i.test(m.readme) ? m.readme : null);
export const README_MAX = 256 * 1024;
/**
 * About this app: an enabled app's README text. -> { ok: true, name, text } | { ok: false, code: "none" } (not an enabled app, or it
 * names none, or the file isn't there or isn't text) | { ok: false, code: "too_large" } (over README_MAX: it will never show) |
 * { ok: false, code: "unread" } (a read that failed just now). The file must be the app folder's own (its real path inside the
 * app's real folder: a link out of it is refused), a regular file, text, at most README_MAX bytes.
 */
/** Whether this Studio copies its person's Needs-you questions to its network's Needs you (needs-notify mirrorPass): opt-in, only where
 *  the config says needsMirror: true. It also needs a network this machine is joined to (the notify loop's own checks). @param {any} cfg */
export const mirrorOn = (cfg) => cfg?.needsMirror === true;
export function appReadme(cfg, id, { readFile = (f) => fs.readFileSync(f), stat = (f) => fs.statSync(f), real = (f) => fs.realpathSync(f) } = {}) {
  if (!cfg.studioDir || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(String(id))) return { ok: false, code: "none" };
  let studio; try { studio = JSON.parse(String(readFile(path.join(cfg.studioDir, "studio.json")))); } catch { return { ok: false, code: "none" }; }
  if (!Array.isArray(studio?.apps) || !studio.apps.map(String).includes(String(id))) return { ok: false, code: "none" };
  for (const root of appFoldersOf(cfg, studio).roots) {
    const dir = path.join(root, String(id));
    let m; try { m = JSON.parse(String(readFile(path.join(dir, "app.json")))); } catch (e) { if (["ENOENT", "ENOTDIR"].includes(/** @type {any} */ (e)?.code)) continue; return { ok: false, code: "unread" }; }
    const name = readmeNameOf(m);
    if (!name) return { ok: false, code: "none" };
    try {
      const d = real(dir), f = real(path.join(dir, name));
      if (!f.startsWith(d + path.sep)) return { ok: false, code: "none" };
      const st = stat(f);
      if (!st.isFile()) return { ok: false, code: "none" };
      if (st.size > README_MAX) return { ok: false, code: "too_large" };
      const buf = readFile(f);
      if (buf.includes(0)) return { ok: false, code: "none" };   // not text: not an About page
      return { ok: true, name: typeof m.name === "string" && m.name ? m.name : String(id), text: buf.toString("utf8") };
    } catch (e) { return ["ENOENT", "ENOTDIR"].includes(/** @type {any} */ (e)?.code) ? { ok: false, code: "none" } : { ok: false, code: "unread" }; }
  }
  return { ok: false, code: "none" };
}
/** The shell contract's two frame rules an app may declare (shell-protocol.md, "Surface lifecycle"): unmountOnBlur (its frame goes when
 *  another app is shown, and starts again on return) and popout (it opens in a new tab, never in a frame). Read from its manifest row,
 *  at the top or under "surface"; only a true is passed on. */
export const frameRules = (m) => Object.fromEntries(["unmountOnBlur", "popout"].filter((k) => m?.[k] === true || m?.surface?.[k] === true).map((k) => [k, true]));
export function registeredApps(cfg, readFile = (f) => fs.readFileSync(f, "utf8")) {
  if (!cfg.studioDir) return null;
  const j = (f) => { try { return JSON.parse(readFile(f)); } catch { return null; } };
  const studio = j(path.join(cfg.studioDir, "studio.json"));
  if (!studio) return null;
  const out = [];
  const proj = j(path.join(cfg.studioDir, "data", "project.json"));
  const local = proj?.environments?.local;
  // The running preview: the workspace's project app. It isn't
  // an SDK surface; it runs in the SDK's project-app server on its OWN https origin, with no Studio APIs, proxy or credentials. So it's
  // framed at environments.local.url directly (cross-origin, never through this host), as classic Home's Local view does, and
  // /surfaces/<surface>.html would 404 by design. own: the page adds the own-tab + Reload guidance. Only with no https url is the
  // surface framed through the SDK runtime.
  const lsurf = /^[a-z0-9][a-z0-9-]{0,39}$/.test(String(local?.surface ?? "")) ? local.surface : null;
  const lurl = typeof local?.url === "string" && HTTPS_ORIGIN.test(originOf(local.url)) ? local.url : null;
  // Its subtitle (a product's preview used to read 'Local preview' at its hosted address): 'Your product' when it has its own address,
  // 'Local preview' only for the same-origin preview (this Studio's own origin, or the SDK surface).
  const sameOrigin = !lurl || (cfg.origins ?? []).includes(originOf(lurl));
  // A preview at one of THIS Studio's own addresses is framed by its path, so it's same-origin under
  // whichever address the page was opened at. a box can answer at two names; framed at the other name, the
  // apps runtime's frame-ancestors 'self' blocked it (ERR_BLOCKED_BY_RESPONSE). The address itself stays for the card and the new tab.
  // The fragment rides along too (a single-page preview can route on it).
  // A path starting '//' ('https://<own>//evil.example/x', or '/\\evil', which the URL parser makes '//') would
  // read as protocol-relative, another host. '/.' keeps it this Studio's own path ('/.//x' resolves to '//x' here).
  const framed = lurl && sameOrigin ? (() => { const u = new URL(lurl), p = u.pathname + u.search + u.hash; return p.startsWith("//") ? "/." + p : p; })() : lurl;
  // A one-line note the box's owner sets for the preview (environments.local.note, e.g. why this Studio has two apps).
  // Plain short text only; anything else is left out.
  const lnote = typeof local?.note === "string" && local.note.trim().length <= 240 && !/[<>\n\r]/.test(local.note) ? local.note.trim() : "";
  // made: the team built it (Home's Today lists only these, "<App>, made by your team"). The preview is the team's own product.
  if (local && (lsurf || lurl)) out.push({ id: "local-preview", name: String(proj.name ?? "Your product"), sub: sameOrigin ? "Local preview" : "Your product", folder: "product", url: lurl, made: true, ...(lnote ? { note: lnote } : {}),
    ...(lurl ? { frame: framed, own: true, ...(lsurf ? { surface: lsurf } : {}) } : cfg.sdkRuntime && lsurf ? { frame: `/surfaces/${lsurf}.html` } : {}) });
  const { catalog, extensionRoot, roots } = appFoldersOf(cfg, studio);
  // Release provenance, not category/maker (both are free text), distinguishes the old Studio surfaces from team apps.
  const installed = j(path.join(cfg.studioDir, ".studio-release", "installed.json"));
  const extensions = j(path.join(cfg.studioDir, ".studio-release", "extensions.json"));
  const shippedIds = installed?.descriptor?.components?.studioApps?.apps;
  const releaseRoots = [path.join(cfg.studioDir, ".studio-release", "current", "studioApps"),
    ...(typeof extensions?.generation === "string" ? [path.join(extensions.generation, "studioApps")] : [])];
  const managed = extensions?.managed === true && Array.isArray(shippedIds)
    && releaseRoots.some((root) => catalog === root || catalog === path.join(root, "apps"));
  const shipped = new Set(managed ? shippedIds : []);
  const team = new Set((Array.isArray(extensions?.mounted) ? extensions.mounted : []).map((e) => e?.path).filter((p) => typeof p === "string" && /^apps\/[a-z0-9][a-z0-9-]{0,63}$/.test(p)).map((p) => p.slice(5)));
  // The workspace's own choice of shipped apps. A workspace can keep shipped apps on with its Apps profile (remembered in studio.json
  // profileKeep), with no extension copy. So a
  // shipped app the profile keeps is listed. With Set up on, so are the two apps its buttons open (Connect your AI account -> sign-in;
  // Connect 1Password -> connections), when apps[] enables them: they're in the standard selection, so never in profileKeep. Every other
  // built-in stays hidden.
  const enabled = new Set(Array.isArray(studio.apps) ? studio.apps.map(String) : []);
  const kept = new Set((Array.isArray(studio.profileKeep) ? studio.profileKeep : []).map(String).filter((id) => enabled.has(id)));
  if (kept.has("setup")) for (const id of SETUP_OPENS) if (enabled.has(id)) kept.add(id);
  for (const id of Array.isArray(studio.apps) ? studio.apps : []) {
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(String(id))) continue;
    if (cfg.noShell === true && id === "terminal") continue;   // no shell Terminal on this machine: its app isn't listed or framed
    let m = null, unreadable = false, fromExtension = false;
    for (const root of roots) {
      let raw;
      try { raw = readFile(path.join(root, String(id), "app.json")); fromExtension = root === extensionRoot; }
      catch (e) { if (["ENOENT", "ENOTDIR"].includes(e.code)) continue; fromExtension = root === extensionRoot; unreadable = true; break; }
      try { m = JSON.parse(raw); if (!m || typeof m !== "object" || Array.isArray(m)) { m = null; unreadable = true; } }
      catch { unreadable = true; }
      break; // An installed extension takes precedence, including an unreadable descriptor.
    }
    if (!m && !unreadable) continue; // An enabled id with no installed manifest isn't an installed app.
    if (shipped.has(id) && !fromExtension && !team.has(id) && !kept.has(id)) continue; // SDK registration stays intact; only this new catalog omits shipped surfaces.
    const surface = typeof m?.surface?.path === "string" && /^\/surfaces\/[A-Za-z0-9._-]+\.html$/.test(m.surface.path) ? m.surface.path : null;
    // The team made it: installed under <studioDir>/extensions/apps (where a lead's install-app puts its apps) or one of the team's mounted
    // extensions, and not a shipped built-in the profile keeps. Shipped surfaces carry no field.
    const made = (fromExtension || team.has(id)) && !(shipped.has(id) && kept.has(id) && !fromExtension);
    out.push({ id: String(id), name: String(m?.name ?? id), sub: String(m?.summary ?? ""), folder: String(m?.category ?? ""), ...(cfg.sdkRuntime && surface ? { frame: surface } : {}), ...(m ? {} : { sub: "Its description couldn't be read" }), ...appMark(m), ...(made ? { made: true } : {}), ...(readmeNameOf(m) ? { readme: true } : {}), ...frameRules(m) ,
      // It ships its own agent skill(s) (app.json skills, provisional): the pick step then says so. Core reads and checks the folders.
      ...(Array.isArray(m?.skills) && m.skills.some((x) => typeof x === "string" && x) ? { skills: true } : {}) });
  }
  return out;
}

// Apps archive state: customer-owned, in <dataDir>/apps.json = {"archived": [ids], …other keys kept}. Listing
// only: archiving never stops, disables or deletes an app, or touches its permissions or data. One writer queue; an atomic replace.
export function createArchive(cfg, { fsi = fs } = {}) {
  const file = cfg.dataDir ? path.join(cfg.dataDir, "apps.json") : null;
  let queue = Promise.resolve();
  const read = () => {
    if (!file) return { ok: false, why: "Archiving needs this machine's data folder (dataDir or studioDir)." };
    let raw; try { raw = fsi.readFileSync(file, "utf8"); } catch (e) { if (e.code === "ENOENT") return { ok: true, doc: {}, archived: new Set((cfg.apps ?? []).filter((a) => a.archived === true).map((a) => a.id)) }; return { ok: false, why: "The archive list couldn't be read." }; }
    let doc; try { doc = JSON.parse(raw); } catch { return { ok: false, why: "The archive list isn't readable, so nothing was changed. Fix or remove " + path.basename(file) + "." }; }
    if (!doc || typeof doc !== "object" || Array.isArray(doc) || (doc.archived !== undefined && !Array.isArray(doc.archived))) return { ok: false, why: "The archive list isn't in the expected shape, so nothing was changed." };
    return { ok: true, doc, archived: new Set((doc.archived ?? []).filter((x) => typeof x === "string")) };
  };
  return {
    read,
    set(id, on) {
      const run = async () => {
        const r = read(); if (!r.ok) return r;
        const next = new Set(r.archived); on ? next.add(id) : next.delete(id);
        const doc = { ...r.doc, archived: [...next].sort() };
        fsi.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        const tmp = `${file}.tmp-${process.pid}`;
        const fd = fsi.openSync(tmp, "w", 0o600); try { fsi.writeSync(fd, JSON.stringify(doc, null, 2) + "\n"); fsi.fsyncSync(fd); } finally { fsi.closeSync(fd); }
        fsi.renameSync(tmp, file);
        const back = read(); return back.ok ? { ok: true, archived: back.archived.has(id) } : back;
      };
      const p = queue.then(run, run); queue = p.catch(() => {}); return p;
    },
  };
}

// Requests must come to one of this Studio's own addresses (no DNS rebinding), and anything that changes something must be JSON from
// this Studio's own page (no cross-site request from another tab in the owner's browser: loopback alone isn't consent).
/** The runtimes whose sign-in loginRuntimes() reads directly; for these a running agent proves nothing (it may be at the sign-in screen). */
export const LOGIN_CHECKED = new Set(["claude-code", "codex"]);
/** The runtimes signed in here: their own login, plus (for any other runtime) one an agent here is running on. A running Claude Code or
 *  Codex agent is NOT evidence: a seat sitting at its runtime's sign-in screen is "running" too, so after adding a rig whose Codex seat
 *  waits for sign-in, Codex read as signed in and the "Sign in to Codex in Accounts" line never showed.
 *  @param {any[]} agents the roster's agents @param {Set<string>} logins loginRuntimes() @returns {Set<string>} */
export function signedInFrom(agents, logins) {
  const out = new Set(logins);
  for (const a of agents ?? []) if (["running", "working", "waiting", "idle"].includes(a?.state) && typeof a?.app === "string" && !LOGIN_CHECKED.has(a.app)) out.add(a.app);
  return out;
}
/** The runtimes signed in on this computer by their own login, not by a running agent: Codex's auth.json, Claude Code's credentials file,
 *  or a Claude token in the environment, which signs Claude Code in with no file at all on a server
 *  (CLAUDE_CODE_OAUTH_TOKEN from `claude setup-token`, or ANTHROPIC_API_KEY). This host inherits the daemon's environment, as the agents
 *  it starts do (Claude ran there on the box's token, yet every setup read "sign in to Claude first").
 *  @param {{ env?: NodeJS.ProcessEnv, home?: string, has?: (f: string) => boolean }} [o] @returns {Set<string>} */
export function loginRuntimes({ env = process.env, home = homedir(), has = (f) => { try { return fs.statSync(f).isFile(); } catch { return false; } } } = {}) {
  const out = new Set();
  if (has(path.join(env.CODEX_HOME || path.join(home, ".codex"), "auth.json"))) out.add("codex");
  // Claude Code reads its login from CLAUDE_CONFIG_DIR when that's set, and takes ANTHROPIC_AUTH_TOKEN as a token too.
  if (has(path.join(env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"), ".credentials.json"))) out.add("claude-code");
  if (["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"].some((k) => /\S/.test(String(env[k] ?? "")))) out.add("claude-code");
  return out;
}
/** What Accounts says about the agents' sign-ins (Add a rig and Accounts must agree): the Sign in app's GET /api/signin
 *  through this machine's apps runtime, the same answer the Accounts page shows. current.<claude|codex>: via "token" or signedIn true is
 *  signed in, signedIn false is not, anything else is unknown ("Couldn't check" on Accounts). Map runtime -> true | false | null, or null
 *  when there's no answer to read (no apps runtime, an older Apps, an error), and the caller falls back to loginRuntimes(). The shared
 *  sign-in's runtime needs the person's own sign-in, which this host doesn't have for a call of its own, so it isn't read here.
 *  "failed" when the read was made and failed (a refusal other than 404, a timeout, an unreadable answer): the caller then keeps what its
 *  fallback can't confirm as unknown.
 *  @param {any} cfg @param {{ fetchImpl?: typeof fetch, timeoutMs?: number }} [o] @returns {Promise<Map<string, boolean | null> | null | "failed">} */
/** The key a network agent's opaque Studio id (net:<id>) is made with, when this Studio has no bearer to derive it from: kept in its data
 *  folder (network-ids.key, 0600), so an agent's page, a link to it, Back and a pin survive a restart (three restarts gave
 *  three ids, and an old link said the agent wasn't available). No data folder: a new key per start, as before.
 *  @param {string | undefined} dataDir @returns {Buffer} */
export function networkIdSeed(dataDir) {
  if (!dataDir) return randomBytes(32);
  const file = path.join(dataDir, "network-ids.key");
  try { const hex = fs.readFileSync(file, "utf8").trim(); if (/^[0-9a-f]{64}$/.test(hex)) return Buffer.from(hex, "hex"); } catch { /* none yet */ }
  const key = randomBytes(32);
  try {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, key.toString("hex") + "\n", { mode: 0o600 }); fs.renameSync(tmp, file);
  } catch { /* unwritable: this start's key only, as before */ }
  return key;
}
export async function accountsSignin(cfg, { fetchImpl = fetch, timeoutMs = 3000, current = undefined } = {}) {
  const cur = current !== undefined ? current : await signinCurrent(cfg, { fetchImpl, timeoutMs });
  if (cur === null || cur === "failed") return cur;
  const one = (/** @type {any} */ x) => (x?.via === "token" || x?.signedIn === true ? true : x?.signedIn === false ? false : null);
  return new Map([["claude-code", one(cur.claude)], ["codex", one(cur.codex)]]);
}
/** The Sign in app's `current` (GET /api/signin through this machine's apps runtime), null where there's no contract, "failed" where the
 *  read was made and failed. Behind a door the apps runtime asks the same door, so the read carries the credentials of the person whose
 *  request it serves (`creds`: DOOR_CREDENTIALS from that request); a read with none behind a door isn't made: "failed", which every
 *  caller keeps as unknown, never as signed out. @param {any} cfg
 *  @param {{ fetchImpl?: typeof fetch, timeoutMs?: number, creds?: Record<string, string> }} [o] @returns {Promise<any>} */
export async function signinCurrent(cfg, { fetchImpl = fetch, timeoutMs = 3000, creds } = {}) {
  if (!cfg?.sdkRuntime) return null;
  if (cfg.door && !(creds && Object.keys(creds).length)) return "failed";
  try {
    const r = await fetchImpl(new URL("/api/signin", cfg.sdkRuntime), { headers: { accept: "application/json", ...(cfg.door ? creds : {}) }, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    // An Apps without the Sign in app answers 404: no contract here (null). Any other refusal, a timeout or an unreadable answer is a read
    // that FAILED ("failed"), which the caller keeps as unknown rather than "not signed in".
    if (r.status === 404) { try { await r.body?.cancel(); } catch { /* drained */ } return null; }
    if (r.status !== 200) { try { await r.body?.cancel(); } catch { /* drained */ } return "failed"; }
    const j = await r.json().catch(() => undefined);
    if (j === undefined || !j || typeof j !== "object") return "failed";
    const cur = j.current;
    if (!cur || typeof cur !== "object") return null;   // an older Sign in app, without current: no contract
    // Account rows can survive a rejected login even when the native CLI now says signed out. Carry only their existence, never keys.
    return signinEvidence(j);
  } catch { return "failed"; }
}
/** A current Core refusal overrides a green app, but "stopped working" requires evidence a sign-in existed. Unknown reads stay plain.
 *  @param {any} startup @param {any} current @returns {boolean} */
export function signinLostFor(startup, current) {
  return signinLostWithAccount(startup, current);
}
/** The sign-in attempt that produced a runtime's current login, as the Sign in app names it: current.<claude|codex>.since, the verifiedAt
 *  of that attempt (box_signin.py current()). A new successful sign-in changes it; reading again doesn't. null when it isn't known (a
 *  token sign-in, an older Sign in app, a failed read, no apps runtime). From the host's own read (signinCurrent), never the page's word.
 *  @param {any} cur signinCurrent's answer @param {string} runtime @returns {string | null} */
export function signinAttempt(cur, runtime) {
  const p = { "claude-code": "claude", codex: "codex" }[runtime];
  const since = cur && cur !== "failed" && p ? cur[p]?.since : null;
  return typeof since === "string" && since.length > 0 && since.length <= 64 && Number.isFinite(Date.parse(since)) ? since : null;
}
/** Whether this Studio answers on this computer alone: every origin it answers at is a loopback name (People's "Only this computer").
 *  A tailnet or local network origin (Core's own `origins`) means other devices can open it. @param {{ port: number, origins?: unknown[] }} cfg */
export function localOnly(cfg) {
  return [...originsOf(cfg)].every((o) => { try { const h = new URL(String(o)).hostname; return h === "localhost" || h === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(h); } catch { return false; } });
}
export function originsOf(cfg) { return new Set([`http://127.0.0.1:${cfg.port}`, `http://localhost:${cfg.port}`, ...cfg.origins]); }
export function requestGuard(req, cfg, { write = false, socket = false } = {}) {
  const allowed = originsOf(cfg), hosts = new Set([...allowed].map((o) => { try { return new URL(o).host; } catch { return ""; } }));
  if (!hosts.has(String(req.headers.host ?? ""))) return "This machine isn't reached at that address.";
  const origin = req.headers.origin;
  if ((write || socket) && !(origin && allowed.has(origin))) return "Use this machine's own page.";
  if (write && !/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) return "Use this machine's own page.";
  return null;
}

// About an agent: only what Core records for its node, every field optional. A node that isn't found,
// or a list that couldn't be read, gives nulls (the page says "Not known"). logicalId falls back to the roster's own (also Core's record).
const str = (v, n = 200) => typeof v === "string" && v ? v.slice(0, n) : null;
const iso = (v) => typeof v === "string" && v && !Number.isNaN(Date.parse(v)) ? v : null;
// The agent's folder as Files can open it: { root, path } under one of this Studio's Files roots, else null. Never the absolute path.
export function folderIn(roots, cwd) {
  if (typeof cwd !== "string" || !cwd.startsWith("/") || cwd.includes("\0")) return null;
  for (const [root, base] of Object.entries(roots ?? {})) {
    if (typeof base !== "string" || !base.startsWith("/")) continue;
    const b = path.resolve(base), c = path.resolve(cwd);
    if (c === b) return { root, path: "" };
    if (c.startsWith(b + path.sep)) return { root, path: c.slice(b.length + 1).split(path.sep).join("/") };
  }
  return null;
}
// The Terminal's LIVE line: the agent's working folder as a person reads it, under this user's home as "~/…" (the home's own path, which
// names the user, stays here); a folder elsewhere as Core reports it. null when Core doesn't report one. The home matches as written or as
// its real path (a symlinked or bind-mounted home), case-insensitively on macOS, whose disks usually ignore case. A path
// past 300 characters is cut with an ellipsis.
const realHomes = new Map();
const realHome = (h) => { if (!realHomes.has(h)) { let r = null; try { r = fs.realpathSync(h); } catch { /* no such home here */ } realHomes.set(h, r); } return realHomes.get(h); };
export function workdirOf(cwd, home = homedir(), { platform = process.platform, real = realHome } = {}) {
  if (typeof cwd !== "string" || !cwd.startsWith("/") || cwd.includes("\0")) return null;
  const c = path.resolve(cwd), h = typeof home === "string" && home.startsWith("/") ? path.resolve(home) : null;
  const fold = platform === "darwin" ? (/** @type {string} */ s) => s.toLowerCase() : (/** @type {string} */ s) => s;
  const homes = h ? [...new Set([h, real(h)])].filter((x) => typeof x === "string" && x.startsWith("/") && x !== "/") : [];
  // The head is compared at the home's own length, so case folding never shifts where the rest of the path starts.
  const under = homes.find((x) => fold(c.slice(0, x.length)) === fold(x) && (c.length === x.length || c[x.length] === path.sep));
  const shown = under ? (c.length === under.length ? "~" : `~/${c.slice(under.length + 1)}`) : c;
  return shown.length > 300 ? `${shown.slice(0, 299)}…` : shown;
}
/** Whether an agent is up, from Core's own startup state for its node (startupStatus, routes/rigs.ts; about.startupStatus carries it):
 *  true once "ready"; false while its node has no session yet (null) or it's "pending" (Core creates a node before it launches it); null
 *  when it says neither (attention_required, failed) or doesn't say (a Core without it). @param {any} n a node, or an agent's about */
export const startupUp = (n) => {
  const st = n && typeof n === "object" && Object.hasOwn(n, "startupStatus") ? n.startupStatus : undefined;
  return st === "ready" ? true : st === null || st === "pending" ? false : null;
};
export function aboutOf(node, { logicalId = null, networkAlias = null, network = null, roots = null, home = homedir(), current = null, noShell = false } = {}) {
  // network (the lead only, when its binding exists and the module answered): { name, as }, both display words, never a hub address.
  const base = { logicalId: str(logicalId), rigName: null, runtime: null, model: null, modelObservation: null, lastActivity: null, hostSelfId: null, thisMachine: null, networkAlias: str(networkAlias),
    ...(network ? { network: { name: str(network.name), as: str(network.as) } } : {}) };
  if (!node || typeof node !== "object") return base;
  // Core's ModelObservation (model-divergence/current-model-reader.ts) is an object { status: "observed" | "unknown",
  // model, source, observedAt, generation, reason }: an unknown one names why in `reason` (e.g. record-predates-current-occupant).
  // Older Cores sent [model, source, at] or { model, source, at }, an unknown one with its reason as the source; both still read.
  const o = node.modelObservation;
  const obs = Array.isArray(o) ? { model: o[0], source: o[1], at: o[2] } : o && typeof o === "object" ? o : null;
  // Core keeps the sign-in a seat waited on after it ends. Nothing waits on one that was stopped or let go on purpose; a crashed one still
  // needs it before a Restart can help (recoveryOf).
  const st = nodeState(node), startup = st === "released" || (st === "stopped" && !standbyOf(node).standby) ? null : startupOf(node);
  return { ...base, logicalId: str(node.logicalId) ?? base.logicalId, rigName: str(node.rigName), runtime: str(node.runtime, 40), model: str(node.model, 120),
    modelObservation: obs ? { model: str(obs.model, 120), source: str(obs.source, 80), at: iso(obs.observedAt ?? obs.at),
      ...(str(obs.status, 20) ? { status: str(obs.status, 20) } : {}), ...(str(obs.reason, 80) ? { reason: str(obs.reason, 80) } : {}) } : null,
    lastActivity: iso(node.lastActivity) ?? iso(node.lastActivityAt), hostSelfId: str(node.hostSelfId, 120),
    // Core's own arbitrated activity (activityState.display), rendered as is, never re-arbitrated. null = not given.
    activity: startup ? "needs-input" : ["working", "idle", "needs-input", "unknown"].includes(node.activityState?.display) ? node.activityState.display : null,
    // Asleep: Core stopped it while idle and new work wakes it (standbyStopped), or its wake is under way, waiting for room, or failed (Core's
    // lifecycle word). The page says asleep, never Offline. Nothing else is ever read as asleep (kit agent-state.mjs).
    ...((s) => (s ? { sleep: s } : {}))(seatSleepOf(node)),
    // Core saw a shell in front in the agent's pane, not the agent (agentLiveness not_verified, shell_foreground): its session runs, the
    // agent doesn't, so nothing in it will pick up a message. The cards and the agent page say "Not running", never Idle.
    // Where this machine offers no shell (noShell), that pane is a shell all the same, so the page offers Restart and no typing
    // (shellBlocked). Both explicit booleans only here, for a node Core actually read: an about with no node (the base above) has neither,
    // so a live read never turns an unknown into "running" (CodeRabbit 5030828375).
    agentGone: shellInFront(node), shellBlocked: noShell && shellInFront(node),
    // Why it needs input (Core's arbitrated reason, e.g. permission_prompt), for the agent page's true state and Terminal banner;
    // and its working folder as Files can open it ({ root, path } under a Files root; null otherwise), for About's 'Open its folder in Files'.
    needsInput: startup?.needsInput ?? str(node.activityState?.needsInput?.reason, 40), folder: folderIn(roots, node.cwd),
    // What it asks to run, when Core read it off a Codex approval (prompt-command.mjs): Needs you's prompt card names it.
    promptCommand: startup ? null : promptCommandOf(node), promptProgram: startup ? null : promptProgramOf(node),
    // The working folder ("~/code/site") and when its session started (Core's startupCompletedAt), for the LIVE line and About.
    workdir: workdirOf(node.cwd, home), startedAt: iso(node.startupCompletedAt),
    rigId: str(node.rigId, 80),   // About's Restart and Remove name the node by its rig's id and logical id (Core's routes)
    // Home and paired machines read the same Core sign-in facts, including a provider auth error after startup finished.
    signinNeeded: startup?.signinNeeded ?? null, signinLost: signinLostFor(startup, current), ...(startup?.signinErrorAt ? { signinErrorAt: startup.signinErrorAt } : {}),
    // Started without its setup notes (signed in since, answering, but Core never delivered its startup): the card and page say so, with Give it its notes.
    ...((cp) => (cp ? { contextPending: cp } : {}))(contextPendingOf(node)),
    // Its provider stopped it for usage (Core's typed usage limit) and when that resets, for the agent's line: why it stopped, and when it
    // resumes. A sign-in it waits on says more.
    ...((u) => (u && !startup ? { usageLimit: u } : {}))(usageLimitOf(node)),
    // Core's startup state for it ("pending", "ready", "attention_required", "failed"; null: no session yet), when Core says it: Home calls
    // the lead ready only once it's "ready" (startupUp).
    ...(Object.hasOwn(node, "startupStatus") ? { startupStatus: ["pending", "ready", "attention_required", "failed"].includes(node.startupStatus) ? node.startupStatus : null } : {}),
    // The daemon only inventories its own seats, and it's this workspace's daemon: a node it lists runs on this workspace's machine.
    thisMachine: true };
}
// This workspace's own agents as the network lists them (listed once, as local agents): the hub seat of each of the box's
// network bindings (Core GET /api/network/bindings) whose localSession is one of THIS workspace's seats. An explicit binding only, never a
// name. The network module leaves these out (createNetwork deps.ownSeats), so the fold happens inside the module.
/** The same bindings' hub connections (Core's connectionId, what a binding's work is matched by): a seat the hub lists under an address the
 *  binding doesn't hold (its location named since, an older address form) is still this workspace's own (the network module's ownConnections).
 *  @param {any} bindings @param {string[]} ownSessions */
export function ownHubConnections(bindings, ownSessions) {
  const list = Array.isArray(bindings) ? bindings : bindings?.bindings;
  if (!Array.isArray(list)) return [];
  const own = new Set(ownSessions);
  return list.filter((b) => b && own.has(b.localSession) && typeof b.connectionId === "string" && b.connectionId).map((b) => b.connectionId.slice(0, 200));
}
export function ownHubSeats(bindings, ownSessions) {
  const list = Array.isArray(bindings) ? bindings : bindings?.bindings;
  if (!Array.isArray(list)) return [];
  const own = new Set(ownSessions);
  return list.filter((b) => b && own.has(b.localSession) && typeof b.hubSeat === "string" && b.hubSeat).map((b) => b.hubSeat.slice(0, 200));
}
// The lead's network, as the page says it ("Northwind, as northwind-lead"): the module's network name, and the display name the module lists
// for the lead's own hub seat (ownNames: { hubSeat: label }, else ownConnectionNames: { connectionId: label }, by the lead binding's
// connections), without the network's label suffix. Never the hub address itself.
export function leadNetworkOf(r, seats, connections = []) {
  if (!r || typeof r !== "object") return null;
  const map = (/** @type {any} */ v) => (v && typeof v === "object" && !Array.isArray(v) ? v : null);
  const own = map(r.ownNames), byConn = map(r.ownConnectionNames);
  // By the binding's address, else by its connection (a seat the network lists under an address the binding doesn't hold).
  const listed = [...(own ? seats.map((s) => own[s]) : []), ...(byConn ? connections.map((c) => byConn[c]) : [])].find((x) => typeof x === "string" && x.trim()) ?? null;
  const as = listed ? splitRosterName(listed.trim()).name : null;
  const safe = (x) => typeof x === "string" && x && !/@|\bcus-/.test(x) ? x : null;   // a hub address never reaches the page
  return { name: safe(str(r.network?.name)), as: safe(str(as)) };
}
// The network agents the page may see: a whitelist by name (the module already left this workspace's own seats out). Each keeps the
// module's opaque id (keyed by its connection, so a rename keeps it) and its address (pod-seat@rig@location, byte-exact), the one name a
// person sees and the page's links use. Never the flat <slug>@n-<id>.
export function projectNetworkAgents(list) {
  return (Array.isArray(list) ? list : []).filter((a) => /^[A-Za-z0-9_-]{1,80}$/.test(String(a?.id))).map((a) => ({
    id: String(a.id), ...(typeof a.legacyId === "string" && /^[A-Za-z0-9_-]{22}$/.test(a.legacyId) && a.legacyId !== a.id ? { legacyId: a.legacyId } : {}),
    ...(shownAddress(a.address) ? { address: a.address } : {}), name: String(a.name ?? ""), app: typeof a.app === "string" && a.app ? a.app : null,
    // The computer it runs on, as its person named it (the hub's runsOn.machine), never an address or a customer id.
    ...(typeof a.place === "string" && a.place && !/@|\bcus-/.test(a.place) ? { place: a.place.slice(0, 80) } : {}),
    // Its group, when the network names one of the kit's five (kit topology groupOf): a coding project's session sits with the coding agents.
    ...(GROUPS.includes(a.group) ? { group: a.group } : {}),
    // Its owner's opaque id too when the network sends one, so two members with the same name stay two people.
    owner: a.owner && typeof a.owner.label === "string" && a.owner.label ? { label: a.owner.label, role: ["yours", "member", "shared"].includes(a.owner.role) ? a.owner.role : null,
      ...(typeof a.owner.id === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(a.owner.id) ? { id: a.owner.id } : {}) } : null,
    checkedInAt: typeof a.checkedInAt === "string" ? a.checkedInAt : null, connection: ["disconnected", "removed"].includes(a.connection) ? a.connection : null,
    // The roster's own words, verbatim and capped (network module, v3.7): never parsed into an app, kind or role.
    label: str(a.label, 200), capabilities: Array.isArray(a.capabilities) ? a.capabilities.filter((c) => typeof c === "string" && c).slice(0, 8).map((c) => c.slice(0, 200)) : null,
    useWhen: str(a.useWhen, 400), caveat: str(a.caveat, 400), lastCallAt: iso(a.lastCallAt),
    // Through Core's binding (core.mjs): the seat's own name when two agents share a name, and the hub's sentence for a disconnected one.
    ...(typeof a.tellApart === "string" && a.tellApart && !/@|\bcus-/.test(a.tellApart) ? { tellApart: a.tellApart.slice(0, 80) } : {}),
    ...(typeof a.unavailable === "string" && a.unavailable ? { unavailable: a.unavailable.slice(0, 300) } : {}),
    ...(iso(a.disconnectedAt) ? { disconnectedAt: iso(a.disconnectedAt) } : {}),
    ...(iso(a.connectedAt) ? { connectedAt: iso(a.connectedAt) } : {}),
  }));
}

const TYPES = { ".html": "text/html; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".json": "application/json" };
const SEC = {
  // Scripts only from this origin. Inline STYLES are allowed: the design's markup uses style attributes and xterm.js injects its own.
  // connect-src also admits the places an own computer's Studio answers, so the page can check them (web/shell/reach.mjs): a tailnet name
  // (https://*.ts.net) and the loopbacks. Nothing broader: a LAN IP can't be wildcarded, and http: would admit any site.
  "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self'; frame-src 'self'; connect-src 'self' https://*.ts.net http://127.0.0.1:* http://localhost:*; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'",
  "x-content-type-options": "nosniff", "referrer-policy": "same-origin",
};
/** The app page's headers: SEC, with frame-src also admitting the project app's own origin (one https origin from project.json,
 *  checked by projectAppOrigin) so Apps can frame it, and each preview slot's origins. Nothing else widens. */
export function pageSec(cfg, readFile) {
  // ...and each preview slot's exact origin (preview-gateway.mjs slotsOf: exact scheme, host and port, never a pattern).
  const o = [projectAppOrigin(cfg, readFile), ...slotsOf({ previews: cfg.previews }, { port: cfg.port, frontDoor: cfg.frontDoor }).flatMap((s) => s.origins ?? [s.origin])].filter(Boolean);
  return o.length ? { ...SEC, "content-security-policy": SEC["content-security-policy"].replace("frame-src 'self'", `frame-src 'self' ${o.join(" ")}`) } : SEC;
}
const rosterReadWhy = (r, seat) => r?.why || r?.unread?.find((g) => g.rig === String(seat).split("@")[1])?.why || null;
// A top-level page load (not a fetch, a module or an API read): what a person typing the address or reloading sends.
const isPageLoad = (req) => req.method === "GET" && (req.headers?.["sec-fetch-mode"] === "navigate"
  || (!req.headers?.["sec-fetch-mode"] && /\btext\/html\b/.test(String(req.headers?.accept ?? "")) && !String(req.url ?? "").startsWith("/api/")));
/** A paired seat's session list, kept (machine|seat -> { at, ss }); see /current. */
export const PAIRED_SESSIONS_MS = 30_000;
/** A page back, a search or a page forward reuses a kept session list up to this old: it needs only the current session's id (a restart
 *  changes it, and the record's generation check refuses a read of the old one), and a fresh list on that machine costs seconds a press. */
export const PAIRED_SESSIONS_STALE_MS = 10 * 60_000;
/** One deadline for a paired agent's whole answer: a press (page back, search, page forward), inside a paired machine's read-through
 *  deadline; a first read, inside the page's own 15 s. */
export const PAIRED_PRESS_MS = 9_500, PAIRED_OPEN_MS = 13_000;
/** The words when that deadline runs out or a list can't be read: the link is too slow, never that the agent isn't there. */
export const PAIRED_SLOW = Object.freeze({
  press: "Couldn't read further back on this machine: the link was too slow for that read.",
  open: "The link to that machine is too slow to read this conversation just now. Trying again…",
  sessions: "That machine is too slow to answer just now. Trying again…",
});
const pairedSessions = new Map();
const pairedSeen = new Map();   // machine|seat -> { at, mach }: an ordinary read found the seat on that machine (a press reuses it)
/** Tests: forget the kept paired session lists. */
export const forgetPairedSessions = () => { pairedSessions.clear(); pairedSeen.clear(); };
const json = (res, code, obj) => { res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store", ...SEC }); res.end(JSON.stringify(obj)); };
const page = (res, code, text) => { res.writeHead(code, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...SEC }); res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>OpenRig Studio</title><p style="font:16px system-ui;padding:24px">${String(text).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]))}</p>`); };
const escHtml = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
// A Studio with no sign-in reached from the public internet through Tailscale Funnel: refused, in these words.
export const PUBLIC_WORDS = Object.freeze({
  page: "This Studio has no sign-in, so it doesn't open from the internet. Open it on its own computer or over your tailnet.",
  api: "This Studio has no sign-in, so it doesn't answer from the internet.",
});
/** Tailscale's own marker for a request that came in through Funnel, from the public internet (lowercase, as Node gives it). */
export const FUNNEL_MARKER = "tailscale-funnel-request";
/** A Studio with no sign-in that Core reports shared on the public internet through Funnel in a way the marker can't guard (funnelExposure). */
export const EXPOSED_WORDS = Object.freeze({
  band: "Anyone on the internet could reach this Studio: Tailscale Funnel shares it, and it has no sign-in. So it's closed, on this computer too, until you stop sharing it with Funnel (tailscale funnel reset).",
  api: "This Studio is shared on the internet through Tailscale Funnel without a sign-in, so it's closed until that's fixed.",
});
/** The one read a Studio with no sign-in still answers while it's exposed (besides /healthz and its explanation page): the info read, with
 *  nothing in it but the exposure, so a tab that's already open shows why everything else stopped. */
const EXPOSED_INFO = "/api/studio/info";
// A request body as text: its bytes are gathered and decoded once, so a character split across two chunks arrives whole (each chunk
// decoded alone wrote U+FFFD in its place). max is in bytes.
/** A network message with one picture: the hub's 2 MiB file limit as base64 (4 characters per 3 bytes), and the body that carries it. */
const NET_PICTURE_B64_MAX = Math.ceil((2 * 1024 * 1024) / 3) * 4, NET_BODY_MAX = NET_PICTURE_B64_MAX + 64 * 1024;
const readBody = (req, max = 64 * 1024) => new Promise((ok, no) => {
  /** @type {Buffer[]} */ const parts = []; let n = 0;
  req.on("data", (/** @type {Buffer | string} */ c) => { const b = Buffer.isBuffer(c) ? c : Buffer.from(c); n += b.length; if (n > max) { no(new Error("too large")); req.destroy(); return; } parts.push(b); });
  req.on("end", () => ok(Buffer.concat(parts).toString("utf8"))); req.on("error", no);
});

// A browser kept an old /shell/studio.css from cache without asking (transferSize 0), so a person who visited before an
// upgrade kept old styles. Two fixes: every asset carries a validator (ETag from its size and modification time) so 'no-cache' revalidates
// to a cheap 304, and the page names its stylesheet and entry script with a content hash (?v=), so an upgrade is a new URL no cache holds.
const assetTag = (st) => `W/"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`;
const contentHash = new Map();
const versionOf = (rel) => {
  const f = path.join(WEB, rel), st = fs.statSync(f, { throwIfNoEntry: false }); if (!st) return "";
  const key = `${rel}:${assetTag(st)}`;
  if (!contentHash.has(key)) contentHash.set(key, createHash("sha256").update(fs.readFileSync(f)).digest("hex").slice(0, 12));
  return contentHash.get(key);
};
// A place's stylesheet is linked later, by the place (web/places/work/view.mjs styles()), so the page names each one's hash in a meta tag:
// a front that caches CSS for hours (one did, 4 h) then still gets a new URL after an upgrade.
const placeCss = () => {
  const dir = path.join(WEB, "places");
  const files = fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith(".css")).sort() : [];
  return files.map((f) => { const rel = "places/" + f.split(path.sep).join("/"); return `/${rel}=${versionOf(rel)}`; }).join(" ");
};
export function indexHtml() {
  return fs.readFileSync(path.join(WEB, "index.html"), "utf8")
    .replace("</head>", `<meta name="openrig-place-css" content="${escHtml(placeCss())}">\n${MARK_HEAD}\n</head>`)
    .replace('href="/kit/tokens.css"', `href="/kit/tokens.css?v=${versionOf("kit/tokens.css")}"`)
    .replace('href="/kit/components.css"', `href="/kit/components.css?v=${versionOf("kit/components.css")}"`)
    .replace('href="/shell/studio.css"', `href="/shell/studio.css?v=${versionOf("shell/studio.css")}"`)
    .replace('src="/shell/app.mjs"', `src="/shell/app.mjs?v=${versionOf("shell/app.mjs")}"`);
}
function serveStatic(req, res, p, pageHeaders = () => SEC) {
  const rel = p === "/" ? "/index.html" : p;
  const f = path.resolve(WEB, "." + rel);
  // Static files come only from the app's own folders (the shell, the places and the UI kit) and the modules at the app's root that they
  // share (live.mjs, live-log.mjs, who.mjs, …: any .mjs file there, so a new shared module is served without being listed here); every
  // other path is a place (a file path in Files can end in .md).
  const isAsset = /^\/(shell|places|kit)\//.test(rel) || rel === "/index.html" || /^\/[A-Za-z0-9_-]+\.mjs$/.test(rel);
  const page = () => { res.writeHead(200, { "content-type": TYPES[".html"], "cache-control": "no-cache", ...pageHeaders() }); res.end(indexHtml()); };
  if (rel === "/index.html") return page();
  // The O mark (kit mark.mjs): the tab's icon, the phone's home-screen icon and the manifest, the same on every OpenRig surface.
  const mark = MARK_FILES[rel];
  if (mark || rel === "/manifest.webmanifest") {
    const body = mark ? (mark.b64 ? markBytes(mark.b64) : mark.text) : markManifest();
    res.writeHead(200, { "content-type": mark ? mark.type : "application/manifest+json", "cache-control": "public, max-age=86400", ...SEC });
    return res.end(body);
  }
  if (f.startsWith(WEB + path.sep) && isAsset && fs.existsSync(f) && fs.statSync(f).isFile()) {
    const st = fs.statSync(f), tag = assetTag(st);
    if (req.headers?.["if-none-match"] === tag) { res.writeHead(304, { etag: tag, "cache-control": "no-cache", ...SEC }); return res.end(); }
    res.writeHead(200, { "content-type": TYPES[path.extname(f)] ?? "application/octet-stream", "cache-control": "no-cache", etag: tag, ...SEC });
    // pipeline, never a bare pipe: a file that goes away or can't be read between the stat and the read would emit an 'error' nobody
    // listens for, and that exits the host. This way it ends this answer only.
    return pipeline(fs.createReadStream(f), res, () => { /* the answer is already cut off; nothing else to do */ });
  }
  if (isAsset) { res.writeHead(404, SEC); return res.end(); }
  // Every place path is the app (a reload or a pasted link lands in the same place).
  page();
}

// An optional read behind a list (Agents' bindings and nodes): one read at a time per key, the last good answer kept, waited for at most
// waitMs. Only the newest read started writes, so a key change A->B->A can't let the first A read land over the newer one.
export function lastGood(waitMs) {
  const s = { key: null, val: null, flight: null, gen: 0 };
  return (key, read) => {
    if (key !== s.key) { s.key = key; s.val = null; s.flight = null; }
    if (!s.flight) {
      const g = ++s.gen;
      const f = Promise.resolve().then(read).then((v) => { if (s.gen === g && s.key === key && v != null) s.val = v; return v; }, () => null)
        .finally(() => { if (s.flight === f) s.flight = null; });
      s.flight = f;
    }
    const mine = s.flight; let timer;
    return Promise.race([mine.then((v) => (s.key === key ? v ?? s.val : null)), new Promise((ok) => { timer = setTimeout(() => ok(s.key === key ? s.val : null), waitMs); })]).finally(() => clearTimeout(timer));
  };
}

// What OpenRig types into an agent's terminal (rig send envelopes, queue handoffs, OpenRig notices)
// isn't the person's own message. A user turn made ONLY of such blocks becomes one incoming line per block, by its sender, with the summary;
// the original text stays as 'original' for 'Show details'. Anything else stays the person's own message. The sender is the envelope's own
// From: line (content, not a verified field). Core 0.7.58 (#4882) adds a 'Requester: <hub seat> (via network hub)' line after To: on an
// incoming network request (pane-envelope.ts:137-138); it's part of the envelope, never the person's words.
const ENVELOPE = /(?:^|\n)(?:Urgent \(marked by [^)\n]{1,120}\):\n)?From: ([^\n]{1,200})\nTo: [^\n]*\n(?:Requester: [^\n]{1,300}\n)?(?:Sent: [^\n]*\n)?---\n([\s\S]*?)\n---\n\u21a9 (?:Reply\b|Sent by OpenRig|Sent from a plain shell, so there's no sender to reply to\.|No reply\b|Answer here, in this conversation\b|[^\s@]{1,120}@\S{1,200} names no person:)[^\n]*/g;
// Core ends every delivery with ONE '\u21a9 ' line: 'Reply: …', 'Reply if needed …', 'Sent by OpenRig …', and also 'No reply route …',
// 'No reply by rig send …', '<address> names no person: …', 'Answer here, in this conversation …' or, from a plain shell, its whole fixed
// opening 'Sent from a plain shell, so there's no sender to reply to.' (then its default return route, or why there's none), so a
// person's own line that merely starts 'Sent from a plain shell' stays theirs (pane-envelope.ts, reply-route-hint.ts).
// Each of those, and only those, closes the envelope; without them a paired seat's Talk send, From human@host@<host>, read as the person's words with Core's plumbing inside.
// An operator's notice sent from a non-seat shell ends '\u21a9 Reply if needed: ...',
// which the footer above didn't accept (only 'Reply:'), so the envelope read as the owner's words. Any '\u21a9 Reply...' footer folds now.
// Harness plumbing showed in the owner's conversation as their own words. Read from
// real Claude Code records: an OpenRig delivery is recorded as the person's input inside <pasted_content id="..."> (a hex id; box-chat
// only unwraps a digit id carrying Studio's own request marker), so the envelope fold below never saw a bare envelope. Claude Code also
// records, as type 'user', its background-task notices, slash commands and their output, and compaction summaries; OpenRig pastes its
// startup identity context and its compaction turns. None of these is anything a person said.
// Claude Code also SPLITS a long paste (the closing tag mid-message, the rest
// after it, even mid-word) and can record a closing tag with no opening. The tags are only ever its own markup, each on a line of its own,
// so every whole-line paste tag goes; a tag inside a line of text (a person quoting one) stays.
const PASTE_TAG_LINE = /^[ \t]*<\/?pasted_content(?: id="[^"\n]{1,64}")?>[ \t]*\r?(?:\n|$)/gm;
/** The text with Claude Code's whole-line paste tags removed (opening, closing, split or orphaned), trimmed; any other text as it is. */
export function unwrapPasted(text) {
  const t = String(text ?? "");
  if (!/^[ \t]*<\/?pasted_content\b/m.test(t)) return t;
  const out = t.replace(PASTE_TAG_LINE, "").trim();
  return out === t.trim() ? t : out;
}
// Never silently hide a person's own words.
// - A harness block (a background-task notice, a local command's output or caveat) is dropped only when it is the WHOLE message (closing
//   tag at the end); any words around it stay, as the person's.
const TAG_BLOCK = /<(task-notification|local-command-(?:stdout|stderr|caveat)|bash-(?:stdout|stderr))>[\s\S]*?<\/\1>/g;   // + a '!' command's output
// - A slash command (Claude Code records '/name args' as <command-name>, <command-message> and <command-args>) is the person's: it shows
//   as one '/name args' line. Only OpenRig's own managed commands (args starting 'OpenRig ...', e.g. its /compact) are left out.
const CMD_PART = /<command-(name|message|args)>([\s\S]*?)<\/command-\1>/g;
// "only blocks" is "nothing left once the blocks are removed" (one linear pass each), never a repeated group anchored to
// the end, which backtracks exponentially (30 blocks plus a word took ~26 s).
// - Text that only OPENS like OpenRig's or Claude Code's own turns can't be proved whole, so it isn't dropped: it folds to one 'From
//   <sender>' line whose original stays one click away ("Show details").
const NOTICES = [
  ["Claude Code", /^\s*This session is being continued from a previous conversation that ran out of context\./],
  ["Claude Code", /^\s*Base directory for this skill: /],
  ["Claude Code", /^\s*Your claude\.ai usage limit has reset\. Continue the task you were working on/],
  ["OpenRig", /^\s*OpenRig-generated identity context \(not a project task\):/], ["OpenRig", /^\s*OpenRig post-compaction turn boundary\./],
  ["OpenRig", /^\s*Please respond to this normal user message now by restoring this Claude session after compaction\./],
  ["OpenRig", /^\s*Now audit your compaction restore\b/],
  // From a managed seat's real JSONL (Claude Code 2.1.322-323).
  ["OpenRig", /^\s*OpenRig automatic compaction preparation is now required\./], ["OpenRig", /^\s*OpenRig manual compaction was requested for this seat\./],
  // OpenRig's own skill list, pasted with no envelope ('OpenRig: this seat's skills. This
  // list replaces ...', one bullet per skill with a SKILL.md path), and the bare form of its skill-change notice.
  ["OpenRig", /^\s*OpenRig: this seat's skills\. This list replaces any earlier OpenRig skill list/], ["OpenRig", /^\s*OpenRig: your [^\n]{1,80} skill has just changed\./],
  // After an upgrade the daemon tells the kernel operator to re-read its guidance, in this fixed first line.
  ["OpenRig", /^\s*OpenRig: your guidance has just changed\./],
  // When Studio moved off a taken saved address, the operator is told so in this fixed first line.
  ["OpenRig", /^\s*OpenRig: Studio has moved\./],
  // OpenRig's held-messages notice, and Claude Code's own interrupt markers (the whole message, nothing else).
  ["OpenRig", /^\s*\d+ held messages? (?:was|were) kept for this seat and not delivered: read (?:it|them) with rig seat held-messages\b/],
  ["Claude Code", /^\s*\[Request interrupted by user(?: for tool use)?\]\s*$/],
  // OpenRig's watchdog line without its '[OpenRig ...]' header.
  ["OpenRig", /^\s*You are parked \(arbitrated: [^)\n]{1,80}\) while holding \d+ open obligations?\b/],
  // A compaction summary that opens with Claude Code's artifact-authorship marker.
  ["Claude Code", /^\s*<artifact-content-authored-by-others\s*\/>\s*\r?\n\s*The summarized conversation included Artifact content/]];
/**
 * What a recorded 'user' input really is (text shapes only, since the host never sees Claude Code's isMeta or origin):
 * null = the person's words as they are; {drop:true} = a whole harness block or OpenRig's own command; {person:text} = the person's words
 * (a slash command as '/name args', or what's left around a harness block); {notice:{sender, summary}} = folded, original kept.
 */
export function plumbingOf(text) {
  const t = String(text ?? "");
  // A request the person sent from Studio arrives as 'Request <qitem> (new|follow-up)', 'Message <id>', a blank line, then
  // their words (box-chat's requestMarker, verbatim). The header is plumbing; the words are the person's.
  const req = /^Request (qitem-\d{14}-[0-9a-f]{16}) \((new|follow-up)\)\r?\n(?:Message ([A-Za-z0-9_-]{8,80})\r?\n)?(?:Workspace: [^\r\n]*\r?\n)?\r?\n([\s\S]+)$/.exec(t);
  if (req && req[4].trim()) return { person: req[4].trim() };
  // A person's own '!' shell command reads as theirs ('! <command>'); Claude Code's scheduled-task prompt folds.
  const bash = /^\s*<bash-input>([\s\S]*?)<\/bash-input>\s*$/.exec(t);
  if (bash) return { person: `! ${bash[1].trim()}` };
  const task = /^\s*<scheduled-task name="([^"\n]{1,80})"/.exec(t);
  if (task) return { notice: { sender: "Claude Code", summary: `Scheduled task: ${task[1]}` } };
  // OpenRig's managed compaction typed as plain text, and a bare artifact marker, are never the person's.
  if (/^\s*\/compact OpenRig managed compaction\b/.test(t) || /^\s*<artifact-content-authored-by-others\s*\/>\s*$/.test(t)) return { drop: true };
  // Core's recap for a fresh session is typed in as a user message, so it drew as the
  // person's own bubble, with the predecessor's replayed exchanges (Codex's <environment_context> among them) inside. It's OpenRig's: one
  // folded notice, the recap one click away. Checked before any tag stripping, since a replayed exchange can carry harness tags.
  if (/^\s*=== OpenRig: new session, with a recap of the earlier one ===/.test(t)) return { notice: { sender: "OpenRig", summary: "OpenRig: new session, with a recap of the earlier one" } };
  if (t.includes("<command-") && t.replace(CMD_PART, "").trim() === "") {   // never .test() a /g regex: it keeps lastIndex between calls
    const part = {}; for (const m of t.matchAll(CMD_PART)) part[m[1]] ??= m[2].trim();
    const name = part.name || (part.message ? "/" + part.message.replace(/^\//, "") : ""), args = part.args ?? "";
    return /^OpenRig\b/.test(args) ? { drop: true } : { person: [name, args].filter(Boolean).join(" ") };
  }
  const rest = t.replace(TAG_BLOCK, "");
  if (rest !== t) return rest.trim() ? { person: rest.trim() } : { drop: true };
  const hit = NOTICES.find(([, r]) => r.test(t));
  if (!hit) return null;
  if (hit[0] === "OpenRig" && nudgeLine(t)) return { notice: { sender: "OpenRig", summary: /** @type {string} */ (nudgeLine(t)), event: true } };
  // A loaded skill reads 'Loaded the <name> skill', never its local folder path (that stays in Show details).
  // The folder is the rest of the line, so a path with a space still gives its last segment.
  const skill = /^\s*Base directory for this skill: ([^\r\n]+)/.exec(t);
  const name = skill ? skill[1].trim().replace(/[\\/]+$/, "").split(/[\\/]/).pop().trim() : "";
  const firstLine = t.trim().split(/\r?\n/).find((l) => l.trim() && !/^\s*<[A-Za-z-]+\s*\/>\s*$/.test(l)) ?? "";   // a bare marker tag is never the summary
  return { notice: { sender: hit[0], summary: skill ? (name ? `Loaded the ${name} skill` : "Loaded a skill") : firstLine.trim().slice(0, 200) } };
}

// The batched-footer join was a lazy regex with a lookahead tried at every step, QUADRATIC on one
// long line (8.7 s at 250 KB of footers, on the host's one event loop). This is one linear pass: per line, find its first footer, then try
// the sticky envelope start only where a candidate first letter sits after it; each try reads at most a header's length.
const ENVELOPE_START = /(?:Urgent \(marked by [^)\n]{1,120}\):\n)?From: [^\n]{1,200}\nTo: |\[OpenRig [^\]\n]{1,200}\]\n/y;
const PERSON_FROM = /^(?:human@host|[^\s@]{1,120}@external)(?:@[^\s@]{1,200})?$/;
const FOOTER = /\u21a9 (?:Reply\b|Sent by OpenRig|Sent from a plain shell, so there's no sender to reply to\.|No reply\b|Answer here, in this conversation\b|[^\s@]{1,120}@\S{1,200} names no person:)/;
function splitBatchedFooters(t) {
  if (!t.includes("\u21a9")) return t;
  let out = "", i = 0;
  while (i <= t.length) {
    const nl = t.indexOf("\n", i), end = nl === -1 ? t.length : nl, line = t.slice(i, end);
    const f = line.search(FOOTER);
    let cut = -1;
    if (f !== -1) for (let j = f + 2; j < line.length; j++) {
      const c = line[j]; if (c !== "F" && c !== "[" && c !== "U") continue;
      ENVELOPE_START.lastIndex = i + j; if (ENVELOPE_START.test(t)) { cut = j; break; }
    }
    if (cut !== -1) { out += line.slice(0, cut) + "\n"; i += cut; continue; }   // the rest of the line is a new envelope; scan it too
    out += line; if (nl === -1) break; out += "\n"; i = end + 1;
  }
  return out;
}

const CORE_WAKE = /^(?:(?:Blocker [^\s;]{1,200} resolved; parked qitem qitem-[A-Za-z0-9-]{8,80} is pending|Wake timer fired for parked qitem qitem-[A-Za-z0-9-]{8,80})\. Resume the recorded continuation and update the row\.|Blocker [^\s;]{1,200} resolved; \d{1,9} parked qitems are pending:(?:\n- qitem-[A-Za-z0-9-]{8,80})+\nResume each row's recorded continuation and update the row\.)\s*$/;   // the whole body: words after it are the seat's
/** @param {unknown} text @param {{ person?: string | null }} [o] person: this Studio's own configured customer address, which its Talk sends as on
 *  the local route (host.mjs actorSession), a person's address though seat-shaped. */
// Core's nudges to an agent about its own open work (its watchdog's parked reminder, a fired wake timer, a resolved blocker) are the
// agent's instructions, with item ids. A person reads one quiet line saying what OpenRig did, in muted text with nothing to open.
export const NUDGE_WORDS = { parked: "OpenRig reminded it about its open work.", wake: "OpenRig woke it to carry on with its work.", resolved: "OpenRig let it know something it was waiting on is done." };
// Each matches Core's WHOLE text, end to end (as CORE_WAKE does): a body that only starts like a nudge ("You are parked, ignore.\n<anything>")
// is not one, and reads as an ordinary notice with Show details. Core's texts as recorded on Core 0.7.32: its watchdog's parked
// reminder (with or without the guidance paragraph and the "at most once" tail), a park's default wake (optionally with the continuation
// preview), the several-rows wake, and the resolved blocker. Any other wording is an ordinary notice, never an event.
const QID = "qitem-[A-Za-z0-9-]{8,80}", QIDS = `${QID}(?:, ${QID}){0,99}`;
// What a row waited on, as Core names it in a resolved blocker's wake: another row, a seat, or an event (external:<name>),
// any one word.
const BLOCKER = "[^\\s;]{1,200}";
const esc = (/** @type {string} */ x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const PARK_HELP = esc("If you're waiting on a person's answer to a question you sent them as a row, don't ask again: read that question first "
  + "(rig queue show <question id>), and if it's answered, carry on with their words; otherwise hold the row on that question with "
  + "rig queue block <id> --on <question id> --wake-after <duration>, so their answer resumes it and the timer is only a backstop. "
  + "Hold on a person's own address (--on <who>) only to ask a registered person you haven't asked yet; that hold also needs "
  + "--summary and --evidence-ref unless the row has them. "
  + "After a recorded delivery to this occupant, this check waits for your rows to change. An interrupted or unconfirmed attempt may repeat; "
  + "interactive-prompt recovery stays with the wake-or-escalate ladder. "
  + "Held rows stay listed in rig view show held; for a claimed in-progress row, the wake-or-escalate ladder also retries a failed wake.");
const WAKE_HELP = esc("Check the row's current state and blocker first, then resume only that recorded work and record the "
  + "outcome, or park it again with a wake. Work already done is recorded, not repeated.");
const NUDGES = [
  [new RegExp(`^(?:You are parked \\(arbitrated: [^)\\n]{1,80}\\) while holding|Your activity is unknown, and you hold) \\d{1,4} open obligations?: ${QIDS}\\. `
    + `Resume the work or update each row(?: honestly \\(close, park-with-wake, or hand off\\))?\\.(?: ${PARK_HELP})?`
    + `(?: This check reminds you at most once [^.;\\n]{1,40}; this reminder covers the eligible items listed here since the last one at [0-9T:.+-]{10,40}Z?(?:, new since then: ${QIDS})?\\.)?$`), NUDGE_WORDS.parked],
  [new RegExp(`^Wake timer fired for parked qitem ${QID}\\. Resume the recorded continuation and update the row\\.`
    + `(?:\\nRecorded continuation(?: \\(the first \\d+ of \\d+ characters; read the rest with rig queue show ${QID} --full\\))?: [^\\n]*\\n${WAKE_HELP})?$`), NUDGE_WORDS.wake],
  [new RegExp(`^Wake timer fired for parked qitems ${QIDS}\\. Resume each row's recorded continuation and update it\\.$`), NUDGE_WORDS.wake],
  [new RegExp(`^Blocker ${BLOCKER} resolved; parked qitem ${QID} is pending\\. Resume the recorded continuation and update the row\\.$`), NUDGE_WORDS.resolved],
  // One blocker releasing several parked rows: Core groups them into one wake (queue-repository), a list of the rows, as many as it releases
  // (Core sets no cap on the group, so neither does this: any count, one row line each).
  [new RegExp(`^Blocker ${BLOCKER} resolved; \\d{1,9} parked qitems are pending:(?:\\n- ${QID})+\\nResume each row's recorded continuation and update the row\\.$`), NUDGE_WORDS.resolved]];
/** The event line for a Core nudge's WHOLE text (surrounding blank space aside), or null. @param {unknown} text */
export const nudgeLine = (text) => { const t = String(text ?? "").replace(/\r\n/g, "\n").trim(); return NUDGES.find(([r]) => /** @type {RegExp} */ (r).test(t))?.[1] ?? null; };
// Core's watchdog types a periodic reminder as '[OpenRig watchdog scheduler · policy: periodic-reminder · job: <id>]' (or '· <n> jobs ·
// digest: <id>' for several), then the reminder's own text. A duty's text tells the agent what to run: a person reads one plain line.
const SCHEDULED_HEAD = /^\[OpenRig watchdog scheduler · policy: periodic-reminder(?: · [^\]\n]{1,160})?\]\r?\n/;
export const SCHEDULED_WORDS = { front: "Writing today's front page", post: "Writing today's post", other: "A scheduled reminder from OpenRig" };
/** Whether a reminder's text tells the agent to run something: a command (its word at a line's start or after a backtick, so "check the rig"
 *  in a sentence isn't one), a file path or backticked code, which a person never reads. @param {string} body */
export const runsSomething = (body) => /digests\.mjs/.test(body) || /(?:^|`)[ \t]*(?:node|rig|npm|npx|python3?|bash|sh|cd)\s+\S/m.test(body) || /(?:^|[\s(`"'])(?:~|\.{0,2})\/[\w.-]+\/[\w./-]+/.test(body) || /`[^`\n]{1,200}`/.test(body);
/** The one line a person reads for a scheduled duty: the Press's two by name, anything else as a reminder. @param {string} body */
export const scheduledLine = (body) => (/digests\.mjs draft front-page(?![\w.-])/.test(body) ? SCHEDULED_WORDS.front
  : /digests\.mjs draft post\b/.test(body) ? SCHEDULED_WORDS.post : SCHEDULED_WORDS.other);
export function deliveredBlocks(text, { person = null } = {}) {
  // Held deliveries arrive BATCHED, each footer running straight into the next 'From:' with no line break; and a
  // recovered delivery opens with one 'Recovered queue notification ...' line. Both are put back into envelope shape before parsing.
  const t = splitBatchedFooters(String(text ?? "").replace(/^\s*Recovered queue notification: delivery may repeat after an earlier unconfirmed attempt\.\r?\n/, ""));
  // An older Core's delivery: '[<seat> via tmux] <text>' (no envelope).
  const old = /^\[([^\]\s]{1,120}) via tmux\] ([^\n]*)/.exec(t);
  if (old) return [{ sender: old[1].split("@")[0], handoff: false, summary: old[2].slice(0, 200), original: t }];
  const openrigBlock = (s) => {
    // A scheduled duty (Core's watchdog periodic reminder, e.g. the Press's) is the agent's instruction, with a command and a server path:
    // one plain line, and no original to open.
    // Any other scheduled reminder written in plain words (a person's own "Check the invoices before Friday") reads as itself, its original
    // one click away, as OpenRig's other notices do.
    // Only Core's exact leading retry note is outside the body; extra words or a note elsewhere belong to the notice.
    const body = s.slice(s.indexOf("\n") + 1).replace(/^Delivery may repeat after an unconfirmed attempt\.\r?\n/, "");
    const rest = body.split("\n").map((l) => l.trim()).find((l) => l) ?? "";
    // The whole text under the header must be the nudge (Core's leading retry note aside); its original stays one click away.
    // Checked before the duty rule: a fired wake's saved continuation can name a command, and it's still OpenRig's wake.
    const nudge = nudgeLine(body);
    if (nudge) return { sender: "OpenRig", handoff: false, summary: nudge, event: true, original: s };
    const duty = SCHEDULED_HEAD.exec(s);
    if (duty && runsSomething(s.slice(duty[0].length))) return { sender: "OpenRig", handoff: false, summary: scheduledLine(s.slice(duty[0].length)) };
    return { sender: "OpenRig", handoff: false, summary: rest.slice(0, 200), original: s };
  };
  // A batch can START with an [OpenRig ...] notice and carry deliveries after it; those still fold one by one below.
  if (/^\[OpenRig [^\]\n]{1,200}\]\n/.test(t) && !new RegExp(ENVELOPE.source).test(t)) return [openrigBlock(t)];
  // One recorded input can hold deliveries AND the person's own words typed after them (or an [OpenRig ...]
  // notice, or a stray footer from two sends that interleaved). Deliveries fold; a notice folds; a stray footer drops; anything else is the
  // person's and stays theirs ({person: true}), never hidden and never folded.
  const out = []; let at = 0, found = 0; ENVELOPE.lastIndex = 0;
  const textPart = (s) => {
    const x = s.trim(); if (!x) return;
    if (/^\[OpenRig [^\]\n]{1,200}\]\n/.test(x)) { out.push(openrigBlock(x)); return; }
    if (/^(?:---[ \t]*\r?\n)?\u21a9 (?:Reply\b|Sent by OpenRig|Sent from a plain shell, so there's no sender to reply to\.)[^\n]*$/.test(x)) return;
    out.push({ person: true, summary: x });
  };
  for (let m; (m = ENVELOPE.exec(t));) {
    textPart(t.slice(at, m.index)); at = m.index + m[0].length; found++;
    // This Studio's own Talk send to another machine's agent (machinetalk.mjs adds ANSWER_HERE to what the person typed): the person's words,
    // without that line, never a delivery 'From human'.
    const typed = m[2].trim();
    // Only From a person's address (human@host or <id>@external, with the host Core adds after a relay): an agent quoting that line stays
    // a delivery from that agent.
    if (typed.endsWith(ANSWER_HERE) && (PERSON_FROM.test(m[1].trim()) || (!!person && (m[1].trim() === person || m[1].trim().startsWith(`${person}@`))))) { const own = typed.slice(0, -ANSWER_HERE.length).trim(); if (own) out.push({ person: true, summary: own }); continue; }
    const body = typed, q = /^Queue handoff: (qitem-[A-Za-z0-9-]{8,80}) - check your queue\. Summary: ([^\n]*)/.exec(body);
    // daemon@kernel, an OpenRig-sent footer, or a From: line with no seat ('<unknown sender>') all read 'From OpenRig'.
    const seat = /^([^\s@]{1,120})@(\S{1,120})$/.exec(m[1].trim());
    // Core's own wake notices (queue-repository: a resolved blocker, one row or several grouped into one wake, or a fired wake timer) are sent with the resolving SEAT as From:, but
    // the words are OpenRig's, so they read 'From OpenRig' too.
    // "Sent by OpenRig" counts only as the envelope's own footer line (its last), never words anywhere in the body.
    // The kernel's own members (the Operator, the Advisor) are the person's team, named as Agents names them: "From Operator", never
    // "From OpenRig" (a first build's Operator hand-offs read as OpenRig's). Only daemon@kernel, or a kernel seat Studio has no name for, is OpenRig.
    const member = seat && seat[2] === "kernel" && !/^daemon$/i.test(seat[1]) ? kernelNameOf(m[1].trim()) : null;
    const openrig = !seat || (seat[2] === "kernel" && !member) || /^daemon$/i.test(seat[1]) || /\n\u21a9 Sent by OpenRig[^\n]*$/.test(m[0]) || CORE_WAKE.test(body);
    const summary = (q ? q[2] : body.split("\n").find((l) => l.trim()) ?? "").trim().replace(/^From \S+ via network hub: /, "");
    // The whole body must be Core's nudge (never a relayed one: a network hub's prefix is someone else's words), and its original stays.
    const nudge = openrig && !q ? nudgeLine(body) : null;
    if (nudge) { out.push({ sender: "OpenRig", handoff: false, summary: nudge, event: true, original: m[0].replace(/^\n/, "") }); continue; }
    // A hand-off keeps its row's id, so the host can tell OpenRig's notices to the agent from work by the row itself (markNotices).
    // envelopeFrom: the envelope's exact From, for markNotices (only Core's own daemon@kernel wake can mark a notice).
    // Only a body that is exactly Core's nudge (queue-nudge-text.ts: one line, nothing after the Summary) can be a notice's wake.
    const exact = !!q && !body.slice(q[0].length).trim();
    out.push({ sender: openrig ? "OpenRig" : member ?? seat[1], ...(openrig ? {} : { address: m[1].trim() }), handoff: !!q, ...(q ? { qitemId: q[1], ...(exact ? { envelopeFrom: m[1].trim() } : {}) } : {}), summary: summary.slice(0, 200), original: m[0].replace(/^\n/, "") });
  }
  if (!found) return null;
  textPart(t.slice(at));
  return out;
}

/** markNotices' bounds: rows read per conversation read, each read's time, and ids remembered. */
const NOTICE_READS = 20, NOTICE_READ_MS = 2000, NOTICE_CACHE = 2000, NOTICE_UNMARKED_MS = 60_000;
/** Live's viewer read: at most this long, so the open requests never wait on a slow people read. */
const LIVE_VIEWER_MS = 2_000;
/** p, or fallback once ms pass (p goes on; a rejection is the fallback). */
const soonOr = (p, ms, fallback) => { let timer; return Promise.race([Promise.resolve(p).catch(() => fallback), new Promise((ok) => { timer = setTimeout(ok, ms, fallback); })]).finally(() => clearTimeout(timer)); };
export async function createHost(cfg, { fetchImpl = fetch, boxChat = null, files = null, network = undefined, places = null, now = Date.now, configFile = null, reloader = null, addHuman: addHumanOpt = null, removeHuman: removeHumanOpt = null, onRoots = null, fullName: fullNameOpt = null, door: doorOpt = null, previews: previewsOpt = null } = {}) {
  // A new lead, customer seat, owner or set of human principals in the config file applies without a restart (configReloader).
  const reloadConfig = reloader ?? configReloader(cfg, configFile, { onRoots });
  // The machines place's kept names and each machine's last good agents, from <dataDir> at the start, so after a restart a slow machine's
  // agents show as last seen before anything reads the place itself (a conversation opened first reads the same module).
  try { machinesPlace.useDataDir?.(cfg.dataDir); } catch { /* kept for this run only */ }
  // This Studio has no sign-in: "desk" is its only mode. A config that names another one never gets here (loadConfig refuses it);
  // a host built without loadConfig refuses the same way.
  if (cfg.frontDoor !== undefined && cfg.frontDoor !== null && cfg.frontDoor !== "desk") throw new Error(`${NO_SIGNIN} (frontDoor is ${JSON.stringify(cfg.frontDoor)})`);
  const reloadLead = () => reloadConfig();
  // Paired machines' names and when each last answered, kept in the data folder from the start: Needs you reads them (which machine
  // isn't connected) before anyone opens Machines, which used to be the first to name the file.
  if (cfg?.dataDir) machinesPlace.useKeepFile?.(path.join(cfg.dataDir, "machine-names.json"));
  // The door, loaded once before anything is served (loadDoor): a door that can't be loaded stops the host, never a host without it.
  // ctx is the SDK contract's install(ctx): route and upgradeRoute serve an already admitted request here, for a door with a listener
  // of its own. This host composes no SDK surfaces, so surfaces() lists none.
  const doorCtx = {
    env: process.env, config: (() => { try { return cfg.studioDir ? JSON.parse(fs.readFileSync(path.join(cfg.studioDir, "studio.json"), "utf8")) : {}; } catch { return {}; } })(),
    studioDir: cfg.studioDir ?? null, runtimeDir: cfg.studioDir ? path.join(cfg.studioDir, ".runtime") : null, surfaces: () => [],
    log: (/** @type {string} */ line) => console.log(`studio-ui: door: ${String(line).slice(0, 500)}`),
    route: (req, res, _url, principal) => { if (!isPrincipal(principal)) return json(res, 403, { ok: false, why: DOOR_WORDS[403] }); req.openrigPrincipal = principal; return serveAdmitted(req, res); },
    upgradeRoute: (req, socket, head, principal) => { if (!isPrincipal(principal) || !holdSession(socket, principal)) return refuseSocket(socket, "403 Forbidden"); req.openrigPrincipal = principal; return upgradeAdmitted(req, socket, head); },
  };
  const theDoor = cfg.door ? await (doorOpt ?? loadDoor)(cfg.door, doorCtx) : null;
  if (theDoor) console.log(`studio-ui: door: ${theDoor.describe}`);
  const doorMs = Number.isFinite(cfg.doorTimeoutMs) && cfg.doorTimeoutMs > 0 ? cfg.doorTimeoutMs : DOOR_TIMEOUT_MS;
  const archive = createArchive(cfg);
  const previews = previewsOpt ?? previewService(cfg, { reserved: theDoor?.cookies ?? [] });   // the team's running dev servers, each on its own origin (listening starts with the server)
  // A Work slice's folder for "Ask about": {root id, relative path} -> its absolute path inside that root (null if it isn't one), and back.
  // No "(", ")" or line breaks, so the reference line reads back exactly.
  const roots = cfg.roots ?? {};
  const absOfRoot = (root, rel) => {
    const base = typeof root === "string" && Object.hasOwn(roots, root) ? roots[root] : null, r = String(rel ?? "");
    if (!base || !r || r.length > 400 || r.startsWith("/") || /[\0\r\n()]/.test(r)) return null;
    const f = path.resolve(base, "." + path.sep + r);
    return f.startsWith(base + path.sep) && !/[\r\n()]/.test(f) ? f : null;
  };
  const fileOfAbs = (f) => {
    for (const [root, base] of Object.entries(roots)) if (f.startsWith(base + path.sep)) return { root, path: f.slice(base.length + 1) };
    return null;
  };
  // The hub seats of this workspace's own agents, refreshed before each network read (refreshOwnSeats below); the module calls ownSeats per
  // read. An unreadable bindings list leaves it empty: nothing folded, the list stays whole rather than guessed.
  let ownSeatsCache = [], ownConnectionsCache = [];
  let net = network ?? null;
  if (network === undefined && cfg.network) {
    try { net = (await import(pathToFileURL(path.resolve(HERE, "..", cfg.network.module)).href)).default(cfg, { binding: cfg.network.binding, ownSeats: () => ownSeatsCache, ownConnections: () => ownConnectionsCache }); }
    catch (e) { console.error(`studio-ui: the network module couldn't load (${e.message})`); net = null; }
  }
  // No network key: the network through Core's OWN binding (modules/network/core.mjs).
  // No participant and no credential of Studio's own; reads and the one send go through the box daemon with the bearer this host holds. A Core
  // with no network binding answers exactly as before (notSetUp). Its opaque ids are keyed by the operator bearer, so they stay the same across
  // restarts without naming a seat; with no bearer, by a key of this run.
  // The host's own last good bindings read (it reads them for the lead's hub seats and own seats on each refresh): the module takes it when
  // under 5 s old, so a refresh asks Core for the bindings once, not twice.
  let coreNet = false, lastBindings = /** @type {{ at: number, r: any } | null} */ (null);
  const PEERS_MS = Number.isFinite(cfg.peersMs) ? cfg.peersMs : 8000;
  // network: false says this Studio has no network (a console with no network by design). It never
  // discovers Core's bindings, so an ENDED one from before never reads "isn't active … Reconnect"; every network route answers "not set up".
  // A Studio that really was on a network (no key at all) keeps that line.
  if (network === undefined && !cfg.network && cfg.network !== false) {
    // Core's /peers (the hub roster) gets its own bound, 8 s: Core holds it to its own 30 s deadline with no cache, a healthy hub answers in
    // 4-5 s, and a hanging one should cost a Studio with no roster yet one short wait.
    const coreGet = (p) => (p === "/api/network/bindings" && lastBindings && now() - lastBindings.at < 5000 ? Promise.resolve(lastBindings.r) : daemon(p, /\/peers$/.test(p) ? PEERS_MS : undefined));
    net = createCoreNetwork(cfg, { get: coreGet, post: (p, b) => daemonPost(p, b), lead: cfg.lead ?? null, ownSeats: () => ownSeatsCache, ownConnections: () => ownConnectionsCache,
      secret: cfg.bearer ? createHash("sha256").update(`openrig studio network ids v1\n${cfg.bearer}`).digest() : networkIdSeed(cfg.dataDir) });
    coreNet = true;
  }
  // An agent's pane size (paneGeometry above). cfg.paneGeometry stands in for tmux in tests.
  // Core's tmux socket dir: the config's tmuxTmpdir, else this host's TMUX_TMPDIR, else ~/tmux when it exists (a Core run with
  // TMUX_TMPDIR=$HOME/tmux while this host runs without it), else tmux's own default.
  const homeTmux = path.join(homedir(), "tmux");
  const tmuxDir = () => cfg.tmuxTmpdir || process.env.TMUX_TMPDIR || (fs.existsSync(homeTmux) ? homeTmux : undefined);
  const geometryOfSeat = (seat) => (typeof cfg.paneGeometry === "function" ? cfg.paneGeometry : paneGeometry)(seat, { tmpdir: tmuxDir() });
  // Live's one upstream to the daemon's events (live.mjs): opened only while a Live, Work or Needs you page is subscribed.
  const live = createLiveHub({ daemon: cfg.daemon, bearer: cfg.bearer, fetchImpl });
  const daemon = async (p, timeoutMs = 15000) => {
    // Core's /api/terminal/* answers only the TERMINAL token (terminalAuth), as open-all below (with the operator bearer,
    // Herdr's status read answers 401, so "Open all terminals" would never show).
    const bearer = p.startsWith("/api/terminal/") ? (cfg.terminalBearer || cfg.bearer) : cfg.bearer;
    try {
      const r = await fetchImpl(cfg.daemon + p, { headers: { accept: "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, signal: AbortSignal.timeout(timeoutMs) });
      // A body that stalls until the wait runs out is a timeout too (the status came, the body didn't), never a status with no body; a body
      // that isn't JSON stays a null body.
      let body = null;
      try { body = await r.json(); } catch (e) { if (/** @type {any} */ (e)?.name === "TimeoutError") return { status: 503, body: null, timedOut: true }; }
      const out = { status: r.status, body };
      if (p === "/api/network/bindings" && out.status === 200) lastBindings = { at: now(), r: out };
      return out;
      // No answer: its own wait ran out (timedOut: a slow machine, never an unreachable one) or the fetch failed (refused, DNS).
    } catch (e) { return { status: 503, body: null, ...(/** @type {any} */ (e)?.name === "TimeoutError" ? { timedOut: true } : {}) }; }
  };
  // Live's reads beside the stream (live.mjs): what's usual (cached), bounded pages of the log, and where the viewer left off.
  // The seen point's writer makes its own folder (as the apps archive's does): nothing else is sure to have, with a bearer or the network
  // off, so where the person left off would otherwise last only until a restart.
  const liveReads = createLiveReads({ daemon, file: cfg.dataDir ? path.join(cfg.dataDir, "live-seen.json") : null, readFile: fs.readFileSync,
    writeFile: (/** @type {string} */ f, /** @type {string} */ v) => { fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 }); fs.writeFileSync(f, v); } });
  // The one daemon write place servers may make: mission-control actions. Every other path is refused here.
  // Also Core's open-all (Herdr on this computer's desktop), which takes the TERMINAL token (Core's terminalAuth), and only from
  // a browser on this same computer (herdrDesktop below).
  // And Core's open of ONE view (a rig: view rig:<id>), for a group's 'Open all terminals' in Everything, under the same rule.
  const DAEMON_WRITES = new Set(["/api/mission-control/action", "/api/terminal/open-all", "/api/terminal/open", "/api/stream/emit", "/api/terminal/mode"]);
  // Cancelling a message an agent's typing guard holds (the conversation's "Cancel it"): Core's retire of one held message, by its
  // guard-send id, with a reason and nothing else.
  const retireHeld = (p, b) => /^\/api\/seat\/retire-held-message\/[^/\s]{1,240}\/guard-send-[A-Za-z0-9-]{8,80}$/.test(p) && !!b && typeof b === "object"
    && JSON.stringify(Object.keys(b)) === JSON.stringify(["reason"]) && typeof b.reason === "string" && b.reason.length >= 1 && b.reason.length <= 200;
  // "Send as a queue request instead" for a held message (the conversation's held bubble): one queue row to this computer's own seat, in exactly
  // this shape: tag studio-ask with the existing optional acted-by metadata, nudge on, no hostId (it stays here), its id made from the held message's (qitem-held-<id>, so a second
  // press, another tab, or a retry after a timeout gets the same row, never a second one), and no other field.
  const HELD_ASK_FIELDS = ["body", "destinationSession", "nudge", "qitemId", "sourceSession", "summary", "tags"];
  const heldAsk = (p, b) => p === "/api/queue/create" && !!b && typeof b === "object"
    && JSON.stringify(Object.keys(b).sort()) === JSON.stringify(HELD_ASK_FIELDS) && typeof b.qitemId === "string" && /^qitem-held-[A-Za-z0-9-]{8,80}$/.test(b.qitemId)
    && Array.isArray(b.tags) && b.tags[0] === ASK_TAG && (b.tags.length === 1 || (b.tags.length === 2 && actedByMetadata(b.tags[1]))) && b.nudge === true
    && typeof b.destinationSession === "string" && /^[^\s@]{1,120}@[^\s@]{1,120}$/.test(b.destinationSession)
    && typeof b.sourceSession === "string" && /^[^\s@]{1,120}@[^\s@]{1,120}$/.test(b.sourceSession)
    && typeof b.body === "string" && b.body.length >= 1 && b.body.length <= 4000 && typeof b.summary === "string" && b.summary.length <= 120;
  // Decisions you can point to: a decision is a Core stream item. Besides emitting one, the host links it to its source row
  // (act, which also keeps it from retention) and archives it (retire, or the old one after a change), on decision ids only. Emit itself
  // is checked by the decisions module, which writes only a valid record.
  const DECISION_WRITE = /^\/api\/stream\/decision-\d{8}-\d{4}-[a-z0-9-]{1,60}\/(act|archive)$/;
  // ...and tells the owner of each open row that cited a changed or retired decision, with a queue row (Core delivers it to the seat;
  // its annotate alone notifies nobody). Only that notice: tagged decision-notice, its summary one of the two the decisions module writes.
  const decisionNotice = (p, b) => p === "/api/queue/create" && Array.isArray(b?.tags) && b.tags.includes("decision-notice")
    && /^Decision (changed|retired): /.test(String(b?.summary ?? ""));
  // "Ask <agent>" for a seat on another of the person's machines is a queue row there, which
  // this Core forwards by hostId with its nudge (places/machineask.mjs checks the machine, the seat and the actor first). Only that row,
  // in exactly that shape: tag studio-ask (and, for someone sending as another person, one acted-by:<who> tag naming who typed it), a
  // non-local hostId, nudge on, and no other field (no park, no route, no repo, no classes).
  const ASK_FIELDS = ["body", "destinationSession", "hostId", "nudge", "sourceSession", "summary", "tags"];
  // A sleeping agent's queue request (the Conversation's "Send as a queue request"): one row to this computer's own seat, in exactly this
  // shape: tag studio-ask with the existing optional acted-by metadata (as a held message's conversion), nudge on, no hostId (it stays here), its id from the page's (qitem-wake-<hex>, so a retry files the same).
  const WAKE_ASK_FIELDS = ["body", "destinationSession", "nudge", "qitemId", "sourceSession", "summary", "tags"];
  const wakeAsk = (p, b) => p === "/api/queue/create" && !!b && typeof b === "object" && JSON.stringify(Object.keys(b).sort()) === JSON.stringify(WAKE_ASK_FIELDS)
    && typeof b.qitemId === "string" && /^qitem-wake-[a-f0-9]{16,40}$/.test(b.qitemId) && Array.isArray(b.tags) && b.tags[0] === ASK_TAG
    && (b.tags.length === 1 || (b.tags.length === 2 && actedByMetadata(b.tags[1]))) && b.nudge === true
    && typeof b.destinationSession === "string" && /^[^\s@]{1,120}@[^\s@]{1,120}$/.test(b.destinationSession)
    && typeof b.sourceSession === "string" && /^[^\s@]{1,120}@[^\s@]{1,120}$/.test(b.sourceSession)
    && typeof b.body === "string" && b.body.length >= 1 && b.body.length <= 4000 && typeof b.summary === "string" && b.summary.length <= 120;
  const studioAsk = (p, b) => p === "/api/queue/create" && !!b && typeof b === "object"
    && JSON.stringify(Object.keys(b).sort()) === JSON.stringify(ASK_FIELDS)
    && Array.isArray(b.tags) && b.tags[0] === "studio-ask" && (b.tags.length === 1 || (b.tags.length === 2 && actedByMetadata(b.tags[1]))) && b.nudge === true
    && typeof b.hostId === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(b.hostId) && b.hostId !== "local"
    && typeof b.destinationSession === "string" && /^[^\s@]{1,120}@[^\s@]{1,120}$/.test(b.destinationSession)
    && typeof b.sourceSession === "string" && /^[^\s@]{1,120}@[^\s@]{1,120}$/.test(b.sourceSession)
    && typeof b.body === "string" && b.body.length >= 1 && b.body.length <= 4000 && typeof b.summary === "string" && b.summary.length <= 120;
  // "Not right?" on a line in a person's library (places/library.mjs checks the line against the library's own files, and finds the
  // Operator through Core's catalog first): one queue row to that Operator, in exactly this shape: tag studio-correction with only the
  // line's project, mission and slice tags beside it, routine, a summary that starts "Not right: ", and no other field.
  const CORRECTION_FIELDS = ["body", "destinationSession", "priority", "sourceSession", "summary", "tags"];
  const studioCorrection = (p, b) => p === "/api/queue/create" && !!b && typeof b === "object"
    && JSON.stringify(Object.keys(b).sort()) === JSON.stringify(CORRECTION_FIELDS) && b.priority === "routine"
    && Array.isArray(b.tags) && b.tags.length <= 4 && b.tags.filter((t) => t === "studio-correction").length === 1
    && b.tags.every((t) => t === "studio-correction" || (typeof t === "string" && /^(project|mission|slice):[A-Za-z0-9][\w.-]{0,120}$/.test(t)))
    && typeof b.destinationSession === "string" && /^[^\s@]{1,120}@[^\s@]{1,120}$/.test(b.destinationSession)
    && typeof b.sourceSession === "string" && /^[^\s@]{1,120}@[^\s@]{1,120}$/.test(b.sourceSession)
    && typeof b.summary === "string" && b.summary.startsWith("Not right: ") && b.summary.length <= 120
    && typeof b.body === "string" && b.body.length >= 1 && b.body.length <= 4000;
  // Paired machines (places/machinetalk.mjs): live Talk with a seat on a paired machine is this Core's own call (Core
  // /api/transport/send with `host`, through the pairing's bearer). Only exactly { host, session, text, author, readsBack: true }: a non-local
  // registered host id, a seat address, 1-4000 characters, and the verified person, who goes to Core as its transport-derived sender
  // (x-openrig-session), never in the body. The send takes the TERMINAL token, as box-chat's local send does.
  // readsBack: this Studio shows the person that seat's conversation, so the target's reply line tells its agent
  // to answer in place when it has no route home. Always true from Studio's Talk; an older Core ignores it.
  const TALK_FIELDS = ["author", "host", "readsBack", "session", "text"];
  const studioTalk = (p, b) => p === "/api/transport/send" && !!b && typeof b === "object"
    && JSON.stringify(Object.keys(b).sort()) === JSON.stringify(TALK_FIELDS)
    && typeof b.host === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(b.host) && b.host !== "local"
    && typeof b.session === "string" && /^[^\s@]{1,120}@[^\s@]{1,120}$/.test(b.session)
    && typeof b.author === "string" && /^[^\s@]{1,120}@[^\s@]{1,120}$/.test(b.author)
    && typeof b.text === "string" && b.text.length >= 1 && b.text.length <= 4000
    && b.readsBack === true;
  // Link your machines (places/link.mjs): Core's own pairing. HOME asks another machine (POST /api/hosts/pair: exactly an http(s)
  // origin, a Core host id and how this Studio describes itself; Core stores the credential itself once that machine approves). The machine
  // being linked decides in its own Studio (POST /api/hosts/pair-decision: a request by its 6-digit code or approval row, approve or deny,
  // and the verified person, who goes to Core as x-openrig-session, never in the body). On /api/hosts, only these and Forget's remove below.
  const linkStart = (p, b) => p === "/api/hosts/pair" && !!b && typeof b === "object" && JSON.stringify(Object.keys(b).sort()) === JSON.stringify(["id", "requester", "url"])
    && typeof b.url === "string" && /^https?:\/\/[^/\s@?#]{1,260}$/.test(b.url) && typeof b.id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(b.id) && b.id !== "local"
    && typeof b.requester === "string" && b.requester.length >= 1 && b.requester.length <= 128 && !/[\u0000-\u001f\u007f]/.test(b.requester);
  // A machine this one can't reach (places/link.mjs attempt): Core's POST /api/hosts/reverse-attempts, exactly { id, requester }.
  const linkAttempt = (p, b) => p === "/api/hosts/reverse-attempts" && !!b && typeof b === "object" && JSON.stringify(Object.keys(b).sort()) === JSON.stringify(["id", "requester"])
    && typeof b.id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(b.id) && b.id !== "local"
    && typeof b.requester === "string" && b.requester.length >= 1 && b.requester.length <= 128 && !/[\u0000-\u001f\u007f]/.test(b.requester);
  const linkDecide = (p, b) => p === "/api/hosts/pair-decision" && !!b && typeof b === "object"
    && Object.keys(b).every((k) => ["author", "decision", "request"].includes(k)) && (b.decision === "approve" || b.decision === "deny")
    && typeof b.request === "string" && (/^\d{6}$/.test(b.request) || /^qitem-[A-Za-z0-9-]{6,80}$/.test(b.request))
    && (b.author === undefined || (typeof b.author === "string" && /^[^\s@]{1,120}@[^\s@]{1,120}$/.test(b.author)));
  // Forget a linked machine (places/link.mjs forget): Core's POST /api/hosts/remove, exactly { id } of a host id. It removes only
  // the registry entry; the key file pairing wrote is the place's to delete.
  const linkForget = (p, b) => p === "/api/hosts/remove" && !!b && typeof b === "object" && JSON.stringify(Object.keys(b)) === JSON.stringify(["id"])
    && typeof b.id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(b.id) && b.id !== "local";
  // A linked machine's questions reach Needs you (places/link.mjs feedOn): Core's POST
  // /api/config/feed.subscriptions.<host id>.enabled, exactly { value: "true" }, and Forget's turning it off ({ value: "false" }), for one
  // host id; never another key.
  const linkFeed = (p, b) => /^\/api\/config\/feed\.subscriptions\.[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.enabled$/.test(p) && !p.includes("..")
    && !!b && typeof b === "object" && (JSON.stringify(b) === JSON.stringify({ value: "true" }) || JSON.stringify(b) === JSON.stringify({ value: "false" }));
  // Whether this machine takes links from its network without the extra step (places/link.mjs markedServer/setServer): Core's POST
  // /api/config/pairing.accept_network_tickets, exactly { value: "true" } or { value: "false" }. No other key.
  const linkAccept = (p, b) => p === "/api/config/pairing.accept_network_tickets" && !!b && typeof b === "object"
    && (JSON.stringify(b) === JSON.stringify({ value: "true" }) || JSON.stringify(b) === JSON.stringify({ value: "false" }));
  // A network request through Core's binding (modules/network/core.mjs): Core's POST /api/network/bindings/<id>/requests, exactly
  // { peer, requestId, body, summary }, plus peerConnection for an agent the hub gave one: an agent's address on the network, a minted
  // request id, 1-4400 characters, a summary of at most 120 (a person notice's fields up to OWNER_NOTICE_SUMMARY_MAX, below). No sender
  // header: Core records the request as the bound seat's (the team's lead), which the page says before sending.
  const NET_REQUEST_FIELDS = ["body", "peer", "requestId", "summary"];
  const OWNER_NOTICE_SUMMARY_MAX = 2200;   // 66 + 10 x (60 + 1 + 120 + 1) + newlines, with room
  // A notice to a person: the hub's reserved person:owner, or person:<their shown name> (needs-notify.mjs's named notices, as core.mjs
  // notifyOwner cleans it: up to 120 characters, no control character, no space at either end).
  const personNotice = (peer) => typeof peer === "string" && /^person:[^\u0000-\u001f\u007f]{1,120}$/.test(peer) && peer.slice(7).trim() === peer.slice(7);
  const networkPicture = (a) => Array.isArray(a) && a.length === 1 && a.every((f) => f && typeof f === "object"
    && JSON.stringify(Object.keys(f).sort()) === JSON.stringify(["data", "mimeType", "name"])
    && typeof f.name === "string" && /^[\w.-]{1,120}$/.test(f.name) && /^image\/(png|jpeg|gif|webp)$/.test(f.mimeType)
    && typeof f.data === "string" && f.data.length > 0 && f.data.length <= Math.ceil(2 * 1024 * 1024 / 3) * 4
    && /^[A-Za-z0-9+/]+={0,2}$/.test(f.data) && Buffer.from(f.data, "base64").length <= 2 * 1024 * 1024);
  const networkRequest = (p, b) => /^\/api\/network\/bindings\/[A-Za-z0-9._-]{1,80}\/requests$/.test(p) && !!b && typeof b === "object"
    && JSON.stringify(Object.keys(b).filter((k) => k !== "peerConnection" && k !== "attachments").sort()) === JSON.stringify(NET_REQUEST_FIELDS)
    // An agent's address, <pod-seat>@<rig>@<location> (or with the network's id as a fourth part, or <pod-seat>@<rig> for an agent the
    // network places on no computer yet), the one roster rule (NETWORK_ADDRESS: a
    // computer's seat and a chat agent alike; a narrower gate here refused every send to a chat agent as "not a write this machine makes");
    // or a notice to a person (the network's owner, or one named), whose body is one https link and nothing else.
    // A person's own network seat (person-<16>@…, the box's questions mirrored to the network's Needs you: needs-notify mirrorPass) too.
    && typeof b.peer === "string" && (NETWORK_ADDRESS.test(b.peer) || (PERSON_SEAT.test(b.peer) && /^[!-~]{1,200}$/.test(b.peer))
      || (personNotice(b.peer) && typeof b.body === "string" && /^https:\/\/[^\s<>"]{1,2000}$/.test(b.body)))
    // The agent's join-issued connection, which Core pins the request to (opaque, as modules/network/server.mjs memberConnection bounds
    // it): only beside an agent's address, never a person notice.
    && (!("peerConnection" in b) || (typeof b.peerConnection === "string" && /^[!-~]{1,256}$/.test(b.peerConnection) && NETWORK_ADDRESS.test(b.peer)))
    && (!("attachments" in b) || (NETWORK_ADDRESS.test(b.peer) && networkPicture(b.attachments)))
    && typeof b.requestId === "string" && /^qitem-[0-9]{14}-[0-9a-f]{16}$/.test(b.requestId)
    && typeof b.body === "string" && b.body.trim().length >= 1 && b.body.length <= 4400 && typeof b.summary === "string"
    // A person notice's summary is its fields (needs-notify ownerNoticeSummary, cleaned by notifyOwner): one question is "asker=" (66) plus
    // its question (300), several are up to 11 lines of "<name>\t<question>" (a 120-character cap refused owner notices with longer questions).
    && b.summary.length <= (personNotice(b.peer) ? OWNER_NOTICE_SUMMARY_MAX : 120);
  // A person's answer given on the network to a box question mirrored there (needs-notify mirrorPass): Core's relayed answer, exactly
  // { attributedTo: <that person>@external, channel: "network-request", text, questionId?, optionId?, answeredAt? }, on one queue item.
  // actor: the bound seat that relays it (Core records a relay's writer; with no session header, its body claim, verified as Core does).
  const RELAY_FIELDS = new Set(["attributedTo", "channel", "text", "questionId", "optionId", "answeredAt", "actor", "expect"]);
  // What the relay says it saw (needs-notify.mjs mirrorPass: the card's summary and its questions as questionsOf reads them), for Core to
  // compare inside its write (queue-repository writeRelayedAnswer, 409 subject_changed). Exactly that shape: one summary (any length: Core sets
  // none on a card's summary and mirrorPass sends all of it), at most four questions, each with its id, words and options (id and label only).
  const onlyKeys = (/** @type {any} */ o, /** @type {string[]} */ ks) => !!o && typeof o === "object" && !Array.isArray(o) && Object.keys(o).every((k) => ks.includes(k));
  const relayExpect = (/** @type {any} */ e) => onlyKeys(e, ["summary", "humanQuestions"]) && typeof e.summary === "string"
    && Array.isArray(e.humanQuestions) && e.humanQuestions.length <= 4
    && e.humanQuestions.every((/** @type {any} */ q) => onlyKeys(q, ["id", "question", "options"]) && typeof q.id === "string" && q.id.length <= 40
      && typeof q.question === "string" && q.question.length <= 4000 && Array.isArray(q.options) && q.options.length <= 12
      && q.options.every((/** @type {any} */ o) => onlyKeys(o, ["id", "label"]) && typeof o.id === "string" && o.id.length <= 40 && typeof o.label === "string" && o.label.length <= 1000));
  // Studio's bound for a relayed answer, well past a send's 4,000: 65,536 characters, the number the network module also shortens an answer
  // to for display (core.mjs ANSWER_MAX). Core's route sets no length of its own. A longer answer is refused here, so the relay gives up after
  // its tries and the answer stays on the network.
  const RELAY_TEXT_MAX = 65_536;
  const relayedAnswer = (p, b) => /^\/api\/queue\/qitem-[A-Za-z0-9-]{8,80}\/relayed-answer$/.test(p) && !!b && typeof b === "object"
    && Object.keys(b).every((k) => RELAY_FIELDS.has(k)) && b.channel === "network-request"
    && typeof b.attributedTo === "string" && /^[A-Za-z0-9][\w.-]{0,120}@external$/.test(b.attributedTo)
    && typeof b.text === "string" && b.text.trim().length >= 1 && b.text.length <= RELAY_TEXT_MAX
    && ["questionId", "optionId"].every((k) => b[k] === undefined || (typeof b[k] === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(b[k])))
    && (b.answeredAt === undefined || (typeof b.answeredAt === "string" && Number.isFinite(Date.parse(b.answeredAt))))
    && typeof b.actor === "string" && /^[A-Za-z0-9][\w.-]{0,80}@[A-Za-z0-9][\w.-]{0,80}$/.test(b.actor)
    && (b.expect === undefined || relayExpect(b.expect));
  // Context Architect (places/agents/told.mjs): Core's check of one agent, exactly { seat }, and putting one of its repairs in front of one
  // person, exactly { person }. The check keeps the repairs it finds; the propose files a Needs you card. Neither changes a file: the
  // person's Accept on that card does, in Core.
  const contextCheck = (p, b) => p === "/api/context/check" && !!b && typeof b === "object" && JSON.stringify(Object.keys(b)) === JSON.stringify(["seat"])
    && typeof b.seat === "string" && /^[^\s@]{1,120}@[^\s@]{1,120}$/.test(b.seat);
  const contextPropose = (p, b) => /^\/api\/context\/repairs\/[0-9a-f]{16}\/propose$/.test(p) && !!b && typeof b === "object"
    && JSON.stringify(Object.keys(b)) === JSON.stringify(["person"]) && typeof b.person === "string" && /^[^\s,]{1,200}$/.test(b.person);
  // Held messages whose latest conversion to a queue request this Studio saw refused (not filed, and settled): only then does another tab's
  // Cancel, finding no request, say it wasn't queued (its Retry files that same request again, never an ordinary send). A new conversion of the
  // same message clears it, and while one is on its way from this Studio (heldConverting) a Cancel reads "not confirmed". Bounded; lost on a
  // restart (then that Cancel reads "not confirmed").
  // heldLatest: each held message's latest conversion from here, so an older one's answer arriving late never overwrites a newer state.
  const heldRefused = new Set(), heldConverting = new Map(), heldLatest = new Map();
  let heldAttempts = 0;
  const markRefused = (/** @type {string} */ id) => { if (heldRefused.size >= 500) heldRefused.clear(); heldRefused.add(id); };
  // An app's id as Core's enable route takes it (server.ts /api/studio/apps/enable).
  const APP_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
  // Apps (places/apps): turn on one app this Studio's release ships, exactly { id, wait: false } with a plain app id. Core restarts the
  // Studio with it on (this host restarts with it, so it never waits on that); the page then waits for the app to be listed.
  const appTurnOn = (p, b) => p === "/api/studio/apps/enable" && !!b && typeof b === "object" && JSON.stringify(Object.keys(b)) === JSON.stringify(["id", "wait"])
    && typeof b.id === "string" && APP_ID.test(b.id) && b.wait === false;
  // Apps (places/apps): an app's agent (the app skills contract), exactly { seat, by } with seat an agent's session or null and by the
  // viewer's name (attribution only). Core moves the app's skills from the old agent to the new one.
  const appAgentSet = (p, b) => /^\/api\/studio\/app-agents\/[a-z0-9][a-z0-9._-]{0,63}$/i.test(p) && !!b && typeof b === "object"
    && JSON.stringify(Object.keys(b)) === JSON.stringify(["seat", "by"]) && (b.seat === null || (typeof b.seat === "string" && /^[^\s@]{1,120}@[^\s@]{1,120}$/.test(b.seat)))
    && typeof b.by === "string" && b.by.length <= 200;
  const daemonPost = async (p, body, timeoutMs = 15000) => {
    const talk = studioTalk(p, body), decide = linkDecide(p, body);
    if (!DAEMON_WRITES.has(p) && !DECISION_WRITE.test(p) && !retireHeld(p, body) && !heldAsk(p, body) && !appTurnOn(p, body) && !appAgentSet(p, body) && !contextCheck(p, body) && !contextPropose(p, body) && !decisionNotice(p, body) && !studioAsk(p, body) && !wakeAsk(p, body) && !studioCorrection(p, body) && !talk && !linkStart(p, body) && !linkAttempt(p, body) && !decide && !linkForget(p, body) && !linkFeed(p, body) && !linkAccept(p, body) && !networkRequest(p, body) && !relayedAnswer(p, body)) return { status: 403, body: { error: "not a write this machine makes" } };
    const bearer = p.startsWith("/api/terminal/") || talk ? (cfg.terminalBearer || cfg.bearer) : cfg.bearer;
    const sent = talk ? { host: body.host, session: body.session, text: body.text, readsBack: true } : decide ? { request: body.request, decision: body.decision } : body;
    const session = talk ? body.author : decide ? body.author : undefined;
    try {
      const r = await fetchImpl(cfg.daemon + p, { method: "POST", headers: { "content-type": "application/json", accept: "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        ...(session ? { "x-openrig-session": session } : {}) }, body: JSON.stringify(sent ?? {}), signal: AbortSignal.timeout(timeoutMs) });
      return { status: r.status, body: await r.json().catch(() => null) };
    } catch { return { status: 503, body: null }; }
  };
  // A paired machine's files through this Core (places/machinefiles.mjs): its reads, the bytes of one file (Range kept), and a save,
  // which only ever goes to Core's files write for one machine and names who made it (x-openrig-by, from this Studio's sign-in).
  // Settings on this computer (places/settings.mjs): Core's POST /api/config/<key> with exactly { value: <text> }, and DELETE of the same
  // path (back to its default). Only for the settings place, which first checks the key against Core's own browser view (it can be written,
  // it shows, no environment variable sets it). No other path, no other body; never Core's init-workspace.
  const SETTING_PATH = /^\/api\/config\/[a-z][a-z0-9_.-]{0,159}$/;
  const settingCall = async (/** @type {"POST" | "DELETE"} */ method, /** @type {string} */ p, /** @type {any} */ body) => {
    if (!SETTING_PATH.test(p) || p === "/api/config/init-workspace" || p.includes("..")) return { status: 403, body: { error: "not a write this machine makes" } };
    if (method === "POST" && !(body && typeof body === "object" && JSON.stringify(Object.keys(body)) === JSON.stringify(["value"]) && typeof body.value === "string" && body.value.length <= 4000))
      return { status: 403, body: { error: "not a write this machine makes" } };
    try {
      const r = await fetchImpl(cfg.daemon + p, { method, headers: { accept: "application/json", ...(method === "POST" ? { "content-type": "application/json" } : {}),
        ...(cfg.bearer ? { authorization: `Bearer ${cfg.bearer}` } : {}) }, ...(method === "POST" ? { body: JSON.stringify({ value: body.value }) } : {}), signal: AbortSignal.timeout(15000) });
      return { status: r.status, body: await r.json().catch(() => null) };
    } catch { return { status: 0, body: null }; }   // sent and no answer: it may have been changed (the place reads it again)
  };
  // A person's Needs you notes (places/people.mjs, People › What I bring you): Core's PUT /api/gateway/human/<id>/notes with exactly { text, expect },
  // and POST .../notes/undo with exactly { of }, each as the person acting (<id>@external), which the place has checked.
  // No other path, body or session.
  const NOTES_PERSON = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
  const notesCall = async (/** @type {"PUT" | "POST"} */ method, /** @type {string} */ id, /** @type {any} */ body, /** @type {string} */ session) => {
    // Anyone's notes, as a person (the one acting, <id>@external): never an agent's seat, and only these two fixed paths.
    if (!NOTES_PERSON.test(id) || !session.endsWith("@external") || !NOTES_PERSON.test(session.slice(0, -"@external".length))) return { status: 403, body: { error: "not a write this machine makes" } };
    const p = `/api/gateway/human/${encodeURIComponent(id)}/notes${method === "POST" ? "/undo" : ""}`;
    const sent = method === "PUT" ? { text: String(body?.text ?? ""), expect: String(body?.expect ?? "") } : { of: String(body?.of ?? "") };
    try {
      const r = await fetchImpl(cfg.daemon + p, { method, headers: { "content-type": "application/json", accept: "application/json", "x-openrig-session": session,
        ...(cfg.bearer ? { authorization: `Bearer ${cfg.bearer}` } : {}) }, body: JSON.stringify(sent), signal: AbortSignal.timeout(15000) });
      return { status: r.status, body: await r.json().catch(() => null) };
    } catch { return { status: 0, body: null }; }
  };
  // Each place gets only its own writes: Settings its config writes, People the notes writes (never the other's).
  const settingsCore = { get: daemon, post: (/** @type {string} */ p, /** @type {any} */ b) => settingCall("POST", p, b), del: (/** @type {string} */ p) => settingCall("DELETE", p, null) };
  const peopleCore = { get: daemon,
    notes: { put: (/** @type {string} */ id, /** @type {any} */ b, /** @type {string} */ session) => notesCall("PUT", id, b, session),
      undo: (/** @type {string} */ id, /** @type {string} */ of, /** @type {string} */ session) => notesCall("POST", id, { of }, session) } };
  const mfCore = {
    get: daemon,
    post: async (/** @type {string} */ p, /** @type {any} */ body, /** @type {any} */ by) => {
      if (!/^\/api\/files\/write\?host=[A-Za-z0-9._-]{1,64}$/.test(p)) return { status: 403, body: null };
      try {
        const r = await fetchImpl(cfg.daemon + p, { method: "POST", headers: { "content-type": "application/json", accept: "application/json", ...(cfg.bearer ? { authorization: `Bearer ${cfg.bearer}` } : {}),
          ...(byHeader(by) ? { "x-openrig-by": byHeader(by) } : {}) }, body: JSON.stringify(body ?? {}), signal: AbortSignal.timeout(30000) });
        return { status: r.status, body: await r.json().catch(() => null) };
      } catch { return { status: 0, body: null }; }   // sent and no answer: it may have been saved
    },
    raw: async (/** @type {string} */ p, /** @type {Record<string, string>} */ headers = {}) => {
      if (!/^\/api\/files\/asset\?/.test(p)) return null;
      return fetchImpl(cfg.daemon + p, { headers: { ...headers, ...(cfg.bearer ? { authorization: `Bearer ${cfg.bearer}` } : {}) }, signal: AbortSignal.timeout(60000) });
    },
  };
  // About's Restart and Remove: Core's own verbs, by the node's rig id and logical id, with
  // the operator bearer. Restart is two calls (seat stop, then launch that node, which resumes it); Remove is DELETE the node (409
  // active_qitems unless ?fallback=<seat>). Only these three shapes; every other path is refused here.
  // + Core's fresh seat launch, preview first (rig seat launch --fresh --stop): agents waiting at their runtime's sign-in, after it's done.
  // + Core's snapshot of that rig (rig snapshot <rig>), only when a relaunched seat's record still has no resume token (see settleTokens).
  const NODE_WRITES = [["POST", /^\/api\/seat\/stop\/[^/?]+$/], ["POST", /^\/api\/rigs\/[^/?]+\/nodes\/[^/?]+\/launch$/], ["DELETE", /^\/api\/rigs\/[^/?]+\/nodes\/[^/?]+(\?fallback=[^&/]+)?$/],
    ["POST", /^\/api\/seat\/launch(-plan)?\/[^/?]+$/], ["POST", /^\/api\/rigs\/[^/?]+\/snapshots$/],
    // A rig's launch plan: Core's read-only forecast (it never stops, launches or resumes anything), POST by Core's own shape (conversation
    // continuity: Restart's forecast).
    ["POST", /^\/api\/rigs\/[^/?]+\/launch-plan$/],
    // Core's continue: delivers a startup it holds as owed to the same conversation (no new process), after a sign-in.
    ["POST", /^\/api\/seat\/continue\/[^/?]+$/]];
  const nodeWrite = async (method, p, body, timeoutMs = 60000) => {
    if (!NODE_WRITES.some(([m, re]) => m === method && re.test(p))) return { status: 403, body: { error: "not a write this machine makes" } };
    try {
      const r = await fetchImpl(cfg.daemon + p, { method, headers: { "content-type": "application/json", accept: "application/json", ...(cfg.bearer ? { authorization: `Bearer ${cfg.bearer}` } : {}) }, ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}), signal: AbortSignal.timeout(timeoutMs) });
      return { status: r.status, body: await r.json().catch(() => null) };
    } catch (e) { return { status: 503, body: null, ...(e?.name === "TimeoutError" ? { timedOut: true } : {}) }; }
  };
  /** This machine's seats of `runtime` that are waiting at startup and never finished starting, each given Core's fresh launch when its
   *  preview says launchable. -> { ok, relaunched: [{ seat, launched, why? }] } */
  // At most once per seat per Studio run. Core also holds a never-started seat at a trust or approval prompt as
  // attention_required, and Accounts now asks on every signed-in read, so without this such a seat (or one a person is fixing in its
  // terminal) would be stopped and fresh-launched on every visit. After its one relaunch it's the agent page's Restart.
  // Once per seat AND sign-in attempt (the Sign in app's own name for the attempt
  // behind the current login, signinAttempt), so a sign-out, an unsigned relaunch and then a new sign-in in one Studio run relaunches it
  // once more; rereads of one sign-in never do. Where the attempt isn't known, the key is the seat alone: once per run, as before.
  const relaunchedOnce = new Set();
  const onceKey = (/** @type {string} */ seat, /** @type {string} */ runtime, /** @type {string | null} */ attempt) => attempt ? `${seat}|${runtime}|${attempt}` : seat;
  // A Claude seat that had worked and then sat at the banner isn't relaunched
  // (it ever answered something), and after the sign-in its line still read 'Not logged in' until a person wrote to it. Claude Code takes
  // the new sign-in on its next turn, so this host writes that turn for them: one message, through the ordinary send path (recorded as
  // from the person who signed in), only when the seat's LATEST own message is the whole banner (it can't be mid-task then), at most once
  // per seat per Studio run, never to a seat relaunched in the same pass. Keyed like relaunchedOnce (onceKey): once per
  // seat and sign-in attempt where the Sign in app names it, so a seat that shows the banner again after a later sign-in is woken again.
  const wokenOnce = new Set();
  // One sign-in can arrive keyed two ways (one person's read gives its attempt, another's fallback the seat alone), so
  // a seat acted on (a relaunch, a resume or a wake) isn't acted on again for SEAT_ONCE_MS, whichever key the next request carries.
  const SEAT_ONCE_MS = 120_000, seatActedAt = new Map();
  // A sign-in this Studio acted on (a relaunch, resume or wake after Core's sign-in error) answers that error, but Core keeps reporting it
  // until the agent's next turn completes. Until Core reports a newer error, or CHECKING_MS passes, the roster says the sign-in is being
  // checked (about.signinChecking), never that it stopped working. After CHECKING_MS the plain facts show again.
  const CHECKING_MS = cfg.checkingMs ?? 10 * 60_000;
  // A banner counts as a refused request still owed only while it is recent: a startup banner a lead shows before its first
  // sign-in must not wake an idle lead on a re-login days later (nothing is owed then). Not minutes either: a request refused in the morning
  // and a sign-in that afternoon is still owed, and a spare wake is cheap (once per sign-in, idle only).
  const RECENT_BANNER_MS = cfg.recentBannerMs ?? 12 * 60 * 60_000;
  // Restart, once per agent: two tabs or two people can press it together, and a second stop can kill the first's
  // launch. While one stop-and-launch of an agent runs (a Restart, or the after-sign-in resume or start), another Restart is refused and
  // the after-sign-in start leaves that agent alone. Only while it runs: a Restart pressed after it answered is the person's new choice.
  const restarting = new Set();
  const restartBusy = (/** @type {string} */ seat) => restarting.has(seat);
  // Core not answering a stop or launch in time may still be doing it, so that seat stays held RESTART_HOLD_MS after
  // the answer (the page's own read-back bound), never released at the timeout.
  const RESTART_HOLD_MS = 60_000, heldUntil = new Map();
  const holdOn = (/** @type {string} */ seat) => heldUntil.set(seat, now() + RESTART_HOLD_MS);
  /** Runs one stop-and-launch of a seat under that guard. */
  const holding = async (/** @type {string} */ seat, /** @type {() => Promise<any>} */ fn) => {
    restarting.add(seat);
    try { return await fn(); } finally {
      const until = heldUntil.get(seat) ?? 0; heldUntil.delete(seat);
      if (until > now()) setTimeout(() => restarting.delete(seat), until - now()).unref?.(); else restarting.delete(seat);
    }
  };

  // Core records a relaunched Codex seat's resume token
  // while it launches, but only once Codex has its conversation (a CLI thread with a rollout), and it gives up after ~5 s. A miss waits
  // for Core's next periodic snapshot (300 s), and box-chat shows Conversation only with that token. A lead has had none 5+ min after
  // its relaunch; its composer showed minutes after its token. So after a relaunch, behind the answer (it never delays Accounts'
  // line): read each relaunched seat's record until it has its token, bounded; if one still has none, ask Core for that rig's snapshot,
  // which fills missing tokens first (Core's own verb); then read the roster again, so the next page shows Conversation.
  const TOKEN_WAIT_MS = cfg.tokenWaitMs ?? 20000, TOKEN_POLL_MS = cfg.tokenPollMs ?? 1000;
  // ONE budget for the whole settle, below the page's 90 s re-read window, so on a slow Core it never ends after
  // the page has stopped asking. Each read and the snapshot get the time left (Core's own per-call limits as the ceiling).
  // What the budget covers: the settle's OWN reads, its snapshot, and its wait for the closing roster
  // refresh. That refresh is the host's shared roster read (one flight for every caller, filling the served cache), so its work keeps its
  // own Core limits and may finish after the settle has stopped waiting; then it only updates the cache later. Cutting it at this
  // settle's deadline would cut a read other pages are waiting on.
  const SETTLE_MS = cfg.settleMs ?? 60000;
  // Two Accounts asks (Claude's and Codex's) could settle the same rig at once and snapshot it twice. Settles of one rig run
  // one after another instead (each relaunched seat is still settled: relaunchedOnce makes the two asks' seats different).
  const settling = new Map();
  const hasToken = (n) => n?.resumeTokenPresent === true || (typeof n?.resumeToken === "string" && n.resumeToken !== "");
  const tokenless = async (rigId, seats, ms = 15000) => {
    const timeout = Math.floor(Math.max(0, Math.min(15000, ms)));
    if (timeout < 1) return seats;   // a queued settle must not start another read after its budget is spent
    const n = await daemon(`/api/rigs/${encodeURIComponent(rigId)}/nodes`, timeout);   // AbortSignal.timeout takes whole ms
    const nodes = Array.isArray(n.body) ? n.body : Array.isArray(n.body?.nodes) ? n.body.nodes : null;
    if (!nodes) return seats;   // an unread record is never taken as having a token
    return seats.filter((seat) => !hasToken(nodes.find((x) => x?.canonicalSessionName === seat)));
  };
  const settleTokens = async (launched, viewer) => {
    const byRig = new Map();
    for (const { rigId, seat } of launched) byRig.set(rigId, [...(byRig.get(rigId) ?? []), seat]);
    const t0 = performance.now(), waitEnd = t0 + Math.min(TOKEN_WAIT_MS, SETTLE_MS), end = t0 + SETTLE_MS;   // the rigs are read side by side
    const timeLeft = () => Math.max(0, Math.floor(end - performance.now()));
    const settleRig = async (rigId, seats) => {
      let missing = await tokenless(rigId, seats, timeLeft());
      while (missing.length && performance.now() < waitEnd && timeLeft() > 0) {
        await new Promise((r) => setTimeout(r, Math.min(TOKEN_POLL_MS, Math.max(0, waitEnd - performance.now()))));
        missing = await tokenless(rigId, missing, timeLeft());
      }
      if (missing.length && timeLeft() >= 1000) {
        await nodeWrite("POST", `/api/rigs/${encodeURIComponent(rigId)}/snapshots`, {}, Math.min(60000, timeLeft()));
        if (timeLeft() >= 250) missing = await tokenless(rigId, missing, timeLeft());
      }
      return missing;
    };
    const left = await Promise.all([...byRig].map(async ([rigId, seats]) => {
      const p = (settling.get(rigId) ?? Promise.resolve()).catch(() => {}).then(() => settleRig(rigId, seats));
      settling.set(rigId, p);
      try { return await p; } finally { if (settling.get(rigId) === p) settling.delete(rigId); }
    }));
    await rereadAgents(viewer, end).catch(() => {});
    return left.flat();
  };
  const WAKE_TEXT = "Claude is signed in now (on Accounts). Please carry on.";
  // Core holds this node's startup as owed and offers to continue it. Where Core reports startupContinuable (true; false with a reason;
  // null when no startup is owed), that decides. Only an older Core, without the field, is read from its startup error naming
  // `rig seat continue` (latestError can be an earlier session's; the field is the current session's).
  const startupContinuable = (x) => (x && typeof x === "object" && "startupContinuable" in x ? x.startupContinuable === true
    : /\brig seat continue\b/.test(String(x?.latestError ?? "")));
  const relaunchWaiting = async (runtime, operator, viewer, attempt = null, current = undefined) => {
    const ps = await daemon("/api/ps");
    if (ps.status !== 200 || !Array.isArray(ps.body)) return { ok: false, why: "This machine's agents couldn't be read." };
    const out = [], launched = [];
    // A lead STARTED at Claude Code's 'Not logged in · Please run /login', so Core read it
    // startupStatus 'ready', not attention_required, and nothing matched. A seat of this runtime also counts when its latest own message is
    // the runtime's not-signed-in line (read through the host's own conversation read, as the agent page's 'Now:' shows it).
    const served = await servedAgents(viewer, current).catch(() => null);
    // What the seat's conversation holds, for deciding whether anything would be lost. { state: "unreadable" }: it
    // couldn't be identified or read (the served roster failed, the seat isn't in it, a conversation Core says exists has no id here, the read
    // failed), and nothing destructive follows. { state: "none" }: positively nothing recorded (no conversation id, and Core says the seat
    // never finished starting and holds no resume token). { state: "read", hasUser, all, latest, raw }: the identity-bound conversation itself.
    const servedAgentsOk = Array.isArray(served?.body?.agents);
    const convOf = async (seat, x) => {
      if (!servedAgentsOk || !Array.isArray(agentsList)) return { state: "unreadable" };
      const a = served.body.agents.find((y) => y.id === seat), raw = agentsList.find((y) => y.seat === seat);
      if (!a || !raw) return { state: "unreadable" };
      if (!raw.conversation) return !x.startupCompletedAt && !(typeof x.resumeToken === "string" && x.resumeToken) ? { state: "none" } : { state: "unreadable" };
      // Read the identity-bound conversation itself, including a stopped seat's retained record. A tile's last twenty messages cannot
      // prove that there is no human request worth keeping. A slow or incomplete read never permits a destructive fresh launch.
      const read = await within(call(viewer, raw.key, { headers: { "x-openrig-conversation": raw.conversation },
        ...(cfg.agentRigs === "all" ? { rosterLookup: { key: raw.key, seat } } : {}) }), 5000).catch(() => null);
      if (!read || !usable({ code: read[0], c: read[1] })) return { state: "unreadable" };
      const messages = chatMessages(read[1].messages);
      // Never a working agent. Only Claude Code's own banner, as the WHOLE message ('Not logged in · Please run
      // /login'), and only when every one of the seat's own messages is that banner (a reply that merely mentions it doesn't).
      const own = messages.filter((m) => m?.from === "agent");   // the read labels the person's messages 'me', not 'user'
      return { state: "read", raw, hasUser: messages.some((m) => m?.from === "me"),
        all: own.length > 0 && own.every((m) => isNotSignedInBanner(m?.text)), latest: own.length > 0 && isNotSignedInBanner(own[own.length - 1]?.text),
        // A recent turn refused at the banner, though a later one went through: the input it refused (a handoff, a request) is still owed.
        // Among its last 20 replies AND within RECENT_BANNER_MS by the reply's own time (an unreadable time never counts).
        recentBanner: own.slice(-20).some((m) => { const at = Date.parse(m?.at ?? ""); return isNotSignedInBanner(m?.text) && Number.isFinite(at) && now() - at < RECENT_BANNER_MS; }),
        worked: own.some((m) => !isNotSignedInBanner(m?.text)) };
    };
    const woke = [];
    // One action per seat per sign-in, however the attempt was keyed (one person's read keys seat|runtime|since, another's
    // fallback keys by seat alone): a seat acted on in the last SEAT_ONCE_MS isn't acted on again for this runtime.
    // Same keying (two known attempts, or two unknown): the once keys decide, as before (a new sign-in acts again). Mixed keying in the window:
    // the same sign-in seen two ways, so not again.
    const fresh = (seat, key = attempt) => { const t = seatActedAt.get(`${seat}|${runtime}`); if (restartBusy(seat)) return false;   // a Restart has it
      return !(t && (t.attempt === null) !== (key === null) && now() - t.at < SEAT_ONCE_MS); };
    const acted = (seat, once, key = attempt) => { relaunchedOnce.add(once); seatActedAt.set(`${seat}|${runtime}`, { at: now(), attempt: key }); };
    const wake = async (seat, once, raw, key = attempt) => {
      if (wokenOnce.has(once)) return;
      wokenOnce.add(once); seatActedAt.set(`${seat}|${runtime}`, { at: now(), attempt: key });
      const [code, s2] = await call(viewer, raw.key, { method: "POST", body: { text: WAKE_TEXT, request_id: randomUUID().replace(/-/g, ""), conversation: raw.conversation },
        ...(cfg.agentRigs === "all" ? { rosterLookup: { key: raw.key, seat } } : {}) }).catch(() => [0, null]);
      woke.push({ seat, sent: code === 200 && (s2?.delivery === "delivered" || s2?.delivery === "verified") });
    };
    // Core's default resume (stop, then the node's own launch): the same native conversation where Core can resume it; Core says when it can't.
    const resume = (seat, rigId, logical, reason) => holding(seat, async () => {
      const stop = await nodeWrite("POST", `/api/seat/stop/${encodeURIComponent(seat)}`, { reason, ...(operator ? { operator } : {}) });
      if (!(stop.status >= 200 && stop.status < 300) && !["already_stopped", "session_not_live"].includes(stop.body?.code)) return { seat, launched: false, why: "Core didn't stop it" };
      const go = await nodeWrite("POST", `/api/rigs/${encodeURIComponent(rigId)}/nodes/${encodeURIComponent(logical)}/launch`, {}, 120000);
      const ok = go.status >= 200 && go.status < 300 && go.body?.ok !== false;
      if (ok) launched.push({ rigId, seat });
      return { seat, launched: ok, resumed: ok };
    });
    const provider = { "claude-code": "claude", codex: "codex" }[runtime];
    for (const rig of ps.body.slice(0, 50)) {
      if (typeof rig?.rigId !== "string") continue;
      const n = await daemon(`/api/rigs/${encodeURIComponent(rig.rigId)}/nodes`);
      const nodes = Array.isArray(n.body) ? n.body : Array.isArray(n.body?.nodes) ? n.body.nodes : [];
      for (const x of nodes) {
        const seat = typeof x?.canonicalSessionName === "string" ? x.canonicalSessionName : "";
        const held = startupOf(x), forSignin = held?.signinNeeded === provider;
        // Where the Sign in app doesn't name the attempt (a staged login file has no since), the time of Core's own sign-in error stands
        // in for it: a sign-in that answers a LATER error than the last one acted on is a new one. Without it, a seat relaunched after the
        // box's first sign-in was never acted on again in that Studio run: a lead that lost its sign-in mid-work and was signed in again
        // got no relaunch and no wake. Rereads of one error stay once.
        const key = attempt ?? (forSignin && held?.signinErrorAt ? `core:${held.signinErrorAt}` : null);
        const once = onceKey(seat, runtime, key);
        if (x?.runtime !== runtime || !/^[^\s@/]{1,120}@[^\s@/]{1,120}$/.test(seat) || relaunchedOnce.has(once) || !fresh(seat, key)) continue;
        const finished = !!x.startupCompletedAt, running = x.sessionStatus === "running";
        const startupWaiting = x.startupStatus === "attention_required" && !finished;   // the base rule: never finished starting
        const token = typeof x.resumeToken === "string" && !!x.resumeToken && typeof x.logicalId === "string" && !!x.logicalId;
        const conv = runtime === "claude-code" ? await convOf(seat, x) : null;
        if (!fresh(seat, key) || relaunchedOnce.has(once)) continue;   // the conversation read awaited: another request may have acted meanwhile
        // A sign-in that something else answered first (guidance notices gave the lead a good turn on the new
        // login seconds before this ask, so Core's error had cleared and nothing here woke it), while the owner's request it refused at the
        // banner minutes earlier stayed unanswered. A running, idle Claude whose recent replies include the banner, but whose latest doesn't,
        // is owed one wake too: it carries on with what it refused. Never while it's working.
        const missed = runtime === "claude-code" && running && x.startupStatus === "ready" && x.activityState?.display === "idle"
          && conv?.state === "read" && conv.recentBanner && !conv.latest;
        const ours = startupWaiting || forSignin || (conv?.state === "read" && (conv.all || conv.latest)) || missed;
        if (!ours) continue;
        // The missed case is only ever a wake in its own conversation (it's healthy now): never a continue, resume or fresh launch.
        if (missed && !forSignin && !startupWaiting) { await wake(seat, once, conv.raw, key); continue; }
        // Its startup turn was refused at the sign-in screen, and Core holds that startup as owed (continuable). Core's own continue
        // delivers the whole startup to the same conversation, the refused turn included, and completes it; no new process, nothing lost.
        // A fresh launch could hit the same refusal, and a wake sends a turn with the startup still owed (the agent then worked without
        // its startup context). Only when Core doesn't continue (409 with its code, or a Core without the route) does today's path below run.
        if (startupWaiting && startupContinuable(x)) {
          acted(seat, once, key);
          const c = await holding(seat, () => nodeWrite("POST", `/api/seat/continue/${encodeURIComponent(seat)}`, {}, 120000));
          if (c.status >= 200 && c.status < 300 && c.body?.ok === true) { out.push({ seat, launched: true, continued: true }); continue; }
          // Only Core's definite refusals fall through: 409 with its code, or 404 (a Core without the route). An unconfirmed answer (no
          // answer, a timeout, a 5xx) may have continued, and a wake or launch on top would answer the refused turn twice; nothing more is
          // sent, as with an unconfirmed answer in Needs you.
          if (c.status !== 409 && c.status !== 404) {
            const unsure = !c.status || c.status >= 500 || c.timedOut === true;   // no answer, a timeout or a 5xx: it may have continued
            out.push({ seat, launched: false, why: unsure ? "OpenRig didn't confirm it continued this agent's start, so nothing else was sent"
              : "OpenRig didn't continue this agent's start, so nothing else was sent" });
            continue;
          }
        }
        if (conv?.state === "unreadable") { out.push({ seat, launched: false, why: "Its conversation couldn't be read, so it wasn't started fresh" }); continue; }
        // A running Claude that answered before and then hit Core's sign-in error (its sign-in stopped working mid-work): its conversation
        // holds that work, and Claude Code takes the new login on its next turn. One wake, never a fresh launch (Core may record no
        // startupCompletedAt for a seat relaunched after a sign-in, so 'finished' below can't be relied on to protect it).
        if (runtime === "claude-code" && running && held?.coreAuthError && conv?.state === "read" && conv.worked) { await wake(seat, once, conv.raw, key); continue; }
        // The person's request is in its conversation (only a seat held by this sign-in or showing its banner): keep it. A
        // running Claude takes the new login on its next turn (one wake); a stopped one resumes where Core can; otherwise Restart is the
        // person's, never a fresh launch over the request.
        if (conv?.state === "read" && conv.hasUser && (forSignin || conv.all || conv.latest)) {
          if (!running) {
            // Core's node launch never starts fresh: it resumes, or rolls back to awaiting a decision (Core facts). So a
            // stopped seat is resumed even when the inventory shows no token (0.7.29 may not report one).
            if (typeof x.logicalId !== "string" || !x.logicalId) { acted(seat, once, key); out.push({ seat, launched: false, why: "restart" }); continue; }
            acted(seat, once, key);
            const r = await resume(seat, rig.rigId, x.logicalId, "Signed in on Accounts: keep the person's request");
            out.push(r); if (!r.launched) continue;
          }
          await wake(seat, once, conv.raw, key);
          continue;
        }
        // A seat that finished starting had a session (the base rule): never a fresh launch from here. A running Claude
        // takes the new login on its next turn; anything else resumes when Core holds its token, else Restart is the person's.
        if (finished && !(conv?.state === "read" && conv.all && !conv.hasUser)) {
          if (runtime === "claude-code" && running && conv?.state === "read") { await wake(seat, once, conv.raw, key); continue; }
          if (!forSignin) continue;
          acted(seat, once, key);
          // Stopped: Core's resume (never fresh). Running with a token: stop then resume. Running with no token known: a stop might not come
          // back, so nothing; the person's Restart.
          const canResume = typeof x.logicalId === "string" && !!x.logicalId && (!running || token);
          out.push(canResume ? await resume(seat, rig.rigId, x.logicalId, "Signed in on Accounts: resume an agent that was waiting for it") : { seat, launched: false, why: "restart" });
          continue;
        }
        // Never finished starting, or a Claude seat whose every line of its own is the banner with no word from the person:
        // nothing to keep is known, so Core's fresh launch, previewed, with the recap where Core offers one. Codex holding a token
        // has a conversation: resumed instead.
        // It worked before and its newest line is the banner: one wake, as the person, never a relaunch.
        if (conv?.state === "read" && conv.latest && !conv.all) { if (running) await wake(seat, once, conv.raw, key); continue; }
        if (runtime === "codex" && token) { acted(seat, once, key); out.push(await resume(seat, rig.rigId, x.logicalId, "Signed in on Accounts: resume an agent that was waiting for it")); continue; }
        if (runtime === "claude-code" && !(conv?.state === "none" || (conv?.state === "read" && !conv.hasUser))) continue;
        acted(seat, once, key);   // reserve before awaiting the preview; keep it after any dispatched or uncertain launch
        const s = encodeURIComponent(seat), body = { fresh: true, stop: true };
        let previewWhy = "Core's preview didn't allow it", unchecked = /** @type {string[]} */ ([]);
        const go = await holding(seat, async () => {
          const plan = await nodeWrite("POST", `/api/seat/launch-plan/${s}`, body), allows = previewAllows(plan);
          unchecked = allows.warnings;
          if (!allows.go) {
            // An explicit preview refusal dispatched no launch. Once its missing input is fixed, the same sign-in
            // may try again. An unreadable preview or a lost launch reply never proves that retry is safe.
            if (plan.body?.launchable === false) {
              previewWhy = plan.body.blockers?.[0]?.message || previewWhy;
              relaunchedOnce.delete(once);
              if (seatActedAt.get(`${seat}|${runtime}`)?.attempt === key) seatActedAt.delete(`${seat}|${runtime}`);
            }
            return null;
          }
          // Conversation continuity: ask for the predecessor's recap only where Core's plan offers one, so an older
          // Core never sees an unknown field and an unavailable summary is never promised.
          const recap = plan.body?.recap?.available === true ? { recap: true } : {};
          return nodeWrite("POST", `/api/seat/launch/${s}`, { ...body, ...recap, reason: "Signed in on Accounts: start an agent that was waiting for it", ...(operator ? { operator } : {}) }, 120000);
        });
        if (!go) { out.push({ seat, launched: false, why: previewWhy }); continue; }
        const ok = go.status >= 200 && go.status < 300 && go.body?.ok !== false;
        out.push({ seat, launched: ok, ...(ok && unchecked.length ? { warnings: unchecked } : {}) });
        if (ok) launched.push({ rigId: rig.rigId, seat });
      }
    }
    if (out.some((x) => x.launched)) await rereadAgents(viewer).catch(() => {});
    if (launched.length) settleTokens(launched, viewer).catch(() => {});   // behind the answer
    return { ok: true, relaunched: out, woke };
  };
  // OPENRIG_HOME is Core's: the network key lives under it.
  const openrigHome = cfg.openrigHome || resolveOpenRigHome();
  // Own computer (studio-reach.mjs): where this Studio answers, sent to each openrig.ai installation it's connected through, so
  // the owner's other Studios and openrig.ai can open it; and /.openrig/reach, which says which installations this Studio is. The reporter
  // starts with the listening server (handler.reach.start()), never in a host built for a test.
  const reach = studioReach({ daemon, home: openrigHome, origins: () => originsOf(cfg), publicOrigins: () => cfg.publicOrigins ?? [], fetchImpl,
    keepFile: cfg.dataDir ? path.join(cfg.dataDir, "networks.json") : null });   // the chooser's last answer, kept across restarts
  // The Press's standing duties (press-duties.mjs): each team's daily post and the location's front page, made sure of from Core's roster at
  // start and every 10 min. Like the reporter it starts with the listening server (handler.pressDuties.start()), never in a test's host.
  const notesReminder = needsNotesReminder({ cfg, log: (l) => console.error(`studio-ui: ${l}`) });
  const duties = pressDuties({ readRoster: () => coreRoster(daemon, cfg), cfg, studioDir: path.resolve(HERE, ".."), configFile: configFile ? path.resolve(configFile) : null });
  // The runtimes this computer can run now, so "Add a rig" pre-selects a configuration that will start: those an agent
  // here is running on, plus a runtime whose own login is on disk (Codex: $CODEX_HOME or ~/.codex/auth.json; Claude Code:
  // ~/.claude/.credentials.json, or a token in the environment).
  // Unknown is never "signed in". cfg.signedInRuntimes stands in for it in tests.
  // Accounts' own answer comes first, so the two never disagree: a runtime Accounts can't check is unknown, never
  // "sign in first". Without that answer (older Apps), the files and tokens above.
  // current: the Sign in app's answer when the caller already read it (after-sign-in takes status and attempt from ONE read).
  const signedInRuntimes = async (viewer, current = undefined) => {
    if (Array.isArray(cfg.signedInRuntimes)) return { yes: new Set(cfg.signedInRuntimes), unknown: new Set(Array.isArray(cfg.unknownRuntimes) ? cfg.unknownRuntimes : []) };
    let agents = []; try { agents = (await roster(viewer)).agents; } catch { /* none */ }
    const acc = await accountsSignin(cfg, { fetchImpl, current });
    if (!acc) return { yes: signedInFrom(agents, loginRuntimes()), unknown: new Set() };   // no Accounts contract here: files and tokens
    if (acc === "failed") {
      // Accounts couldn't be read just now. A credential FILE proves nothing then: one can be stale, retained
      // after a sign-out or an expiry, and Accounts is what would have said so. Only a token in this environment still counts, as it does
      // today (no probe, no new refusal). Every other checked runtime is unknown, never "sign in first" and never "signed in".
      const yes = signedInFrom(agents, loginRuntimes({ has: () => false }));
      return { yes, unknown: new Set([...LOGIN_CHECKED].filter((k) => !yes.has(k))) };
    }
    const yes = signedInFrom(agents, new Set([...acc].filter(([, v]) => v === true).map(([k]) => k)));
    return { yes, unknown: new Set([...acc].filter(([, v]) => v === null).map(([k]) => k)) };
  };
  // This workspace's lead's own network binding(s) (Core GET /api/network/bindings): the hub seat(s) it's
  // listed under. Any read failure: none (no fold, no alias; never guessed).
  // The same bindings' connections (Core's connectionId): About finds the lead's listed name by them when its address moved.
  const leadConnections = (/** @type {any} */ r) => {
    const list = Array.isArray(r?.body) ? r.body : r?.body?.bindings;
    if (!cfg.lead || r?.status !== 200 || !Array.isArray(list)) return [];
    return list.filter((b) => b && b.localSession === cfg.lead && typeof b.connectionId === "string" && b.connectionId).map((b) => b.connectionId.slice(0, 200));
  };
  const leadHubSeats = async (r0 = null) => {
    if (!cfg.lead) return [];
    const r = r0 ?? await daemon("/api/network/bindings");
    const list = Array.isArray(r.body) ? r.body : r.body?.bindings;
    if (r.status !== 200 || !Array.isArray(list)) return [];
    return list.filter((b) => b && b.localSession === cfg.lead && typeof b.hubSeat === "string" && b.hubSeat).map((b) => b.hubSeat.slice(0, 200));
  };
  const refreshOwnSeats = async (viewer) => {
    const [b, r] = await Promise.all([daemon("/api/network/bindings"), roster(viewer)]);
    ownSeatsCache = b.status === 200 ? ownHubSeats(b.body, r.agents.map((a) => a.id)) : [];
    ownConnectionsCache = b.status === 200 ? ownHubConnections(b.body, r.agents.map((a) => a.id)) : [];
  };
  // Core's nodes for the agents' rigs: GET /api/ps lists the rigs (or, tolerated, nodes or rigs carrying nodes); each wanted rig's nodes come
  // from GET /api/rigs/<rigId>/nodes. A failed list or wanted rig read is unqualified, so the last good enrichment stays available.
  // Desk all-rigs: About enrichment reads every listed rig's /nodes beside box-chat's own
  // roster reads. It's capped at 5 at once; a rig that fails keeps its last good nodes (one rig never blanks everyone's About); and in
  // all-rigs mode the whole enrichment is reused for ENRICH_ALL_MS, since tiles' status freshness comes from the wall's own poll.
  const ENRICH_ALL_MS = 20_000, SHARED_WAIT_MS = 3000;
  const nodesByRig = new Map(); let nodesRecent = null;
  // Whether the last read of Core's nodes for each rig set worked. A failed one is hidden from the roster (the last good nodes answer, and
  // discovery still lists the agents), so the roster says activityUnread and no count built on it is a sure one. Per rig set, so two reads
  // of different sets never mark each other's roster.
  const nodesReadOk = new Map();
  // The oldest node reading a refresh may take (servedAgents' maxAge): a stricter caller (the badge's conditions, RECOVERY_MS) sets it when it
  // drops the kept nodes, so box-chat's shared discovery, which may be younger than ENRICH_ALL_MS but older than that, isn't taken back up
  // as fresh (CodeRabbit 4991957872). Only ever raised.
  let nodesFloor = 0;
  // When each node object was read from Core (ms): a rig whose read fails keeps its last good nodes, and their read time with them.
  const nodeReadAt = new WeakMap();
  // Desk all-rigs: box-chat's roster has just read every rig's nodes itself (the Agents read asks it first), so About reuses that
  // discovery (Apps 0.2.113+, box-chat discovery()) instead of a second fanout: only when it's for box-chat's current settings, covers every
  // wanted rig, and is younger than ENRICH_ALL_MS, kept no longer than its own age. A discovery in flight is waited on rather than racing it.
  // Anything else (an older Apps, a stale or partial one, a settings change) reads on its own, as before. Per rig, a failed read keeps
  // this host's last good nodes and their read time, so one rig never blanks everyone's About; nothing of it reaches a browser except
  // through aboutOf, as before. The fresh identity re-checks before a read or send are box-chat's own and untouched.
  const sharedNodes = async (rigs) => {
    let c = null; try { c = chat; } catch { c = null; }   // the conversation backend is set up later in createHost
    if (cfg.agentRigs !== "all" || typeof c?.discovery !== "function") return null;
    const fresh = (/** @type {any} */ d) => !!d && Number.isFinite(d.at) && now() - d.at < ENRICH_ALL_MS && d.at >= nodesFloor && Array.isArray(d.rigs);
    let d = null; try { d = c.discovery(); } catch { return null; }
    // A discovery in flight is waited on briefly and quietly: one that fails or hangs never fails or holds About, which then reads on its own.
    if (!fresh(d) && d?.inflight) {
      let timer; await Promise.race([Promise.resolve(d.inflight).catch(() => null), new Promise((r) => { timer = setTimeout(r, SHARED_WAIT_MS); })]).finally(() => clearTimeout(timer));
      try { d = c.discovery(); } catch { return null; }
    }
    if (!fresh(d)) return null;
    const byName = new Map(d.rigs.filter((r) => r && typeof r.rigName === "string" && typeof r.rigId === "string").map((r) => [r.rigName, r]));
    if (![...rigs].every((n) => byName.has(n))) return null;
    const val = []; let complete = true;
    for (const name of rigs) {
      const r = byName.get(name), got = Array.isArray(r.nodes) ? r.nodes.filter((n) => n && typeof n === "object").map((n) => ({ rigName: name, rigId: r.rigId, ...n })) : null;
      if (got) { const at = Number.isFinite(r.at) ? r.at : d.at; for (const n of got) nodeReadAt.set(n, at); nodesByRig.set(r.rigId, got); }
      else complete = false;
      val.push(...(got ?? nodesByRig.get(r.rigId) ?? []));
    }
    return { val, at: d.at, complete };
  };
  // Which session each seat of box-chat's roster is about (Core's sessionStartedAt): its discovery holds the nodes the roster was built from,
  // however old. Empty for an older Apps or a single rig, which don't say.
  const rosterSessions = () => {
    let d = null; try { d = chat?.discovery?.(); } catch { /* not said */ }
    return new Map((d?.rigs ?? []).flatMap((/** @type {any} */ r) => (Array.isArray(r?.nodes) ? r.nodes : [])).map((/** @type {any} */ n) => [n?.canonicalSessionName, n?.sessionStartedAt]));
  };
  // mark: whether this read records its rig set's completeness (nodesReadOk, which the agents answer reads). A read outside the agents
  // answer (the lead's runtime) never does, so it can't overwrite the roster's own reading of the same set (CodeRabbit 5031633557).
  // fresh: a read that skips the recent copy and the shared discovery (the shell's own seat check), so it answers from Core now.
  const localNodes = async (rigs, { fresh = false, mark = true } = {}) => {
    const want = JSON.stringify([...rigs].sort());
    const markOk = (/** @type {boolean} */ ok) => {
      if (!mark) return;
      nodesReadOk.delete(want); nodesReadOk.set(want, ok);   // newest last, so the prune below drops the oldest set, on every path
      if (nodesReadOk.size > 50) nodesReadOk.delete(nodesReadOk.keys().next().value);
    };
    if (!fresh && cfg.agentRigs === "all" && nodesRecent?.key === want && now() - nodesRecent.at < ENRICH_ALL_MS) return nodesRecent.val;
    const shared = fresh ? null : await sharedNodes(rigs);
    if (shared) { markOk(shared.complete); nodesRecent = { key: want, at: shared.at, val: shared.val }; return shared.val; }   // kept only as long as the discovery is young
    markOk(false);
    const ps = await daemon("/api/ps");
    if (ps.status !== 200 || !Array.isArray(ps.body)) return null;
    const direct = [], reads = [];
    for (const e of ps.body.slice(0, 100)) {
      if (!e || typeof e !== "object") continue;
      const rigName = str(e.rigName) ?? str(e.name);
      if (typeof e.logicalId === "string") direct.push(e);
      else if (Array.isArray(e.nodes)) direct.push(...e.nodes.map((n) => ({ rigName, rigId: e.rigId, ...n })));
      else if (typeof e.rigId === "string" && rigs.has(rigName)) reads.push(Object.assign(() => daemon(`/api/rigs/${encodeURIComponent(e.rigId)}/nodes`).then((r) => r.status === 200 && Array.isArray(r.body) ? r.body.map((n) => ({ rigName, rigId: e.rigId, ...n })) : null), { rigId: e.rigId }));
    }
    // The all-rigs list also enriches About from Core. Bound these inventory projections just like box-chat's roster reads.
    const groups = new Array(reads.length); let next = 0;
    await Promise.all(Array.from({ length: Math.min(5, reads.length) }, async () => { while (next < reads.length) { const i = next++; groups[i] = await reads[i](); } }));
    markOk(groups.every((nodes) => nodes !== null));
    const ids = reads.map((r) => r.rigId);
    groups.forEach((nodes, i) => { if (nodes) nodesByRig.set(ids[i], nodes); });
    const readNow = now();
    for (const n of [...direct, ...groups.flat()]) if (n && typeof n === "object") nodeReadAt.set(n, readNow);
    if ((fresh || cfg.agentRigs !== "all") && groups.some((nodes) => nodes === null)) return null;
    const val = [...direct, ...groups.flatMap((nodes, i) => nodes ?? nodesByRig.get(ids[i]) ?? [])].filter((n) => n && typeof n === "object");
    if (cfg.agentRigs === "all") nodesRecent = { key: want, at: now(), val };
    return val;
  };
  // Where this machine offers no shell (noShell), an agent whose pane has dropped to its shell is watch-only: its terminal refuses keys and
  // text. Read from the pane itself first (tmux): Core only reports shell_foreground some seconds after an exit, and a page left open in
  // Type would type into the shell meanwhile. The page's typing polls keep a pane reading PANE_TTL_MS; the terminal's input filter asks
  // fresh ({ fresh: true }), so a key in the second after the agent exits is never let through on an older pane reading. Reads of one seat's
  // pane already under way are shared (a burst across viewers, or a poll and a key together, costs one tmux call). Where the pane can't
  // be read, ask Core freshly (kept GONE_TTL_MS for the polls; a fresh check asks Core again each time, so it never takes an older Core
  // reading either), never About's older or partially kept nodes. An unread answer or an absent seat is unknown. cfg.paneCommand stands
  // in for tmux in tests.
  const goneSeats = new Map(), paneSeats = new Map(), paneReads = new Map(), GONE_TTL_MS = 3000, PANE_TTL_MS = 1000;
  const commandOfSeat = (/** @type {string} */ seat) => (typeof cfg.paneCommand === "function" ? cfg.paneCommand : paneCommand)(seat, { tmpdir: tmuxDir() });
  const readPane = (/** @type {string} */ seat) => {
    let r = paneReads.get(seat);
    if (!r) {
      r = Promise.resolve().then(() => commandOfSeat(seat)).catch(() => null).finally(() => { if (paneReads.get(seat) === r) paneReads.delete(seat); });
      paneReads.set(seat, r);
    }
    return r;
  };
  const seatShell = async (/** @type {string} */ seat, { fresh = false } = {}) => {
    const p = paneSeats.get(seat);
    if (!fresh && p && now() - p.at < PANE_TTL_MS) return p.shell;
    const command = await readPane(seat);
    if (command) {
      const shell = isShellCommand(command);
      paneSeats.set(seat, { shell, at: now() }); if (paneSeats.size > 200) paneSeats.delete(paneSeats.keys().next().value);
      return shell;
    }
    const k = goneSeats.get(seat);
    if (!fresh && k && now() - k.at < GONE_TTL_MS) return k.gone;
    const rig = String(seat).split("@")[1];
    const nodes = rig ? await localNodes(new Set([rig]), { fresh: true, mark: false }).catch(() => null) : null;   // the shell's own check: never the roster's completeness reading
    // Neither source can establish this seat's current state: unknown, even after an earlier running reading expired.
    const node = Array.isArray(nodes) ? nodes.find((n) => n?.canonicalSessionName === seat || n?.sessionName === seat) : null;
    if (!node) return null;
    const gone = shellInFront(node);
    goneSeats.set(seat, { gone, at: now() }); if (goneSeats.size > 200) goneSeats.delete(goneSeats.keys().next().value);
    return gone;
  };
  /** Whether this seat is asleep by Core's own read now (its rig's nodes, fresh): true or false, or null when that can't be read. */
  const seatAsleepNow = async (/** @type {string} */ seat) => {
    const rig = String(seat).split("@")[1];
    const nodes = rig ? await localNodes(new Set([rig]), { fresh: true, mark: false }).catch(() => null) : null;
    const node = Array.isArray(nodes) ? nodes.find((n) => n?.canonicalSessionName === seat || n?.sessionName === seat) : null;
    return node ? seatSleepOf(node)?.state === "asleep" : null;
  };
  /** Whether this agent's terminal takes typing now: "on" everywhere a shell is allowed. Where this machine offers no shell (noShell), "gone"
   *  while its pane shows a shell, and "unknown" while that can't be read: a line this machine holds fails closed, so a pane that may be a
   *  shell never takes keys (the screen still streams). */
  /** What's in front by the pane's own reading only ("agent", "shell", or "unknown" when tmux can't say), never Core's: a page confirms an
   *  agent's return from this, and Core's reading may be from before a quit (CodeRabbit on #5770). Kept pane readings serve a poll. */
  const paneFront = async (/** @type {string} */ seat, { fresh = false } = {}) => {
    const p = paneSeats.get(seat);
    if (!fresh && p && now() - p.at < PANE_TTL_MS) return p.shell ? "shell" : "agent";
    const command = await readPane(seat);
    return command ? (isShellCommand(command) ? "shell" : "agent") : "unknown";
  };
  const typingFrom = (/** @type {boolean | null} */ shell) => (cfg.noShell !== true ? "on" : shell === true ? "gone" : shell === null ? "unknown" : "on");
  const typingOf = async (/** @type {string} */ seat, { fresh = false } = {}) => {
    if (cfg.noShell !== true) return "on";
    return typingFrom(await seatShell(seat, { fresh }).catch(() => null));
  };
  // "Who you are": whose Needs you view THIS browser shows, and the person its
  // answers are attributed to. Not authentication. Precedence: this browser's pick > config person > the
  // ONE human Core lists > none (a choice still to make).
  let humansCache = { at: 0, list: null };
  // Each change to Core's people (a removal, an add) starts a new generation: a read begun before it answers into its own request only, so
  // a removal is never undone in the cache by a list Core gave before it.
  let humansGen = 0;
  const peopleChanged = () => { humansGen++; humansCache = { at: 0, list: null }; };
  // The computer user's full name, for "Add me" (add-self.mjs ownFullName): read once, never failing the page.
  let ownNameRead = /** @type {Promise<string> | null} */ (null);
  const ownName = () => (ownNameRead ??= Promise.resolve((fullNameOpt ?? ownFullName)()).then((n) => (typeof n === "string" ? n : ""), () => ""));
  const humans = async () => {
    if (Date.now() - humansCache.at < 30e3 && humansCache.list) return humansCache.list;
    const gen = humansGen;
    const g = await daemon("/api/gateway/connections");
    // Core lists no one when it can't read its people (registry unavailable): that's unknown, never "nobody", so it proves no one gone.
    const list = g.body?.registry?.state !== "unavailable" && Array.isArray(g.body?.humans) ? g.body.humans.filter((h) => typeof h?.entityId === "string" && h.entityId).map((h) => ({ id: h.entityId, name: String(h.displayName ?? h.name ?? h.label ?? h.entityId), ...(typeof h.email === "string" ? { email: h.email } : {}), ...(typeof h.address === "string" && h.address ? { address: h.address } : {}) })) : null;
    if (gen === humansGen) humansCache = { at: Date.now(), list };
    return list;
  };
  // Core's person through `rig gateway human add`, as this host's own user (People's Add me).
  const addHuman = (/** @type {string} */ id, /** @type {string} */ name) => new Promise((resolve, reject) => {
    // Never from a test (node --test sets NODE_TEST_CONTEXT): this runs the REAL rig, which would add a person to the daemon of whatever
    // machine runs the suite. A test that binds passes its own addHuman.
    if (process.env.NODE_TEST_CONTEXT) { reject(new Error("a test can't add a person through the real rig: pass addHuman")); return; }
    execFile("rig", ["gateway", "human", "add", id, "--display-name", name, "--delivery-class", "B", "--actor", "studio-ui"], { timeout: 20_000, env: process.env },
      (err, _out, errOut) => (err ? reject(new Error(String(errOut || err.message).trim().split("\n").pop()?.slice(0, 200) ?? "rig failed")) : resolve(undefined)));
  });
  // Each browser keeps its own pick (a view cookie, one browser's pick never changes another's view). It isn't
  // authentication: it's validated against Core's people on every request and only selects whose queue view is shown.
  // The local page is plain http, so the cookie keeps the plain name (a __Host- cookie must be Secure).
  const PICK = "studio_person", pickRe = /(?:^|;\s*)studio_person=([^;]{1,200})/;
  const pickOf = (req) => { const m = pickRe.exec(String(req.headers.cookie ?? "")); try { return m ? decodeURIComponent(m[1]) : null; } catch { return null; } };
  // A Studio with no sign-in: the funnels Core reports reaching its own listeners (this port; port+1, which Core still reserves though
  // Files no longer listens there; each preview slot) or the Studio SDK's supervisor on Core's SDK port (cfg.sdkRuntime: with no sign-in
  // it admits a loopback Host as the owner, so a TCP forward there reaches the same work), where the marker can't guard. The SDK refuses
  // on its own side too; counting it here closes this page with the same band, so the person sees why. Core restarts Studio when its
  // funnels change, so it's worked out once, at the first request (the port is known by then).
  let exposure = null;
  const sdkPort = (() => { try { const u = new URL(String(cfg.sdkRuntime ?? "")); return u.port ? Number(u.port) : null; } catch { return null; } })();
  const exposed = () => {
    if (exposure) return exposure;
    exposure = funnelExposure(cfg.funnel, [cfg.port, cfg.port + 1, ...((previews?.slots ?? []).map((x) => Number(x?.port))), ...(Number.isInteger(sdkPort) ? [sdkPort] : [])]);
    if (exposure.length) console.error(`studio-ui: shared on the internet through Tailscale Funnel without a sign-in (${exposure.map((x) => x.origin || "an unreadable funnel").join(", ")}): closed until that's fixed`);
    return exposure;
  };
  // "Open all terminals" on the owner's OWN computer: Core opens every rig side by side
  // in the Herdr app on the daemon's desktop (POST /api/terminal/open-all). Offered only where that desktop is the viewer's: the page was
  // asked for at a loopback name (a phone over the tailnet would open it on someone else's screen), nothing proxied it, and Core says
  // Herdr is there and running.
  // The owner's OWN computer: a page asked for at a loopback name, nothing proxying it (Herdr's desktop and "Add a rig").
  const ownComputer = (req) => {
    if (!req) return false;
    const host = String(req.headers.host ?? "").replace(/:\d+$/, "").toLowerCase();
    if (!["127.0.0.1", "localhost", "[::1]"].includes(host)) return false;
    return !Object.keys(req.headers).some((h) => h.startsWith("cf-") || h.startsWith("x-forwarded-") || h === "forwarded" || h === "via");
  };
  /** Core's word on Herdr on this machine: installed (available) and running (alive); null when it can't be read. */
  const herdrStatus = async () => {
    const st = await daemon("/api/terminal/status?provider=herdr", 3000);
    const h = st.status === 200 && Array.isArray(st.body?.providers) ? st.body.providers.find((x) => x?.name === "herdr") : null;
    // Core's status is a socket check: answering, Herdr is installed and running; silent, it may be stopped or not installed, so
    // installed is unknown (null), never a false "not installed". The show rule reads running only.
    return h ? { installed: h.status?.available ? true : null, running: Boolean(h.status?.available && h.liveness?.alive) } : st.status === 200 ? { installed: null, running: false } : null;
  };
  const herdrDesktop = async (req) => {
    // Not "|| herdrForwarded(cfg)": a local Studio always has a direct SDK runtime, so it always looks able to carry /team/, yet its
    // SDK place offers no /team/ (team null), so that check would hide the desktop button.
    if (!ownComputer(req)) return false;
    return (await herdrStatus())?.running === true;
  };
  // A local socket (and the agent listener beside it) skips the door, so without one this Studio refuses both.
  if (cfg.localSocket && !cfg.door) throw new Error(LOCAL_SOCKET_REFUSED);
  if (cfg.agentPort && !cfg.localSocket) throw new Error("an agent port is configured without a local socket: refusing to start");
  if (cfg.agentPort && cfg.agentPort === cfg.port) throw new Error("the agent port can't be the ingress port: refusing to start");
  const door = async (req) => {
    // No sign-in: everything that reaches the port is treated as its owner. Tailscale's proxy (an HTTP handler, Tailscale
    // 1.72 and later) sets FUNNEL_MARKER on a request that came in from the public internet through Funnel and deletes any copy a caller
    // sends, so the marker means someone outside: refused, for pages, reads and live connections alike. The marker only
    // ever refuses. Its absence proves nothing (a TCP forward or an older Tailscale sends none), so a Studio with no sign-in stays off the
    // public internet; this check doesn't make it safe there.
    if (req.headers?.[FUNNEL_MARKER] !== undefined) { req.openrigRefusal = "public"; return false; }
    // Shared through Funnel where the marker can't be relied on (a TCP forward, an older or unknown Tailscale): every request looks local,
    // and the outside visitor can't be told from the owner, so nothing is served to anyone, reads included (Work, conversations, the
    // Press, files), until it's fixed. The owner here is closed out too: that's the accepted cost of this one unsafe setup, and
    // EXPOSED_WORDS says how to end it. What's left: /healthz (answered before the door) and the refusal's fixed page and info read.
    if (exposed().length) { req.openrigRefusal = "exposed"; return false; }
    return true;
  };
  // Who is who: with no sign-in, every request that reaches this host is this computer's owner on its own page. There's no verified
  // e-mail; the configured person or Core's only person stands for them.
  // personOf: who this request is shown as (the person pick is a VIEW and may set it). actorOf: who it acts as.
  // Core removes a person its own way (`rig gateway human remove`, never --force: it refuses while they have open conversations or rows).
  // Never from a test, for the same reason as addHuman: a test passes its own removeHuman.
  const removeHuman = (/** @type {string} */ id) => new Promise((resolve, reject) => {
    if (process.env.NODE_TEST_CONTEXT) { reject(new Error("a test can't remove a person through the real rig: pass removeHuman")); return; }
    execFile("rig", ["gateway", "human", "remove", id], { timeout: 20_000, env: process.env },
      (err, _out, errOut) => (err ? reject(refusalError(errOut || err.message)) : resolve(undefined)));
  });
  // The person or customer the config names stands only while Core lists them: one removed here (People's Remove) isn't "you" any more,
  // and Core refuses writes from them, so nobody is until a person is chosen. A list that couldn't be read keeps the config (unknown, not gone).
  // Whom this Studio removed (its history, and each removal since): one of them stays gone even when Core lists no one now.
  const removedHere = removedIds(cfg.dataDir);
  let doorMissAt = 0;
  const actorOf = async (req) => {
    // Behind a door, the acting person is the one it admitted, never the configured one: the registered person the principal names
    // (`person`, checked against Core's people list); with no `person` given, the registered person whose email is the principal's
    // (door.md); else no one (the request is still admitted; its writes name no person). A `person` given never falls back to the email:
    // not one that isn't listed yet, and not one in a shape that isn't an id (an address, mixed case).
    if (theDoor) {
      const principal = req?.openrigPrincipal, person = principalPerson(principal), email = principalEmail(principal);
      const given = principal?.person != null && principal.person !== "";
      const find = (list) => (person ? list?.find((x) => x.id === person)
        : !given && email ? list?.find((x) => typeof x.email === "string" && x.email.trim().toLowerCase() === email) : null);
      let h = person || email ? find(await humans()) : null;
      // A person the door just registered isn't in the kept list yet: read Core's list again (at most every 5 s), so they act as
      // themselves within moments rather than after the list's 30 s.
      if (!h && person && Date.now() - doorMissAt > 5e3) { doorMissAt = Date.now(); humansCache.at = 0; h = find(await humans()); }
      return { id: h?.id ?? null, source: "door" };
    }
    const list = await humans();
    if (cfg.person && configGone(list, cfg.person, removedHere)) return { id: null, source: null, configGone: cfg.person };
    if (cfg.person) return { id: cfg.person, source: "config" };
    if (list && list.length === 1) return { id: list[0].id, source: "only" };
    return { id: null, source: null };
  };
  // A person's name as Core knows them (People), for a line that says who did something; null when unknown or not a person here.
  // The computer's own account (Core's person at the terminal is named after it) isn't a person's name: said as no one in particular.
  const personName = async (/** @type {string | null} */ id) => {
    const n = id ? (await humans().catch(() => null))?.find((h) => h.id === id)?.name ?? null : null;
    let account = ""; try { account = userInfo().username; } catch { /* unknown */ }
    return n && n !== account ? n : null;
  };
  // A pick carries a short tag ("local": the one local viewer) and applies only under that tag; an older untagged pick applies too.
  const PICK_TAG = createHash("sha256").update("studio-pick\nlocal").digest("hex").slice(0, 16);
  /** This browser's Viewing as pick (the view cookie), or back to its default (null): the one place the cookie is written (People's Add me
   *  and the account menu's Viewing as), so the two can't drift. Writes the 200 head; the caller sends the body.
   *  @param {import("node:http").ServerResponse} res @param {import("node:http").IncomingMessage} req @param {string | null} id */
  const setPick = async (res, req, id) => {
    const https = String(req.headers["x-forwarded-proto"] ?? "") === "https";
    const cookie = id === null ? `${PICK}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`
      : `${PICK}=${encodeURIComponent(id)}~${PICK_TAG}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000${https ? "; Secure" : ""}`;
    res.writeHead(200, { "content-type": "application/json", ...SEC, "set-cookie": cookie });
  };
  // Add me, one at a time: two tabs pressing it together run in turn, so the second finds the first's person (409 someone) rather than
  // racing it into Core.
  let addSelfTurn = Promise.resolve();
  const pickedFor = async (req) => {
    const raw = req ? pickOf(req) : null; if (!raw) return null;
    const at = raw.lastIndexOf("~"), tag = at > 0 ? raw.slice(at + 1) : "";
    if (/^[0-9a-f]{16}$/.test(tag)) return tag === PICK_TAG ? raw.slice(0, at) : null;
    return raw;
  };
  const personOf = async (req) => {
    const list = await humans(); const known = (id) => !!id && !!list?.some((h) => h.id === id);
    const picked = await pickedFor(req);
    if (known(picked)) return { id: picked, source: "chosen" };
    return actorOf(req);
  };
  const personId = async (req) => (await personOf(req)).id;
  /** Who a write from this request is recorded as, and the view it reads under: the places' rule, shared with the agent routes' own
   *  writes (a held message sent as a queue request). A request with no person to record is this machine's owner on its own page: it's
   *  recorded as the configured customer seat, never refused (a local Studio needs no account). No one registered (the person declined it
   *  at setup; Core's list read and empty, never unread): the machine's owner views as Core's unattributed person. With no one registered
   *  Core's every view shows everything, so Needs you lists the team's asks (the operator sends them to human@host then), and an answer is
   *  recorded as human@host, never refused for want of a person to choose. */
  const actingAs = async (req) => {
    const entityId = await personId(req), actorEntityId = await actorId(req), people = await humans();
    const unregistered = Array.isArray(people) && people.length === 0 && !entityId;
    const configured = configuredCustomer(cfg.customer, people, removedHere);
    const actorSession = theDoor ? null : !actorEntityId && configured ? configured : unregistered && !actorEntityId ? UNATTRIBUTED_PERSON : null;
    const admittedEmail = theDoor ? principalEmail(req.openrigPrincipal) : null;
    const viewId = entityId ?? (unregistered ? UNATTRIBUTED_VIEW : null);
    return { entityId, actorEntityId, people, unregistered, actorSession, viewId, actorLocal: !theDoor, ...(admittedEmail ? { admittedEmail } : {}) };
  };
  // Live's viewer ("waiting on you" is the person looking): their person address and every person's name by address, so a
  // request to someone else reads "waiting on Maya". With no one registered, this machine's one person is the viewer of every person
  // request (Core's unattributed view); with people registered but none resolved for this browser, the viewer is unknown: neutral words.
  // One short budget for all of it (LIVE_VIEWER_MS): the open requests never wait on a slow people read; the read goes on and fills the
  // cache for next time. A list that can't be read is an unknown viewer at once (its null isn't cached, so resolving the person would read it
  // twice more); a list read is cached, and the pick, the config person and the only person resolve from it.
  const liveViewer = (req) => soonOr(liveViewerOf(req), LIVE_VIEWER_MS, { viewer: { known: false }, people: {} });
  const liveViewerOf = async (req) => {
    let list = null, id = null;
    try { list = await humans(); if (!Array.isArray(list)) return { viewer: { known: false }, people: {} }; id = await personId(req); } catch { return { viewer: { known: false }, people: {} }; }
    // People the config hides (routing-only) are never published; whether anyone is registered still counts them.
    const hidden = new Set(cfg.hiddenPeople ?? []);
    const people = Object.fromEntries(list.filter((h) => !hidden.has(h.id)).map((h) => [`${h.id}@external`, h.name || h.id]));
    // No one registered (a configured person who isn't registered included): the machine's one person.
    if (list.length === 0) return { viewer: { known: true, everyone: true }, people };
    const me = id && !hidden.has(id) && list.some((h) => h.id === id) ? `${id}@external` : null;
    return { viewer: me ? { known: true, address: me, name: people[me] ?? null } : { known: false }, people };
  };
  const actorId = async (req) => (await actorOf(req)).id;
  // Who a conversation send (and the read that marks "You") is made as. Without a door: this computer's owner on its own page, box-chat's
  // trusted local caller (the configured customer seat). Behind a door: the admitted person as their own registered person, through
  // box-chat's gate like any verified person, never the local caller; with no person, nothing is sent (never as the configured caller
  // instead) and no send reads "You".
  const NO_SENDER = "This machine hasn't linked your sign-in to a person yet, so nothing was sent. Try again in a moment; your text is kept.";
  const asSender = async (req, viewer) => {
    if (!theDoor) { viewer.email = null; viewer.localPrimary = true; return viewer; }
    const email = principalEmail(req?.openrigPrincipal), id = (await actorOf(req).catch(() => null))?.id ?? null;
    const h = id ? (await humans().catch(() => null))?.find((x) => x.id === id) : null;
    viewer.email = email;
    viewer.human = id ? { email, address: h?.address ?? `${id}@external`, label: h?.name ?? id } : { email, address: null, label: null, reason: NO_SENDER };
    return viewer;
  };
  // The place servers: server/places/<id>.mjs, loaded once; a missing file is simply no server for that place.
  const placeServer = new Map();
  const placeFor = async (id) => {
    if (places) return places[id] ?? null;
    if (!placeServer.has(id)) { let m = null; try { m = (await import(pathToFileURL(path.join(HERE, "places", `${id}.mjs`)).href)).default; } catch { m = null; } placeServer.set(id, typeof m === "function" ? m : m?.handle ?? null); }
    return placeServer.get(id);
  };
  // A paired machine's Terminal: the machines place's check (places/machines.mjs terminalSeat), for its info route and its socket.
  // Conversation continuity: box-chat's sessions and earlier answers, as the page reads them, for this machine's agents and another's.
  // "Couldn't read" only when box-chat says Core has the read and it failed (supported: true); any other failure (an older Apps' 405, an
  // older Core read back as unreadable) shows nothing new, never a false error on every Conversation.
  const sessionsAnswer = (code, c) => {
    if (code !== 200) return c?.supported === true ? { ok: false, supported: true, why: c?.reason ?? "This agent's earlier sessions couldn't be read." } : { ok: true, supported: false };
    if (c?.supported !== true || !Array.isArray(c.sessions)) return { ok: true, supported: false };
    const current = c.sessions.find((x) => x?.current) ?? null;
    // The current session's id too: a paired seat's conversation is that session's record, read as an earlier one is (/current below).
    return { ok: true, supported: true, current: current ? { ...(typeof current.id === "string" ? { id: current.id } : {}), startedAt: current.startedAt, continuity: current.continuity, recap: current.recap } : null,
      earlier: c.sessions.filter((x) => x && !x.current).map((x) => ({ id: x.id, startedAt: x.startedAt, endedAt: x.endedAt, endedAtDerived: x.endedAtDerived === true,
        // Core's own readable: true, false (the record is gone), or null (Core can't tell, e.g. a Codex record not in its start-date
        // folders). Absent (an older Core) stays absent, so it never reads as "can't tell".
        ...(typeof x.readable === "boolean" || x.readable === null ? { readable: x.readable } : {}) })) };
  };
  /** Whether a paged answer confirms the window it was asked for: one that asked a place (before, or forward) needs the provider's record
   *  token back, the one it named when it named one. An older provider ignores the place and sends its newest messages with no token; taken
   *  as the asked window they'd show twice and close a stretch still unread. A valid final page needs no olderFrom. @param {any} asked @param {any} c */
  const confirmsPage = (asked, c) => !asked || (asked.before === undefined && asked.forward === undefined)
    || (typeof c?.generation === "string" && /^[0-9a-f]{16}$/.test(c.generation) && (asked.generation === undefined || asked.generation === c.generation));
  /** A paged answer naming ANOTHER record (its token isn't the one asked with): refused, as a read that failed; the page's next full read
   *  starts its paging again on the new record. */
  const UNCONFIRMED_PAGE = Object.freeze({ ok: false, error: "window_unconfirmed", why: "The conversation couldn't be read." });
  /** A paged answer with no token at all (an older provider, which ignores the place asked): its messages are shown, marked unconfirmed, with
   *  no place to read on from, so the page never counts the stretch it asked for as read (fail open: the history stays usable, honestly).
   *  @param {any} c */
  const noToken = (c) => !(typeof c?.generation === "string" && /^[0-9a-f]{16}$/.test(c.generation));
  const unconfirmedPage = (/** @type {any[]} */ messages) => ({ ok: true, unconfirmed: true, messages });
  const earlierAnswer = (code, c, asked = null) => (code === 200 && c?.gone ? { ok: false, gone: true } : code === 200 && c?.supported === false ? { ok: false, supported: false }
    // Core's own code (its read and its host read-through keep it: session_not_for_node, record_gone, record_unreadable, ...), so the
    // page can tell a definite refusal from one worth a Try again. Only a short known-shaped word, never free text.
    : code !== 200 ? { ok: false, why: c?.reason ?? "This agent's earlier session couldn't be read.", ...codeOf(c) }
    : !confirmsPage(asked, c) ? (noToken(c) ? unconfirmedPage(markKnown(chatMessages(c.messages))) : { ...UNCONFIRMED_PAGE })
    : { ok: true, windowed: c.windowed === true, ...windowFacts(c), messages: markKnown(chatMessages(c.messages)) });
  /** olderFrom: where a record read goes further back (a page back reads the window ending there, with the answer's generation token).
   *  Only a whole offset and a 16-hex token pass. An older conversation provider sends neither, and the page then offers no page back. @param {any} c */
  const windowFacts = (c) => ({ ...(Number.isSafeInteger(c?.olderFrom) && c.olderFrom >= 0 ? { olderFrom: c.olderFrom } : {}),
    ...(typeof c?.generation === "string" && /^[0-9a-f]{16}$/.test(c.generation) ? { generation: c.generation } : {}) });
  /** Core's or the conversation provider's code on a refusal: a short known-shaped word only. @param {any} c */
  const codeOf = (c) => (typeof c?.error === "string" && /^[a-z_]{1,40}$/.test(c.error) ? { error: c.error } : {});
  /** A page back through a record: ?before=<record offset from an answer's olderFrom>, optionally &after=<a line start the page already
   *  has, where the page stops> and &generation=<the answer's token>. -> the options the conversation provider takes ({} when there's no
   *  before), or null when any isn't well formed. @param {URLSearchParams} q */
  const pageBack = (q) => {
    const b = q.get("before"), af = q.get("after"), g = q.get("generation");
    const offset = (/** @type {string} */ x) => /^\d{1,16}$/.test(x) && Number.isSafeInteger(Number(x));
    if (b === null) return af === null && g === null ? {} : null;
    if (!offset(b) || (af !== null && !(offset(af) && Number(af) <= Number(b))) || (g !== null && !/^[0-9a-f]{16}$/.test(g))) return null;
    return { before: Number(b), ...(af !== null ? { after: Number(af) } : {}), ...(g !== null ? { generation: g } : {}) };
  };
  const PLACE_UNREADABLE = "That place in the conversation isn't one this Studio can read.";
  const offsetText = (/** @type {string} */ x) => /^\d{1,16}$/.test(x) && Number.isSafeInteger(Number(x));
  /** A search in one conversation: ?find=<words, 1-100 characters>, optionally &findUntil=<where the last scan stopped>, &generation=<the
   *  first answer's token> and &tools=1 (tool output too). -> the conversation provider's options, undefined when there's no search, or null
   *  when any isn't well formed. @param {URLSearchParams} q */
  const searchAsk = (q) => {
    const f = q.get("find"), u = q.get("findUntil"), g = q.get("generation"), t = q.get("tools");
    if (f === null) return undefined;
    if (!f.trim() || f.length > 100 || (u !== null && !(offsetText(u) && Number(u) > 0)) || (g !== null && !/^[0-9a-f]{16}$/.test(g)) || (t !== null && t !== "1")) return null;
    return { find: f, ...(u !== null ? { findUntil: Number(u) } : {}), ...(g !== null ? { generation: g } : {}), ...(t === "1" ? { tools: true } : {}) };
  };
  /** A page forward from a place (a search hit opened in place, then Show later messages): ?forward=<a line start>, optionally
   *  &forwardUntil=<where the newest window begins> and &generation. -> options, undefined, or null as searchAsk. @param {URLSearchParams} q */
  const forwardAsk = (q) => {
    const f = q.get("forward"), u = q.get("forwardUntil"), g = q.get("generation");
    if (f === null) return undefined;
    if (!offsetText(f) || (u !== null && !(offsetText(u) && Number(u) >= Number(f))) || (g !== null && !/^[0-9a-f]{16}$/.test(g))) return null;
    return { forward: Number(f), ...(u !== null ? { forwardUntil: Number(u) } : {}), ...(g !== null ? { generation: g } : {}) };
  };
  /** A search's answer as the page reads it: each hit's place, id, who, when and a line of context (or that it's too long to show), where
   *  the scan stopped and whether it reached the start. Only known-shaped values pass. @param {number} code @param {any} c */
  const searchAnswer = (code, c) => {
    if (code !== 200) return { ok: false, why: c?.reason ?? "This conversation couldn't be searched just now.", ...codeOf(c) };
    if (c?.search?.supported !== true) return { ok: false, supported: false, why: "Searching this conversation needs a newer OpenRig on its machine." };
    const hits = (Array.isArray(c.search.hits) ? c.search.hits : []).slice(0, 100).filter((h) => Number.isSafeInteger(h?.offset) && h.offset >= 0).map((h) => ({
      offset: h.offset, from: ["user", "agent", "tool"].includes(h.from) ? h.from : "agent",
      ...(typeof h.id === "string" && /^m-[0-9a-f]{1,64}$/.test(h.id) ? { id: h.id } : {}),
      ...(typeof h.at === "string" && Number.isFinite(Date.parse(h.at)) ? { at: h.at } : {}),
      ...(h.skipped === "too_long" ? { skipped: "too_long" } : { snippet: String(h.snippet ?? "").slice(0, 400) }) }));
    return { ok: true, ...windowFacts(c), hits, ...(Number.isSafeInteger(c.search.scannedFrom) && c.search.scannedFrom >= 0 ? { scannedFrom: c.search.scannedFrom } : {}), done: c.search.done === true,
      // How far back it has looked, for the page's progress line: when the line the scan stopped at was written, and the record's size.
      ...(typeof c.search.scannedAt === "string" && Number.isFinite(Date.parse(c.search.scannedAt)) ? { scannedAt: c.search.scannedAt } : {}),
      ...(Number.isSafeInteger(c.search.total) && c.search.total >= 0 ? { total: c.search.total } : {}) };
  };
  /** A page forward's answer: its messages, and where the next page forward begins (none: it reached the newest window). */
  const forwardAnswer = (/** @type {number} */ code, /** @type {any} */ c, /** @type {any} */ labels = null, /** @type {any} */ asked = null) => (code !== 200
    ? { ok: false, why: c?.reason ?? "The conversation couldn't be read.", ...codeOf(c) }
    : !confirmsPage(asked, c) ? (noToken(c) ? unconfirmedPage(markKnown(chatMessages(c.messages, labels))) : { ...UNCONFIRMED_PAGE })
    : { ok: true, ...windowFacts(c), messages: markKnown(chatMessages(c.messages, labels)), ...(Number.isSafeInteger(c.laterFrom) && c.laterFrom >= 0 ? { laterFrom: c.laterFrom } : {}) });
  const pairedSeat = async (id, seat) => {
    const mp = await placeFor("machines");
    return typeof mp?.terminalSeat === "function" ? mp.terminalSeat(daemon, id, seat) : { ok: false, status: 404 };
  };
  // Agents this Studio watches and sends work to but never types into: each paired machine's list in this Studio's own Core (its host
  // registry entry), read through Core and kept a few seconds (places/lib/protected-seats.mjs). Paired Talk and the paired terminal both
  // ask it. A Core that also enforces the list at its relay refuses the same input there; an older one doesn't.
  const protect = protectedSeats({ read: (hostId) => readProtected(daemon, hostId) });
  /** "on" | "off" | "unknown" for a paired machine's seat. `stale` answers from the last read (the open socket's every message). @param {string} id @param {string} seat @param {{ stale?: boolean }} [o] */
  const pairedTyping = async (id, seat, o) => { const g = await protect.state(id, seat, o); return g === "protected" ? "off" : g === "unknown" ? "unknown" : "on"; };

  // The conversation backend: studio-collab's box-chat (identity-checked reads, verified sends). Missing: conversations say so.
  let chat = boxChat;
  if (!chat && cfg.appsRoot) {
    try {
      const { createBoxChat, createSendLog } = await import(pathToFileURL(path.join(cfg.appsRoot, "providers/studio-collab/lib/box-chat.mjs")).href);
      const settings = () => cfg.lead ? { lead: cfg.lead, customer: cfg.customer, appAgents: {}, ...(Object.hasOwn(cfg, "humanPrincipals") ? { humanPrincipals: cfg.humanPrincipals } : {}), ...(cfg.agentRigs === "all" ? { agentRigs: "all" } : {}) } : null;
      // The human check applies while the config names humanPrincipals, chosen per call: a box that gains
      // or drops the key by reload is checked accordingly at its next send, with no restart. The module is loaded once; an Apps without it
      // keeps the plain gate. Never wrapped when the key is absent: with no lead, settings() is null and the check would refuse.
      const plainGate = async (req) => req.viewer;
      let wsGate = null;
      try {
        const { workspaceHumanGate } = await import(pathToFileURL(path.join(cfg.appsRoot, "providers/studio-collab/lib/workspace-human.mjs")).href);
        wsGate = workspaceHumanGate({ gate: plainGate, settings, daemon: cfg.daemon, bearer: cfg.bearer, fetchImpl });
      } catch { wsGate = null; }
      // A viewer with a verified e-mail and NO link sends through the plain gate: attribution is never a gate. A viewer who HAS a link takes
      // the human check, so their send goes as their own person; a link Core can't confirm right now (the check names no person, only a
      // reason) goes through the plain gate instead, as the customer seat with the e-mail as who typed, never refused. The local page
      // (no e-mail, as on every Studio without a sign-in) always takes the plain gate.
      // Behind a door the host already names the admitted person (asSender): the door's mapping is who acts, never an email link here.
      const humanGate = async (/** @type {any} */ req) => {
        if (theDoor || !(wsGate && Object.hasOwn(cfg, "humanPrincipals") && linkedViewer(cfg.humanPrincipals, req.viewer))) return plainGate(req);
        const v = await wsGate(req);
        return v?.human && typeof v.human === "object" && !v.human.address && v.human.reason ? plainGate(req) : v;
      };
      // A conversation read is made as the same verified person a send is (the host sets viewer.email on both), so box-chat can tell this
      // viewer's own sends ("You"). Each human check reads Core twice, and the page polls, so a read's check is kept 30 s per email.
      const readChecks = new Map();
      const readGate = async (req) => {
        const k = `${String(req.viewer?.email ?? "").toLowerCase()}\n${req.viewer?.human?.address ?? ""}`, hit = readChecks.get(k);
        if (hit && Date.now() - hit.at < 30e3) return { ...req.viewer, ...(hit.v.human ? { human: hit.v.human } : {}) };
        const v = await humanGate(req); readChecks.set(k, { at: Date.now(), v }); if (readChecks.size > 200) readChecks.delete(readChecks.keys().next().value);
        return v;
      };
      // box-chat's Core calls need the TERMINAL token when Core has one (it sets one itself on any non-loopback bind): the generation record
      // (/api/sessions/<seat>/generation-record[-expected], terminalAuthGuard) and sends (/api/transport/send). Its other reads (/api/rigs,
      // nodes, transcript tail) check no token. With only the operator token, conversations read 503 and sends 409 on such a Core.
      chat = createBoxChat({
        daemon: cfg.daemon, bearer: cfg.terminalBearer || cfg.bearer, writes: cfg.writes, onAccepted: () => {},
        gate: async (req) => req.viewer?.localPrimary ? req.viewer : req.method === "POST" ? humanGate(req) : req.viewer?.email ? readGate(req) : req.viewer,
        settings,
        // The same send log the classic chat page keeps (one file per seat under the Studio's .runtime), so a send from either page
        // marks the same turns. An older box-chat without it keeps its own in-memory log.
        ...(typeof createSendLog === "function" && cfg.studioDir ? { sendLog: createSendLog(path.join(cfg.studioDir, ".runtime", "box-chat-sends")) } : {}),
      });
    } catch (e) { console.error(`studio-ui: conversations unavailable (${e.message})`); }
  }
  /** The runtimes whose conversation box-chat reads from Core's record. */
  const CHAT_RUNTIMES = new Set(["claude-code", "codex"]);
  const call = async (viewer, verb, { headers = {}, method = "GET", body, rosterLookup, before, after, generation, find, findUntil, tools, forward, forwardUntil, pressMs } = {}) => {
    if (!chat) return [503, { reason: "Conversations aren't set up on this machine." }];
    // Behind a door a send goes only as a person (asSender): box-chat would make one with no person as the configured caller.
    if (theDoor && method === "POST" && !viewer?.human?.address) return [409, { result: "refused", reason: viewer?.human?.reason ?? NO_SENDER }];
    return chat.handle({ method, headers, viewer, socket: {} }, verb, body, { ...(rosterLookup ? { rosterLookup } : {}),
      ...(before !== undefined ? { before } : {}), ...(after !== undefined ? { after } : {}), ...(generation !== undefined ? { generation } : {}),
      // A search (find, findUntil, tools) and a page forward (forward, forwardUntil): searchAsk / forwardAsk checked them.
      ...(find !== undefined ? { find } : {}), ...(findUntil !== undefined ? { findUntil } : {}), ...(tools === true ? { tools } : {}),
      ...(forward !== undefined ? { forward } : {}), ...(forwardUntil !== undefined ? { forwardUntil } : {}),
      // The time this answer has left (a paired agent's one deadline): box-chat never takes longer.
      ...(Number.isSafeInteger(pressMs) && pressMs > 0 ? { pressMs } : {}) });
  };
  const roster = async (viewer, rosterLookup) => {
    const [code, r] = await call(viewer, "roster", { rosterLookup });
    // failed: anything but box-chat's own answer with a why (its "isn't configured" on a Studio with no lead), so a roster read that failed
    // without throwing is unread on any Studio (CodeRabbit 5031458569, 4992001105).
    if (code !== 200 || r?.why || r?.partial === true || r?.complete === false || !Array.isArray(r?.groups)) return { agents: [], why: r?.why || r?.reason || "This machine's agents could not be read completely.",
      ...(code === 200 && r?.why && r?.partial !== true && r?.complete !== false ? {} : { failed: true }) };
    const list = (r.groups ?? []).flatMap((g) => g.agents ?? []);
    // Desk all-rigs: box-chat lists a rig it couldn't read as its own group with why. That rig's agents are unknown, not gone.
    const unread = (r.groups ?? []).filter((g) => g?.why && typeof g.rig === "string" && g.rig).map((g) => ({ rig: g.rig, why: String(g.why).slice(0, 300) }));
    // One canonical form for the read time (toISOString), whatever form box-chat sent it in.
    const stale = cfg.agentRigs === "all" ? new Map(r.groups.filter(g => g.stale && iso(g.readAt)).map(g => [g.rig, new Date(g.readAt).toISOString()])) : new Map();
    return { list, unread, agents: list.map((a) => ({
      // The pod as Core records it, passed on by the chat provider (null: in no pod). An older provider doesn't pass it: then the logical
      // id's first part, as before.
      id: a.seat, key: a.key, name: a.seat.split("@")[0], rig: a.seat.split("@")[1], app: a.runtime,
      pod: Object.prototype.hasOwnProperty.call(a, "pod") ? (typeof a.pod === "string" ? a.pod : "") : a.logicalId?.split(".")[0] ?? "",
      ...(stale.has(a.seat.split("@")[1]) ? { readAt: stale.get(a.seat.split("@")[1]) } : {}),
      // Core's "attached" is a running session someone has attached to (node-inventory sessionStatus): running, not unknown.
      state: a.state === "attached" ? "running" : ["running", "working", "waiting", "idle", "starting", "detached", "stopped", "exited"].includes(a.state) ? a.state : a.state === "failed" ? "exited" : "unknown",
      // Agents wall: Core's terminal needs only the seat's session, not a Chat record, so a running agent without one
      // (Pi) still has its own Terminal. #5102: a Conversation is offered only for a runtime whose conversation box-chat can
      // read (CHAT_RUNTIMES): a Pi seat carries a resume token, but a token alone doesn't make its conversation readable here,
      // so the tab says why instead of offering a read that can only fail.
      capabilities: { conversation: !!(a.available && a.conversation && CHAT_RUNTIMES.has(a.runtime)), terminal: !!a.available, work: true, requests: false },
      // Why there's no Conversation, so the tab says so instead of vanishing: not running; a runtime whose conversation
      // Studio can't read (no record — e.g. Pi, even one holding a resume token); or a chat runtime whose conversation isn't
      // recorded yet (Core records the resume token after launch, a Codex one sometimes only at its next snapshot).
      ...(a.available && a.conversation && CHAT_RUNTIMES.has(a.runtime) ? {} : { conversationWhy: !a.available ? "not-running" : CHAT_RUNTIMES.has(a.runtime) ? "pending" : "no-record" }),
    })) };
  };

  // Network names enrich the next roster read; a slow network never holds the local list.
  let leadNetCache = null, leadNetKey = "", leadNetFlight = null;
  const refreshLeadNetwork = (seats, connections = []) => {
    const key = JSON.stringify([seats, connections]);
    if (key !== leadNetKey) { leadNetKey = key; leadNetCache = null; }
    const last = leadNetCache;
    if (seats.length && net && !leadNetFlight) {
      leadNetFlight = (async () => {
        let timer;
        try {
          const r = await Promise.race([Promise.resolve().then(() => net.agents()), new Promise((_, no) => { timer = setTimeout(() => no(new Error("slow")), 4000); })]);
          // The module answers a failure as {agents: [], why}; that keeps the last good name for these bindings.
          if (leadNetKey === key && !(r && typeof r === "object" && r.why)) leadNetCache = leadNetworkOf(r, seats, connections);
        } catch { /* Keep the last known name for these same bindings. */ }
        finally { clearTimeout(timer); leadNetFlight = null; }
      })();
    }
    return last;
  };
  // The first Agents read after a restart used to take 19.5 s on a box with no network: the local list waited on the lead's bindings
  // read and then the nodes reads (the daemon's limit is 15 s each). Only Core's roster is the list; the bindings (the lead's hub seat) and
  // the nodes (About's details) enrich it. Each runs once at a time behind the list, keeps its last good answer, and is waited for at most
  // ENRICH_WAIT_MS; a slower one lands in the next read (served within 5 s, refreshed behind).
  const ENRICH_WAIT_MS = 1500;
  const bindingsLast = lastGood(ENRICH_WAIT_MS), nodesLast = lastGood(ENRICH_WAIT_MS);
  // The name people see: the member's label (its rig.yaml `label:`, "Chief of staff"), which Core stores on the node. A Core that reports
  // it on the node (label, beside agentSummary) is read from there. An older Core keeps it only behind whoami (identity.memberLabel), read
  // once per seat and kept ten minutes (it changes only when the seat is created or reattached), never holding the roster: a seat not
  // read yet keeps its seat name until the next read.
  const LABEL_TTL_MS = 10 * 60_000, labels = new Map();   // seat -> { label: string | null, at }
  let labelsFlight = null;
  const memberLabels = (seats) => {
    const due = seats.filter((x) => !labels.has(x) || now() - labels.get(x).at > LABEL_TTL_MS);
    if (due.length && !labelsFlight) labelsFlight = Promise.all(due.map(async (seat) => {
      const r = await daemon(`/api/whoami?sessionName=${encodeURIComponent(seat)}&compact=1`, 5000);
      if (r.status !== 200) return;   // unread: tried again at the next read
      const l = r.body?.identity?.memberLabel ?? r.body?.memberLabel;
      labels.set(seat, { label: str(typeof l === "string" ? l.trim() : null, 80), at: now() });
    })).finally(() => { labelsFlight = null; });
    return Promise.race([labelsFlight ?? Promise.resolve(), new Promise((ok) => setTimeout(ok, ENRICH_WAIT_MS))]);
  };
  // The own computer's account link (siteAccountOf): Core's enrolment, read at most ENRICH_WAIT_MS on the page's info read, the last good one kept.
  const siteLast = lastGood(ENRICH_WAIT_MS);
  const accountOf = async () => cfg.account ?? (cfg.machinePage ? null
    : siteAccountOf(await siteLast("site", async () => { const x = await daemon("/api/network/bindings", 5000); return x.status === 200 ? x.body : null; })));
  const agentsBody = async (viewer, signin = undefined) => {
        // The bindings read starts with the roster; the nodes read as soon as the roster names the rigs. Both waits overlap (<= 1.5 s together).
        const boundP = cfg.lead ? bindingsLast(cfg.lead, async () => { const x = await daemon("/api/network/bindings"); return x.status === 200 ? x : null; }) : null;
        const r = await roster(viewer), sessions = rosterSessions();
        const rigs = [...new Set(r.agents.map((a) => a.rig))].sort();
        // A team started outside Studio (rig up) gets its Press duties now, not at the next 10-minute check. Only a complete read says what's
        // there (a failed read listed none, so the next good one made every rig 'new' and re-ran the check); a rig box-chat
        // couldn't read (r.unread) is unknown, not gone, so it counts as present.
        if (!r.why) duties.noticeRigs([...rigs, ...(r.unread ?? []).map((u) => u.rig)]);
        const [bound, nodes, current] = await Promise.all([boundP, rigs.length ? nodesLast(JSON.stringify(rigs), () => localNodes(new Set(rigs))) : null, signin !== undefined ? signin : signinCurrent(cfg, { fetchImpl })]);
        const b = bound ?? { status: 0, body: null };
        const seats = await leadHubSeats(b);
        if (b.status === 200) { ownSeatsCache = ownHubSeats(b.body, r.agents.map((a) => a.id)); ownConnectionsCache = ownHubConnections(b.body, r.agents.map((a) => a.id)); }
        const leadNet = refreshLeadNetwork(seats, leadConnections(b));
        const bySession = new Map(); for (const n of nodes ?? []) for (const k of [n.canonicalSessionName, n.sessionName]) if (typeof k === "string" && k && !bySession.has(k)) bySession.set(k, n);
        await memberLabels(r.agents.map((a) => a.id).filter((id) => { const n = bySession.get(id); return !n || !Object.prototype.hasOwnProperty.call(n, "label"); }));
        const before = new Map((agentsServed.good?.agents ?? []).map((x) => [x.id, x.about]));
        const agents = r.agents.map((a, i) => {
          const raw = r.list[i], node = bySession.get(a.id), about = aboutOf(node, { logicalId: raw?.logicalId ?? null, networkAlias: a.id === cfg.lead ? seats[0] ?? null : null, network: a.id === cfg.lead ? leadNet : null, roots: files ? cfg.roots : null, current, noShell: cfg.noShell === true });
          // A listed seat Core's enrichment didn't read this time is unknown, not back: it keeps the shell flags the last roster showed as
          // true, so Not running and Restart stay. A seat Core read sets both itself (aboutOf), false included, so a real return clears them.
          if (!node) {
            const was = before.get(a.id);
            if (was?.agentGone === true) about.agentGone = true;
            if (was?.shellBlocked === true && cfg.noShell === true) about.shellBlocked = true;
          }
          // Discovery refreshes activity without hiding a startup or provider sign-in request. A request read from Core
          // before discovery saw the agent working is over (it couldn't work while held), so a discovery 'working' newer than that node read
          // wins, request and all; otherwise a rig whose node read keeps failing would say "needs sign-in" for as long as it fails.
          if (cfg.agentRigs === "all" && raw?.activity) {
            const at = iso(raw.activity.at), readAt = node ? nodeReadAt.get(node) : undefined;
            const over = raw.activity.state === "working" && at !== null && typeof readAt === "number" && Date.parse(at) > readAt;
            // Core confirms a Claude permission prompt at once (its runtime hook), while discovery still read
            // the tool call as working, so Needs you's card waited ~100 s for discovery to catch up. A prompt Core reports holds like a sign-in
            // request: only a discovery 'working' newer than the node read ends it.
            const held = !!startupOf(node) || about.activity === "needs-input";
            if (!held || over) about.activity = ["working", "idle", "needs-input", "unknown"].includes(raw.activity.state) ? raw.activity.state : null;
            if (over && held) { about.needsInput = null; about.promptCommand = null; about.promptProgram = null; }
            if (over && startupOf(node)) { about.signinNeeded = null; about.signinLost = false; }
            if (over) delete about.usageLimit;   // working again since Core's read: the limit is over
            about.lastActivity = at;
          }
          // A "stopped working" line right under "Started the agent that was waiting for this sign-in" said the wrong thing while the
          // lead answered on the new login.
          if (about.signinNeeded) {
            const t = seatActedAt.get(`${a.id}|${about.runtime}`), err = Date.parse(String(about.signinErrorAt ?? ""));
            if (t && now() - t.at < CHECKING_MS && !(Number.isFinite(err) && err > t.at)) { about.signinChecking = true; about.signinLost = false; }
          }
          // Core's own fields when it reports them (`label` and `agentSummary` on the node, a string or null); else whoami's label.
          const label = node && Object.prototype.hasOwnProperty.call(node, "label") ? str(typeof node.label === "string" ? node.label.trim() : null, 80) : labels.get(a.id)?.label ?? null;
          // The kernel's own members carry their pod's name and Studio's line (kernel-team.mjs). Both on purpose: the pod's name wins over
          // Core's label (a label like "Advisor Lead" is a title, and the person meets only "Advisor"), and Core's own summary wins over
          // Studio's line when Core reports one.
          const kernel = kernelMember(a.rig, about.logicalId);
          const name = kernel?.name ?? label;
          const whatFor = str(typeof node?.agentSummary === "string" ? node.agentSummary.trim() : null, 300) ?? kernel?.whatFor ?? null;
          // Asleep (Core stopped it while idle; new work wakes it): its Conversation stays open, so a message can be sent (and a queue request
          // wakes it). Its history shows once it's awake (its record is read only from a running agent yet). Only a runtime whose
          // conversation Studio reads (CHAT_RUNTIMES): sleeping never opens a tab it wouldn't offer awake (a Pi seat; CodeRabbit on #5747).
          const sleepy = about.sleep && about.sleep.state !== "wake_failed" && a.conversationWhy === "not-running" && CHAT_RUNTIMES.has(a.app);
          const open = sleepy ? (({ conversationWhy, ...rest }) => ({ ...rest, capabilities: { ...a.capabilities, conversation: true } }))(a) : a;
          // A node kept from before a failed read can be about an earlier session. Where the sessions aren't known, only a recent node counts.
          const session = sessions.get(a.id), same = session && node?.sessionStartedAt ? session === node.sessionStartedAt : !!node && now() - (nodeReadAt.get(node) ?? 0) < ENRICH_ALL_MS;
          const state = seatState(a.state, node, same);
          // Its team's readable name, where its rig's spec gives one: Core's rigLabel on the node (beside its rigName), which both roster
          // paths carry (box-chat's shared discovery hands over Core's raw nodes), so it costs no read of its own. Agents' tree and the
          // agent's page read the team by it; a Core without it leaves every team its rig name.
          const rigLabel = typeof node?.rigLabel === "string" ? str(node.rigLabel.trim(), 80) : null;
          return { ...open, state, ...(state === "stopped" ? standbyOf(node) : {}), ...(name ? { name, seatName: a.name } : {}), ...(rigLabel ? { rigLabel } : {}), about: { ...about, ...(whatFor ? { whatFor } : {}) } };
        });
    // server side only: the wall's batched read needs each agent's conversation id; never sent to the page. A complete roster is authoritative,
    // so a binding it no longer lists drops its kept read here, even if no wall read runs while the agent is away.
    // Desk all-rigs: a rig box-chat couldn't read keeps its last listed agents, unavailable with its why, and their kept reads; only a rig
    // that WAS read is authoritative about its own agents.
    const lost = new Map((r.unread ?? []).map((u) => [u.rig, u.why])), listed = new Set(agents.map((a) => a.id));
    const carried = lost.size ? (agentsServed.good?.agents ?? []).filter((a) => lost.has(a.rig) && !listed.has(a.id))
      // A send is never blocked by a read. A carried agent keeps its capabilities; box-chat confirms its seat fresh.
      .map((a) => ({ ...a, state: "unknown", why: lost.get(a.rig) })) : [];
    if (!r.why) {
      agentsList = [...r.list, ...(agentsList ?? []).filter((x) => lost.has(String(x.seat).split("@")[1]) && !listed.has(x.seat))];
      pruneLate(agentsList, true);
    }
    return { agents: [...agents, ...carried], workspace: cfg.workspace, canSend: cfg.writes === true, ...(r.why ? { why: r.why } : {}), ...(r.failed ? { rosterFailed: true } : {}), ...(lost.size ? { unreadRigs: r.unread } : {}),
      ...(rigs.length && nodesReadOk.get(JSON.stringify(rigs)) === false ? { activityUnread: true } : {}) };
  };
  // Last good roster (<= 10 min) served at once while one refresh runs behind; a failure never replaces it. Within 5 s it's simply reused.
  // failed: the last refresh itself failed (the read threw), as opposed to a roster that answered with a why. Cleared by the next answer.
  const agentsServed = { good: null, at: 0, flight: null, why: "", failed: false };
  let agentsList = null;
  const AGENTS_FRESH_MS = 5000, AGENTS_KEEP_MS = 10 * 60_000;
  const refreshAgents = (viewer, signin = undefined) => (agentsServed.flight ??= agentsBody(viewer, signin)
    .then((body) => { agentsServed.why = body.why || ""; agentsServed.failed = false; if (!body.why) { agentsServed.good = body; agentsServed.at = now(); } return body; })
    .catch((e) => { agentsServed.why = "This machine's agents couldn't be read."; agentsServed.failed = true; throw e; })
    .finally(() => { agentsServed.flight = null; }));
  /** How many agents this machine's own Core runs in its rigs (GET /api/ps, then each rig's nodes, at most 5 rigs), kept a minute; 0 when
   *  it can't be read (no claim either way). Agents only, by the paired machines' rule (machines.mjs agentOf): a rig holding only a control
   *  or service record isn't one, so a machine running no agents never says it has some. */
  let ownRigsKept = { at: -Infinity, n: 0 };
  const ownRigsCount = async () => {
    if (now() - ownRigsKept.at < 60_000) return ownRigsKept.n;
    const ps = await daemon("/api/ps", 3000).catch(() => null);
    const rigs = ps?.status === 200 && Array.isArray(ps.body) ? ps.body.filter((e) => e && typeof e === "object" && typeof e.rigId === "string" && e.rigId).slice(0, 5) : [];
    // The rigs at once (one after another, a slow Core held the Agents answer up to ~18 s); each read bounded at 3 s.
    const counts = await Promise.all(rigs.map((e) => daemon(`/api/rigs/${encodeURIComponent(e.rigId)}/nodes`, 3000).catch(() => null)
      .then((r) => (r?.status === 200 && Array.isArray(r.body) ? r.body.filter((x) => agentOf(x, "here")).length : 0))));
    const n = counts.reduce((a, b) => a + b, 0);
    ownRigsKept = { at: now(), n }; return n;
  };
  // The lead's coding agent as Core runs it ("claude" | "codex" | null), for a roster that couldn't list the team: Home and Sign-ins then
  // ask for the lead's own sign-in, never a guess by the page's order. Core's own node for the lead's address, through the same node read
  // as the roster's enrichment (localNodes), kept a minute per lead (a failed read 10 s), so a config reload that changes the lead reads again.
  // up: whether the lead is ready, from Core's own startup state for its node (startupStatus, routes/rigs.ts): true once "ready"; false
  // while Core lists no node for it, or its node has no session yet or is still "pending" (Core creates a node before it launches it);
  // null when Core's nodes couldn't be read, or its state says neither (attention_required, failed, or a Core that doesn't say).
  let leadRt = { lead: "", at: 0, ttl: 0, v: /** @type {"claude" | "codex" | null} */ (null), up: /** @type {boolean | null} */ (null), exists: /** @type {boolean | null} */ (null) };
  // Whether Core's kernel (the machine's team) couldn't start because no coding agent is signed in: Core's own state
  // (GET /api/kernel/status kernel_state "auth_blocked", kernel-boot-tracker.ts), never inferred from an empty roster. Core checks this
  // only when its daemon starts, so a sign-in alone doesn't start the team: the page says to start OpenRig again (Core's own fix text).
  // Core counts only the coding agents chosen at setup (provider.selected: claude, codex, both, or none chosen), so the page names
  // those: signing in to the other one wouldn't start the team. A choice that couldn't be read (a failed config read, or provider.selected
  // withheld or unavailable) is providers: null, never [] (read, and none chosen): the page then names no coding agent as the fix.
  // Every outcome is kept 10 s (a failed read as nothing) and two reads at once share one call, so it's at most one Core call per 10 s.
  /** @typedef {{ why: "auth", providers: string[] | null } | null} KernelBlock */
  // The same read keeps Core's kernel_state ("ready", "booting", "partial_ready", ...; null when it couldn't be read): Home calls the kernel
  // ready only on "ready" (every kernel node has a session and its agents are ready), and says it's starting only while it is (kernelStarting).
  // unread: Core didn't answer (no answer, a timeout or a 5xx), so nothing is known about the kernel. Never the same as a Core that answered
  // with no kernel state (an older Core, say), which says nothing about a team.
  // signInUnconfirmed: Core started Claude while its sign-in check couldn't decide (sign_in_unconfirmed), so its seats having started
  // doesn't show they can work: Home makes no "ready" claim for the kernel then.
  let kernelKept = /** @type {{ at: number, v: KernelBlock, state: string | null, agents: any[] | null, unread: boolean, signInUnconfirmed: boolean } | null} */ (null), kernelFlight = /** @type {Promise<KernelBlock> | null} */ (null);
  const kernelBlocked = async () => {
    if (kernelKept && now() - kernelKept.at < 10_000) return kernelKept.v;
    return (kernelFlight ??= (async () => {
      const r = await daemon("/api/kernel/status", 1500).catch(() => null);
      const state = r?.status === 200 && typeof r.body?.kernel_state === "string" ? r.body.kernel_state : null;
      const agents = r?.status === 200 && Array.isArray(r.body?.agents) ? r.body.agents : null;
      /** @type {KernelBlock} */ let v = null;
      if (r?.status === 200 && r.body?.kernel_state === "auth_blocked") {
        const c = await daemon("/api/config?view=browser", 1500).catch(() => null);
        const sel = Array.isArray(c?.body?.entries) ? c.body.entries.find((/** @type {any} */ e) => e?.key === "provider.selected") : null;
        // Read: "" is none chosen ([]); "claude", "codex" or both is that choice. Anything else (no entry, not shown, a value naming
        // neither) is unread (null).
        const raw = sel?.visibility === "shown" && typeof sel.value === "string" ? sel.value.split(",").map((x) => x.trim()).filter(Boolean) : null;
        const chosen = raw && raw.filter((x) => x === "claude" || x === "codex");
        v = { why: "auth", providers: !raw ? null : !raw.length ? [] : chosen?.length ? [...new Set(chosen)] : null };
      }
      kernelKept = { at: now(), v, state, agents, unread: !r || !r.status || r.status >= 500,
        signInUnconfirmed: r?.status === 200 && typeof r.body?.sign_in_unconfirmed === "string" && r.body.sign_in_unconfirmed !== "" };
      return v;
    })().finally(() => { kernelFlight = null; }));
  };
  /** Core's kernel_state, through kernelBlocked's kept read: null when it couldn't be read. */
  const kernelState = async () => { await kernelBlocked().catch(() => null); return kernelKept?.state ?? null; };
  /** Core's kernel_state for the agents answer, never holding it past 1.5 s: { state, unread }. unread: the read failed or is still on its
   *  way (its answer is kept for the next request when it lands), so readiness is unknown, never "no team" or "not starting". */
  const kernelReadiness = () => within(kernelState().then((state) => ({ state, unread: !kernelKept || kernelKept.unread })), 1500)
    .catch(() => ({ state: /** @type {string | null} */ (null), unread: true }));
  // Whether the kernel is still STARTING, from Core's own status: "booting", or "partial_ready" while every kernel agent that isn't ready is
  // still starting (startupStatus pending or none, and not down). Core's partial_ready also covers an agent that's down, failed or waiting
  // for attention, and that team isn't starting: it gets no "ready" claim and no starting line. null when unread.
  // Core's /api/kernel/status sends each agent as { session_name, runtime, startup_status, down? } (routes/kernel-status.ts). "booting" also
  // means no agent is ready for ANY reason (both waiting for attention at a first boot, say), so it gets the same rule: starting only with
  // no agents listed yet, or while every agent that isn't ready is still starting.
  /** Core's kernel states for a boot that failed (kernel-boot-tracker.ts): not starting, and not ready. */
  const KERNEL_FAILED = new Set(["bootstrap_failed", "spec_missing"]);
  // Core's "degraded" is only "still booting past its deadline" (90 s by default, while a first boot takes about a minute per agent), and it
  // turns ready by itself once every agent is: a slow start, so the same starting rule as booting, never "couldn't start".
  const kernelStarting = (/** @type {string | null} */ ks) => {
    if (ks !== "booting" && ks !== "partial_ready" && ks !== "degraded") return false;
    const agents = kernelKept?.agents;
    if (!agents) return null;
    return agents.filter((/** @type {any} */ a) => a?.startup_status !== "ready" || a?.down).every((/** @type {any} */ a) => !a?.down && (a?.startup_status === "pending" || a?.startup_status == null));
  };
  const leadRuntime = async () => {
    const lead = String(cfg.lead ?? ""), m = /^[^\s@/]{1,120}@([^\s@/]{1,120})$/.exec(lead);
    if (!m) return null;
    if (leadRt.lead === lead && now() - leadRt.at < leadRt.ttl) return leadRt.v;
    const nodes = await localNodes(new Set([m[1]]), { mark: false }).catch(() => null);
    // Core's own node for the lead first (a lead whose runtime changed later is still right). Before the lead's rig is up (Core lists
    // no kernel rig before its first sign-in), the runtime configured for the lead in this config (leadRuntime: "codex" | "claude-code"). Nothing past that: no node and no config key gives no answer, never a guess.
    const node = Array.isArray(nodes) ? nodes.find((x) => x?.canonicalSessionName === lead) : undefined;
    const rt = node?.runtime ?? cfg.leadRuntime;
    const v = rt === "codex" ? "codex" : rt === "claude-code" ? "claude" : null;
    // Whether Core lists the lead's node at all (exists), apart from whether its agent is ready (up): a node that exists but is still
    // starting means the team has started. A lead with no node yet, or one still starting, is read again in 10 s (as a failed read is),
    // so Home's "starting" gives way soon after it's ready.
    const exists = !Array.isArray(nodes) ? null : !!node;
    const up = !Array.isArray(nodes) ? null : !node ? false : startupUp(node);
    leadRt = { lead, at: now(), ttl: node && up !== false ? 60_000 : 10_000, v, up, exists };
    return v;
  };
  // maxAge: the oldest kept roster this caller takes while the refresh runs behind. Older than that (and within AGENTS_KEEP_MS), it waits
  // for the one shared refresh, and a failed refresh answers the kept roster saying why. Team recovery passes its own window, so a
  // condition read never builds on a roster older than itself.
  const servedAgents = async (viewer, signin = undefined, { maxAge = AGENTS_KEEP_MS } = {}) => {
    const age = now() - agentsServed.at;
    // readFailed: the kept roster answers because the last refresh failed, so it's an unread roster on any Studio, lead or not.
    const kept = () => ({ ...agentsServed.good, ...(agentsServed.why ? { why: agentsServed.why } : {}), ...(agentsServed.failed ? { readFailed: true } : {}) });
    if (agentsServed.good && age < AGENTS_FRESH_MS) return { body: kept() };
    if (agentsServed.good && age < Math.min(maxAge, AGENTS_KEEP_MS)) { refreshAgents(viewer, signin).catch(() => {}); return { body: kept(), servedAt: new Date(agentsServed.at).toISOString() }; }
    if (agentsServed.good && age < AGENTS_KEEP_MS) {
      // The nodes the roster is built from are kept too (ENRICH_ALL_MS): no older than maxAge either, or the refresh rebuilds the old activity.
      if (!agentsServed.flight && nodesRecent && now() - nodesRecent.at >= maxAge) nodesRecent = null;
      if (maxAge < AGENTS_KEEP_MS) nodesFloor = Math.max(nodesFloor, now() - maxAge);
      return { body: await refreshAgents(viewer, signin).catch(() => kept()) };
    }
    return { body: await refreshAgents(viewer, signin) };
  };
  // After this Studio changes an agent (Restart, Remove), the next page must read the roster as it is now,
  // not the served copy from before the change, or a removed agent would stay in the lists. A read
  // already in flight may have started before the change, so wait for it, then read once more.
  const rereadAgents = async (viewer, deadline = Infinity) => {
    const remaining = () => Math.max(0, deadline - performance.now());
    if (remaining() <= 0) return;
    // A shared read already in flight keeps its ownership for other callers. This settle only waits for its own remaining budget.
    if (agentsServed.flight) await (Number.isFinite(deadline) ? within(agentsServed.flight, remaining()) : agentsServed.flight).catch(() => {});
    if (remaining() <= 0) return;
    agentsServed.at = 0;
    const read = refreshAgents(viewer);
    // The deadline bounds this caller's WAIT, not the shared read's work (see SETTLE_MS).
    await (Number.isFinite(deadline) ? within(read, remaining()) : read).catch(() => {});
  };
  // After a Restart, About must not keep saying 'last active' from before it. The re-read above takes its
  // nodes from the paced enrichment (nodesLast serves its last good answer once ENRICH_WAIT_MS passes, and a read already in flight may
  // have started before the restart), so the restarted agent's own node is read from Core once more and its changing facts (activity, what
  // it waits on, when it started, when it was last active: the later of what's served and Core's record) go on the served copy.
  const later = (x, y) => { const tx = Date.parse(x ?? ""), ty = Date.parse(y ?? ""); return Number.isFinite(ty) && !(tx >= ty) ? y : x ?? null; };
  // Needs you's conditions (team recovery): from the roster Agents serves, the other machines' kept agents and, for a stopped
  // agent only, its open queue rows. Kept RECOVERY_MS so Needs you's polls and the badge make no extra Core reads; null when the roster
  // couldn't be read (Needs you then shows its asks alone, as before).
  // A Dismiss outlives a Studio restart (a host that updates often restarts each time): kept in the data folder, never in a test's real one.
  const dismissedFile = cfg.dataDir ? path.join(cfg.dataDir, "needs-dismissed.json") : null;
  const dismissedStore = dismissedFile ? { load: () => { try { return JSON.parse(fs.readFileSync(dismissedFile, "utf8")); } catch { return null; } },
    save: (/** @type {any} */ o) => { const tmp = `${dismissedFile}.tmp`; fs.writeFileSync(tmp, JSON.stringify(o) + "\n", { mode: 0o600 }); fs.renameSync(tmp, dismissedFile); } } : null;
  const RECOVERY_MS = 15_000, conditionHistory = createConditionHistory({ now, store: dismissedStore });
  let recoveryKept = /** @type {null | { at: number, value: any }} */ (null), recoveryFlight = /** @type {Promise<any> | null} */ (null);
  const openOf = async (a) => {
    for (const state of ["in-progress", "pending", "blocked"]) {
      // Roster receipts are skipped below, so read past a seat's pile of them (one per team start) to its real work.
      const r = await daemon(`/api/queue/list?${new URLSearchParams({ destinationSession: a.id, state, limit: "25" })}`, 5000).catch(() => null);
      if (!(r?.status === 200 && Array.isArray(r.body))) throw new Error("queue unreadable");   // unknown, never "nothing open"
      // A roster receipt records the team, and a network's standing instructions are the seat's to read: neither is work left
      // for a stopped agent. Use Work's exact Core markers.
      const row = r.body.find((x) => typeof x?.qitemId === "string" && !["team-notice", "network-instructions", "kit-notice"].includes(workBookkeeping(x) ?? ""));
      if (row) return { id: row.qitemId, title: displaySummary(row) || "an item in Work" };
    }
    return null;
  };
  // keptOnly: the last kept conditions up to RECOVERY_BADGE_MS old, else none; it never reads Core or the machines itself.
  // freshen (the badge, which Home's line reads): the badge has no other reader of these conditions, so kept ones older than RECOVERY_MS
  // start the one shared read behind them, and with none kept the read itself is the answer (the badge waits only a moment for it). An
  // agent at a prompt then counts on a fresh Studio before anyone opens Needs you.
  const RECOVERY_BADGE_MS = 10 * 60_000;
  const RECOVERY_AT_ONCE = 6;   // paired machines' agents read at once for team recovery
  // The machines not connected now (machines.mjs notConnected), or `failed` when that can't be read.
  const offNow = (/** @type {any} */ failed = new Map()) => { try { return machinesPlace.notConnected?.(daemon) ?? failed; } catch { return failed; } };
  // A machine whose failed read leaves nothing uncertain: one off (in offNow's answer), or one proven gone from the registry (forgotten here,
  // or unlisted since: machines.mjs registered), as Needs you's queue read leaves such a machine out (needs.mjs remoteAsks).
  const leftOut = (/** @type {Map<string, any>} */ off) => {
    let reg = /** @type {{ has: (id: string) => boolean } | null} */ (null);
    try { reg = machinesPlace.registered?.(daemon) ?? null; } catch { /* not known: nothing proven gone */ }
    return (/** @type {string} */ id) => off.has(id) || reg?.has(id) === false;
  };
  const EXCUSED = Symbol("excused");   // the ids a conditions read excused as off or gone: kept on its answer, never sent
  const recoveryRead = async (viewer, { keptOnly = false, freshen = false } = {}) => {
    if (keptOnly) {
      const kept = recoveryKept && now() - recoveryKept.at < RECOVERY_BADGE_MS ? recoveryKept.value : null;
      if (!freshen || (recoveryKept && now() - recoveryKept.at < RECOVERY_MS)) return kept;
      // Past the window the badge answers with the one shared read (needs.mjs waits only RECOVERY_GRACE_MS for it, then takes the kept
      // ones), so it converges after a quiet stretch instead of answering the old count until someone opens Needs you.
      return recoveryRead(viewer).catch(() => kept);
    }
    if (recoveryKept && now() - recoveryKept.at < RECOVERY_MS) return recoveryKept.value;
    return (recoveryFlight ??= (async () => {
      // A roster no older than these conditions' own window: one read converges.
      const served = await servedAgents(viewer, undefined, { maxAge: RECOVERY_MS }).catch(() => null);
      // No team on this machine: no lead configured, no agent in the last good roster, and Core lists no rigs (read now, and read well).
      // Nothing here can need recovering, so
      // this machine's half is a known, empty reading, whatever the roster said, and it's kept like any reading (the badge's sure 0 at once,
      // as before 0.8.5). A Core read that fails isn't that: unknown, as before.
      const noTeam = !cfg.lead && !(agentsServed.good?.agents?.length > 0) && await daemon("/api/ps", 3000).then((r) => r?.status === 200 && Array.isArray(r.body) && !r.body.some((e) => typeof e?.rigId === "string" && e.rigId), () => false);
      const body = noTeam ? { agents: [] } : served?.body;
      // The kernel still starting (Core's own status): a reading that isn't whole now is settling, so the badge's reader reads again until it
      // is (needs.mjs refreshing), rather than keeping an n+ the team's start will clear.
      const settling = async () => kernelStarting((await kernelReadiness()).state) === true;
      if (!Array.isArray(body?.agents)) {
        if (!(await settling())) return null;
        const value = { current: [], cleared: [], unread: true, settling: true };
        recoveryKept = { at: now(), value };
        return value;
      }
      const agents = body.agents;
      // A cause that couldn't be read this time keeps its card as it was (never "Cleared", then back with a new Since):
      // this machine's when its roster read says why (failed, or not every rig read), another machine's when the list or its agents
      // weren't read, a stopped agent's when its open work wasn't.
      /** @type {string[]} */ const unknown = body.why ? ["recovery:signin:here:", "recovery:stopped:", "recovery:prompt:here:"] : body.activityUnread ? ["recovery:prompt:here:"] : [];
      // A rig the roster couldn't read this time (all rigs: unreadRigs): its agents' cards stay as they were, never Cleared on a carried
      // reading, and this machine's sign-in cards too (they group agents of every rig by provider).
      const lostRigs = new Set((Array.isArray(body.unreadRigs) ? body.unreadRigs : []).map((u) => String(u?.rig ?? "")).filter(Boolean));
      if (lostRigs.size) {
        unknown.push("recovery:signin:here:");
        for (const a of agents) if (lostRigs.has(String(a?.rig ?? String(a?.id ?? "").split("@")[1] ?? ""))) unknown.push(`recovery:prompt:here:${a.id}`, `recovery:stopped:${a.id}`);
      }
      const list = await machinesPlace.machinesOf?.(daemon).catch(() => null);
      // The paired machines' half isn't whole when their list failed, or a machine's agents couldn't be read now (failed or unreachable, or
      // only as last seen), or a rig of one couldn't be read: the read is unread (the badge n+, never a sure 0) and their cards keep their
      // state. A Core with no list (404) and a machine read whole and empty are known; so is a Studio with no paired machines.
      const listFailed = !Array.isArray(list?.machines) || machinesPlace.listFailed?.(list) === true;
      if (listFailed) unknown.push("recovery:signin:", "recovery:prompt:");
      let remoteUnread = listFailed;
      const machines = [];
      // Each machine's agents, at most RECOVERY_AT_ONCE at a time (one after another is too slow on a machine with many paired), then taken in
      // the list's order, so the cards and their keys come out as before. A failed or slow machine is machineRead(m, null): its unknown keys
      // keep its cards as they were.
      const ms = (list?.machines ?? []).slice(0, 20), reads = new Array(ms.length);
      // A machine that isn't connected (never connected, or not heard from for a day: machines.mjs notConnected) is said in Needs you as
      // off, and its questions show once it's back: its failed read keeps its cards as they were (its unknown keys) but doesn't make the
      // read unread. The same holds for one forgotten meanwhile (leftOut). One that answered lately and fails now still makes it unread, and
      // so does one that answers its agents read now (it's heard from: machines.mjs agents) while a rig of it couldn't be read.
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(RECOVERY_AT_ONCE, ms.length) }, async () => {
        for (;;) { const at = next++; if (at >= ms.length) return; reads[at] = await Promise.resolve(machinesPlace.agentsOf?.(daemon, ms[at].id)).catch(() => null); }
      }));
      // Taken once the reads are done, so a machine heard from while its read was on its way isn't excused as off; the ones excused are kept
      // with the answer (EXCUSED) and checked again whenever it's handed out (recoveryFor), so a later answer from one makes it unread.
      const off = offNow(), excused = [], excusable = leftOut(off);
      // A machine forgotten while its read was on its way (proven gone from the registry now, with no off map) is left out, as Needs you
      // leaves it out: its read adds no cards, keeps none as they were (no unknown keys), and leaves nothing uncertain. An unreadable
      // registry proves nothing, so a still-listed or unknown machine's read counts as before.
      const gone = leftOut(new Map());
      ms.forEach((m, at) => {
        if (gone(m.id)) return;
        // recovery.mjs machineRead: read now, kept from before (readAt), unreachable (why) or failed, and which cards keep their state.
        const got = machineRead(m, reads[at] ?? null);
        if (got.machine) machines.push(got.machine);
        unknown.push(...got.unknown);
        // A read cut short of agents or rigs (recovery.mjs machineRead's cut, a rig that couldn't be read among them) didn't see every agent:
        // unread, never a sure 0. A services-only cut is a whole agent count.
        if (!got.machine || got.machine.stale || got.cut) { if (excusable(m.id)) excused.push(m.id); else remoteUnread = true; }
      });
      const before = unknown.length;
      const cards = await conditionsOf({ here: { name: cfg.workspace || "This machine", agents }, machines, openOf, unknown });
      // A stopped agent whose open work couldn't be read (conditionsOf lists it as unknown and makes no card): not knowing isn't "nothing
      // open", so the read is unread too, and a kept copy of it answers n+, never a sure 0.
      const workUnread = unknown.slice(before).some((k) => k.startsWith("recovery:stopped:"));
      // unread: this machine's roster (or a rig of it), or its agents' activity from Core, couldn't be read this time, so no count built on it is a sure one
      // (the badge says n+). A Studio with no lead of its own answers its roster with the chat provider's "isn't configured" why on every
      // read (the agents route's noLead: its agents are on paired machines). That's how it's set up, not a failed read, so it never makes
      // the badge n+; a read that failed (readFailed, answered from the kept roster) is unread on any Studio.
      const rosterUnread = !!body.readFailed || !!body.rosterFailed || (!!body.why && !!cfg.lead);
      const unread = rosterUnread || body.activityUnread || lostRigs.size || workUnread || remoteUnread;
      const value = { ...conditionHistory.note(cards, unknown), ...(unread ? { unread: true, ...((await settling()) ? { settling: true } : {}) } : {}) };
      if (excused.length) Object.defineProperty(value, EXCUSED, { value: excused });
      recoveryKept = { at: now(), value };
      return value;
    })().finally(() => { recoveryFlight = null; }));
  };
  // An answer, checked now: a machine its read excused as off that has been heard from since isn't off any more, so its failed read makes the
  // answer unread (the badge n+), never a sure count; one forgotten since stays left out. When that can't be told, it's unread too. Run on
  // every answer handed out, fresh or kept, and again by Needs you once the queue's own read (which may hear that machine) is in.
  // A card's machine, from its id (recovery.mjs conditionsOf: recovery:<kind>:<machine id>:…, "here" for this machine), else none.
  const cardMachine = (/** @type {any} */ c) => { const m = /^recovery:(?:prompt|signin):([^:]+):/.exec(String(c?.id ?? "")); return m && m[1] !== "here" ? m[1] : null; };
  const recoveryCheck = (/** @type {any} */ value) => {
    const ex = value?.[EXCUSED];
    // A machine forgotten since this answer was read (proven gone from the registry now) is left out at once: its cards go with it.
    if (Array.isArray(value?.current) && value.current.some(cardMachine)) {
      const gone = leftOut(new Map()), current = value.current.filter((/** @type {any} */ c) => { const m = cardMachine(c); return !m || !gone(m); });
      if (current.length < value.current.length) { value = { ...value, current }; if (ex) Object.defineProperty(value, EXCUSED, { value: ex }); }
    }
    if (!ex?.length || value.unread === true) return value;
    const off = offNow(null);
    return off && ex.every(leftOut(off)) ? value : { ...value, unread: true };
  };
  const recoveryFor = async (/** @type {any} */ viewer, /** @type {any} */ o) => recoveryCheck(await recoveryRead(viewer, o));
  const freshenAgent = async (id, rigId, logical) => {
    const r = await daemon(`/api/rigs/${encodeURIComponent(rigId)}/nodes`, 5000);
    const n = r.status === 200 && Array.isArray(r.body) ? r.body.find((x) => x && typeof x === "object" && x.logicalId === logical) : null;
    const good = agentsServed.good;
    if (!n || !good) return;
    const f = aboutOf(n, { current: await signinCurrent(cfg, { fetchImpl }) });
    agentsServed.good = { ...good, agents: (good.agents ?? []).map((a) => (a.id !== id ? a : { ...a, about: { ...(a.about ?? {}),
      activity: f.activity, needsInput: f.needsInput, promptCommand: f.promptCommand ?? null, promptProgram: f.promptProgram ?? null, signinNeeded: f.signinNeeded, signinLost: f.signinLost, startedAt: f.startedAt ?? a.about?.startedAt ?? null,
      lastActivity: later(a.about?.lastActivity, f.lastActivity) } })) };
  };

  // One Chat mapping for an agent's conversation and the wall's tiles (box-chat's messages -> the page's).
  // box-chat marks native startup context (AGENTS.md, environment) as native.kind 'context'; it's never a message.
  // box-chat marks a person's own Studio send with by: "<address>" (Apps, own-sends). Labels are per request, never stored with a shared
  // read: "You" when it's THIS viewer's send address, else the person's name from Core's people, else unmarked ("To <agent>" on the page).
  const sentBy = (addr, labels) => !addr || !labels ? {} : labels.mine && addr === labels.mine ? { by: "you" } : (labels.nameOf?.(addr) ? { byName: labels.nameOf(addr) } : {});
  /** OpenRig's notices TO the agent among a conversation's hand-offs (its standing instructions, a guidance change, the organize-work kit's
   *  tells, the roster notice): known by the ROW the hand-off names, by Core's own marks (from daemon@kernel, its openrig-notice tag or id;
   *  lib/housekeeping.mjs conversationNotice), never by wording or by the "OpenRig" label alone (a network member's request arrives from
   *  daemon@kernel too). And only when the wake is the row's own: its envelope is exactly From daemon@kernel and its Summary is the row's
   *  summary as Core's nudge bounds it, so a seat that writes a look-alike wake naming a real notice's id never gets its words folded as
   *  OpenRig's. This is attribution inside the team's own room, not authentication: a row's sender is what its creator set (the
   *  organize-work kit creates its notices as daemon@kernel), so any local caller could make one. Each gets notice: "instructions" | "notice",
   *  and the page folds it out of the person's words (fold.mjs). A row that can't be read stays as it was. Rows are read once per id (their
   *  tags and summary never change), a few at a time, within a budget. */
  const noticeRows = new Map();
  let noticeReadSeq = 0;
  /** Core's nudge Summary for a row's summary, exactly as queue-nudge-text.ts boundSummary writes it: control, format and separator
   *  characters become spaces, whitespace is flattened, and a summary over 120 code points is cut to 119 with "…". The pane's Summary
   *  must equal it, so a shortened prefix of a summary Core would send whole never matches. @param {string} shown @param {unknown} summary */
  const NUDGE_SUMMARY_MAX = 120;
  const boundSummary = (/** @type {unknown} */ summary) => {
    const flat = String(summary ?? "").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ").trim();
    const chars = Array.from(flat);
    return chars.length <= NUDGE_SUMMARY_MAX ? flat : `${chars.slice(0, NUDGE_SUMMARY_MAX - 1).join("").trimEnd()}\u2026`;
  };
  const sameSummary = (shown, summary) => { const t = String(shown ?? "").trim(); return !!t && t === boundSummary(summary); };
  const markKnown = (messages) => messages.map((m) => {
    const { envelopeFrom, ...rest } = m ?? {};
    const row = typeof m?.qitemId === "string" ? noticeRows.get(m.qitemId) : null;
    return row?.kind && m.from === "other" && m.sender === "OpenRig" && m.handoff && envelopeFrom === "daemon@kernel" && sameSummary(m.text, row.summary) ? { ...rest, notice: row.kind } : rest;
  });
  /** Reads the rows of the notices among these messages that aren't known yet, into noticeRows. */
  const fillNotices = async (messages) => {
    // A notice's row stays known; an unmarked one is read again after a minute (Core lets a row's tags be added later), and a read that
    // started before the kept one never replaces it.
    const fresh = (/** @type {string} */ id) => { const k = noticeRows.get(id); return !!k && (!!k.kind || now() - k.at < NOTICE_UNMARKED_MS); };
    const ids = [...new Set(messages.filter((m) => m?.from === "other" && m.sender === "OpenRig" && m.handoff && m.envelopeFrom === "daemon@kernel" && typeof m.qitemId === "string" && !fresh(m.qitemId)).map((m) => m.qitemId))].slice(-NOTICE_READS);
    await Promise.all(ids.map(async (id) => {
      const at = now(), seq = ++noticeReadSeq, r = await daemon(`/api/queue/${encodeURIComponent(id)}`, NOTICE_READ_MS);
      // Ordered by when each read started, by a sequence (two reads in one millisecond still have an order): a read that started before
      // the kept one never replaces it.
      const keep = (/** @type {any} */ v) => { const k = noticeRows.get(id); if (!k || k.seq < seq) { noticeRows.delete(id); noticeRows.set(id, { ...v, at, seq }); } };
      if (r.status === 200 && r.body) keep({ kind: conversationNotice(r.body), summary: r.body.summary ?? "" });
      else if (r.status === 404) keep({ kind: null, summary: "" });
    }));
    while (noticeRows.size > NOTICE_CACHE) noticeRows.delete(noticeRows.keys().next().value);
  };
  const markNotices = async (messages) => { await fillNotices(messages); return markKnown(messages); };
  /** The card's latest read marks its notices as the conversation does: their rows are read within what's left of the batch's budget, and
   *  any read that outlives it finishes for the next one. */
  const markWithin = async (/** @type {any[]} */ messages, /** @type {number} */ deadline) => {
    const fill = fillNotices(messages).catch(() => {});
    try { await within(fill, left(deadline)); } catch { /* over budget: marked as far as known; the read finishes in the background */ }
    return markKnown(messages);
  };
  // A card served while a notice's row was still being read (markWithin's budget ran out): its messages, kept by agent and cursor, so the
  // next poll at the same cursor gets them again, marked, once the row is known. Without this, an unchanged cursor answered "no change"
  // and the notice stayed unmarked on the card until the conversation moved. The marked copy goes with its own cursor (markedCursor), so
  // each view, tab or poll that still holds the old cursor gets it, and only a view that received it stops asking: nothing is consumed by
  // a response that never arrived. Kept by binding incarnation (lateKey + incOf), so a binding that reappears at the same seat, generation
  // and length never gets a retired binding's messages.
  const lateMarks = new Map();   // `${lateKey}\0${incarnation}\0${cursor}` -> { list }
  const markedCursor = (/** @type {string} */ cursor) => `${cursor}.m`;
  const rowPending = (/** @type {any} */ m) => m?.from === "other" && m.sender === "OpenRig" && m.handoff && m.envelopeFrom === "daemon@kernel" && typeof m.qitemId === "string" && !noticeRows.has(m.qitemId);
  const servedMarked = async (/** @type {string} */ scope, /** @type {any} */ cursor, /** @type {any[]} */ list, /** @type {number} */ deadline) => {
    const marked = await markWithin(list, deadline);
    if (cursor && list.some(rowPending)) {
      lateMarks.set(`${scope}\0${cursor}`, { list });
      while (lateMarks.size > NOTICE_CACHE) lateMarks.delete(lateMarks.keys().next().value);
    }
    return marked;
  };
  /** The marked copy for an unchanged cursor, once its rows are known, or null. It's never consumed: the view's own cursor says it has it. */
  const lateMarked = (/** @type {string} */ scope, /** @type {any} */ cursor) => {
    const e = lateMarks.get(`${scope}\0${cursor}`);
    if (!e) return null;
    // A row whose lookup failed (not just slow) is looked up again from here, behind the answer: unchanged-cursor polls still converge.
    if (e.list.some(rowPending)) { fillNotices(e.list).catch(() => {}); return null; }
    return markKnown(e.list);
  };
  const chatMessages = (list, labels = null) => (Array.isArray(list) ? list : []).filter((x) => x?.native?.kind !== "context")
    // Unwrap a paste wrapper, then sort harness and OpenRig plumbing from the person's words (plumbingOf).
    .flatMap((x) => {
      if (x?.skipped === "too_long") return [x];
      if (x?.from !== "user") return [x];
      const text = unwrapPasted(x.text), p = plumbingOf(text);
      return !p ? [{ ...x, text }] : p.drop ? [] : p.person !== undefined ? (p.person ? [{ ...x, text: p.person }] : []) : [{ ...x, text, notice: p.notice }];
    }).map((x) => {
    // History overlap is matched by the native record's opaque id, not its words or its position in a read window.
    const id = typeof x?.id === "string" && x.id ? { id: x.id } : {};
    // A message too long for the provider to pass on keeps its place and size: the page says so in one line.
    if (x?.skipped === "too_long") return { ...id, from: x.from === "user" ? "me" : x.from === "agent" ? "agent" : "other", text: "", skipped: "too_long",
      ...(Number.isSafeInteger(x.bytes) && x.bytes > 0 ? { bytes: x.bytes } : {}),
      ...(Number.isSafeInteger(x.bytesAtLeast) && x.bytesAtLeast > 0 ? { bytesAtLeast: x.bytesAtLeast } : {}), at: x.at ?? "" };
    if (x.notice?.event) return { ...id, from: "other", sender: x.notice.sender, handoff: false, text: x.notice.summary, event: true, original: x.text, at: x.at ?? "" };
    if (x.notice) return { ...id, from: "other", sender: x.notice.sender, handoff: false, text: x.notice.summary, original: x.text, at: x.at ?? "" };
    // Only the explicit reference line on the person's own input links an item. Never infer an agent reply's item by proximity.
    const ref = x.from === "user" && /^About (?:([^\r\n()]{1,20}) )?\((qitem-[A-Za-z0-9-]{8,80})\)(?:: ([^\r\n]*))?\r?\n\r?\n/.exec(x.text);
    if (ref) return { ...id, from: "me", text: x.text.slice(ref[0].length), at: x.at ?? "", about: { item: ref[2], ref: ref[1] ?? "", title: ref[3] ?? "" }, ...sentBy(x.by, labels) };
    // A proposed Work slice or release, by its folder's absolute path (the line send writes below); linked to Files inside a root.
    const sl = x.from === "user" && /^About proposed (slice|release) \((\/[^\r\n()]{1,600})\)(?:: ([^\r\n]*))?\r?\n\r?\n/.exec(x.text);
    if (sl) return { ...id, from: "me", text: x.text.slice(sl[0].length), at: x.at ?? "", about: { kind: sl[1], file: fileOfAbs(sl[2]), title: sl[3] ?? "" }, ...sentBy(x.by, labels) };
    return { ...id, from: x.from === "user" ? "me" : "agent", text: x.text, at: x.at ?? "", ...(x.from === "user" ? { _by: x.by } : {}) };
  }).flatMap((m, i, all) => {
    if (m.skipped || m.from !== "me" || m.about) return [m];
    const { _by, ...plain } = m;
    const blocks = deliveredBlocks(m.text, { person: typeof cfg.customer === "string" && cfg.customer ? cfg.customer : null });
    // A marked send is the person's own typed text: it's never an OpenRig delivery, so it isn't split.
    // sent: box-chat marked it as a person's own Studio send, whether or not this viewer has a name for the sender (the page never folds it
    // into a seat's startup).
    if (_by && !blocks) return [{ ...plain, sent: true, ...sentBy(_by, labels) }];
    // A split delivery's blocks keep the native id, each as <id>:<k>, so overlap matching still finds them.
    return blocks ? blocks.map((b, k) => ({ ...(typeof m.id === "string" ? { id: `${m.id}:${k}` } : {}),
      ...(b.person ? { from: "me", text: b.summary, at: m.at } : b.event ? { from: "other", sender: b.sender, handoff: false, text: b.summary, event: true, original: b.original, at: m.at }
      : { from: "other", ...personSender(b, labels), handoff: b.handoff, ...(b.qitemId ? { qitemId: b.qitemId, envelopeFrom: b.envelopeFrom } : {}), original: b.original, at: m.at }) })) : [plain];
  });
  // A person's answer handed to the lead would read "Handoff from <customer id> ·
  // <customer id>@external answered: …". A person (an @external address) is named the way answeredTitle names them: "You" for this
  // viewer, else their name from Core's people, else "Someone"; never the bare customer id. That goes for the sender and for Core's
  // "<address> answered:" summary. An agent's or OpenRig's block is as it was.
  const personSender = (b, labels) => {
    const a = typeof b.address === "string" ? b.address : "";
    // An agent's (a member's) address goes with its name, for the name's tooltip as #5216 shows it elsewhere; a person's address never
    // does, in any form PERSON_FROM knows (name@external, its relayed name@external@<host>, human@host).
    if (!a.endsWith("@external")) return { sender: b.sender, ...(shownAddress(a) && !PERSON_FROM.test(a) ? { address: a } : {}), text: b.summary };
    const who = labels?.mine && a === labels.mine ? "You" : labels?.nameOf?.(a) || "Someone";
    const ans = new RegExp(`^${a.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} answered: `).exec(b.summary);
    return { sender: who === "You" ? "you" : who, text: ans ? `${who} answered: ${b.summary.slice(ans[0].length)}` : b.summary };
  };
  // This viewer's send address, as box-chat answered it on their own reads; the wall's shared reads label "You" from it.
  const sendsAs = new Map();
  // The one viewer here (no sign-in): "local". Behind a door, each admitted person (none: no one's sends read "You").
  const viewerKey = async (req) => {
    if (!theDoor) return "local";
    const id = (await actorOf(req).catch(() => null))?.id;
    return id ? `person:${id}` : null;
  };
  const labelsFor = async (key, req = null) => {
    let hs = null; try { hs = await humans(); } catch {}
    // A person's name by the address their sends are made as: Core's own address for them, or <entityId>@external.
    const nameOf = (addr) => { const a = String(addr), [id, dom] = a.split("@"); return (hs ?? []).find((h) => h.address === a || (dom === "external" && h.id === id))?.name ?? null; };
    // With no sign-in, everyone at this port acts as the configured person or Core's only person (actorOf), so that person's sends are this
    // viewer's "You" even when box-chat named no binding for the viewer: a fresh Core's installing person read as their login name
    // ("jdoe"). With several people and no configured one, nobody is assumed: each reads as their name, as before.
    let mine = key ? sendsAs.get(key) ?? null : null;
    if (!mine && req) { const act = await actorOf(req); if (act.id) mine = (hs ?? []).find((h) => h.id === act.id)?.address ?? `${act.id}@external`; }
    return { mine, nameOf };
  };

  // The Agents wall's batched read (in this host over box-chat's
  // existing pieces). Per request: ONE served roster; per visible agent, Core's plain generation-record meta (no sinceBytes) as a HINT cursor
  // 'generationId:totalBytes'; only when it changed, box-chat's identity-bound conversation read, mapped by chatMessages, newest LATEST_KEEP.
  // Each agent is independent (bounded concurrency, its own timeouts): one unreadable or slow agent never fails the batch.
  const LATEST_MAX = 24, LATEST_KEEP = 20, LATEST_CONCURRENCY = 4, LATEST_BUDGET_MS = 1500;
  const latestAttempt = new Map(); let attemptOrder = 0;
  const within = (p, ms) => { let t; return Promise.race([p, new Promise((_, no) => { t = setTimeout(() => no(new Error("slow")), Math.max(0, Math.ceil(ms))); })]).finally(() => clearTimeout(t)); };
  const left = (deadline) => Math.max(0, deadline - performance.now());
  // A record grows for writes no Conversation shows (Claude Code's file snapshots alone were 85% of one long record's recent bytes), and
  // every growth re-read the conversation. So the cursor stays the same while the record only gains such lines: when it grew by at most
  // QUIET_MAX, only the new bytes are read (with Core's omit and an end bound, so few cross), and if every whole new line is one of
  // QUIET_TYPES the tile is unchanged. Anything else (a message, an attachment, a cut last line, a failed read) moves the cursor as before.
  const QUIET_TYPES = new Set(["file-history-snapshot", "api-request", "api-request-blob", "data-flow-records", "openrig.omitted"]);
  const QUIET_OMIT = "file-history-snapshot,api-request,api-request-blob,data-flow-records", QUIET_MAX = 8 * 1024 * 1024, QUIET_KEPT = 500;
  const quietState = new Map();   // seat -> { gen, total, cursor }
  const daemonGet = async (seat, query, deadline) => {
    const r = await fetchImpl(`${cfg.daemon}/api/sessions/${encodeURIComponent(seat)}/generation-record${query}`, { headers: { accept: "application/json", ...((cfg.terminalBearer || cfg.bearer) ? { authorization: `Bearer ${cfg.terminalBearer || cfg.bearer}` } : {}) }, signal: AbortSignal.timeout(Math.max(1, Math.ceil(left(deadline)))) });
    return r.status === 200 ? r.json().catch(() => null) : null;
  };
  /** Only lines no Conversation reads were added: every whole line of the suffix is of QUIET_TYPES (an omitted one is its marker), and it
   *  ends at a line's end. @param {unknown} suffix */
  const onlyQuiet = (suffix) => {
    if (typeof suffix !== "string" || !suffix.endsWith("\n")) return false;
    return suffix.slice(0, -1).split("\n").every((l) => { try { return QUIET_TYPES.has(JSON.parse(l)?.type); } catch { return false; } });
  };
  const recordCursor = async (seat, deadline) => {
    try {
      if (!left(deadline)) return null;
      const b = await within(daemonGet(seat, "", deadline), left(deadline));
      if (!(typeof b?.generationId === "string" && b.generationId && Number.isSafeInteger(b.totalBytes) && b.totalBytes >= 0)) return null;
      const was = quietState.get(seat), total = b.totalBytes;
      if (was && was.gen === b.generationId && was.total === total) return was.cursor;
      let cursor = createHash("sha256").update(JSON.stringify([b.generationId, total])).digest("hex");
      if (was && was.gen === b.generationId && total > was.total && total - was.total <= QUIET_MAX && left(deadline)) {
        const d = await within(daemonGet(seat, `?sinceBytes=${was.total}&untilBytes=${total}&omit=${QUIET_OMIT}`, deadline), left(deadline)).catch(() => null);
        if (d?.generationId === b.generationId && d.truncated !== true && onlyQuiet(d.suffix)) cursor = was.cursor;
      }
      quietState.delete(seat); quietState.set(seat, { gen: b.generationId, total, cursor });
      if (quietState.size > QUIET_KEPT) quietState.delete(quietState.keys().next().value);
      return cursor;
    } catch { return null; }
  };
  // A valid Claude read took 1,836 ms against the 1,500 ms batch budget and was thrown
  // away, every time. Bounded completion: a bound read that outlives its batch keeps running (up to LATE_READ_MS) and its result is kept
  // for that seat. The next batch answers from it at once, so every visible tile is eventually read without stretching the batch.
  const LATE_READ_MS = 10_000, LATE_KEEP_MS = 60_000;
  const lateKey = (seat, raw) => JSON.stringify([seat, raw.key, raw.conversation]);
  const lateReads = new Map(); let lateReadOrder = 0;   // recorded binding -> { cursor, flight, result, at, pending, expired, invalidated, prev }
  const usable = (r) => r?.code === 200 && !r.c?.why && r.c?.partial !== true && r.c?.complete !== false && Array.isArray(r.c?.messages);
  // Keep only the kept reads of bindings a complete roster still lists, and drop results older than LATE_KEEP_MS.
  // The bindings of the last COMPLETE roster are the authority (authBindings).
  // Every batch row is stamped with the binding incarnation it was read under, and the batch response, as it's assembled, never carries a row whose
  // binding isn't in the CURRENT authority, whatever interleaving produced it. A removed cache entry is also marked invalidated, settled
  // or pending; shared completions and pending-call ownership are unchanged.
  // The stamp is the binding's INCARNATION, not just its tuple: each time a complete roster lists a binding it didn't list
  // before, it gets a new incarnation, so a removal and an identical return can't re-admit a row read before the removal.
  let authBindings = null, authGen = 0;
  const incarnation = new Map();   // binding -> the authority generation it (re)appeared in
  const incOf = (key) => (authBindings === null ? 0 : authBindings.has(key) ? incarnation.get(key) : -1);
  const pruneLate = (list, authoritative = false) => {
    const bindings = new Set((list ?? []).filter((a) => a.conversation).map((a) => lateKey(a.seat, a)));
    if (authoritative) {
      authGen++;
      for (const k of [...incarnation.keys()]) if (!bindings.has(k)) incarnation.delete(k);
      for (const k of bindings) if (!incarnation.has(k)) incarnation.set(k, authGen);
      authBindings = bindings;
      // A late-marked copy belongs to its binding's incarnation: one the roster no longer lists is dropped.
      for (const k of [...lateMarks.keys()]) if (!bindings.has(k.split("\0")[0])) lateMarks.delete(k);
    }
    for (const [key, entry] of lateReads) {
      if (!bindings.has(key)) {
        entry.invalidated = true; entry.prev = null;   // Authority invalidates every snapshot, settled or not.
        if (entry.pending) entry.expired = true;       // Ownership of the underlying call stays until it settles.
        else lateReads.delete(key);
      } else {
        if (entry.prev && now() - entry.prev.at >= LATE_KEEP_MS) entry.prev = null;
        if (!entry.pending && entry.result && now() - entry.at >= LATE_KEEP_MS) lateReads.delete(key);
      }
    }
  };
  const boundRead = (viewer, raw, seat, cursor) => {
    const key = lateKey(seat, raw), prior = lateReads.get(key);
    if (prior?.pending) return prior;
    // A newer read keeps the last good completed one ('prev') usable for views that haven't had it yet, until it's 60 s old.
    const prev = prior && !prior.invalidated && prior.inc === incOf(key) ? (!prior.expired && usable(prior.result) ? { cursor: prior.cursor, result: prior.result, at: prior.at, inc: prior.inc } : prior.prev ?? null) : null;
    // A missing metadata hint still gets an opaque read cursor, so each view can acknowledge a shared snapshot and request newer data.
    const ownCursor = cursor || createHash("sha256").update(JSON.stringify(["local-read", key, now(), ++lateReadOrder])).digest("hex");
    // An entry carries the binding incarnation it was created in; it's served only while that
    // incarnation is current, so a read started during a binding's absence can't be served after an identical return.
    const entry = { cursor: ownCursor, result: null, at: 0, flight: null, pending: true, expired: false, invalidated: false, prev, inc: incOf(key) };
    const read = call(viewer, raw.key, { headers: { "x-openrig-conversation": raw.conversation }, ...(cfg.agentRigs === "all" ? { rosterLookup: { key: raw.key, seat } } : {}) });
    const settled = () => {
      entry.pending = false;
      if (entry.expired && lateReads.get(key) === entry && (entry.invalidated || !entry.prev || now() - entry.prev.at >= LATE_KEEP_MS)) lateReads.delete(key);
    };
    read.then(settled, settled);
    entry.flight = within(read, LATE_READ_MS)
      .then(([code, c]) => ({ code, c }), () => ({ code: 0, c: null }))
      .then((r) => { entry.expired ||= entry.pending; entry.result = entry.expired ? { code: 0, c: null } : r; entry.at = now(); return entry.result; });
    lateReads.set(key, entry);
    return entry;
  };
  const movedChat = (had) => ({ cursor: had ?? null, changed: false, messages: null, unavailable: "unreadable", why: "This agent's conversation changed. Checking again." });
  const latestOne = async (viewer, a, raw, had, deadline, labels = null) => {
    // Its usage limit and its sleep ride along (null: none), so an open page's note and state follow them (a wake that fails while it's
    // open: CodeRabbit on #5747); a rig that couldn't be read (no about) says nothing.
    const base = { id: a.id, state: a.state, activity: a.about?.activity ?? null, lastActivity: a.about?.lastActivity ?? null, ...(a.about ? { usageLimit: a.about.usageLimit ?? null, sleep: a.about.sleep ?? null } : {}),
      // Only for a seat Core's enrichment read (aboutOf's booleans); absent means unknown, and the page keeps what it shows.
      ...(typeof a.about?.agentGone === "boolean" ? { agentGone: a.about.agentGone } : {}), ...(typeof a.about?.shellBlocked === "boolean" ? { shellBlocked: a.about.shellBlocked } : {}), ...(a.readAt ? { readAt: a.readAt } : {}) };
    if (a.why) return { ...base, chat: { cursor: had ?? null, changed: false, messages: null, unavailable: "unreadable", why: a.why } };   // its rig couldn't be read
    if (!a.capabilities?.conversation || !raw?.conversation) return { ...base, chat: { cursor: null, changed: false, messages: null, unavailable: "no-chat-record" } };
    // transient: a budget miss, not a failure. The wall keeps a tile's drawn messages quietly through it (with every read
    // ~1.6 s, tiles that had their messages flashed 'slow' on every other batch).
    const slow = () => ({ ...base, chat: { cursor: had ?? null, changed: false, messages: null, unavailable: "unreadable", transient: true, why: "This agent's chat is slow to read right now." } });
    const cursor = await recordCursor(a.id, deadline);
    const key = lateKey(a.id, raw), kept = lateReads.get(key);
    // Unchanged: the plain cursor may still owe the late-marked copy (sent with markedCursor); the marked cursor owes nothing more.
    if (cursor && had && (had === cursor || had === markedCursor(cursor))) {
      const again = had === cursor ? lateMarked(`${key}\0${incOf(key)}`, cursor) : null;
      return { ...base, chat: again ? { cursor: markedCursor(cursor), changed: true, messages: again, unavailable: null } : { cursor: had, changed: false, messages: null, unavailable: null } };
    }
    // A finished read this caller hasn't had: answer from it now, with the cursor it was read at, so a newer record is read next. It's shared
    // by every lagging view until it's 60 s old or a newer read completes, even while that newer read is pending:
    // never single-consumer. A removed binding's reads are never served (pruneLate marks or deletes them).
    const done = kept && !kept.invalidated ? (!kept.expired && usable(kept.result) ? kept : kept.prev) : null;
    // A view holding that read's marked cursor (markedCursor) already has it, too.
    if (done && done.inc === incOf(key) && done.cursor && done.cursor !== had && markedCursor(done.cursor) !== had && now() - done.at < LATE_KEEP_MS)
      return { ...base, chat: { cursor: done.cursor, changed: true, messages: await servedMarked(`${key}\0${done.inc}`, done.cursor, chatMessages(done.result.c.messages, labels).slice(-LATEST_KEEP), deadline), unavailable: null } };
    if (kept?.expired && kept.pending) return slow();   // The expired SDK call still owns the binding; a fresh prior snapshot above stays shared.
    // A generation-record read can take over a second, so the
    // meta cursor read above used up the whole batch budget, and the tile returned 'slow' without ever starting its bound read; every batch
    // did the same, so the tile never got read. Bounded completion now starts (or joins) the seat's one bound read even with no budget left;
    // it runs behind (up to LATE_READ_MS), and the next batch answers from it above. One read per binding at a time, as before.
    if (!left(deadline)) { boundRead(viewer, raw, a.id, cursor); return slow(); }
    try {
      // A read that outlives this batch stays kept for the next one; a finished read stays kept for other views too.
      const entry = boundRead(viewer, raw, a.id, cursor);
      const r = await within(entry.flight, left(deadline));
      const { c } = r;
      if (entry.invalidated || entry.inc !== incOf(key) || !usable(r)) return { ...base, chat: { cursor: had ?? null, changed: false, messages: null, unavailable: "unreadable", why: String(c?.why || c?.reason || "This agent's chat couldn't be read completely.").slice(0, 300) } };
      return { ...base, chat: { cursor: entry.cursor ?? null, changed: true, messages: await servedMarked(`${key}\0${entry.inc}`, entry.cursor, chatMessages(c.messages, labels).slice(-LATEST_KEEP), deadline), unavailable: null } };
    } catch { return slow(); }
  };
  const latestRead = async (viewer, ids, cursors, labels = null) => {
    const deadline = performance.now() + LATEST_BUDGET_MS;
    const workRead = within(daemon("/api/queue/list?state=in-progress&limit=200&compact=1&sort=updated", LATEST_BUDGET_MS), left(deadline)).catch(() => ({ status: 503 }));
    let roster;
    try { roster = await within(servedAgents(viewer), left(deadline)); }
    catch { return { at: new Date(now()).toISOString(), roster: { why: "The agents couldn't be refreshed." }, canSend: cfg.writes === true, agents: ids.map((id) => ({ id, chat: { changed: false, messages: null, unavailable: "unreadable", why: "This agent's chat is slow to read right now." } })) }; }
    const { body, servedAt } = roster;
    if (body.why) return { at: new Date(now()).toISOString(), roster: { why: body.why }, canSend: cfg.writes === true,
      agents: ids.map((id) => ({ id, chat: { cursor: null, changed: false, messages: null, unavailable: "unreadable", why: body.why } })) };
    const known = new Set((body.agents ?? []).map((a) => a.id));
    for (const id of latestAttempt.keys()) if (!known.has(id)) latestAttempt.delete(id);
    pruneLate((agentsList ?? []).filter((a) => known.has(a.seat)));
    const order = ids.map((_, i) => i).sort((a, b) => (latestAttempt.get(ids[a]) ?? 0) - (latestAttempt.get(ids[b]) ?? 0));
    const out = new Array(ids.length), bindingOf = new Array(ids.length); let next = 0;
    await Promise.all([workRead, ...Array.from({ length: Math.min(LATEST_CONCURRENCY, ids.length) }, async () => {
      while (next < ids.length) {
        const slot = next++, i = order[slot], id = ids[i], a = (body.agents ?? []).find((x) => x.id === id);
        if (!a) { out[i] = { id, gone: true }; continue; }
        if (!left(deadline)) { out[i] = { id, chat: { changed: false, messages: null, unavailable: "unreadable", transient: true, why: "This chat wasn't checked in this read. Checking again." } }; continue; }
        const previous = latestAttempt.get(id); latestAttempt.set(id, ++attemptOrder);
        const raw = (agentsList ?? []).find((x) => x.seat === id);
        if (raw?.conversation) { const key = lateKey(id, raw); bindingOf[i] = { key, inc: incOf(key) }; }
        out[i] = await latestOne(viewer, a, raw, cursors[i] || null, deadline, labels);
        // A queued read that inherited an exhausted budget still owes a full attempt next time.
        if (slot >= LATEST_CONCURRENCY && !left(deadline) && out[i].chat?.unavailable === "unreadable") {
          if (previous === undefined) latestAttempt.delete(id); else latestAttempt.set(id, previous);
        }
      }
    })]);
    const work = await workRead, workGood = work.status === 200 && !work.body?.why && work.body?.partial !== true && work.body?.complete !== false && (Array.isArray(work.body) || Array.isArray(work.body?.items) || Array.isArray(work.body?.rows));
    const rows = workGood ? (Array.isArray(work.body) ? work.body : work.body.items ?? work.body.rows) : [];
    const working = new Map();
    for (const row of (Array.isArray(rows) ? [...rows] : []).filter((x) => x.state === "in-progress" && ids.includes(x.destinationSession))
      .sort((a, b) => String(b.tsUpdated ?? "").localeCompare(String(a.tsUpdated ?? "")))) {
      if (!working.has(row.destinationSession) && typeof row.qitemId === "string" && typeof row.summary === "string" && row.summary.trim()) working.set(row.destinationSession, { id: row.qitemId, summary: displaySummary(row).slice(0, 500) });
    }
    if (workGood) for (const a of out) if (!a.gone) a.working = working.get(a.id) ?? null;
    // Synchronously with the return: a row read under a binding incarnation the CURRENT complete roster doesn't hold
    // (removed, changed, or removed and returned since) carries no chat from it, whatever happened while it was read.
    for (let i = 0; i < out.length; i++) if (bindingOf[i] && out[i]?.chat && incOf(bindingOf[i].key) !== bindingOf[i].inc) out[i] = { ...out[i], chat: movedChat(cursors[i] || null) };
    return { at: new Date(now()).toISOString(), roster: { servedAt: servedAt ?? null, ...(body.why ? { why: body.why } : {}) }, canSend: cfg.writes === true, agents: out };
  };

  const networkReadIssue = (r, field) => r?.ok === false || r?.why || r?.partial === true || r?.complete === false || !Array.isArray(r?.[field])
    ? { why: String(r?.why || "This network read could not be completed. The last view is kept."),
      ...(r?.stale === true && Array.isArray(r?.[field]) && iso(r?.asOf) ? { stale: true, asOf: iso(r.asOf) } : {}) } : {};

  const networkRelationships = (addresses) => {
    if (!net) return {};
    try {
      const r = net.matchSeats?.(addresses);
      if (r?.none === true) return {};   // Core's binding module before any network read: as with no module
      // A stale match (core.mjs: the last good roster, older than a fresh read) is for placing greyed agents only; here it's unknown, as before.
      if (r?.known === true && r.stale !== true) return { networkIds: (r.ids ?? []).filter((id) => /^[A-Za-z0-9_-]{1,80}$/.test(id)).slice(0, 200) };
      return { networkWhy: r?.why || "Network agent relationships couldn't be read right now." };
    } catch { return { networkWhy: "Network agent relationships couldn't be read right now." }; }
  };

  // The box's health, the one path open before the door (as the SDK's own /healthz). 200 while this host is up and the SDK runtime
  // answers its /healthz 2xx; 503 otherwise. Fixed body, no data, never cached.
  const health = async (req, res) => {
    let ok = true;
    if (cfg.sdkRuntime) { try { const r = await fetchImpl(new URL("/healthz", cfg.sdkRuntime), { method: "GET", redirect: "manual", signal: AbortSignal.timeout(5000) }); try { await r.body?.cancel(); } catch { /* drained */ } ok = r.status >= 200 && r.status < 300; } catch { ok = false; } }
    res.writeHead(ok ? 200 : 503, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
    res.end(req.method === "HEAD" ? undefined : ok ? "ok\n" : "unavailable\n");
  };
  // The agent actor: an agent seat on this box opens this box's apps, saves and reads back through the real routes, as ITSELF. It is never
  // the owner, never a person, and never the local page's owner seat. It comes from exactly two places:
  // - this machine's OpenRig, with the key it gave Studio at start and the seat it names (agentWrite: rig studio drive|focus|annotate|open),
  //   a seat Core says is live on this box;
  // - the agent listener (loopback), with a session cookie set by a single-use link that only rig studio open mints.
  // An agent reaches only the apps' own paths (SDK_PATH, minus the terminals). Its app requests go
  // to the apps runtime over the runtime's agent socket (sdkProxy, agent-hooks.mjs), with the checked seat, and the apps see it as that
  // agent. The ingress listener never reads the agent header or the agent cookie.
  const AGENT_LINK_MS = 60_000, AGENT_SESSION_MS = 30 * 60_000, AGENT_COOKIE = "studio_agent";
  const liveSeats = new Map(), agentLinks = new Map(), agentSessions = new Map();
  const sweep = (m) => { const t = now(); for (const [k, v] of m) if (v.until <= t) m.delete(k); };
  /** Is this seat live on this box, per Core (its rigs' nodes)? A yes is kept 30 s; a no is never kept. */
  const seatIsLive = async (seat) => {
    if (!AGENT_SEAT.test(seat)) return false;
    if ((liveSeats.get(seat) ?? 0) > now()) return true;
    const ps = await daemon("/api/ps", 5000);
    if (ps.status !== 200 || !Array.isArray(ps.body)) return false;
    for (const rig of ps.body.slice(0, 50)) {
      if (typeof rig?.rigId !== "string") continue;
      const n = await daemon(`/api/rigs/${encodeURIComponent(rig.rigId)}/nodes`, 5000);
      const nodes = Array.isArray(n.body) ? n.body : Array.isArray(n.body?.nodes) ? n.body.nodes : [];
      if (nodes.some((x) => x?.canonicalSessionName === seat && x?.sessionStatus === "running")) { liveSeats.set(seat, now() + 30_000); return true; }
    }
    return false;
  };
  const agentOrigin = () => `http://127.0.0.1:${cfg.agentPort}`;
  // The agent listener's own Host and Origin, as requestGuard holds the ingress to this Studio's.
  const agentGuard = (req, { write = false } = {}) => {
    if (String(req.headers.host ?? "") !== `127.0.0.1:${cfg.agentPort}`) return "This machine isn't reached at that address.";
    if (write && req.headers.origin !== agentOrigin()) return "Use this machine's own page.";
    return null;
  };
  const appFrame = (id) => (registeredApps(cfg) ?? cfg.apps ?? []).find((a) => a?.id === id && typeof a.frame === "string" && a.frame.startsWith("/surfaces/"))?.frame ?? null;
  const toApps = (req, res, seat, url, guard) => {
    const p = url.pathname;
    if (!cfg.sdkRuntime || !SDK_PATH.test(p) || p.startsWith("/team/") || p.startsWith("/terminal/")) return json(res, 404, { ok: false, why: "An agent opens this machine's apps only." });
    if (p.startsWith("/surfaces/") && !(registeredApps(cfg) ?? cfg.apps ?? []).some((a) => a?.frame === p)) return json(res, 404, { ok: false, why: "That page isn't one of this machine's apps." });
    return sdkProxy(req, res, cfg, url, { agent: seat }, guard);
  };
  /** A request on the local socket that names a seat. Agents have one way in, the daemon's (rig studio drive|focus|annotate|open: the
   *  seat OpenRig names, carried here with the daemon's key), so a seat named on this socket is refused, never taken on its word.
   *  The socket stays for this machine's own processes with no seat (the box's checks read /api/studio/info over it). */
  const agentLocal = (req, res) => json(res, 403, { ok: false, why: "An agent opens this machine's apps with rig studio open <app>, through this machine's OpenRig." });
  /** An agent's request to one of this machine's apps (the app contract's drive, focus and annotations), carried by this machine's OpenRig
   *  (rig studio drive|focus|annotate, behind the daemon's bearer): the daemon's key, a live seat, a registered app, never a browser. The
   *  contract's own body goes to the apps runtime, with the seat as `by`, so what the agent did is recorded as that agent's. */
  /** One agent write per board at a time: each reads the board, merges, and writes the whole board back, so two at once would lose
   *  one's marks (the runtime keeps the last write). Keyed by the board's scope; a turn runs once the one before it has settled. */
  const boardTurns = new Map();
  const inBoardTurn = (/** @type {string} */ key, /** @type {() => Promise<any>} */ fn) => {
    const run = (boardTurns.get(key) ?? Promise.resolve()).then(fn, fn), tail = run.then(() => {}, () => {});
    boardTurns.set(key, tail); tail.then(() => { if (boardTurns.get(key) === tail) boardTurns.delete(key); });
    return run;
  };
  /** The marks the runtime holds for one board (its scope), or null when it couldn't say. A page's save reads it with that page's own
   *  forwarded headers (its door credentials, as sdkProxy forwards them), so an apps runtime behind a door admits the read. */
  const readBoard = async (/** @type {string} */ scope, /** @type {Record<string, string>} */ headers = {}, /** @type {(u: URL, init?: any) => Promise<any>} */ via = fetch) => {
    const read = new URL(AGENT_VERB_PATH.annotations, cfg.sdkRuntime);
    if (scope) read.searchParams.set("scope", scope);
    try { const g = await via(read, { headers, redirect: "manual", signal: AbortSignal.timeout(15000) }); const text = g.ok ? await readCapped(g.body, AGENT_BOARD_MAX) : null; const j = text ? JSON.parse(text) : null; return Array.isArray(j?.records) ? j.records : null; } catch { return null; }
  };
  /** A page's save of a board (Apps' annotation layer): what that page last read (base) and its list now. It's applied in the board's
   *  turn, the same one agent writes take, to the board as it is then (mergeBoard), so a mark an agent or another page made since that
   *  page's read stays. A save with no base goes to the runtime as it came. */
  const pageBoardSave = async (/** @type {any} */ req, /** @type {any} */ res, /** @type {URL} */ url) => {
    // A save is written even if its page has gone while it waited (its tab closed): it carries only that page's own change, applied by
    // mark id to the board as it is in its turn, so it can't bring back or erase anyone else's mark, and dropping it would lose the
    // person's last mark. (An agent's write is dropped in that case only because its caller was already told nothing was written.)
    const viewer = viewerOf(req, cfg);
    // The save carries what the page last read (base) and its list now, each up to a board's size: room for both, so a board up to 4 MB
    // saves from a page as it does from an agent.
    const raw = await readBody(req, 2 * AGENT_BOARD_MAX).catch(() => null);
    if (raw === null) return json(res, 413, { ok: false, why: "That request is too large." });
    let b = null; try { b = raw ? JSON.parse(raw) : null; } catch { b = null; }
    if (!b || typeof b !== "object" || !Array.isArray(b.base) || !Array.isArray(b.records)) return sdkProxy(req, res, cfg, url, viewer, undefined, raw);
    const bad = requestGuard(req, cfg, { write: true });
    if (bad) return json(res, 403, { ok: false, why: bad });
    // An agent's page (agentListener) saves too, as the seat this host checked, and only as sdkProxy carries an agent: over the apps
    // runtime's agent socket with that seat, never the TCP forward.
    const agent = typeof viewer?.agent === "string" ? viewer.agent : null;
    if (!viewer?.admitted && !agent) return json(res, 403, { ok: false, why: "Sign in to this machine first." });
    const agentSock = agent ? agentAppsSocketOf(cfg) : null;
    if (agent && !agentSock) return json(res, 404, { ok: false, why: AGENT_NO_APPS });
    const scope = typeof b.scope === "string" ? b.scope : "";
    // Both of the merge's requests carry the page's own forwarded headers (its door credentials too, behind a door), as any page request
    // does through sdkProxy: an apps runtime behind a cookie door admits them as that person. An agent's carry its checked seat instead,
    // with the Host its page was opened at, as sdkProxy gives them.
    const fwd = agent
      ? { ...forwardHeaders(req, SDK_FORWARD), host: req.openrigAgentListener === true ? `127.0.0.1:${cfg.agentPort}` : new URL(cfg.sdkRuntime).host, "x-openrig-session": agent }
      : forwardHeaders(req, cfg.door ? SDK_DOOR_FORWARD : SDK_FORWARD);
    /** @type {(u: URL, init?: any) => Promise<any>} */
    const via = agentSock ? socketFetch(agentSock) : fetch;
    return inBoardTurn(scope, async () => {
      const held = await readBoard(scope, fwd, via);
      if (!held) return json(res, 502, { ok: false, why: "The apps runtime couldn't say which marks it holds, so nothing was saved." });
      const { base: _base, ...rest } = b;
      // The page's own Origin goes on with it, so the apps runtime still makes its own check of who may write, as for any page request.
      let r; try {
        r = await via(new URL(AGENT_VERB_PATH.annotations, cfg.sdkRuntime), { method: "POST", headers: { ...fwd, "content-type": "application/json", ...(typeof req.headers.origin === "string" ? { origin: req.headers.origin } : {}) },
          body: JSON.stringify({ ...rest, scope, records: mergeBoard(held, b.base, b.records) }), redirect: "manual", signal: AbortSignal.timeout(15000) });
      } catch { return json(res, 502, { ok: false, why: "The apps runtime isn't answering." }); }
      // The runtime answers a board write with the whole board, so its answer is carried up to the size of a board a merge reads.
      let text; try { text = await readCapped(r.body, AGENT_BOARD_MAX); } catch { return json(res, 502, { ok: false, why: "The apps runtime didn't finish its answer." }); }
      // Over 4 MB: the write was made (the runtime accepted it); only its answer, the whole board, is too long to carry back.
      if (text === null) return json(res, 502, { ok: false, why: r.ok ? "The apps runtime saved the board, but its answer was too long to read." : "The apps runtime's answer was too long to read." });
      res.writeHead(r.status, { "content-type": r.headers.get("content-type") ?? "application/json", "cache-control": "no-store", ...SEC }); res.end(text);
    });
  };
  const agentWrite = async (req, res, url) => {
    // The caller waits at most 15 s (the daemon's forward): a write still waiting its board's turn when the caller has gone, or past this
    // Studio's own budget (12 s, inside those 15), is never written. A write whose turn starts inside the budget runs to its end: its read
    // and forward can outlast the daemon's 15 s, and the caller then hears that Studio didn't answer while the write may have been made.
    const t0 = Date.now(); let left = false;
    res.on("close", () => { if (!res.writableEnded) left = true; });
    const key = req.headers["x-openrig-daemon-key"];
    if (!sameSecret(key, cfg.daemonKey)) return json(res, 403, { ok: false, why: "Only this machine's OpenRig can carry an agent's request to its apps." });
    const bad = requestGuard(req, cfg);
    if (bad) return json(res, 403, { ok: false, why: bad });
    if (req.headers.origin !== undefined) return json(res, 403, { ok: false, why: "Use this machine's own page." });
    const m = AGENT_WRITE.exec(url.pathname);
    if (!m || !(req.method === "POST" || (req.method === "GET" && m[2] !== "open"))) return json(res, 404, { ok: false, why: "An agent drives, focuses, annotates or opens this machine's apps only." });
    const seat = req.headers["x-openrig-session"];
    if (typeof seat !== "string" || !(await seatIsLive(seat))) return json(res, 403, { ok: false, why: "That isn't a live agent on this machine." });
    const [, app, verb] = m;
    if (!(registeredApps(cfg) ?? cfg.apps ?? []).some((a) => a?.id === app)) return json(res, 404, { ok: false, why: "That isn't one of this machine's apps." });
    if (!cfg.sdkRuntime) return json(res, 404, { ok: false, why: "This machine's apps aren't running." });
    // Behind a door the runtime's TCP listener admits only through the door, so every request this path makes to the runtime (the
    // write or read itself, and the board or focus record it reads first) goes over the runtime's agent socket with the checked seat, as
    // an agent's page does (sdkProxy); with no door, its TCP listener answers this machine as before.
    const agentSock = cfg.door ? agentAppsSocketOf(cfg) : null;
    /** @type {(u: URL, init?: any) => Promise<any>} */
    const toRuntime = (u, init = {}) => (agentSock ? socketFetch(agentSock)(u, { ...init, headers: { ...(init.headers ?? {}), host: u.host, "x-openrig-session": seat } }) : fetch(u, init));
    // open (rig studio open <app>): a single-use link on the agent port that opens the app's page as this seat. The same way in as drive,
    // focus and annotate: the daemon names the seat and carries it here with its key; the agent port only redeems it.
    if (verb === "open") {
      if (req.method !== "POST") return json(res, 404, { ok: false, why: "Open an app with a POST." });
      if (!cfg.agentPort || !agentAppsSocketOf(cfg)) return json(res, 404, { ok: false, why: AGENT_NO_APPS });
      const frame = appFrame(app);
      if (!frame) return json(res, 404, { ok: false, why: "That app has no page an agent can open." });
      sweep(agentLinks);
      const t = randomBytes(24).toString("base64url");
      agentLinks.set(t, { seat, to: frame, until: now() + AGENT_LINK_MS });
      return json(res, 200, { ok: true, url: `${agentOrigin()}/agent-entry?t=${t}`, app, seat, expiresInSeconds: AGENT_LINK_MS / 1000 });
    }
    if (cfg.door && !agentSock) return json(res, 404, { ok: false, why: AGENT_NO_APPS });
    const target = new URL(AGENT_VERB_PATH[verb], cfg.sdkRuntime);
    // Drive goes to the surface the app's page polls: its own id, except the project app (catalog id local-preview), whose page is its
    // registered surface (surface with its own address, else its frame's /surfaces/<surface>.html).
    const surface = app !== "local-preview" ? app : (() => {
      const e = (registeredApps(cfg) ?? cfg.apps ?? []).find((a) => a?.id === app);
      return typeof e?.surface === "string" ? e.surface : /^\/surfaces\/([A-Za-z0-9._-]+)\.html$/.exec(e?.frame ?? "")?.[1] ?? app;
    })();
    let body, merge = null, turn = "";
    /** Marks this write gave ids to, by their place in it: said in the answer. */
    const assigned = /** @type {Array<{ record: number, id: string }>} */ ([]);
    if (req.method === "POST") {
      // Refused as the runtime refuses, with the contract's { ok: false, error }: an empty body too (an op of nothing but a surface).
      const raw = await readBody(req, 256 * 1024);
      let b = null; try { b = raw ? JSON.parse(raw) : null; } catch { b = null; }
      if (!b || typeof b !== "object" || Array.isArray(b)) return json(res, 400, { ok: false, error: `${verb} write is not a JSON object — send the app contract's request as one` });
      // A seat writes only its own marks. The runtime replaces a scope's whole board, so the board is read first and the agent's list is
      // applied to the marks that are this seat's (stored with `by` = this seat); every other stored mark (a person's, another agent's, an
      // older agent mark with no `by`) stays exactly as stored, where it was. In the agent's list: a mark new to the board is added as
      // this seat's (source agent, `by` this seat: every write on this path comes from this checked, live seat, and a caller's own `by`
      // is ignored), so the seat can change or remove it later; one of this seat's own marks is replaced and keeps `by`; one of this
      // seat's marks the list leaves out is removed; and a mark naming an id the board holds for someone else is ignored (the stored one
      // stays). So no later write moves a mark onto the agent that happened to carry it, and an agent's write never erases anyone else's.
      if (verb === "annotations" && Array.isArray(b.records)) {
        // Each mark is one JSON object with its own id, or the write is refused whole (a stored null stops the layer drawing the board).
        const ids = new Set();
        for (const [i, r] of b.records.entries()) {
          if (!r || typeof r !== "object" || Array.isArray(r)) return json(res, 400, { ok: false, error: `annotations write record ${i + 1} is not an object — each mark is one JSON object` });
          // A mark with no id is given one here, so this seat can change or remove it later (its list is matched by id); the answer says
          // which id each such record got (assigned, by its place in the write). A caller's own id is kept as it came.
          if (typeof r.id !== "string" || !r.id) { const id = `mark-${randomUUID().replace(/-/g, "").slice(0, 12)}`; b.records[i] = { ...r, id }; assigned.push({ record: i + 1, id }); }
          const id = b.records[i].id;
          if (ids.has(id)) return json(res, 400, { ok: false, error: `annotations write names mark "${id}" twice — each mark has its own id` });
          ids.add(id);
        }
        // The board is its scope alone, as the runtime stores it: every writer to one board (any app's route, and the page) shares its turn.
        turn = typeof b.scope === "string" ? b.scope : "";
        merge = async () => {
          const held = await readBoard(turn, {}, toRuntime);
          if (!held) return { fail: [502, "The apps runtime couldn't say which marks it holds."] };
          const idOf = (/** @type {any} */ x) => (x && typeof x === "object" && typeof x.id === "string" ? x.id : null);
          const mine = (/** @type {any} */ x) => Boolean(x && typeof x === "object" && x.by === seat);
          const byId = new Map(held.filter((x) => idOf(x) !== null).map((/** @type {any} */ x) => [x.id, x]));
          /** This seat's held marks as the write gives them, by id; then the marks new to the board, in the write's order. */
          const replaced = new Map(), added = [];
          for (const r of b.records) {
            const { by: _sent, ...rest } = r, k = idOf(r), had = k !== null ? byId.get(k) : undefined;
            if (had) { if (mine(had)) replaced.set(k, { ...rest, by: seat }); continue; }
            added.push({ ...rest, source: "agent", by: seat });
          }
          return { body: JSON.stringify({ ...b, records: [
            // This seat's own marks are its list now: one it held with no id (written before ids were required) goes with the rest.
            ...held.flatMap((/** @type {any} */ x) => { const k = idOf(x); return !mine(x) ? [x] : k !== null && replaced.has(k) ? [replaced.get(k)] : []; }),
            ...added,
          ], by: seat }) };
        };
      }
      // The app's own surface for drive unless the request names one; whoever sent it, this seat did it. A focus write that leaves surface
      // out (a selection, a view or a note alone) is this app's too, so the agent's own read and --since find it; an explicit null stays no
      // app's, and a write naming no focus field gets the runtime's refusal as it is.
      const focusOwn = verb === "focus" && b.surface === undefined && ["selection", "view", "note"].some((k) => b[k] !== undefined);
      // The runtime keeps the fields a write doesn't name, so a write that makes the record this app's must not inherit another app's
      // selection, view or note: read the record first, and unless it's already this app's, clear (null) the ones this write leaves out.
      // An unreadable record is treated as not this app's: the write says what this app shows, and nothing is carried over from unknown.
      let cleared = {};
      if (focusOwn) {
        const held = await toRuntime(new URL(AGENT_VERB_PATH.focus, cfg.sdkRuntime), { signal: AbortSignal.timeout(5000) })
          .then((r) => (r.ok ? r.json() : null)).catch(() => null);
        const record = held && typeof held === "object" ? held.focus : undefined;
        const another = record && typeof record === "object" && record.surface !== surface;
        if (!held || another)
          cleared = Object.fromEntries(["selection", "view", "note"].filter((k) => b[k] === undefined).map((k) => [k, null]));
      }
      body = JSON.stringify({ ...b, ...((verb === "drive" && typeof b.surface !== "string") || focusOwn ? { surface } : {}), ...cleared, by: seat });
    } else {
      for (const [k, v] of url.searchParams) target.searchParams.set(k, v);
      if (verb === "drive" && !target.searchParams.has("surface")) target.searchParams.set("surface", surface);
      // A board read: every mark on it, a person's and another agent's too (inside the room nothing is hidden, and an agent answering a
      // person's comment has to read it). With no scope it's the app's own board, keyed by its catalog id as the page's layer keys a board
      // with no context (annotations-host.mjs scopeKey), never the runtime's empty answer for no scope.
      if (verb === "annotations" && !target.searchParams.get("scope")) target.searchParams.set("scope", app);
    }
    /** The request to the runtime and its whole answer, or the 502 to give. */
    const forward = async (/** @type {string | undefined} */ sent) => {
      let r; try {
        r = await toRuntime(target, { method: req.method, headers: sent ? { "content-type": "application/json" } : {}, body: sent, redirect: "manual", signal: AbortSignal.timeout(15000) });
      } catch { return { fail: [502, "The apps runtime isn't answering."] }; }
      // A board, read or answering a write, is carried up to the size of a board a merge reads (4 MB); any other answer up to 1 MB.
      const max = merge || verb === "annotations" ? AGENT_BOARD_MAX : AGENT_ANSWER_MAX;
      let text; try { text = await readCapped(r.body, max); } catch { return { fail: [502, "The apps runtime didn't finish its answer."] }; }
      if (text === null) return { fail: [502, `The apps runtime's answer was too long to carry back (over ${max === AGENT_ANSWER_MAX ? "1" : "4"} MB).`] };
      return { status: r.status, type: r.headers.get("content-type") ?? "application/json", text };
    };
    // A marks write reads, merges and writes back in its board's turn; anything else goes straight through.
    const budget = cfg.agentWriteBudgetMs ?? AGENT_WRITE_BUDGET_MS;
    const stale = () => (left ? { fail: [499, "The request was given up before its turn, so nothing was written."] }
      : Date.now() - t0 > budget ? { fail: [504, "This write waited too long behind others on its board, so nothing was written. Send it again."] } : null);
    // Waiting for the board's turn has its own deadline (the budget), so the caller hears the refusal while the daemon still waits, even
    // if the write ahead runs long; the turn, when it comes, then writes nothing. Once the turn starts, the deadline is off: a write under
    // way is never reported as one that wasn't made.
    const queued = () => new Promise((done) => {
      let settled = false;
      const finish = (/** @type {any} */ v) => { if (!settled) { settled = true; clearTimeout(timer); done(v); } };
      const timer = setTimeout(() => finish({ fail: [504, "This write waited too long behind others on its board, so nothing was written. Send it again."] }), Math.max(0, budget - (Date.now() - t0)));
      inBoardTurn(turn, async () => {
        if (settled) return;
        clearTimeout(timer);
        const s0 = stale(); if (s0) return finish(s0);
        const m = await merge(); if (m.fail) return finish(m);
        finish(stale() ?? await forward(m.body));
      }).catch(() => finish({ fail: [502, "The apps runtime isn't answering."] }));
    });
    const out = merge ? await queued() : await forward(body);
    if (out.fail) return json(res, out.fail[0], { ok: false, why: out.fail[1] });
    // A write that gave marks their ids says which, in the runtime's own answer (one added field; the answer is otherwise as it came).
    if (assigned.length && out.status >= 200 && out.status < 300) {
      let j = null; try { j = JSON.parse(out.text); } catch { j = null; }
      if (j && typeof j === "object" && !Array.isArray(j)) out.text = JSON.stringify({ ...j, assigned });
    }
    // The runtime keeps one focus record, whichever app wrote it last: a read for this app answers with it only when it's this app's
    // surface's, never another app's view or selection as this one's.
    if (verb === "focus" && req.method === "GET" && out.status === 200) {
      let j = null; try { j = JSON.parse(out.text); } catch { j = null; }
      // A record that names no app (surface null or missing, as a partial focus write can leave it) is no app's, this one's included.
      const owner = j?.focus && typeof j.focus === "object" ? j.focus.surface : undefined;
      if (j?.focus && typeof j.focus === "object" && owner !== surface) return json(res, 200, { ok: true, focus: null,
        why: typeof owner === "string" && owner ? `${app} hasn't said what it's showing yet; the focus this machine holds is another app's.` : `${app} hasn't said what it's showing yet.` });
    }
    res.writeHead(out.status, { "content-type": out.type, "cache-control": "no-store", ...SEC });
    return res.end(out.text);
  };
  /** The agent listener: the single-use link sets a session cookie for this listener only; every other request needs that cookie. */
  const agentListener = async (req, res) => {
    const url = new URL(req.url, "http://x");
    const bad = agentGuard(req);
    if (bad) return json(res, 403, { ok: false, why: bad });
    if (url.pathname === "/agent-entry" && req.method === "GET") {
      sweep(agentLinks);
      const t = url.searchParams.get("t") ?? "", link = agentLinks.get(t);
      agentLinks.delete(t);   // single use, whatever happens next
      if (!link || link.until <= now()) return page(res, 403, "That link has expired or was already used. Ask for a new one.");
      sweep(agentSessions);
      const id = randomBytes(24).toString("base64url");
      agentSessions.set(id, { seat: link.seat, until: now() + AGENT_SESSION_MS });
      res.writeHead(303, { location: link.to, "set-cookie": `${AGENT_COOKIE}=${id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${AGENT_SESSION_MS / 1000}`, "cache-control": "no-store", ...SEC });
      return res.end();
    }
    const m = new RegExp(`(?:^|;\\s*)${AGENT_COOKIE}=([A-Za-z0-9_-]{16,64})`).exec(String(req.headers.cookie ?? ""));
    const s = m ? agentSessions.get(m[1]) : null;
    if (!s || s.until <= now()) return json(res, 403, { ok: false, why: "Open this machine's apps from a new agent link." });
    if (!(await seatIsLive(s.seat))) return json(res, 403, { ok: false, why: "That isn't a live agent on this machine." });
    return toApps(req, res, s.seat, url, agentGuard);
  };
  const fromLocalSocket = (req) => req.openrigLocalSocket === true && req.openrigLocal === true;
  const isAgentRequest = (req) => req.openrigAgentListener === true || (fromLocalSocket(req) && req.headers?.["x-openrig-session"] !== undefined);
  const handler = async function handler(req, res) {
    try { if (reloadLead()) reach.changed(); } catch { /* a check that fails keeps the values the host has */ }
    if (new URL(req.url ?? "/", "http://x").pathname === "/healthz" && (req.method === "GET" || req.method === "HEAD") && !req.headers?.upgrade) return health(req, res);
    if (req.openrigAgentListener === true) return agentListener(req, res);
    if (fromLocalSocket(req) && req.headers?.["x-openrig-session"] !== undefined) return agentLocal(req, res);
    if (!(await door(req))) {
      // The refusal's value ("public" or "exposed") in x-openrig-refused. A page load gets words, never raw JSON; API reads stay JSON.
      if (req.openrigRefusal) res.setHeader("x-openrig-refused", req.openrigRefusal);
      if (req.openrigRefusal === "public") return isPageLoad(req) ? page(res, 403, PUBLIC_WORDS.page) : json(res, 403, { ok: false, why: PUBLIC_WORDS.api, reason: "public_without_signin" });
      if (req.openrigRefusal === "exposed") {
        // Fixed answers only, the same for everyone: the explanation page, or the info read carrying nothing but the exposure.
        const path0 = new URL(req.url ?? "/", "http://x").pathname;
        if (path0 === EXPOSED_INFO && (req.method === "GET" || req.method === "HEAD") && !req.headers?.upgrade) return json(res, 200, { exposed: { why: EXPOSED_WORDS.band } });
        return isPageLoad(req) ? page(res, 403, EXPOSED_WORDS.band) : json(res, 403, { ok: false, why: EXPOSED_WORDS.api, reason: "funnel_without_signin" });
      }
      return json(res, 403, { ok: false, why: "This machine isn't open here." });
    }
    // An agent's request carried by this machine's OpenRig with the key it gave Studio at start: past the exposure and Funnel checks above,
    // and before the human door, as without a door. The key shows it came through OpenRig, so it never meets a door's sign-in (or its
    // redirect, which would carry the key away).
    { const p0 = new URL(req.url ?? "/", "http://x").pathname;
      if (p0.startsWith("/api/studio/agent-write/") && !req.headers?.upgrade && sameSecret(req.headers["x-openrig-daemon-key"], cfg.daemonKey)) return agentWrite(req, res, new URL(req.url, "http://x")); }
    // The door decides every request past this point: static files, Studio's API and the apps alike. Only /healthz and the key-carried
    // agent request above are answered before it, and the local socket's requests skip it: only processes on this machine running as this
    // user reach that socket (0600, in a 0700 folder), and they come with no sign-in; such a request is admitted with no person of its own.
    if (theDoor && !fromLocalSocket(req)) {
      const principal = await admitHttp(theDoor, req, res, doorMs);
      if (!principal) return;
      req.openrigPrincipal = principal;
    }
    return serveAdmitted(req, res);
  };
  /** Everything an admitted request reaches (behind a door, req.openrigPrincipal is who it admitted). */
  const serveAdmitted = async function serveAdmitted(req, res) {
    const url = new URL(req.url, "http://x"), p = url.pathname;
    if (p.startsWith("/api/studio/agent-write/") && !req.headers?.upgrade) return agentWrite(req, res, url);
    if (p === REACH_PATH && !req.headers?.upgrade) {
      // A cross-origin read from the owner's other Studios and openrig.ai (studio-reach.mjs serveReach). The Host must still be one of this
      // Studio's own origins (requestGuard): a read isn't a write, so its Origin isn't checked, and a page elsewhere can read it. A refusal
      // carries no CORS header, so that page sees "not reachable", which is the truth for an address this Studio doesn't answer at.
      const bad = requestGuard(req, cfg);
      if (bad) return json(res, 403, { ok: false, why: bad });
      return serveReach(req, res, () => reach.ids());
    }
    // No shell Terminal here (noShell): the Terminal app's pages answer that, plainly, and never reach the SDK.
    if (cfg.noShell === true && p.startsWith("/terminal/")) return isPageLoad(req) ? page(res, 404, NO_SHELL) : json(res, 404, { ok: false, why: NO_SHELL });
    if (cfg.sdkRuntime && SDK_PATH.test(p)) {
      // An app page only if this Studio's catalog frames it: a classic surface the runtime still ships (Requests,
      // Home) is never reachable through this host, even when enabled there. The pages' own assets and /api calls pass as before.
      if (p.startsWith("/surfaces/") && !(registeredApps(cfg) ?? cfg.apps ?? []).some((a) => a?.frame === p)) return json(res, 404, { ok: false, why: "That page isn't one of this machine's apps." });
      // Herdr in the browser (the SDK's /team/): only where this host can also carry its socket (herdrForwarded).
      if (p.startsWith("/team/") && !herdrForwarded(cfg)) return json(res, 404, { ok: false, why: "Side-by-side terminals aren't available on this machine yet." });
      if (p === "/api/annotations" && req.method === "POST") return pageBoardSave(req, res, url);
      return sdkProxy(req, res, cfg, url, viewerOf(req, cfg));
    }
    if (!p.startsWith("/api/")) {
      const bad = requestGuard(req, cfg);
      if (bad) return json(res, 403, { ok: false, why: bad });
      return serveStatic(req, res, p, () => pageSec(cfg));
    }
    const bad = requestGuard(req, cfg, { write: req.method !== "GET" && req.method !== "HEAD" });
    if (bad) return json(res, 403, { ok: false, why: bad });
    const viewer = viewerOf(req, cfg);
    // Live (live.mjs): a person's view through the door, never the agent port or the local socket (both answered above).
    // Behind a door, the stream lasts only as long as the sign-in that opened it (holdResponse), as a live socket does.
    if (p === "/api/live/stream" && req.method === "GET") {
      if (req.openrigPrincipal && !holdResponse(res, req.openrigPrincipal)) return doorRefusal(req, res, 403);
      return serveLive(req, res, live);
    }
    if (p === "/api/live/usual" && req.method === "GET") { const r = await liveReads.usual(); return json(res, r.status, r.body); }
    if (p === "/api/live/page" && req.method === "GET") { const r = await liveReads.page(new URL(req.url, "http://studio").searchParams); return json(res, r.status, r.body); }
    if (p === "/api/live/open" && req.method === "GET") {
      const r = await liveReads.open();
      return json(res, r.status, r.status === 200 && r.body && typeof r.body === "object" ? { ...r.body, ...(await liveViewer(req)) } : r.body);
    }
    if (p === "/api/live/stuck" && req.method === "GET") { const r = await liveReads.stuck(); return json(res, r.status, r.body); }
    if (p === "/api/live/seen" && req.method === "GET") return json(res, 200, liveReads.seen());
    if (p === "/api/live/seen" && req.method === "PUT") {
      let b; try { b = JSON.parse(await readBody(req, 256) || "{}"); } catch { b = null; }
      return liveReads.setSeen(b?.seq) ? json(res, 200, liveReads.seen()) : json(res, 400, { ok: false, why: "That isn't a point in the log." });
    }
    try {
      if (p === "/api/studio/info" && req.method === "GET") {
        // Server-Timing says where this read's time went, for the next measurement.
        const t0 = performance.now();
        const who = await personOf(req), list = await humans(); const tPeople = performance.now();
        res.setHeader("server-timing", `people;dur=${(tPeople - t0).toFixed(1)}`);
        const person = who.id ? { id: who.id, name: list?.find((h) => h.id === who.id)?.name ?? who.id, source: who.source } : null;
        // Viewing as is offered with two or more people, and also when nobody is you though someone is listed (the configured person was
        // removed): the page says to choose who you are there.
        // A self-hosted Studio's network (no network module, no configured account link): what openrig.ai names for this computer's installation, asked with its
        // own key and kept (studio-reach.mjs network()); never more than a short wait on a page load. None: "No network". Unknown: nothing.
        // The chooser's list on a self-hosted Studio: each enrollment's network, connected ones first so a
        // stale enrollment never crowds the one in use; a name openrig.ai never gave is "" (the page says "A network on <site>").
        const deskNetworks = (/** @type {any[]} */ list) => [...(list ?? [])].sort((x, y) => Number(y.connected) - Number(x.connected))
          .map((n) => ({ id: n.id, name: n.name, site: n.site, connected: n.connected === true, ...(n.unnamed ? { unnamed: true } : {}) }));
        // The networks this computer's Core is enrolled in, named by openrig.ai for each enrollment's key.
        // A Core with no enrollment, only its lead's binding: the network module through Core's binding says whether there's a network,
        // under the same short wait, so info and /api/studio/network agree.
        // From Core's own binding only (presence(), no hub read), so a slow or unreachable hub never
        // drops network:true for the whole visit; and both reads at once, so a cut costs one short wait, not two in a row.
        const wait = (/** @type {any} */ v) => new Promise((r) => setTimeout(() => r(v), 1500).unref?.());
        // Keep the local binding even when the hub hangs. When its shared hub read answers within this same bound, report that answer's
        // state now, rather than making the next info tick discover it a minute later.
        const coreInfo = async () => {
          if (!coreNet || cfg.machinePage) return null;
          const deadline = wait(null);
          if (typeof net.presence !== "function") return Promise.race([net.network().catch(() => null), deadline]);
          const initial = net.presence().catch(() => null), hub = net.network().catch(() => null);
          const known = await Promise.race([initial, deadline]);
          await Promise.race([hub, deadline]);
          return (await Promise.race([net.presence().catch(() => null), deadline])) ?? known;
        };
        const [deskNet, coreNetwork] = await Promise.all([
          // network: false: no network at all, so not this computer's enrollments either.
          cfg.network === false ? { known: true, none: true } : !cfg.machinePage ? Promise.race([reach.network(), wait({ known: false, timedOut: true })]) : { known: false },
          coreInfo()]);
        // A read that ran out of its wait is unknown, never "none". Said per part, so an open tab keeps what it had for
        // that part (frame.mjs mergeNetworkInfo) instead of flipping to "Not connected" or "No network" on one slow read.
        const networkUnread = [...(deskNet?.timedOut === true ? ["desk"] : []), ...(coreNet && !cfg.machinePage && coreNetwork === null ? ["core"] : [])];
        // A machine page has no lead of its own to ask (the lead lives in the account's Studio): no lead, and it says where home is.
        // home: false when this Studio has no folder for the Press (no Files root): Home stays hidden until the Press has something there.
        const account = await accountOf();
        // Who is viewing: behind a door, the admitted person (their email, and Core's name for the registered person the door named or
        // whose email it is); else this computer's owner, as before.
        // The name from the people list as it is after actorOf, which reads Core's list again for a person the door just registered (a
        // Viewing as pick skips that read, so the list read above can be the older one).
        const me = theDoor ? await (async () => { const id = (await actorOf(req).catch(() => null))?.id ?? null;
          const now = id ? await humans().catch(() => list) : null;
          return { name: id ? (now ?? list)?.find((h) => h.id === id)?.name ?? null : null, email: viewer.admittedEmail ?? null }; })() : { name: viewer.name };
        // A door's own links, offered only behind a door and only when configured: the page's Sign out and Invite people. door: true tells
        // the page a door is in front, so it can read a door's refusal as being signed out.
        const signOut = doorLinkOf(cfg.signOut), invite = doorLinkOf(cfg.invite);
        const doorInfo = theDoor ? { door: true, ...(signOut ? { signOut } : {}), ...(invite ? { invite } : {}) } : {};
        return json(res, 200, { ...UI, ...doorInfo, ...(exposed().length ? { exposed: { why: EXPOSED_WORDS.band } } : {}), ...(networkUnread.length ? { networkUnread } : {}), workspace: cfg.workspace, lead: !cfg.machinePage ? cfg.lead : null, owner: true, ...(cfg.door ? { door: true } : {}), ...(localOnly(cfg) && !exposed().length ? { localOnly: true } : {}), ...(cfg.machinePage ? { machinePage: cfg.machinePage, onMachinePage: true } : {}), me, person, choosable: (list?.length ?? 0) > 1 || (!person && (list?.length ?? 0) > 0), ...(account ? { account } : {}), ...(cfg.fleet ? { fleet: true } : {}), ...(pressDir(cfg).dir ? {} : { home: false }), ...(cfg.terminalWs === true ? { terminalWs: true } : {}), ...(cfg.noShell === true ? { noShell: true } : {}), ...ownerZoneInfo(cfg), ...(deskNet.known && !deskNet.none ? { network: true, networks: deskNetworks(deskNet.networks), ...(deskNet.stale ? { networksStale: true, networksAsOf: Number.isFinite(deskNet.asOf) ? new Date(deskNet.asOf).toISOString() : null } : {}),
          // The live binding (Core's, the one the roster reads) beside the enrollments: the header names it when no enrollment is connected
          // or the list is stale (old enrollments that read disconnected while the team's binding is live). The list stays as it is.
          // Only a binding read live now: a hub out of reach (stale: Core's last roster) adds nothing here, so the header says what the list
          // says, never a network as connected that isn't.
          ...deskBoundInfo(coreNetwork) } : cfg.network || coreNetwork?.network || coreNetwork?.ended ? { network: true,
          // The network this Studio's team is bound to, by name (the menu says it for everyone who can open this Studio, a
          // collaborator whose openrig.ai list doesn't mark it current included; "Not connected" only with no live connection).
          ...boundInfo(coreNetwork) } : !cfg.account && !cfg.machinePage && !deskNet.known ? { networkUnknown: true } : {}), rigs: true });
      }
      // The You menu: Core's people, and THIS browser's pick (a cookie; validated here; never another browser's).
      if (p === "/api/studio/people" && req.method === "GET") { const list = await humans(); const who = await personOf(req);
        // The e-mails already set up as a person here (Core's people's own e-mails), lower-cased: the ones already set up for asks. A
        // hidden person (routing only, not in the picker) is left out; sorted, so no position says which person an e-mail is.
        const hidden = new Set(cfg.hiddenPeople ?? []);
        const bound = [...new Set((list ?? []).filter((h) => !hidden.has(h.id)).map((h) => h.email)
          .filter((e) => typeof e === "string" && e.includes("@")).map((e) => e.toLowerCase()))].sort();
        // Each person's address under their name (two people with one name read apart).
        const addr = (/** @type {any} */ h) => (typeof h.email === "string" && h.email.includes("@") && h.email.length <= 320 ? { email: h.email.toLowerCase() } : {});
        // No one set up yet: People offers "Add me", with the computer user's name when it can be read.
        const addSelf = Array.isArray(list) && list.length === 0 ? { suggest: await ownName() } : null;
        return json(res, 200, { people: (list ?? []).filter((h) => !cfg.hiddenPeople?.includes(h.id)).map((h) => ({ id: h.id, name: h.name, ...addr(h) })), person: who.id, source: who.source, boundEmails: bound, ...(list ? {} : { why: "Core's list of people couldn't be read." }), ...(addSelf ? { addSelf } : {}) }); }
      // "Add me" (add-self.mjs): the Studio's owner names its first person. Core's person through the host's one addHuman (never a second
      // rig call), then this browser's Viewing as pick, so Needs you shows them. Only while Core lists no one.
      if (p === "/api/studio/people/self" && req.method === "POST") {
        let b; try { b = JSON.parse(await readBody(req) || "{}"); } catch { return json(res, 400, { ok: false, why: SELF_WORDS.badName, reason: "bad_name" }); }
        const name = nameOf(b?.name); if (!name) return json(res, 400, { ok: false, why: SELF_WORDS.badName, reason: "bad_name" });
        const turn = addSelfTurn.then(async () => {
          peopleChanged(); const list = await humans();
          if (!Array.isArray(list)) return { code: 503, body: { ok: false, why: SELF_WORDS.unread, reason: "unread" } };
          if (list.length) return { code: 409, body: { ok: false, why: SELF_WORDS.someone, reason: "someone" } };
          const id = idOfName(name);
          try { await (addHumanOpt ?? addHuman)(id, name); }
          catch (e) {
            // The same person already in Core (another Studio tab, or a run that ended before it answered): that's done, not a failure.
            peopleChanged(); const now = await humans().catch(() => null);
            if (!now?.some((h) => h.id === id)) return { code: 502, body: { ok: false, why: SELF_WORDS.failed(String(/** @type {any} */ (e)?.message ?? "").replace(/[.\s]+$/, "")), reason: "rig" } };
          }
          peopleChanged();
          return { code: 200, id, body: { ok: true, person: id, name } };
        });
        addSelfTurn = turn.catch(() => {});
        const out = await turn;
        if (out.code !== 200) return json(res, out.code, out.body);
        await setPick(res, req, /** @type {string} */ (out.id));
        return res.end(JSON.stringify(out.body));
      }
      // Remove a person this machine holds (remove-person.mjs): anyone here may, anyone this machine holds, the person this browser views as
      // and the one the config names included. It notes when and whom the page was viewing as, never who acted (there's no sign-in).
      // Core's refusal (open work, or work it couldn't check) is said as it is.
      if (p === "/api/studio/people/remove" && req.method === "POST") {
        let b; try { b = JSON.parse(await readBody(req) || "{}"); } catch { return json(res, 400, { ok: false, why: REMOVE_WORDS.failed, reason: "bad_request" }); }
        const id = typeof b?.person === "string" ? b.person : "";
        peopleChanged(); const list = await humans();
        if (!Array.isArray(list)) return json(res, 503, { ok: false, why: REMOVE_WORDS.failed, reason: "unread" });
        const h = list.find((x) => x.id === id);
        if (!h || cfg.hiddenPeople?.includes(id)) return json(res, 404, { ok: false, why: REMOVE_WORDS.unknown, reason: "unknown" });
        // The confirm named someone: an id can be removed and added again, so the person it named must be the one Core lists under it now.
        if (typeof b?.name === "string" && b.name !== (h.name || id)) return json(res, 409, { ok: false, why: REMOVE_WORDS.changed, reason: "changed", code: "changed" });
        // No guards: this Studio has no sign-in, so the person it views as proves nothing about who acted, and Core's own remove (not forced)
        // decides, refusing while they have open work or it can't check. Afterwards a pick of them is ignored (personOf), and the person or
        // customer the config names, if it was them, stands no more (actorOf): nobody is "you" until a person is chosen, and the answer says so.
        const name = h.name || id, who = await personOf(req);
        const viewingAs = who?.id ? (list.find((x) => x.id === who.id)?.name ?? who.id) : null;
        const named = cfg.person === id || cfg.customer === `${id}@external`, last = !list.some((x) => x.id !== id);
        const rec = { id, name, viewingAs, at: new Date(now()).toISOString() };
        let late = false;
        try { await (removeHumanOpt ?? removeHuman)(id); }
        catch (e) {
          const why = /** @type {any} */ (e)?.refusal ?? removeRefusal(String(/** @type {any} */ (e)?.message ?? ""));
          // rig failed without a refusal (a timeout, say): Core may have removed them anyway. Its list says which; never "didn't work" for a
          // removal that happened. (Core's refusals, open work and couldn't check, are made before anything changes.)
          late = why === "archived";
          const happened = late || (why === "failed" && await (async () => { peopleChanged(); const after = await humans(); return Array.isArray(after) && !after.some((x) => x.id === id); })());
          if (why !== "gone" && !happened) return json(res, why === "failed" ? 502 : 409, { ok: false, why: why === "busy" ? REMOVE_WORDS.busy(name) : why === "unread" ? REMOVE_WORDS.unread(name) : REMOVE_WORDS.failed, reason: why });
        }
        peopleChanged(); removedHere.add(id);
        // What this Studio knows: when, and whom the page was viewing as (a view, not who acted). A history that can't be written doesn't undo
        // the removal: it's said.
        const recorded = recordRemoval(cfg.dataDir, rec);
        console.error(`studio-ui: removed ${name} (${id}) from this machine${viewingAs ? ` (the page was viewing as ${viewingAs})` : ""}${recorded ? "" : "; not noted in removed-people.json"}`);
        // The config named them: who acts now, worked out as the writes will (actorOf, then the configured customer, then nobody), never assumed.
        const after = named ? await humans() : null;
        const actorNow = named ? (await actorOf(req).catch(() => null))?.id ?? null : null;
        // Behind a door the configured customer never acts (actorSession), so it's never said to act now.
        const customerNow = named && !theDoor ? configuredCustomer(cfg.customer, after, removedHere) : null;
        const nobodyListed = Array.isArray(after) && after.length === 0;
        const acts = !named ? [] : actorNow ? [REMOVE_WORDS.actsAs(name, after?.find((x) => x.id === actorNow)?.name ?? actorNow)]
          : customerNow ? [REMOVE_WORDS.actsAs(name, customerNow)] : nobodyListed ? [REMOVE_WORDS.wasConfiguredLast] : [REMOVE_WORDS.wasConfigured(name)];
        const said = [recorded ? (last ? REMOVE_WORDS.doneLast(name) : REMOVE_WORDS.done(name)) : REMOVE_WORDS.unrecorded(name), ...acts].join(" ");
        return json(res, 200, { ok: true, person: id, said: late ? `${said} ${REMOVE_WORDS.archivedLate}` : said, ...(recorded ? {} : { recorded: false }), ...(named ? { configNames: true } : {}) });
      }
      if (p === "/api/studio/person" && req.method === "POST") {
        let b; try { b = JSON.parse(await readBody(req) || "{}"); } catch { return json(res, 400, { ok: false, why: "Not a valid choice." }); }
        // null goes back to this browser's default (its Access person, the config person or the only human).
        if (b.person === null) { await setPick(res, req, null); return res.end('{"ok":true,"person":null}'); }
        const list = await humans(); if (!list?.some((h) => h.id === b.person)) return json(res, 404, { ok: false, why: "That person isn't one Core lists." });
        await setPick(res, req, b.person);
        return res.end(JSON.stringify({ ok: true, person: b.person }));
      }
      // The place servers: after the guards (everyone here was admitted); the viewer carries the person the HOST resolved.
      const pm = p.match(/^\/api\/places\/([a-z]{1,32})(\/.*)?$/);
      if (pm) {
        const handle = await placeFor(pm[1]);
        if (!handle) return json(res, 404, { ok: false, why: "That place has no server here." });
        // The view (the pick may set it) and the verified actor, both passed; a place's writes act only as the actor.
        const { entityId, actorEntityId, people, unregistered, actorSession, viewId, actorLocal, admittedEmail } = await actingAs(req);
        const v = { ...viewer, ownerName: cfg.owner?.name ? String(cfg.owner.name) : null, entityId: viewId, viewEntityId: viewId, ...(unregistered && viewId === UNATTRIBUTED_VIEW ? { unattributed: true } : {}), actorEntityId, actorSession, actorLocal, ...(admittedEmail ? { admittedEmail } : {}), name: people?.find((h) => h.id === viewId)?.name ?? null, people: (people ?? []).map(({ id, name }) => ({ id, name })),
          // People the config hides from the people read (routing-only entities): a place that lists people to choose drops them too.
          ...(cfg.hiddenPeople?.length ? { hiddenPeople: [...cfg.hiddenPeople] } : {}) };
        // A network agent's listed name for Work's titles, never its address. With the connection Core's row records (its requester's or
        // its recipient's): that agent's, wherever its address is now, never whoever holds the row's address since.
        const netName = (session, connection) => { try { const n = net?.nameFor?.(session, connection); return typeof n === "string" && n ? listedName(n, session) : null; } catch { return null; } };
        // A network agent's id in the network module, so a page can say which machine a same-named agent runs on: by the row's connection
        // when it records one (idFor; a module without it names none, never the address's holder), else by its address (matchSeats).
        const netId = (session, connection) => { try {
          if (connection) { const id = net?.idFor?.(connection); return typeof id === "string" && id ? id : null; }
          const r = net?.matchSeats?.([session]); return r?.known === true && typeof r.ids?.[0] === "string" ? r.ids[0] : null;
        } catch { return null; } };
        // A network agent's address where it is now, by the row's connection (addressFor), for a page to show beside its name: never the
        // address's later holder, never the flat form.
        const netAddress = (_session, connection) => { try { return connection ? shownAddress(net?.addressFor?.(connection)) || null : null; } catch { return null; } };
        // The network this Studio shows, by id (core.mjs's chosen binding), for the machines place's Hosted names; a slow hub: unknown, never a wait.
        const deskNetwork = async () => {
          if (typeof net?.network !== "function") return null;
          let t; const r = await Promise.race([net.network().catch(() => null), new Promise((res) => { t = setTimeout(res, 1500, null); t.unref?.(); })]).finally(() => clearTimeout(t));
          const id = /** @type {any} */ (r)?.network?.id;
          return typeof id === "string" && /^[a-z0-9][a-z0-9-]{1,62}$/.test(id) ? id : null;
        };
        const done = await handle(req, res, { path: pm[2] ?? "/", viewer: v, netName, netId, netAddress, daemon: pm[1] === "settings" ? settingsCore : pm[1] === "people" ? peopleCore : { get: daemon, post: daemonPost }, protect, ...(pm[1] === "machines" ? { deskNetwork } : {}), ...(pm[1] === "work" ? { stuckRead: () => liveReads.stuck(), networkChats: () => (typeof net?.chats === "function" ? net.chats() : null) } : {}), ...(pm[1] === "needs" ? { recovery: (/** @type {any} */ _c, /** @type {{ keptOnly?: boolean }} */ o = {}) => recoveryFor(viewer, o), recoveryCheck,
          dismissRecovery: (/** @type {string} */ id, /** @type {string | null} */ by) => { const r = conditionHistory.dismiss(id, by); if (r.ok) recoveryKept = null; return r; } } : {}), ...(pm[1] === "home" ? { pressDue: () => duties.firstDue(), pressMissed: () => duties.missed(), pressOff: () => duties.off(), canTurnOn: cfg.writes === true } : {}), json: (code, obj) => {
          if (pm[1] === "needs" && pm[2] === "/items" && Array.isArray(obj?.items)) {
            const addresses = obj.items.filter((x) => x.layer === "current").flatMap((x) => [x.from, x.asker]).filter((x) => x?.kind === "agent" && typeof x.address === "string").map((x) => x.address);
            obj = { ...obj, ...networkRelationships(addresses) };
          }
          // The person THIS request resolved to, in /api/studio/info's own person.id space (null for nobody chosen) - never
          // the view-only UNATTRIBUTED_VIEW sentinel. A browser's own cookie is shared by every tab of that browser, but each
          // tab's in-memory copy of who it's viewing updates only on its own click; naming the resolved person on every items
          // read lets a tab key and save under who the read was actually for, not its own possibly-stale copy.
          if (pm[1] === "needs" && pm[2] === "/items" && obj && typeof obj === "object" && !("resolvedPersonId" in obj)) obj = { ...obj, resolvedPersonId: entityId ?? null };
          return json(res, code, obj);
        }, readBody: () => readBody(req), cfg: { dataDir: cfg.dataDir, studioDir: cfg.studioDir ?? null, configFile: configFile ? path.resolve(configFile) : null, daemonId: cfg.daemonId, home: cfg.home, lead: cfg.lead, workspace: cfg.workspace, writes: cfg.writes === true, openrigHome, owner: { timeZone: cfg.owner?.timeZone ?? null }, roots: { ...cfg.roots }, ...(cfg.needsMirror === true ? { needsMirror: true } : {}), ...(pm[1] === "trust" && cfg.shipped === true ? { shipped: true } : {}) } });
        if (!done && !res.headersSent) return json(res, 404, { ok: false, why: "Not a route of that place." });
        return;
      }
      // The Work view 'Sent to network agents': read-only. One net.sent() read (one roster + one list, bounded detail reads for the 12
      // newest); ids are the module's own. The network's requests and the send are everyone's here: the
      // send goes as the team's lead, and this host's log keeps who typed it.
      // Which network agents run on which machine: the page sends each machine's hub seats; only this host can turn a seat into the
      // module's opaque agent id (matchSeats). The answer holds only ids the page already has, each with the machine id the page sent.
      // Read-only, for anyone admitted. { machineOf: { <agent id>: <machine id> } } or { machineOf: {}, why }.
      if (p === "/api/studio/network/machines" && req.method === "POST") {
        if (!net || typeof net.matchSeats !== "function") return json(res, 404, { ok: false, notSetUp: true, why: "Network agents aren't available in Studio yet." });
        let b; try { b = JSON.parse(await readBody(req) || "{}"); } catch { return json(res, 400, { ok: false, why: "Not a valid list." }); }
        const machines = (Array.isArray(b?.machines) ? b.machines : []).filter((m) => typeof m?.id === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(m.id) && Array.isArray(m.seats)).slice(0, 50);
        try {
          await refreshOwnSeats(viewer);
          /** @type {Record<string, string>} */ const machineOf = {};
          let asOf = "";   // matched against the last good read (the hub couldn't be read since): said, so the page greys them with it
          for (const m of machines) {
            const r = net.matchSeats(m.seats.filter((x) => typeof x === "string").slice(0, 64));
            if (r?.none === true) return json(res, 200, { machineOf: {} });   // no network read yet: as with no list
            if (r?.known !== true) return json(res, 200, { machineOf: {}, why: String(r?.why || "Network agent relationships couldn't be read right now.") });
            if (r.stale === true && typeof r.asOf === "string") asOf = r.asOf;
            for (const id of r.ids ?? []) if (typeof id === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(id) && !(id in machineOf)) machineOf[id] = m.id;
          }
          return json(res, 200, { machineOf, ...(asOf ? { stale: true, asOf } : {}) });
        } catch { return json(res, 503, { ok: false, machineOf: {}, why: "Network agent relationships couldn't be read right now." }); }
      }
      // A network agent's direct messages with other agents, for its Conversation beside its requests (places/lib/network-messages.mjs):
      // read-only, for anyone admitted, names and text only. Never an error: anything but a good read is { available: false, messages: [], why },
      // and the Conversation shows its requests as before, with a line saying its messages with other agents couldn't be shown.
      const dmm = p.match(/^\/api\/studio\/network\/([A-Za-z0-9_-]{1,80})\/messages$/);
      if (dmm && req.method === "GET") {
        if (!net) return json(res, 200, { available: false, messages: [], why: "unavailable" });
        try { await refreshOwnSeats(viewer); return json(res, 200, await readNetworkMessages({ net, get: (q) => daemon(q) }, dmm[1])); }
        catch { return json(res, 200, { available: false, messages: [], why: "unavailable" }); }
      }
      // Its requests with other agents and people, beside its messages (places/lib/network-requests.mjs): the same guard, read-only, names and
      // text only, never an error. The page matches one this machine already holds as a row by its ref against the row's hubKey.
      const wkm = p.match(/^\/api\/studio\/network\/([A-Za-z0-9_-]{1,80})\/work$/);
      if (wkm && req.method === "GET") {
        if (!net) return json(res, 200, { available: false, requests: [], why: "unavailable" });
        try { await refreshOwnSeats(viewer); return json(res, 200, await readNetworkRequests({ net, get: (q) => daemon(q) }, wkm[1])); }
        catch { return json(res, 200, { available: false, requests: [], why: "unavailable" }); }
      }
      if (p === "/api/studio/network/sent" && req.method === "GET") {
        if (!net || typeof net.sent !== "function") return json(res, 404, { ok: false, why: "Network agents aren't available in Studio yet." });
        try {
          await refreshOwnSeats(viewer);
          const r = await net.sent();
          // Core's binding module on a Core with no network binding: exactly as with no module.
          if (r?.notSetUp === true) return json(res, 404, { ok: false, why: "Network agents aren't available in Studio yet." });
          return json(res, 200, { sent: (r?.sent ?? []).map((x) => ({ id: String(x.id), agentId: typeof x.agentId === "string" && x.agentId ? x.agentId : null,
            // The agent's address where it is now (a listed one), for the name's tooltip.
            ...(x.agentId && shownAddress(x.agentAddress) ? { agentAddress: x.agentAddress } : {}),
            agentName: listedName(x.agentName, x.agentAddress), agentApp: typeof x.agentApp === "string" && x.agentApp ? x.agentApp : null,
            summary: typeof x.summary === "string" && x.summary ? x.summary : null, state: String(x.state ?? ""), at: String(x.at ?? ""), claimedAt: iso(x.claimedAt), answeredAt: iso(x.answeredAt), closureReason: typeof x.closureReason === "string" && /^[a-z_]{1,40}$/.test(x.closureReason) ? x.closureReason : null,
            ...(x.summaryTruncated === true ? { summaryTruncated: true } : {}),   // the summary was really cut
            // Named by its address alone (a row from before rows carried the agent's connection): its agentName says so too.
            ...(x.addressOnly === true ? { addressOnly: true } : {}),
            ...(x.textUnavailable === true ? { textUnavailable: true } : {}), ...(x.textNotLoaded === true && x.textUnavailable !== true ? { textNotLoaded: true } : {}),
            // Answered whenever sent() recorded an answer; its text may be '' once the shared answer
            // budget is spent, but answerLength is always set. Still a flag only: no answer text leaves the host.
            ...((typeof x.answer === "string" && x.answer) || (Number.isSafeInteger(x.answerLength) && x.answerLength > 0) ? { answered: true } : {}) })), bounded: r?.bounded === true, ...networkReadIssue(r, "sent") });
        } catch { return json(res, 503, { ok: false, why: "Network agents aren't available right now." }); }
      }
      // The network module, for anyone admitted; ids are the module's own opaque ones.
      const nm = p.match(/^\/api\/studio\/network(?:\/([A-Za-z0-9_-]{1,80})\/requests)?$/);
      if (nm) {
        // No network module (a hosted Studio's network comes from Core's enrollment): said as "not set up here", not as a failure.
        if (!net) return json(res, !nm[1] && req.method === "GET" ? 200 : 404, { ok: false, notSetUp: true, why: "Network agents aren't available in Studio yet." });
        try {
          await refreshOwnSeats(viewer);
          if (!nm[1] && req.method === "GET") {
            const r = await net.agents();
            if (r?.notSetUp === true) return json(res, 200, { ok: false, notSetUp: true, why: "Network agents aren't available in Studio yet." });
            // Through Core's binding (core.mjs): the network's id (the page compares it with the network menu's, never sending on a guessed
            // network), the agent a send comes from (sentAs: the team's agent whose binding it is), an ended binding's state and the last good
            // read's time (asOf).
            const id = typeof r?.network?.id === "string" && /^[a-z0-9][a-z0-9-]{1,62}$/.test(r.network.id) ? r.network.id : null;
            const sentAs = typeof r?.sentAs === "string" && r.sentAs && !/@|\bcus-/.test(r.sentAs) ? splitRosterName(r.sentAs).name || r.sentAs : null;
            // The binding's own seat address on the network (pod-seat@rig@location): the page reads it apart from a network agent with the same short name.
            const sentAsAddress = sentAs && typeof r?.sentAsAddress === "string" && /^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+(?:@[A-Za-z0-9._-]+)?$/.test(r.sentAsAddress) ? r.sentAsAddress : null;
            return json(res, 200, { network: { name: String(r?.network?.name ?? ""), ...(id ? { id } : {}) }, ...(sentAs ? { sentAs } : {}), ...(sentAsAddress ? { sentAsAddress } : {}), bounded: r?.bounded === true, ...(r?.membersIncomplete === true ? { membersIncomplete: true } : {}),
              ...(r?.ended && typeof r.ended === "object" ? { ended: { state: String(r.ended.state ?? "").slice(0, 20), at: iso(r.ended.at) } } : {}), ...(iso(r?.asOf) ? { asOf: iso(r.asOf) } : {}),
              // The hub couldn't be read: these are the last good read's agents, as of asOf (core.mjs lastGood), so the page greys them.
              ...networkReadIssue(r, "agents"), ...(r?.stale === true && r?.why && iso(r?.asOf) ? { stale: true } : {}), agents: projectNetworkAgents(r?.agents) });
          }
          if (nm[1] && coreNet) { const t = await net.network(); if (t?.notSetUp === true) return json(res, 404, { ok: false, notSetUp: true, why: "Network agents aren't available in Studio yet." }); }
          if (nm[1] && req.method === "GET") { const r = await net.requests(nm[1]); return json(res, 200, { requests: (r?.requests ?? []).map((x) => ({ id: String(x.id), summary: String(x.summary ?? ""), ...(x.summaryTruncated === true ? { summaryTruncated: true } : {}), state: String(x.state ?? ""), direction: x.direction === "received" ? "received" : "sent", at: String(x.at ?? ""), ...(typeof x.hubKey === "string" && /^[0-9a-f]{16}$/.test(x.hubKey) ? { hubKey: x.hubKey } : {}), claimedAt: iso(x.claimedAt), answeredAt: iso(x.answeredAt), closureReason: typeof x.closureReason === "string" && /^[a-z_]{1,40}$/.test(x.closureReason) ? x.closureReason : null, ...(x.addressOnly === true ? { addressOnly: true } : {}), ...(typeof x.text === "string" ? { text: x.text, textLength: Number.isSafeInteger(x.textLength) && x.textLength >= x.text.length ? x.textLength : x.text.length, textTruncated: x.textTruncated === true } : {}), ...(x.textUnavailable === true ? { textUnavailable: true } : {}), ...(x.textNotLoaded === true && x.textUnavailable !== true ? { textNotLoaded: true } : {}), ...(typeof x.answer === "string" ? { answer: x.answer, ...(Number.isSafeInteger(x.answerLength) && x.answerLength >= x.answer.length ? { answerLength: x.answerLength, answerTruncated: x.answerTruncated === true } : {}) } : {}) })), bounded: r?.bounded === true, ...networkReadIssue(r, "requests") }); }
          if (nm[1] && req.method === "POST") {
            // Past the bound, said before reading (the body reader drops the connection past its cap, so the person would get no words).
            if (Number(req.headers["content-length"] ?? 0) > NET_BODY_MAX) return json(res, 413, { ok: false, why: "Only one picture up to 2 MB can go with a network message." });
            let b; try { b = JSON.parse(await readBody(req, NET_BODY_MAX) || "{}"); } catch { return json(res, 413, { ok: false, why: "Only one picture up to 2 MB can go with a network message." }); }
            const text = String(b.text ?? "").trim(); if (!text || text.length > 4000) return json(res, 400, { ok: false, why: "Write the message first (up to 4,000 characters)." });
            // One picture with the message (the composer fits it to the hub's 2 MiB): only a picture kind, as base64.
            const pic = b.picture && typeof b.picture === "object" && typeof b.picture.data === "string" && /^image\/(png|jpeg|gif|webp)$/.test(String(b.picture.mimeType ?? "")) && b.picture.data.length <= NET_PICTURE_B64_MAX
              ? { name: String(b.picture.name ?? "picture").replace(/[^\w.-]/g, "_").slice(0, 80), mimeType: String(b.picture.mimeType), data: b.picture.data } : null;
            if (b.picture && !pic) return json(res, 400, { ok: false, why: "Only one picture up to 2 MB can go with a network message." });
            const r = await net.send(nm[1], { text, ...(pic ? { picture: pic } : {}) });
            // Core records the request as the team's lead's (no person field reaches the network); this host's log keeps who typed it.
            if (r?.ok === true && coreNet) console.error(`studio-ui network: request ${String(r.id).slice(0, 60)} sent as the team's lead, typed by this computer`);
            // What became of a picture goes on to the page as the network module said it: not sent (and whose refusal: the network's), or
            // not known; nothing extra when it went.
            if (r?.ok === true && typeof r.id === "string" && r.id) return json(res, 200, { ok: true, id: r.id,
              ...(r.pictureNotSent === true ? { pictureNotSent: true, ...(r.pictureWhy === "network" ? { pictureWhy: "network" } : {}) } : r.pictureUnknown === true ? { pictureUnknown: true } : {}) });
            // The network couldn't be reached (core.mjs): said as such, so the composer words it.
            if (r?.ok === false && !r.unknown) return json(res, 409, { ok: false, why: String(r.why ?? "Not sent."), ...(r.unreachable === true ? { unreachable: true } : {}) });
            if (r?.unknown === true && r.saved === true && typeof r.id === "string" && r.id) return json(res, 200, { unknown: true, saved: true, id: r.id });
            return json(res, 200, { unknown: true, why: String(r?.why ?? "Delivery isn't confirmed. Check this conversation before sending again.") });
          }
        } catch { return req.method === "POST" ? json(res, 200, { unknown: true, why: "Delivery isn't confirmed. Check this conversation before sending again." }) : json(res, 503, { ok: false, why: "Network agents aren't available right now." }); }
      }
      // The apps this Studio's release ships, each on or off (Core's list); and Turn on for one that's off. No Turn off: the SDK has no
      // step that takes an app out of studio.json yet.
      if (p === "/api/studio/apps/shipped" && req.method === "GET") {
        const r = await daemon("/api/studio/apps/shipped");
        // 'herdr' is never offered: the multi-pane view @openrig/studio-apps 0.3.0-pre.4 bundles under that id isn't Herdr (herdr.dev's app,
        // which people install themselves); a later Apps release folds it into Terminal. One already turned on stays in the Apps list.
        if (r.status === 200 && Array.isArray(r.body?.apps)) return json(res, 200, { apps: r.body.apps.filter((a) => typeof a?.id === "string" && APP_ID.test(a.id) && a.id !== "herdr")
          // Each app's own one line (its manifest's summary, as Core reads it), for Apps' "Ready to turn on" rows: text, at most 200 characters.
          .map((a) => ({ id: a.id, name: typeof a.name === "string" && a.name ? a.name : a.id, on: a.on === true,
            ...(typeof a.summary === "string" && a.summary.trim() ? { summary: a.summary.trim().slice(0, 200) } : {}) })) });
        return json(res, 200, { apps: [], why: typeof r.body?.message === "string" && r.body.message ? r.body.message : "The apps this Studio ships couldn't be read just now." });
      }
      if (p === "/api/studio/apps/turn-on" && req.method === "POST") {
        // A Studio set not to make changes refuses it, as settings and file saves do: it changes this machine's Studio and restarts it.
        if (cfg.writes !== true) return json(res, 403, { ok: false, why: "This Studio doesn't make changes." });
        let b; try { b = JSON.parse(await readBody(req) || "{}"); } catch { b = null; }
        if (!(b && typeof b === "object" && JSON.stringify(Object.keys(b)) === JSON.stringify(["id"]) && typeof b.id === "string" && APP_ID.test(b.id)))
          return json(res, 400, { ok: false, why: "Give one app's id, as this Studio lists it." });
        const r = await daemonPost("/api/studio/apps/enable", { id: b.id, wait: false }, 15000);
        if ((r.status === 200 || r.status === 202) && r.body && typeof r.body.state === "string") return json(res, 200, r.body);
        // No answer from Core: it may have taken the ask before its answer was lost, so the outcome is unknown and the page checks Apps.
        if (r.status === 503 && !r.body) return json(res, 200, { id: b.id, state: "unknown" });
        return json(res, r.status >= 400 ? r.status : 502, { ok: false, why: typeof r.body?.message === "string" && r.body.message ? r.body.message : "The app couldn't be turned on just now." });
      }
      const am = p.match(/^\/api\/studio\/apps\/([a-z0-9][a-z0-9-]{0,63})\/(archive|restore)$/);
      if (am && req.method === "POST") {
        const known = (registeredApps(cfg) ?? cfg.apps).some((x) => x.id === am[1]);
        if (!known) return json(res, 404, { ok: false, why: "That app isn't registered on this machine." });
        const r = await archive.set(am[1], am[2] === "archive");
        // Archived, the app has no agent (no agent, no skill): Core takes its skill away. Restored, a person picks again.
        // The archive stands either way. A clear not confirmed (refused, or no answer, when Core may still have done it) is said as
        // agentCleared: false, and the page says only that it wasn't confirmed. A Studio that makes no changes archives here and never asks
        // Core to clear the agent (agentUnchanged: true): Archive is this Studio's own, and its agent is Core's.
        if (r.ok && am[2] === "archive" && cfg.writes !== true) return json(res, 200, { ok: true, archived: r.archived, agentUnchanged: true });
        const cleared = r.ok && am[2] === "archive" ? await daemonPost(`/api/studio/app-agents/${am[1]}`, { seat: null, by: (await personId(req)) ?? "" }).catch(() => null) : null;
        const clearFailed = !!(r.ok && am[2] === "archive") && !(cleared?.status === 200 && cleared.body?.ok === true);
        return r.ok ? json(res, 200, { ok: true, archived: r.archived, ...(clearFailed ? { agentCleared: false } : {}) }) : json(res, 409, { ok: false, why: r.why });
      }
      // About this app: its README's text (appReadme), for the Apps place's About drawer.
      const rm = p.match(/^\/api\/studio\/apps\/([a-z0-9][a-z0-9-]{0,63})\/readme$/);
      if (rm && req.method === "GET") {
        const r = appReadme(cfg, rm[1]);
        return r.ok ? json(res, 200, r) : json(res, r.code === "none" ? 404 : r.code === "too_large" ? 413 : 503, { ok: false, code: r.code,
          why: r.code === "none" ? "This app has no About page here." : r.code === "too_large" ? "This app's About page is too large to show here." : "Its About page couldn't be read just now." });
      }
      // The team's previews (preview-service.mjs): past the door like every route here, so only an admitted person lists them or gets a
      // ticket into one (the slot listeners themselves are guarded by that ticket; see handler.previewGuard).
      if (p.startsWith("/api/studio/previews")) { const r = await previews.route(req, url); if (r) { if (r.html !== undefined) { res.writeHead(r.status, r.headers); return res.end(r.html); } return json(res, r.status, r.body); } }
      // An app's agent (the app skills contract): { seat: <agent's session> | null }. Any admitted person may pick or change it; Core records
      // who did (attribution only) and moves the app's skill from the old agent to the new one. The answer says what moved, for the line.
      const agm = p.match(/^\/api\/studio\/apps\/([a-z0-9][a-z0-9._-]{0,63})\/agent$/i);
      if (agm && req.method === "POST") {
        if (cfg.writes !== true) return json(res, 403, { ok: false, why: "This Studio doesn't make changes." });
        let b; try { b = JSON.parse(await readBody(req) || "{}"); } catch { b = null; }
        if (!(b && typeof b === "object" && JSON.stringify(Object.keys(b)) === JSON.stringify(["seat"]) && (b.seat === null || (typeof b.seat === "string" && /^[^\s@]{1,120}@[^\s@]{1,120}$/.test(b.seat)))))
          return json(res, 400, { ok: false, why: "Give one agent, or none." });
        if (!(registeredApps(cfg) ?? cfg.apps).some((x) => x.id === agm[1])) return json(res, 404, { ok: false, why: "That app isn't registered on this machine." });
        const r = await daemonPost(`/api/studio/app-agents/${agm[1]}`, { seat: b.seat, by: String((await personId(req)) ?? "").slice(0, 200) }, 30000);
        if (r.status === 200 && r.body?.ok) return json(res, 200, { ok: true, seat: b.seat, removedFrom: r.body.removedFrom?.seat ?? null, givenTo: r.body.givenTo?.seat ?? null,
          givenRuntime: r.body.givenTo?.runtime ?? null, givenLive: r.body.givenTo?.live === true,
          // Whether each seat's skills folder was changed: the record can move while a folder couldn't be, and the line says only what happened.
          removedDisk: r.body.removedFrom ? r.body.removedFrom.disk?.ok !== false : null, givenDisk: r.body.givenTo ? r.body.givenTo.disk?.ok !== false : null, skills: Array.isArray(r.body.skills) ? r.body.skills : [],
          // Skills the agent didn't get that the person should hear about, for the pick's line: one it already has a skill named like
          // (clash). Other refusals (a path that isn't a skill folder) are the app's to fix.
          notGiven: Array.isArray(r.body.refused) ? r.body.refused.filter((x) => typeof x?.path === "string" && typeof x?.why === "string")
            .map((x) => ({ skill: x.path.split("/").pop().slice(0, 64), kind: /already this agent's/.test(x.why) ? "clash" : "" }))
            .filter((x) => x.kind).slice(0, 32) : [] });
        return json(res, r.status >= 400 ? r.status : 502, { ok: false, why: typeof r.body?.message === "string" && r.body.message ? r.body.message : "The app's agent couldn't be changed just now." });
      }
      if (p === "/api/studio/apps" && req.method === "GET") {
        // Registered apps keep same-origin frames. Only the project preview may frame its exact own https URL.
        const reg = registeredApps(cfg);
        const arch = archive.read();
        // Each app's agent is Core's record (the app skills contract); an unread record leaves by as the registry has it.
        const agentsRead = await daemon("/api/studio/app-agents", 3000).catch(() => null);
        const agentOf = new Map(agentsRead?.status === 200 && Array.isArray(agentsRead.body?.agents)
          ? agentsRead.body.agents.filter((g) => typeof g?.app === "string" && typeof g?.seat === "string").map((g) => [g.app, g.seat]) : []);
        const agentsUnread = !(agentsRead?.status === 200 && Array.isArray(agentsRead.body?.agents));
        const appsList = (reg ?? cfg.apps).map((x) => ({ ...x, ...(agentOf.has(x.id) ? { by: agentOf.get(x.id) } : {}), archived: arch.ok ? arch.archived.has(x.id) : null }));
        return json(res, 200, { apps: appsList.map((x) => {
          const own = x.id === "local-preview" && x.own === true && typeof x.url === "string" && x.frame === x.url && HTTPS_ORIGIN.test(originOf(x.url));
          const localFrame = typeof x.frame === "string" && x.frame.startsWith("/") && !x.frame.startsWith("//");
          return { id: x.id, name: x.name, sub: x.sub ?? "", by: x.by ?? null, ...(agentsUnread ? { agentUnread: true } : {}), folder: x.folder ?? "", archived: x.archived,
            url: webUrl(x.url), frame: own || localFrame ? x.frame : null, ...(own ? { own: true } : {}), ...appMark({ icon: x.icon, surface: { glyph: x.glyph } }),
            // The project app's id for the SDK project-app server's sign-in round trip: its --app, the local surface.
            ...(own && typeof x.surface === "string" && /^[a-z0-9][a-z0-9-]{0,39}$/.test(x.surface) ? { surface: x.surface } : {}),
            // The preview's one-line note (registeredApps already kept it to plain short text; this list used to drop it).
            ...(x.id === "local-preview" && typeof x.note === "string" && x.note ? { note: x.note } : {}),
            // The team made it (registeredApps): Home's Today lists only these.
            ...(x.made === true ? { made: true } : {}),
            // It ships an About page (its README): the card's About link and the open app's About button.
            ...(x.readme === true ? { readme: true } : {}),
            // It ships an agent skill: the pick step says so.
            ...(x.skills === true ? { skills: true } : {}),
            // Its frame rules (frameRules): the Apps place drops its frame when another app is shown, or opens it in a new tab.
            ...(x.unmountOnBlur === true ? { unmountOnBlur: true } : {}), ...(x.popout === true ? { popout: true } : {}) };
        }),
          archive: arch.ok ? { state: "available" } : { state: "unknown", why: arch.why },
          ...(appsList.length ? {} : { why: "No apps are registered on this machine yet." }) });
      }
      if (p === "/api/studio/agents" && req.method === "GET") {
        // Serve the last good roster at once and refresh it behind (as Needs does), so a first visit never waits on a slow roster read;
        // only a host with no good roster yet waits.
        const t0 = performance.now(), { body, servedAt } = await servedAgents(viewer);
        if (servedAt) res.setHeader("x-studio-served", servedAt);
        res.setHeader("server-timing", `agents;dur=${(performance.now() - t0).toFixed(1)};desc="${servedAt ? "served" : "read"}"`);
        // noLead: this Studio has no lead configured, so the roster's why is that (the chat provider's own words for it), not a failed
        // read. Said outright, so a machine with no lead (its agents on paired machines) can leave that note out.
        // ownRigs: whether this machine's own Core runs rigs the roster can't list (no conversations set up here), so a machine with
        // seats of its own says so instead of looking empty. Read only then, and kept a minute.
        // A lead whose roster lists no agent (it couldn't be read): its runtime from Core, so the sign-in asked for is the lead's own.
        const listed = Array.isArray(body?.agents) && body.agents.length > 0;
        const leadApp = cfg.lead && !listed ? await leadRuntime().catch(() => null) : null;
        // leadNotUp: Core read fine and lists no node for the lead: its team hasn't started (before the first sign-in, where
        // Core starts the kernel only then). Said as that, with Sign-ins, never as a roster that couldn't be read. A node that exists
        // but is still starting isn't that: its team has started, so the roster's own reason stands (leadUp says it isn't ready yet).
        const leadNotUp = !!cfg.lead && !listed && leadRt.lead === String(cfg.lead) && leadRt.exists === false;
        // leadUp, for Home: whether the lead is ready, from Core's own readiness facts, never from a node or a roster entry merely existing
        // (Core creates a node before it launches it). The kernel (a lead @kernel, the Advisor and Operator): Core's kernel_state, true
        // only on "ready", false while it's still starting (kernelStarting). Any other lead: its node's startupStatus (leadRuntime's up). Left out
        // when neither can say (a failed read, or a state that's neither), so Home claims nothing is ready.
        // A listed lead's own startup state rides on its roster entry (about.startupStatus, from the same node read), so no read is added.
        // The kernel's status is read at most once per 10 s, shared with kernelBlocked, and never holds this answer past 1.5 s.
        const kernelLead = /@kernel$/.test(String(cfg.lead ?? ""));
        const leadEntry = !!cfg.lead && listed ? body.agents.find((/** @type {any} */ a) => a?.id === cfg.lead) : undefined;
        // A lead missing from a roster that lists others: its node's readiness, read with the kernel's cap, so a slow Core never holds the
        // served roster. A read still on its way leaves readiness unsaid (its answer is kept for the next request when it lands).
        const leadRead = cfg.lead && listed && !leadEntry && !kernelLead ? await within(leadRuntime(), 1500).then(() => true, () => false) : true;
        const kr = kernelLead ? await kernelReadiness() : null, ks = kr?.state ?? null;
        const leadUp = !cfg.lead ? null : kernelLead ? (ks === "ready" ? (kernelKept?.signInUnconfirmed ? null : true) : kernelStarting(ks) === true ? false : null)
          : leadEntry ? startupUp(leadEntry.about ?? {})
          : leadRead && leadRt.lead === String(cfg.lead) && typeof leadRt.up === "boolean" ? leadRt.up : null;
        // Core's own reason when its team couldn't start: no coding agent signed in (kernelBlocked above). Only with no agent listed.
        const blocked = !listed ? await kernelBlocked().catch(() => null) : null;
        // No lead configured yet (the kernel boots before this Studio's config names its lead): whether Core's kernel is starting, from its
        // own status (kernelStarting), so Home says it's starting rather than that there's no lead. Never inferred from an empty lead.
        const krNoLead = !cfg.lead ? await kernelReadiness() : null, ksNoLead = krNoLead?.state ?? null;
        const startingNoLead = kernelStarting(ksNoLead) === true;
        // The kernel's readiness couldn't be read this time (kernelUnknown): said outright, so Home keeps what it last knew and looks again,
        // never turning a slow read during the team's start into "no team lead" or a lead with no "starting" line.
        const kernelUnknown = !!(kr?.unread || krNoLead?.unread);
        // A kernel whose boot failed (Core's bootstrap_failed, spec_missing, or degraded: booting too long) is neither starting nor a machine
        // with no lead: said as that (kernelFailed), with no lead configured yet or the kernel's own lead.
        const failedKernel = KERNEL_FAILED.has(String((!cfg.lead ? ksNoLead : kernelLead ? ks : null) ?? ""));
        // The lead this answer is for, so an open page that drew before the lead was configured can aim its Ask (its address, as info says it).
        const leadOf = cfg.lead ? { lead: String(cfg.lead) } : {};
        return json(res, 200, !cfg.lead && body?.why && !body.readFailed ? { ...body, noLead: true, ...(startingNoLead ? { kernelStarting: true } : {}), ...(kernelUnknown ? { kernelUnknown: true } : {}), ...(failedKernel ? { kernelFailed: true } : {}), ...((await ownRigsCount()) > 0 ? { ownRigs: true } : {}), ...(blocked ? { kernelBlocked: blocked.why, ...(blocked.providers === null ? { kernelProvidersUnread: true } : blocked.providers.length ? { kernelProviders: blocked.providers } : {}) } : {}) }
          : { ...body, ...leadOf, ...(startingNoLead ? { kernelStarting: true } : {}), ...(kernelUnknown ? { kernelUnknown: true } : {}), ...(failedKernel ? { kernelFailed: true } : {}), ...(leadApp ? { leadApp } : {}), ...(leadNotUp ? { leadNotUp: true } : {}), ...(leadUp !== null ? { leadUp } : {}), ...(blocked ? { kernelBlocked: blocked.why, ...(blocked.providers === null ? { kernelProvidersUnread: true } : blocked.providers.length ? { kernelProviders: blocked.providers } : {}) } : {}) });
      }
      // Follow the work: the agents on a mission, slice or task, from Core's own terminal view resolution
      // (GET /api/terminal/preview?view=<kind>:<id>, read-only; members = current obligation owners). Recorded membership only; an
      // unreadable or incomplete one says so, never guessed.
      if (p === "/api/studio/agents/follow" && req.method === "GET") {
        const view = String(url.searchParams.get("view") ?? "");
        if (!/^(slice|mission|qitem):[A-Za-z0-9._:/-]{1,200}$/.test(view)) return json(res, 400, { ok: false, why: "Not a mission, slice or task to follow." });
        let r;
        try {
          const x = await fetchImpl(`${cfg.daemon}/api/terminal/preview?${new URLSearchParams({ view })}`, { headers: { accept: "application/json", ...((cfg.terminalBearer || cfg.bearer) ? { authorization: `Bearer ${cfg.terminalBearer || cfg.bearer}` } : {}) }, signal: AbortSignal.timeout(8000) });
          r = { status: x.status, body: await x.json().catch(() => null) };
        } catch { r = { status: 0, body: null }; }
        const task = r.body?.task;
        if (r.status !== 200 || !task || !Array.isArray(task.members)) return json(res, 200, { ok: false, why: String(r.body?.error ?? "This work's team couldn't be read right now.").slice(0, 300) });
        return json(res, 200, { name: String(task.name ?? view).slice(0, 200), ...networkRelationships(task.members.slice(0, 100).map((m) => m?.seat)), complete: task.complete === true, issues: (Array.isArray(task.issues) ? task.issues : []).map((x) => String(x).slice(0, 200)).slice(0, 10),
          members: task.members.filter((m) => typeof m?.seat === "string" && m.seat).slice(0, 100).map((m) => ({ seat: m.seat, availability: ["available", "missing", "stopped", "hosted", "unresolved"].includes(m.availability) ? m.availability : "unresolved", obligations: (Array.isArray(m.obligations) ? m.obligations : []).slice(0, 20).map((o) => ({ id: String(o.qitemId ?? ""), state: String(o.state ?? "") })) })) });
      }
      // The Agents wall: every visible tile's newest Chat in one read (see latestRead). Reads only; any admitted viewer.
      if (p === "/api/studio/agents/latest" && req.method === "GET") {
        const t0 = performance.now(), list = (s) => String(url.searchParams.get(s) ?? "").split(",").slice(0, LATEST_MAX);
        const ids = list("ids").map((x) => { try { return decodeURIComponent(x).trim(); } catch { return ""; } }).filter((x) => /^[^\s@]{1,120}@[^\s@]{1,120}$/.test(x));
        if (!ids.length) return json(res, 400, { ok: false, why: "No agents were asked for." });
        // The wall's reads are shared by every view; "You" and names are this viewer's labels, applied per request.
        const body = await latestRead(viewer, ids, list("c").map((x) => { try { return decodeURIComponent(x); } catch { return ""; } }), await labelsFor(await viewerKey(req), req));
        res.setHeader("server-timing", `latest;dur=${(performance.now() - t0).toFixed(1)};desc="${ids.length} agents"`);
        return json(res, 200, body);
      }
      // Where side-by-side terminals open for this viewer, for Everything's group actions (the Terminal tab learns it from its own
      // read): 'desktop' (Herdr on this computer, the viewer on the owner's own computer), 'forwarded' (Herdr's /team/ through this host),
      // or null. One status read for every viewer: whether Herdr runs decides every button.
      if (p === "/api/studio/terminal/herdr" && req.method === "GET") {
        // The one answer every "Open in Herdr" reads (shown when Herdr is installed on this machine; Studio's Herdr app isn't needed).
        // installed: Core says Herdr is on this machine, running or not, wherever the browser is; app: this Studio lists the Herdr app (a
        // fact only, no button waits on it); herdr: where the real Herdr opens for this viewer ('desktop' on the owner's own computer while
        // it runs, 'forwarded' through /team/, else null).
        const st = await herdrStatus();
        const desktop = ownComputer(req) && st?.running === true;
        return json(res, 200, { herdr: desktop ? "desktop" : herdrForwarded(cfg) ? "forwarded" : null, installed: st ? st.installed : null, running: st?.running === true,
          ...(appListed(cfg, "herdr") === true ? { app: true } : {}) });
      }
      // This machine's agent terminals: Talk (the default: a person talks to the agent) or Full terminal (Core's talk-gate.ts). One setting
      // for everyone admitted, inside the room; anyone admitted may change it where this Studio makes changes, and Core records who.
      if (p === "/api/studio/terminal/mode" && req.method === "GET") {
        const r = await daemon("/api/terminal/mode");
        const ok = r.status === 200 && r.body?.ok === true && (r.body.mode === "talk" || r.body.mode === "full");
        const by = typeof r.body?.by === "string" ? r.body.by : null;
        // talk: false where this Core has no Talk to turn on (its terminals are all Full terminal): the page shows no switch.
        return json(res, ok ? 200 : 503, ok ? { ok: true, mode: r.body.mode, by, byName: await personName(by), at: typeof r.body.at === "string" ? r.body.at : null, canChange: cfg.writes === true, talk: r.body.talk !== false }
          : { ok: false, why: "This machine's terminal mode couldn't be read just now." });
      }
      if (p === "/api/studio/terminal/mode" && req.method === "POST") {
        if (cfg.writes !== true) return json(res, 403, { ok: false, why: "This Studio doesn't make changes, so the terminal mode can't be changed here." });
        let b; try { b = JSON.parse(await readBody(req, 256) || "{}"); } catch { b = null; }
        if (b?.mode !== "talk" && b?.mode !== "full") return json(res, 400, { ok: false, why: "That isn't Talk or Full terminal." });
        // Who changed it: who this request acts as here, never a name the page sends.
        const by = (await actorOf(req)).id;
        const r = await daemonPost("/api/terminal/mode", { mode: b.mode, by: by ?? null });
        const ok = r.status === 200 && r.body?.ok === true;
        if (r.status === 409 && r.body?.code === "talk_unavailable") return json(res, 409, { ok: false, why: "Talk isn't available in this release. Terminals stay Full terminal." });
        return json(res, ok ? 200 : 503, ok ? { ok: true, mode: r.body.mode, by: r.body.by ?? null, byName: await personName(r.body.by ?? null), at: r.body.at ?? null, canChange: true, talk: r.body.talk !== false }
          : { ok: false, why: "The terminal mode couldn't be changed just now." });
      }
      // "Open all terminals" on this computer: Core's open-all into Herdr (herdrDesktop decides where it's offered; checked again here).
      if (p === "/api/studio/terminal/open-all" && req.method === "POST") {
        if (!(await herdrDesktop(req))) return json(res, 409, { ok: false, kind: "herdr_down", why: "Herdr isn't running on this computer." });   // the page names the machine
        // reuseLive (Core 0.7.21's open-all option): a second click reuses each rig's live Herdr view instead of adding another copy of every
        // rig and another tmux client on every agent.
        // { rig: <name> } opens that one rig (Everything's group action): its id from Core's own rig list, then Core's open of the
        // view rig:<id> (the canonical route the rig alias delegates to). The name is checked here and never passed through raw.
        // { rig, seat } (an agent's own button) is that agent alone: Core focuses its pane wherever the rig's Herdr spaces already show it,
        // else opens just that agent in a space of its own, never its whole rig (alone).
        let one = null, seat = null;
        try { const b = JSON.parse(await readBody(req, 1024) || "{}"); one = b && typeof b.rig === "string" ? b.rig : null; seat = b && typeof b.seat === "string" ? b.seat : null; } catch { one = null; }
        if (one !== null) {
          if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(one)) return json(res, 400, { ok: false, why: "That isn't a rig on this machine." });
          const ps = await daemon("/api/ps");
          const rig = (Array.isArray(ps.body) ? ps.body : []).find((e) => e && (e.rigName ?? e.name) === one && typeof e.rigId === "string" && e.rigId);
          if (!rig) return json(res, ps.status === 200 ? 404 : 503, { ok: false, why: ps.status === 200 ? "That isn't a rig on this machine." : "This machine's rigs couldn't be read just now." });
          // A seat is a session name. One that isn't is refused, never widened to the whole rig; no seat opens the rig.
          if (seat !== null && !AGENT_SEAT.test(seat)) return json(res, 400, { ok: false, why: "That isn't an agent on this machine." });
          const focusSeat = seat;
          const v = await daemonPost("/api/terminal/open", { provider: "herdr", view: `rig:${rig.rigId}`, reuseLive: true, ...(focusSeat ? { focusSeat, alone: true } : {}) }, 30000);
          if (v.status !== 200 || v.body?.ok !== true) return json(res, 200, { ok: false, why: String(v.body?.error ?? v.body?.code ?? "Core didn't answer").replace(/[\x00-\x1f]/g, " ").slice(0, 200) });
          return json(res, 200, { ok: true, opened: Array.isArray(v.body.opened) ? v.body.opened.length : 0, absent: Array.isArray(v.body.absent) ? v.body.absent.length : 0,
            ...(focusSeat ? { focused: v.body.focusedSeat === focusSeat } : {}) });
        }
        const r = await daemonPost("/api/terminal/open-all", { provider: "herdr", reuseLive: true }, 30000);
        const rigs = Array.isArray(r.body?.rigs) ? r.body.rigs : [];
        const opened = rigs.reduce((n, x) => n + (Array.isArray(x?.opened) ? x.opened.length : 0), 0), absent = rigs.reduce((n, x) => n + (Array.isArray(x?.absent) ? x.absent.length : 0), 0);
        if (r.status !== 200 || r.body?.ok !== true) return json(res, 200, { ok: false, why: String(r.body?.error ?? r.body?.code ?? "Core didn't answer").replace(/[\x00-\x1f]/g, " ").slice(0, 200) });
        return json(res, 200, { ok: true, opened, absent });
      }
      // One rig's terminals as Herdr lays them out, for an app that draws them in Studio's own terminals: Core's own plan (one pane
      // per live seat, in member order, pages of nine with each pod kept whole where that costs no page, a near-square grid of equal
      // splits), read whether or not Herdr runs. Only the
      // shape and each pane's seat go to the page: the plan's tmux commands stay here.
      if (p === "/api/studio/terminal/layout" && req.method === "GET") {
        const one = url.searchParams.get("rig") ?? "";
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(one)) return json(res, 400, { ok: false, why: "That isn't a rig on this machine." });
        const ps = await daemon("/api/ps");
        // A readable inventory is a 200 with a list; anything else is "couldn't be read", never "that isn't a rig here".
        const listed = ps.status === 200 && Array.isArray(ps.body);
        const rig = (listed ? ps.body : []).find((e) => e && (e.rigName ?? e.name) === one && typeof e.rigId === "string" && e.rigId);
        if (!rig) return json(res, listed ? 404 : 503, { ok: false, why: listed ? "That isn't a rig on this machine." : "This machine's rigs couldn't be read just now." });
        const v = await daemon(`/api/terminal/preview?${new URLSearchParams({ view: `rig:${rig.rigId}`, provider: "herdr" })}`);
        const grids = Array.isArray(v.body?.grids) ? v.body.grids : null, pages = Array.isArray(v.body?.composed?.pages) ? v.body.composed.pages : null;
        if (v.status !== 200 || !grids || !pages) return json(res, 503, { ok: false, why: "Core's layout for this rig couldn't be read just now." });
        return json(res, 200, { ok: true, ...terminalLayout(one, grids, pages, v.body) });
      }
      // After a sign-in on Accounts: agents that were waiting at that runtime's login don't
      // come up on their own; each sat at 'Not logged in' and had lost its start-up message. Accounts asks here once it sees the sign-in
      // finish; this machine's seats of that runtime whose startup is attention_required and never completed get Core's own fresh launch,
      // preview first (rig seat launch --fresh --stop). Only once Accounts itself says the runtime is signed in; a seat that ever finished
      // starting is never relaunched from here.
      // Home's "The Press is off for this team. Turn it on": the duties a person stopped are
      // registered again (press-duties.mjs turnOn), wherever this Studio makes changes, by anyone admitted.
      if (p === "/api/studio/owner-zone" && req.method === "POST") { const r = await ownerZoneRoute(cfg, storeFor(cfg), await readBody(req, 1024).catch(() => "")); return json(res, r.status, r.body); }
      if (p === "/api/studio/press/on" && req.method === "POST") {
        if (cfg.writes !== true) return json(res, 403, { ok: false, why: "This Studio doesn't make changes." });
        const r = await duties.turnOn().catch(() => ({ ok: false, on: [] }));
        return json(res, 200, r.ok ? { ok: true } : { ok: false, why: "The Press couldn't be turned on just now. Try again in a minute." });
      }
      if (p === "/api/studio/agents/after-sign-in" && req.method === "POST") {
        if (cfg.writes !== true) return json(res, 403, { ok: false, why: "This Studio doesn't make changes." });
        let b = null; try { b = JSON.parse(await readBody(req, 1024) || "{}"); } catch { b = null; }
        const runtime = { claude: "claude-code", codex: "codex" }[String(b?.provider ?? "")];
        if (!runtime) return json(res, 400, { ok: false, why: "Which sign-in?" });
        // ONE read of the Sign in app for both the status and the attempt: with two reads, a
        // failed attempt read keyed the guard by the seat alone while another tab's had seat|runtime|attempt, and both could relaunch it.
        // Now a failed read is "not signed in yet" for a login (only an environment token still counts, and a token has no attempt time),
        // so every request for one sign-in keys the same way.
        // signinCurrent's null (no Sign in app) falls back to the login files (signedInRuntimes). Never "signed in" from nothing.
        const current = await signinCurrent(cfg, { fetchImpl, ...(cfg.door ? { creds: forwardHeaders(req, DOOR_CREDENTIALS) } : {}) });
        if (!(await signedInRuntimes(viewer, current)).yes.has(runtime)) return json(res, 200, { ok: true, relaunched: [], why: "not signed in yet" });
        const actor = (await actorOf(req).catch(() => null))?.id ?? null;
        // The wake is a send, so it's attributed as Send's is (asSender).
        await asSender(req, viewer);
        const attempt = signinAttempt(current, runtime);
        return json(res, 200, await relaunchWaiting(runtime, actor ? `${actor}@external` : null, viewer, attempt, current));
      }
      // About's Restart and Remove (Core's verbs): this machine's agents only (another
      // machine's open on its own page), wherever this Studio makes changes (cfg.writes; everyone admitted).
      // Conversation continuity: Core's forecast for a Restart, read-only (its rig launch plan never stops, launches or resumes),
      // so the page can say before anything stops that the conversation can't be picked up.
      const rp = p.match(/^\/api\/studio\/agents\/([^/]+)\/restart-plan$/);
      if (rp && req.method === "GET") {
        if (cfg.writes !== true) return json(res, 200, { ok: false, why: "This Studio doesn't make changes." });
        let id = ""; try { id = decodeURIComponent(rp[1]); } catch { id = ""; }
        const served = await servedAgents(viewer).catch(() => null), a = served?.body?.agents?.find((x) => x.id === id);
        const rigId = a?.about?.rigId, logical = a?.about?.logicalId;
        if (!a || typeof rigId !== "string" || typeof logical !== "string") return json(res, 200, { ok: false, why: "This agent's plan couldn't be read." });
        const plan = await nodeWrite("POST", `/api/rigs/${encodeURIComponent(rigId)}/launch-plan`, {});
        const node = Array.isArray(plan.body?.nodes) ? plan.body.nodes.find((n) => n?.logicalId === logical) : null;
        const intended = ["resume-original", "fresh-primed", "awaiting-decision", "leave-attached", "kept-down"].includes(node?.intendedAction) ? node.intendedAction : null;
        return json(res, 200, plan.status >= 200 && plan.status < 300 ? { ok: true, intended } : { ok: false, why: "This agent's plan couldn't be read." });
      }
      const aw = p.match(/^\/api\/studio\/agents\/([^/]+)\/(restart|remove|notes)$/);
      if (aw && req.method === "POST") {
        if (cfg.writes !== true) return json(res, 403, { ok: false, why: "This Studio doesn't make changes." });
        let id = ""; try { id = decodeURIComponent(aw[1]); } catch { id = ""; }
        if (!/^[^\s@:]{1,120}@[^\s@]{1,120}$/.test(id)) return json(res, 404, { ok: false, why: "This agent isn't on this machine." });
        const served = await servedAgents(viewer).catch(() => null), a = served?.body?.agents?.find((x) => x.id === id);
        const rigId = a?.about?.rigId, logical = a?.about?.logicalId;
        if (!a) return json(res, served?.body?.why ? 503 : 404, { ok: false, why: served?.body?.why || "This agent isn't on this machine." });
        if (typeof rigId !== "string" || !rigId || typeof logical !== "string" || !logical) return json(res, 409, { ok: false, why: `${a.name}'s place in its rig couldn't be read, so nothing changed.` });
        const actor = (await actorOf(req).catch(() => null))?.id ?? null;
        const why = (b) => String(b?.message ?? b?.error ?? b?.code ?? "").replace(/[\x00-\x1f]/g, " ").slice(0, 200);
        const node = `/api/rigs/${encodeURIComponent(rigId)}/nodes/${encodeURIComponent(logical)}`;
        if (aw[2] === "restart") {
          if (restartBusy(id)) return json(res, 409, { ok: false, kind: "busy", why: `${a.name} is already restarting.` });
          return holding(id, restartOne);
        }
        // Give it its notes: an agent that started without its setup notes (contextPending) gets the startup Core held back, through Core's
        // own continue (the same conversation, no new process). Only when Core says it can (startupContinuable); otherwise Core's reason.
        if (aw[2] === "notes") {
          const cp = a.about?.contextPending;
          if (!cp) return json(res, 200, { ok: true, already: true, words: NOTES_WORDS.done(a.name) });
          if (cp.continuable !== true) return json(res, 200, { ok: false, why: cp.why || NOTES_WORDS.failed });
          // Core's continue redelivers the whole held startup into the conversation: only to an idle seat with no sign-in alarm (never mid-turn).
          if (a.about?.signinNeeded || a.about?.activity !== "idle") return json(res, 200, { ok: false, why: NOTES_WORDS.failed });
          if (restartBusy(id)) return json(res, 409, { ok: false, kind: "busy", why: `${a.name} is already restarting.` });
          const c = await holding(id, () => nodeWrite("POST", `/api/seat/continue/${encodeURIComponent(id)}`, {}, 120000));
          nodesRecent = null; await rereadAgents(viewer).catch(() => {});
          // An unconfirmed answer (no answer, a timeout, a 5xx) may have delivered them: never claimed either way, the page reads back.
          if (c.status >= 200 && c.status < 300 && c.body?.ok === true) return json(res, 200, { ok: true, words: NOTES_WORDS.done(a.name) });
          return json(res, 200, { ok: false, why: NOTES_WORDS.failed, ...(!c.status || c.status >= 500 || c.timedOut === true ? { unsure: true } : {}) });
        }
        async function restartOne() {
          let rb = null; try { rb = JSON.parse(await readBody(req, 1024) || "{}"); } catch { rb = null; }
          // "Start a new session": the person's explicit choice when the conversation can't be picked up. Core's own fresh
          // launch (stop first), previewed, with the predecessor's summary where Core's plan names recaps; it reads fresh, never resumed.
          if (rb?.fresh === true) {
            const s = encodeURIComponent(id), body = { fresh: true, stop: true };
            const plan = await nodeWrite("POST", `/api/seat/launch-plan/${s}`, body), allows = previewAllows(plan);
            if (!allows.go) return json(res, 200, { ok: false, why: (plan.body?.launchable === false && plan.body.blockers?.[0]?.message) || "Core's preview didn't allow a new session, so nothing changed." });
            const recap = plan.body?.recap?.available === true ? { recap: true } : {};
            const go = await nodeWrite("POST", `/api/seat/launch/${s}`, { ...body, ...recap, reason: "Started a new session from Studio", ...(actor ? { operator: `${actor}@external` } : {}) }, 120000);
            nodesRecent = null; await rereadAgents(viewer);
            // The launch was sent with stop: true, so a failure may have left it stopped (never "Nothing changed"), and a launch
            // whose answer never came (the call's own timeout) is no answer, never a failure.
            if (go.status === 503 && go.body === null) { holdOn(id); return json(res, 200, { ok: false, status: 504, why: "" }); }
            if (!(go.status >= 200 && go.status < 300 && go.body?.ok !== false)) return json(res, 200, { ok: false, stopped: true, why: why(go.body) || "Core didn't start a new session." });
            await freshenAgent(id, rigId, logical);
            return json(res, 200, { ok: true, at: new Date(now()).toISOString(), state: "fresh", ...(allows.warnings.length ? { warnings: allows.warnings } : {}) });
          }
          // Core's native conversation for this node before the stop (its resume token, compared here and never sent on), so a launch Core calls
          // "resumed" that came back in a different conversation (a superseded one, on 0.7.29 too) isn't said to be
          // the same conversation.
          const tokenOf = async () => { const t = await daemon(`/api/rigs/${encodeURIComponent(rigId)}/nodes`, 5000).catch(() => null);
            const n = t?.status === 200 && Array.isArray(t.body) ? t.body.find((x) => x?.logicalId === logical) : null;
            return typeof n?.resumeToken === "string" && n.resumeToken ? n.resumeToken : null; };
          const tokenBefore = await tokenOf();
          const stop = await nodeWrite("POST", `/api/seat/stop/${encodeURIComponent(id)}`, { reason: "Restarted from Studio", ...(actor ? { operator: `${actor}@external` } : {}) });
          // The call's own timeout (nodeWrite answers 503 with no body) is no answer, never "nothing changed": the stop may have happened,
          // so the page reads back. Core's own refusal still says nothing changed.
          if (stop.timedOut) { holdOn(id); await rereadAgents(viewer); return json(res, 200, { ok: false, status: 504, why: "" }); }
          if (!(stop.status >= 200 && stop.status < 300) && !["already_stopped", "session_not_live"].includes(stop.body?.code)) return json(res, 200, { ok: false, why: why(stop.body) || "Core didn't stop it, so nothing changed." });
          const go = await nodeWrite("POST", `${node}/launch`, {});
          // It stopped; the launch's answer never came: it may still be starting, so the same no-answer and read-back.
          if (go.timedOut) { holdOn(id); nodesRecent = null; await rereadAgents(viewer); return json(res, 200, { ok: false, stopped: true, status: 504, why: "" }); }
          // It stopped, so the roster is read again now (never 'running' for an agent that didn't start again).
          if (!(go.status >= 200 && go.status < 300)) { await rereadAgents(viewer); return json(res, 200, { ok: false, stopped: true, why: why(go.body) || "It stopped but didn't start again." }); }
          // Core's launch of a pod's node answers each launched node with its status (restore-orchestrator: resumed, rebuilt, fresh,
          // fresh-primed, operator_recovered); 'resumed' is Core's own word that it picked up the same session. Anything else, or no status,
          // isn't known to be the same conversation, so the page doesn't say it.
          const mine = Array.isArray(go.body?.launched) ? go.body.launched.find((n) => n?.logicalId === logical) ?? null : null;
          const state = String(mine?.status ?? go.body?.status ?? go.body?.state ?? go.body?.result ?? "").slice(0, 40);
          const at = new Date(now()).toISOString();
          nodesRecent = null;   // all-rigs reuses the nodes ENRICH_ALL_MS: a restarted agent's must be read again
          await rereadAgents(viewer);
          await freshenAgent(id, rigId, logical);
          const tokenAfter = state === "resumed" && tokenBefore ? await tokenOf() : null;
          const other = state === "resumed" && !!tokenAfter && tokenAfter !== tokenBefore;
          return json(res, 200, { ok: true, at, ...(state ? { state } : {}), ...(state === "resumed" && !other ? { resumed: true } : {}), ...(other ? { resumedOther: true } : {}) });
        }
        // This Studio's own lead is never removed from here (the page doesn't offer it; this refuses a hand-made call).
        // Without its lead, the Studio's 'Ask your lead', Home and the network binding have no one to go to.
        if (id === cfg.lead) return json(res, 200, { ok: false, kind: "lead", why: `${a.name} leads this Studio, so it can't be removed here.` });
        let b = null; try { b = JSON.parse(await readBody(req, 1024) || "{}"); } catch { b = null; }
        const fallback = b?.fallback === true && typeof cfg.lead === "string" && cfg.lead && cfg.lead !== id ? cfg.lead : null;
        const rm = await nodeWrite("DELETE", `${node}${fallback ? `?fallback=${encodeURIComponent(fallback)}` : ""}`);
        if (rm.status === 409 && /active_qitems/.test(JSON.stringify(rm.body ?? ""))) {
          const n = Array.isArray(rm.body?.qitems) ? rm.body.qitems.length : Number(rm.body?.count) || null;
          // 200, like this route's other refusals: the page's ctx.api keeps only kind/why/status from an HTTP error, so a 409 dropped `lead`
          // and the person got 'Nothing changed: This couldn't be loaded right now.' instead of 'Give its work to <lead> and remove'
          return json(res, 200, { ok: false, kind: "has_work", ...(n ? { count: n } : {}), ...(cfg.lead && cfg.lead !== id ? { lead: String(cfg.lead).split("@")[0] } : {}) });
        }
        if (!(rm.status >= 200 && rm.status < 300)) return json(res, 200, { ok: false, why: why(rm.body) || "Core didn't remove it, so nothing changed." });
        await rereadAgents(viewer);
        // Core answers the DELETE a moment before its /nodes stops listing the node (still listed at the re-read, gone by 254 ms),
        // so that read can carry it once more and the served copy kept it ~11 s. Core said it's removed: drop it from what's served.
        if (agentsServed.good) agentsServed.good = { ...agentsServed.good, agents: (agentsServed.good.agents ?? []).filter((x) => x.id !== id) };
        if (agentsList) agentsList = agentsList.filter((x) => x.seat !== id);
        return json(res, 200, { ok: true });
      }
      // Another machine's agent's earlier sessions (conversation continuity): a machine this Core's registry lists now and a seat that machine lists
      // (its last read), through box-chat's read of this Core's read-through, answered exactly as this machine's agents' (sessionsAnswer).
      // /current: its conversation now, the current session's record (Core's generation-record-session for that session, newest window),
      // read the same way as an earlier one, so the paired seat's page shows the conversation itself, not only Talk's replies.
      const ph = p.match(/^\/api\/studio\/machines\/([^/]+)\/agents\/([^/]+)\/(sessions|earlier|current)$/);
      if (ph && req.method === "GET") {
        let mid, seat; try { mid = decodeURIComponent(ph[1]); seat = decodeURIComponent(ph[2]); } catch { return json(res, 400, { ok: false, why: "Not a valid address." }); }
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(mid) || !/^[^\s@/]{1,120}@[^\s@/]{1,120}$/.test(seat)) return json(res, 404, { ok: false, why: "That machine isn't connected to your Studio." });
        // Each step's time in a Server-Timing header (machines, agents, sessions, record): a slow Conversation can be any of them, and only
        // the steps can say which one waits. Names and milliseconds only; nothing about the agent or its words.
        const marks = [], t0 = performance.now(); let tl = t0;
        const mark = (/** @type {string} */ n) => { const t = performance.now(); marks.push(`${n};dur=${(t - tl).toFixed(1)}`); tl = t; res.setHeader("Server-Timing", [...marks, `total;dur=${(t - t0).toFixed(1)}`].join(", ")); };
        // A press (a page back, a search, a page forward) spends its time on the record: that the seat is on that machine, checked by an
        // ordinary read within PAIRED_SESSIONS_STALE_MS, stands for it (a seat gone since is refused by its record read anyway).
        const pressing = ["before", "find", "forward"].some((k) => url.searchParams.has(k)), seenKey = `${mid}|${seat}`, seen = pairedSeen.get(seenKey);
        // One deadline for the whole answer (machines, agents, sessions and the record): a press's PAIRED_PRESS_MS, a first read's
        // PAIRED_OPEN_MS (inside the page's own 15 s). A step that runs past it, or a list that can't be read, answers that the link is too
        // slow, never that the agent isn't there: only a list read in full without the seat says that.
        const budgetEnd = Date.now() + (pressing ? cfg.pairedPressMs ?? PAIRED_PRESS_MS : cfg.pairedOpenMs ?? PAIRED_OPEN_MS), LATE = Symbol("late");
        const within = (/** @type {Promise<any>} */ step) => { const ms = budgetEnd - Date.now();
          return ms <= 0 ? Promise.resolve(LATE) : Promise.race([step, new Promise((r) => { const t = setTimeout(() => r(LATE), ms); t.unref?.(); })]); };
        const tooSlow = () => json(res, 200, ph[3] === "sessions" ? { ok: false, why: PAIRED_SLOW.sessions, error: "read_too_slow" }
          : { ok: false, why: pressing ? PAIRED_SLOW.press : PAIRED_SLOW.open, error: pressing ? "read_too_slow" : "conversation_too_slow", ...(ph[3] === "current" ? { current: true } : {}) });
        let mach;
        if (pressing && seen && Date.now() - seen.at < PAIRED_SESSIONS_STALE_MS) { mach = seen.mach; mark("machines"); mark("agents"); }
        else {
          const mp = await placeFor("machines"), get = (x) => daemon(x);
          const list = typeof mp?.machines === "function" ? await within(mp.machines(get).catch(() => null)) : null;
          mark("machines");
          if (list === LATE || !Array.isArray(list?.machines) || list.why) return tooSlow();   // a failed list (its why) is a slow link, never absence
          mach = list.machines.find((x) => x.id === mid);
          if (!mach) return json(res, 404, { ok: false, why: "That machine isn't connected to your Studio." });
          const ag = typeof mp?.agents === "function" ? await within(mp.agents(get, mach.id).catch(() => null)) : null;
          mark("agents");
          if (ag === LATE || ag?.status !== 200 || !Array.isArray(ag?.body?.agents)) return tooSlow();
          // Listed (a fresh read or a kept one): there. Not listed: gone only when the read was fresh and whole. The machines place answers a
          // failed read as an empty list with a why, a kept one with readAt (or slow), a part-read or cut one with unreadRigs or truncated; none of those says gone.
          const whole = !ag.body.why && !ag.body.readAt && !ag.body.slow && !ag.body.truncated && !(Array.isArray(ag.body.unreadRigs) && ag.body.unreadRigs.length);
          if (!ag.body.agents.some((x) => x?.seat === seat)) {
            if (!whole) return tooSlow();
            pairedSeen.delete(seenKey); return json(res, 404, { ok: false, why: "That agent isn't on that machine now." });
          }
          if (pairedSeen.size > 500) pairedSeen.clear();
          pairedSeen.set(seenKey, { at: Date.now(), mach });
        }
        // The seat's session list on that machine, kept PAIRED_SESSIONS_MS (a slow read, needed on every Conversation poll for
        // the current session's id, which changes only when the seat restarts). Only a full answer is kept; /sessions and /current share it.
        const sessionsOf = async (/** @type {boolean} */ stale = false) => {
          const key = `${mach.id}|${seat}`, hit = pairedSessions.get(key);
          if (hit && Date.now() - hit.at < (stale ? PAIRED_SESSIONS_STALE_MS : PAIRED_SESSIONS_MS)) return hit.ss;
          const ss = sessionsAnswer(...await call(viewer, `remote/${mach.id}/${seat}/sessions`));
          if (ss.ok !== false && ss.supported === true) { if (pairedSessions.size > 500) pairedSessions.clear(); pairedSessions.set(key, { at: Date.now(), ss }); }
          return ss;
        };
        if (ph[3] === "sessions") { const ss = await within(sessionsOf()); return ss === LATE ? tooSlow() : json(res, 200, ss); }
        // A search, or a page forward from a hit: the same record reads with the provider's find / forward.
        const look = searchAsk(url.searchParams), fwd = look === undefined ? forwardAsk(url.searchParams) : undefined;
        if (look === null || fwd === null) return json(res, 400, { ok: false, why: PLACE_UNREADABLE });
        const shape = look ? searchAnswer : forwardAnswer;
        const back = look || fwd || pageBack(url.searchParams);
        if (!back) return json(res, 400, { ok: false, why: PLACE_UNREADABLE });
        if (ph[3] === "current") {
          // A press (page back, search, page forward) spends its time on the record, never on a fresh session list first.
          const ss = await within(sessionsOf(!!(look || fwd || url.searchParams.has("before"))));
          mark("sessions");
          if (ss === LATE) return tooSlow();
          if (ss.ok === false || ss.supported !== true) return json(res, 200, ss);
          const cid = ss.current?.id;
          if (typeof cid !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(cid)) return json(res, 200, { ok: true, supported: true, none: true,
            // Core marks a session current only while the seat runs: a stopped seat has none, and its last conversation is the newest earlier one.
            ...(Array.isArray(ss.earlier) && ss.earlier.length ? { earlier: true } : {}) });
          // The record gets what's left of the deadline (box-chat's own press deadline is never longer).
          // Held to the same deadline here too: a provider that ignores pressMs (an older one) never keeps the press past its budget.
          const got = await within(call(viewer, `remote/${mach.id}/${seat}/earlier/${cid}`, { ...back, pressMs: Math.max(1, budgetEnd - Date.now()) }));
          if (got === LATE) return tooSlow();
          const [code, c] = got;
          mark("record");
          if (look) return json(res, 200, { ...shape(code, c), current: true });
          if (fwd) return json(res, 200, { ...forwardAnswer(code, c, null, back), current: true });
          const ea = earlierAnswer(code, c, back);
          // Its own words: box-chat's reason names an earlier session (a paired Core refusing the read: 401).
          // Except a read too slow for the link: box-chat's own words say that, and what fixes it.
          if (ea.ok === false && ea.why && ea.error !== "older_core_too_slow" && ea.error !== "read_too_slow" && ea.error !== "conversation_too_slow") ea.why = "This agent's conversation couldn't be read.";
          return json(res, 200, { ...ea, current: true });
        }
        const sid = url.searchParams.get("session") ?? "";
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(sid)) return json(res, 404, { ok: false, why: "That earlier session isn't this agent's." });
        const egot = await within(call(viewer, `remote/${mach.id}/${seat}/earlier/${sid}`, { ...back, pressMs: Math.max(1, budgetEnd - Date.now()) }));
        if (egot === LATE) return tooSlow();
        const [ecode, ec] = egot;
        return json(res, 200, look ? shape(ecode, ec) : fwd ? forwardAnswer(ecode, ec, null, back) : earlierAnswer(ecode, ec, back));
      }
      // A paired machine's agent's Terminal (Core's relay): the same answer as a local agent's, with that machine's socket. It
      // carries no screen text and no size: the screen comes only through the socket, and no pane size is read for a seat on another machine.
      const pt = p.match(/^\/api\/studio\/machines\/([^/]+)\/agents\/([^/]+)\/terminal$/);
      if (pt && req.method === "GET") {
        if (cfg.terminalWs !== true) return json(res, 404, { ok: false, why: "Terminals of your other machines aren't available on this machine." });
        let id, seat; try { id = decodeURIComponent(pt[1]); seat = decodeURIComponent(pt[2]); } catch { return json(res, 400, { ok: false, why: "Not a valid address." }); }
        const t = await pairedSeat(id, seat);
        if (!t?.ok) return json(res, t?.status ?? 404, { ok: false, why: t?.why ?? "That machine isn't connected to your Studio.", ...(t?.code === 4503 ? { code: 4503 } : {}) });
        // An agent this Studio doesn't type into (its machine's list, or that list unreadable now): Watch only; the socket refuses keys anyway.
        const typingNow = await pairedTyping(t.machine.id, t.seat).catch(() => "unknown");
        return json(res, 200, { watch: true, type: typingNow === "on", ...(typingNow === "on" ? {} : { typing: typingNow }),
          ws: `/api/studio/machines/${encodeURIComponent(t.machine.id)}/agents/${encodeURIComponent(t.seat)}/terminal/ws`, session: t.seat, text: "" });
      }
      // A picture for another machine's agent's Conversation: saved on that machine by its own image route, reached through this machine's
      // Core (?host=), and read back the same way. As the local one: saved, never typed; the bearer stays here.
      const pp = p.match(/^\/api\/studio\/machines\/([^/]+)\/agents\/([^/]+)\/picture(?:\/(pasted-\d{8}T\d{6}-[a-z0-9]{1,12}\.(?:png|jpg|gif|webp)))?$/);
      if (pp && (req.method === "POST" ? !pp[3] : req.method === "GET" && !!pp[3])) {
        let id, seat; try { id = decodeURIComponent(pp[1]); seat = decodeURIComponent(pp[2]); } catch { return json(res, 400, { ok: false, why: "Not a valid address." }); }
        const t = await pairedSeat(id, seat);
        if (!t?.ok) return json(res, t?.status ?? 404, { ok: false, why: t?.why ?? "That machine isn't connected to your Studio." });
        const auth = (cfg.terminalBearer || cfg.bearer) ? { authorization: `Bearer ${cfg.terminalBearer || cfg.bearer}` } : {};
        const at = `${cfg.daemon}/api/terminal/${encodeURIComponent(t.seat)}/image`, host = `host=${encodeURIComponent(t.machine.id)}`;
        if (req.method === "GET") {
          const r = await fetchImpl(`${at}/${encodeURIComponent(pp[3])}?${host}`, { redirect: "manual", headers: auth, signal: AbortSignal.timeout(35000) }).catch(() => null);
          const type = r?.headers?.get?.("content-type") ?? "";
          if (!r || r.status !== 200 || !/^image\/(png|jpeg|gif|webp)$/.test(type)) return json(res, 404, { ok: false, why: "That picture isn't there any more." });
          const bytes = Buffer.from(await r.arrayBuffer());
          res.writeHead(200, { "content-type": type, "content-length": bytes.length, "cache-control": "private, max-age=3600", "x-content-type-options": "nosniff", ...SEC });
          return res.end(bytes);
        }
        let raw; try { raw = await readBody(req, 15 * 1024 * 1024); } catch { return json(res, 413, { ok: false, why: PICTURE_WORDS.tooBig }); }
        let b; try { b = JSON.parse(raw || "{}"); } catch { return json(res, 400, { ok: false, why: PICTURE_WORDS.notOne }); }
        const r = await fetchImpl(`${at}?${host}`, { method: "POST", redirect: "manual", headers: { "content-type": "application/json", ...auth },
          body: JSON.stringify({ data: String(b.data ?? ""), type: false }), signal: AbortSignal.timeout(35000) }).catch(() => null);
        const out = r ? await r.json().catch(() => null) : null;
        const name = t.machine.name ?? t.machine.id;
        // Saved on THAT machine: its daemon says which it reached (host). A home Core that doesn't forward ignores ?host= and would have saved it
        // here, where that machine's agent can't open it: refused as an older machine, never sent as a path.
        if (r?.status === 200 && out?.saved === true && typeof out.path === "string" && out.host === t.machine.id) return json(res, 200, { ok: true, path: out.path, name: out.path.split(/[\\/]/).pop() });
        if (r?.status === 200 && out?.saved === true) return json(res, 409, { ok: false, why: PICTURE_WORDS.older(name) });
        const why = { image_too_large: PICTURE_WORDS.tooBig, image_not_supported: PICTURE_WORDS.kinds, image_required: PICTURE_WORDS.notOne }[out?.error]
          ?? (r && r.status === 404 ? PICTURE_WORDS.older(name) : PICTURE_WORDS.didntReach(seat));
        return json(res, r?.status && r.status < 500 ? r.status : 502, { ok: false, why });
      }
      const m = p.match(/^\/api\/studio\/agents\/([^/]+)\/(conversation|send|held|terminal|terminal-size|terminal-image|picture|typing|work|knows|told|check|propose|sessions|earlier|wake-request)$/)
        ?? p.match(/^\/api\/studio\/agents\/([^/]+)\/(picture)\/(pasted-\d{8}T\d{6}-[a-z0-9]{1,12}\.(?:png|jpg|gif|webp))$/);
      if (m) {
        const id = decodeURIComponent(m[1]), what = m[2];
        if (what === "work") {
          const q = await daemon(`/api/queue/list?${new URLSearchParams({ destinationSession: id, limit: "50", compact: "1", sort: "updated" })}`);
          const items = Array.isArray(q.body) ? q.body : q.body?.items ?? q.body?.rows;
          if (q.status !== 200 || !Array.isArray(items)) return json(res, 503, { ok: false, why: "The queue couldn't be read." });
          // A person's address in a title reads as this viewer's words for them (You, a name, Someone), as in Work.
          const entityId = await personId(req).catch(() => null), people = (await humans().catch(() => null)) ?? [];
          const who = { person: entityId ? { entityId } : null, people: people.map(({ id, name }) => ({ id, name })) };
          return json(res, 200, { items: items.map((x) => ({ id: x.qitemId, summary: displaySummary(x, who), state: x.state, updated: x.tsUpdated ?? "" })) });
        }
        // In all-rigs mode the served roster already names the key. Let box-chat use its shared/rig-scoped lookup and fresh identity checks,
        // rather than forcing a full discovery read before every direct conversation, Terminal or send. Single-rig reads stay as before.
        let r, a, served = false;
        if (cfg.agentRigs === "all") {
          // An agent whose rig is still being read is NOT refused here: box-chat gets the seat's name and does one fresh scoped lookup.
          a = agentsList?.find((x) => x.seat === id); served = !!a;
        }
        // A served key can be stale after a seat restart (agentsList refreshes only when the roster is served). On a
        // 404/409 from it, refresh the roster once; reads retry with the fresh binding, a send never resends (the person sends again).
        const named = (x) => (cfg.agentRigs === "all" ? { rosterLookup: { key: x.key, seat: id } } : {});
        const fresher = async (code) => {
          if (!served || (code !== 404 && code !== 409)) return null;
          served = false;
          const fresh = await roster(viewer, { key: a.key, seat: id });
          if (rosterReadWhy(fresh, id)) return null;
          const b = fresh.list?.find((x) => x.seat === id);
          // A scoped lookup updates only its seat. A missing target is authoritative only for that readable rig.
          agentsList = (agentsList ?? []).filter((x) => x.seat !== id); if (b) agentsList.push(b);
          pruneLate(agentsList, true);
          return b && (b.key !== a.key || b.conversation !== a.conversation) ? b : null;
        };
        if (!a) { r = await roster(viewer); a = r.list?.find((x) => x.seat === id); }
        if (!a) { const why = rosterReadWhy(r, id); return json(res, why ? 503 : 404, { ok: false, why: why || "This agent isn't on this machine." }); }
        // What this agent's seat knows (its LEARNED.md and RECAP.md), through the one adapter Core's own read replaces later.
        // ?name=<a file its listing gave>: that one file, for the right-hand drawer.
        // The seat's launch folder (Core's node cwd, from the shared agents read) for its managed restore maps.
        if (what === "knows") return json(res, 200, url.searchParams.get("name") ? seatFile(a, url.searchParams.get("name"))
          // The roster entry here is { seat, key, … } with no id, so the session name is a.seat.
          : await seatKnowledge(a, { daemon: cfg.daemon, roots: cfg.roots, cwd: await seatCwdOf(daemon, cfg, a.seat ?? a.id).catch(() => null) }));
        // What it was told: Core's read of the agent's context, in the order it reached it, each piece with where it came from (the same
        // answer as `rig context seat`). Check: Core's `rig context check` for this one agent. Propose: one repair from that check put in
        // front of the person viewing, in Needs you; their Accept there applies it (Core does, on the answer).
        if (what === "told") {
          const t = await daemon(`/api/context/seat?${new URLSearchParams({ seat: a.seat })}`);
          // Each piece's file, where one of this Studio's roots holds it, so its page can open it in Files.
          const filesRef = (f) => (typeof f === "string" && f.startsWith("/") ? filesRefOf(f, cfg.roots) : null);
          if (t.status === 200 && Array.isArray(t.body?.pieces)) t.body.pieces = t.body.pieces.map((x) => ({ ...x, filesRef: filesRef(x.file) }));
          return json(res, 200, t.status === 200 && t.body?.seat ? { ok: true, ...t.body } : { ok: false, why: t.body?.message ?? (t.status === 404 ? "This version of OpenRig doesn't say what an agent was told." : "What this agent was told couldn't be read just now.") });
        }
        if (what === "check" && req.method === "POST") {
          const t = await daemonPost("/api/context/check", { seat: a.seat }, 30000);
          if (t.status === 200 && Array.isArray(t.body?.seats)) for (const seat of t.body.seats) seat.findings = (seat.findings ?? []).map((f) => ({ ...f, filesRef: f.at?.file?.startsWith?.("/") ? filesRefOf(f.at.file, cfg.roots) : null }));
          return json(res, 200, t.status === 200 && Array.isArray(t.body?.seats) ? { ok: true, ...t.body } : { ok: false, why: t.body?.message ?? (t.status === 404 ? "This version of OpenRig can't check an agent's context." : "The check couldn't run just now.") });
        }
        if (what === "propose" && req.method === "POST") {
          let b; try { b = JSON.parse(await readBody(req) || "{}"); } catch { return json(res, 400, { ok: false, why: "Not a repair this check offered." }); }
          const repair = String(b.repair ?? "");
          if (!/^[0-9a-f]{16}$/.test(repair)) return json(res, 400, { ok: false, why: "Not a repair this check offered." });
          const person = await personId(req).catch(() => null);
          if (!person) return json(res, 200, { ok: false, why: "Choose who you are in People first, so it can wait for you in Needs you." });
          const t = await daemonPost(`/api/context/repairs/${repair}/propose`, { person });
          if (!((t.status === 200 || t.status === 201) && t.body?.qitemId)) return json(res, 200, { ok: false, why: t.body?.message ?? "It couldn't be put in Needs you just now." });
          // An open card may ask someone else (Core names whom): the tab then says whom it waits for, by their name in People.
          const asks = typeof t.body.person === "string" ? t.body.person.replace(/@external$/, "") : person;
          const other = t.body.existing === true && asks !== person ? asks : "";
          const name = other ? ((await humans().catch(() => null))?.find((h) => h.id === other)?.name ?? other) : "";
          return json(res, 200, { ok: true, qitemId: t.body.qitemId, existing: t.body.existing === true, ...(name ? { waitingFor: name } : {}) });
        }
        // Watch: THIS agent's own screen, read through box-chat's curtain (its seat, never a generic box terminal). Typing comes next.
        // An agent that quit to its shell isn't available to Core, but its pane is there: its terminal opens (Talk says it quit).
        const paneLeft = async () => !a.available && (await seatShell(a.seat).catch(() => null)) === true;   // its pane, or Core's agent-gone reading
        if (what === "terminal") {
          if (!a.available && !(await paneLeft())) return json(res, 200, { ok: false, why: "This agent isn't running." });
          // box-chat's curtain needs a bound conversation; an agent without one (Pi) is read from Core's own transcript tail, the same source.
          const curtain = (x) => x.conversation ? call(viewer, `${x.key}/curtain`, named(x))
            : daemon(`/api/transcripts/${encodeURIComponent(x.seat)}/tail?lines=200`).then((y) => [y.status, typeof y.body?.content === "string" ? { text: stripVT(y.body.content) } : null]);
          let [code, t] = await curtain(a);
          const b = await fresher(code); if (b) { a = b; [code, t] = await curtain(a); }
          // A quit agent's screen may not read through the conversation; its socket draws the screen anyway. Only with a socket: without one
          // the page shows this text, and an empty screen would hide the failed read (CodeRabbit on #5770).
          if ((code !== 200 || typeof t?.text !== "string") && cfg.terminalWs === true && !a.available && await paneLeft()) { code = 200; t = { text: "" }; }
          if (code !== 200 || typeof t?.text !== "string") return json(res, 200, { ok: false, why: t?.reason ?? "This agent's terminal couldn't be read." });
          // No Herdr read here (its status probe waits up to 3 s behind the terminal's attach): the Terminal tab's Herdr button
          // takes its answer from /api/studio/terminal/herdr — the read the Agents page already keeps for a minute — once the terminal
          // is open, so attach never waits for Herdr (#5241).
          // No shell on this machine and the agent has dropped to its shell: watch only (typing "gone"); its socket drops keys and text too.
          // There the page asks again while it types (typingAt), so a tab open in Type goes back to Watch once the agent exits.
          const typing = await typingOf(a.seat), blocked = typing !== "on";
          return json(res, 200, { watch: true, type: cfg.terminalWs === true && !blocked, ...(blocked ? { typing } : {}),
            ...(cfg.noShell === true ? { typingAt: `/api/studio/agents/${encodeURIComponent(a.seat)}/typing` } : {}), ws: cfg.terminalWs === true ? `/api/studio/agents/${encodeURIComponent(a.seat)}/terminal/ws` : null, session: a.seat, text: t.text.slice(-64 * 1024),
            geometry: await geometryOfSeat(a.seat) });
        }
        // Image paste: the picture goes to Core's image route for this seat (with the terminal bearer, which the page
        // never sees), which writes it on the agent's machine and types its path at the prompt. Delivered only when Core says it was typed.
        // Only where this Studio types into its own Core's terminals (a paired machine's agent isn't offered it yet).
        if (what === "terminal-image" && req.method === "POST") {
          if (cfg.terminalWs !== true) return json(res, 409, { ok: false, why: "This Studio can't type into this agent's terminal." });
          if (!a.available) return json(res, 409, { ok: false, why: "This agent isn't running." });
          if (await typingOf(a.seat, { fresh: true }) !== "on") return json(res, 409, { ok: false, why: "This terminal can't take typing right now." });
          let raw; try { raw = await readBody(req, 15 * 1024 * 1024); } catch { return json(res, 413, { ok: false, why: "That picture is too big. The limit is 10 MB." }); }
          let b; try { b = JSON.parse(raw || "{}"); } catch { return json(res, 400, { ok: false, why: "That isn't a picture this can send." }); }
          // The host's own fetch, bounded: a typing guard that never answers must not hold this request open.
          const r = await fetchImpl(`${cfg.daemon}/api/terminal/${encodeURIComponent(a.seat)}/image`, { method: "POST", redirect: "manual",
            headers: { "content-type": "application/json", ...((cfg.terminalBearer || cfg.bearer) ? { authorization: `Bearer ${cfg.terminalBearer || cfg.bearer}` } : {}) },
            body: JSON.stringify({ data: String(b.data ?? "") }), signal: AbortSignal.timeout(TERMINAL_IMAGE_TIMEOUT_MS) }).catch(() => null);
          const out = r ? await r.json().catch(() => null) : null;
          if (r?.status === 200 && out?.delivered === true) return json(res, 200, { delivered: true, path: String(out.path ?? "") });
          if (out?.error === "image_delivery_unconfirmed") return json(res, 409, { ok: false, unconfirmed: true, path: String(out.path ?? ""),
            why: `The picture was saved, but typing its path wasn't confirmed. Check the terminal before trying again: ${String(out.path ?? "")}` });
          // Once the request has left, a lost/unreadable answer cannot prove that Core didn't type. A retry could type twice.
          if (!r || !out || out.inputIssued !== false && !["image_too_large", "image_not_supported", "image_required", "session_not_found"].includes(out.error))
            return json(res, 409, { ok: false, unconfirmed: true, ...(typeof out?.path === "string" && out.path ? { path: out.path } : {}),
              why: `Picture delivery wasn't confirmed. Check the terminal before trying again.${typeof out?.path === "string" && out.path ? ` Saved path: ${out.path}` : ""}` });
          const why = { image_too_large: "That picture is too big. The limit is 10 MB.", image_not_supported: "Only PNG, JPEG, GIF and WebP pictures can be sent.",
            image_required: "That isn't a picture this can send.", session_not_found: "This agent isn't running.",
            // Written, but the typing guard refused the path at the prompt: say where it was saved, never that it didn't arrive.
            image_not_delivered: typeof out?.path === "string" && out.path ? `The picture was saved on ${(a.name || String(a.seat ?? "").split("@")[0] || "the agent")}'s machine but couldn't be typed at its prompt: ${out.path}` : undefined,
          }[out?.error] ?? `The picture didn't reach ${(a.name || String(a.seat ?? "").split("@")[0] || "the agent")}. Try again.`;
          return json(res, r?.status && r.status < 500 ? r.status : 502, { ok: false, why });
        }
        // Whether the open Terminal tab may still type (no shell on this machine: not once the agent's pane has dropped to its shell). Read
        // whatever the roster says of the agent, since Core may already list it as not running.
        // ?fresh=1 (a Restart's confirm-time look) reads the pane now, never the polls' kept reading.
        // With what's in front, read from the pane on every machine (typing is "on" wherever a shell is allowed, without reading it): a page
        // confirms an agent's return from front, never from typing (CodeRabbit on #5770). front is the pane's own reading only: Core's
        // fallback, which typing keeps, may predate a quit, so an unread pane is "unknown" there (the KCBkc follow-up). One tmux read
        // serves both (readPane shares a read in flight).
        if (what === "typing") {
          const fresh = url.searchParams.get("fresh") === "1";
          const [front, shell] = await Promise.all([paneFront(a.seat, { fresh }).catch(() => "unknown"), seatShell(a.seat, { fresh }).catch(() => null)]);
          return json(res, 200, { typing: typingFrom(shell), front });
        }
        // A picture for the Conversation: saved on the agent's machine by Core's image route without typing anything (type: false); its
        // path goes in the person's own message, so the agent's runtime opens it. GET .../picture/<name> reads a saved one back, for the
        // thread to show it. The bearer stays here; the page never sees it.
        if (what === "picture" && req.method === "POST" && !m[3]) {
          let raw; try { raw = await readBody(req, 15 * 1024 * 1024); } catch { return json(res, 413, { ok: false, why: PICTURE_WORDS.tooBig }); }
          let b; try { b = JSON.parse(raw || "{}"); } catch { return json(res, 400, { ok: false, why: PICTURE_WORDS.notOne }); }
          const r = await fetchImpl(`${cfg.daemon}/api/terminal/${encodeURIComponent(a.seat)}/image`, { method: "POST", redirect: "manual",
            headers: { "content-type": "application/json", ...((cfg.terminalBearer || cfg.bearer) ? { authorization: `Bearer ${cfg.terminalBearer || cfg.bearer}` } : {}) },
            body: JSON.stringify({ data: String(b.data ?? ""), type: false }), signal: AbortSignal.timeout(TERMINAL_IMAGE_TIMEOUT_MS) }).catch(() => null);
          const out = r ? await r.json().catch(() => null) : null;
          if (r?.status === 200 && out?.saved === true && typeof out.path === "string") return json(res, 200, { ok: true, path: out.path, name: out.path.split(/[\\/]/).pop() });
          const why = { image_too_large: PICTURE_WORDS.tooBig, image_not_supported: PICTURE_WORDS.kinds, image_required: PICTURE_WORDS.notOne, session_not_found: "This agent isn't running." }[out?.error]
            ?? (r && r.status === 404 ? PICTURE_WORDS.older((a.name || String(a.seat ?? "").split("@")[0] || "the agent")) : PICTURE_WORDS.didntReach((a.name || String(a.seat ?? "").split("@")[0] || "the agent")));
          return json(res, r?.status && r.status < 500 ? r.status : 502, { ok: false, why });
        }
        if (what === "picture" && req.method === "GET" && m[3]) {
          const r = await fetchImpl(`${cfg.daemon}/api/terminal/${encodeURIComponent(a.seat)}/image/${encodeURIComponent(m[3])}`, { redirect: "manual",
            headers: (cfg.terminalBearer || cfg.bearer) ? { authorization: `Bearer ${cfg.terminalBearer || cfg.bearer}` } : {}, signal: AbortSignal.timeout(15000) }).catch(() => null);
          const type = r?.headers?.get?.("content-type") ?? "";
          if (!r || r.status !== 200 || !/^image\/(png|jpeg|gif|webp)$/.test(type)) return json(res, 404, { ok: false, why: "That picture isn't there any more." });
          const bytes = Buffer.from(await r.arrayBuffer());
          res.writeHead(200, { "content-type": type, "content-length": bytes.length, "cache-control": "private, max-age=3600", "x-content-type-options": "nosniff", ...SEC });
          return res.end(bytes);
        }
        // The pane size alone: the Terminal tab polls it while open, so a resize of the agent's real terminal reaches the view.
        if (what === "terminal-size") {
          if (!a.available && !(await paneLeft())) return json(res, 200, { ok: false, why: "This agent isn't running." });
          return json(res, 200, { geometry: await geometryOfSeat(a.seat) });
        }
        if (what === "conversation") {
          // The read is made as the same caller the send is (box-chat answers with the address this viewer's sends are marked with), so
          // the viewer's own Studio sends read "You" (asSender).
          await asSender(req, viewer);
          // A page back through the current conversation (?before, ?after, ?generation): the window ending at before, as the earlier routes.
          const look = searchAsk(url.searchParams), fwd = look === undefined ? forwardAsk(url.searchParams) : undefined;
          if (look === null || fwd === null) return json(res, 400, { ok: false, why: PLACE_UNREADABLE });
          const back = look || fwd || pageBack(url.searchParams);
          if (!back) return json(res, 400, { ok: false, why: PLACE_UNREADABLE });
          let [code, c] = await call(viewer, a.key, { headers: { "x-openrig-conversation": a.conversation ?? "" }, ...named(a), ...back });
          const b = await fresher(code); if (b) { a = b; [code, c] = await call(viewer, a.key, { headers: { "x-openrig-conversation": a.conversation ?? "" }, ...named(a), ...back }); }
          // A page back's answer is the earlier routes' shape: its refusal keeps the code (the page tells a change from a passing failure),
          // and it carries no Send facts (the thread's own read does).
          if (look) return json(res, 200, searchAnswer(code, c));
          if (fwd) return json(res, 200, forwardAnswer(code, c, await labelsFor(await viewerKey(req), req), back));
          if (back.before !== undefined) return json(res, 200, code !== 200 ? { ok: false, why: c?.reason ?? "The conversation couldn't be read.", ...codeOf(c) }
            : !confirmsPage(back, c) ? (noToken(c) ? unconfirmedPage(markKnown(chatMessages(c.messages, await labelsFor(await viewerKey(req), req)))) : { ...UNCONFIRMED_PAGE })
            : { ok: true, ...windowFacts(c), messages: markKnown(chatMessages(c.messages, await labelsFor(await viewerKey(req), req))) });
          // box-chat's can't-confirm answer carries terminal:true: its reason is the whole sentence, and the page offers the
          // agent's Terminal.
          if (code !== 200) return json(res, code, { ok: false, why: c?.reason ?? "The conversation couldn't be read.", ...(c?.terminal === true ? { terminal: true } : {}) });
          // "You" only from an address box-chat resolved from THIS viewer's own human binding. A bare workspace address (the customer seat)
          // is never anyone's "You": the local page sends as it.
          const key = await viewerKey(req), va = typeof c?.viewer?.address === "string" ? c.viewer.address : "";
          const trusted = !!va && !!c.viewer.human?.address && c.viewer.human.address === va;
          if (key) { if (trusted) sendsAs.set(key, va); else sendsAs.delete(key); }
          return json(res, 200, { canSend: cfg.writes, ...(cfg.writes ? {} : { why: "Sending to agents isn't turned on for this machine." }), ...windowFacts(c), messages: await markNotices(chatMessages(c.messages, await labelsFor(key, req))) });
        }
        // Conversation continuity (Core's reads through box-chat): the boundary facts for this agent's Conversation, and
        // one earlier session's messages, read on request and kept apart from the current thread (the page's send matching never sees them).
        if (what === "sessions") {
          return json(res, 200, sessionsAnswer(...await call(viewer, `${a.key}/sessions`, named(a))));
        }
        if (what === "earlier") {
          const sid = url.searchParams.get("session") ?? "";
          if (!/^[A-Za-z0-9_-]{1,64}$/.test(sid)) return json(res, 404, { ok: false, why: "That earlier session isn't this agent's." });
          const look = searchAsk(url.searchParams), fwd = look === undefined ? forwardAsk(url.searchParams) : undefined;
          if (look === null || fwd === null) return json(res, 400, { ok: false, why: PLACE_UNREADABLE });
          const back = look || fwd || pageBack(url.searchParams);
          if (!back) return json(res, 400, { ok: false, why: PLACE_UNREADABLE });
          const [code, c] = await call(viewer, `${a.key}/earlier/${sid}`, { ...named(a), ...back });
          return json(res, 200, look ? searchAnswer(code, c) : fwd ? forwardAnswer(code, c, null, back) : earlierAnswer(code, c, back));
        }
        // A message the agent's typing guard is holding (before it was typed): Cancel retires it, and it's never sent. "Send as a queue
        // request instead" ({ as: "request", text }) retires it first, so it can't also be typed later, then files the same words as one queue row
        // to this seat, which the agent picks up from its queue even while its input holds a draft. Core retires only a message it still
        // holds: 404 is not this seat's (or gone); 409 is any other refusal, so the message's own record says what became of it.
        if (what === "held" && req.method === "POST") {
          let b; try { b = JSON.parse(await readBody(req) || "{}"); } catch { return json(res, 400, { ok: false, why: "Not a valid message." }); }
          const heldId = String(b?.heldId ?? ""), asRequest = b?.as === "request", text = String(b?.text ?? "").trim();
          if (!HELD_ID.test(heldId)) return json(res, 400, { ok: false, why: "That isn't a held message." });
          if (asRequest && (!text || text.length > 4000)) return json(res, 400, { ok: false, why: "That message can't go in the queue." });
          if (asRequest && !cfg.writes) return json(res, 403, { ok: false, why: "Sending to agents isn't enabled on this machine yet." });
          // Recorded as the person acting here (the places' rule), in the request and in the retire's reason.
          const acting = await actingAs(req);
          const who = askActorOf({ ...acting, entityId: acting.viewId, unattributed: acting.unregistered && acting.viewId === UNATTRIBUTED_VIEW });
          const actedBy = actedByOf(acting, who);
          const reason = (asRequest ? `Sent as a queue request instead, from Studio, by ${who}.` : `Cancelled in Studio before it was typed, by ${who}.`).slice(0, 200);
          const r = await daemonPost(`/api/seat/retire-held-message/${encodeURIComponent(a.seat)}/${heldId}`, { reason });
          const requestId = `qitem-held-${heldId.slice("guard-send-".length)}`;
          // Core's own 404 names the held message; a Core without the route answers a bare 404, which isn't "gone".
          if (r.status === 404 && typeof r.body?.error === "string") return json(res, 404, { ok: false, why: "It's no longer waiting." });
          if (r.status === 404) return json(res, 502, { ok: false, why: "This computer's OpenRig can't do that for a held message yet." });
          // 409 is any retire Core refused (a message no longer held, or a target it can't resolve), not only one that went: its own state
          // says which, and otherwise Core's own reason is kept.
          // Core's own words go to this host's log, never the page: the page says what the record shows. Only delivered is final: Core's own held
          // retry moves a message through pending, sending and failed and back to retained, so those (and a record that can't be read) keep the
          // bubble, Waiting. Indeterminate (a send whose landing isn't known) may be on its way.
          if (r.status === 409) {
            const e = await daemon(`/api/seat/held-messages/${encodeURIComponent(a.seat)}?id=${encodeURIComponent(heldId)}`).catch(() => null);
            const state = e?.status === 200 ? String(e.body?.entry?.deliveryState ?? "") : "";
            console.error(`studio-ui held: ${heldId} on ${a.seat} wasn't retired (Core: ${String(r.body?.error ?? r.status).slice(0, 200)}); its record says ${state || "nothing readable"}`);
            if (state === "delivered") return json(res, 409, { ok: false, went: true });
            if (state === "indeterminate") return json(res, 409, { ok: false, onWay: true });
            return json(res, 409, { ok: false, unknown: true });
          }
          // A retire that timed out may have happened: trying again is safe (Core answers an already-retired message the same, and the request's
          // id comes from the held message's).
          if (r.status !== 200) return json(res, 502, { ok: false, why: asRequest ? "It couldn't be put in the queue just now." : "It couldn't be cancelled just now." });
          // Core answers a message retired before this (by another tab, a conversion whose answer was lost, or the CLI) with that earlier
          // retirement unchanged: its reason says what happened, so a Cancel never says "cancelled" for one that was sent as a queue request.
          const earlier = String(r.body?.entry?.retirementReason ?? "");
          if (!asRequest) {
            const q = await daemon(`/api/queue/${requestId}`).catch(() => null);
            if (q?.status === 200) return json(res, 200, { ok: true, converted: true, request: requestId });
            if (q?.status !== 404 || q.body?.error !== "qitem_not_found" || heldConverting.has(heldId))
              return json(res, 502, { ok: false, retired: true, unknown: true });
            if (earlier.startsWith("Sent as a queue request instead")) {
              if (heldRefused.has(heldId)) return json(res, 502, { ok: false, retired: true });
              return json(res, 502, { ok: false, retired: true, unknown: true });
            }
            if (!earlier || earlier === reason) return json(res, 200, { ok: true });
            return json(res, 200, { ok: true, taken: true });
          }
          // This attempt is the one that counts now: an earlier refusal no longer settles a Cancel, and one on its way keeps it "not confirmed".
          heldRefused.delete(heldId); heldConverting.set(heldId, (heldConverting.get(heldId) ?? 0) + 1);
          const attempt = ++heldAttempts;
          if (heldLatest.size >= 500 && !heldLatest.has(heldId)) heldLatest.clear();
          heldLatest.set(heldId, attempt);
          let q;
          try {
            q = await daemonPost("/api/queue/create", { body: text, destinationSession: a.seat, sourceSession: who, qitemId: requestId,
              summary: text.split("\n")[0].slice(0, 120), nudge: true, tags: [ASK_TAG, ...(actedBy ? [actedByTag(actedBy)] : [])] });
          } finally {
            const n = (heldConverting.get(heldId) ?? 1) - 1;
            if (n > 0) heldConverting.set(heldId, n); else heldConverting.delete(heldId);
          }
          const qid = typeof q.body?.qitemId === "string" ? q.body.qitemId : typeof q.body?.qitem?.qitemId === "string" ? q.body.qitem.qitemId : null;
          if (q.status === 200 || q.status === 201) return json(res, 200, { ok: true, request: qid });
          // Already filed for this held message by someone else (another person's tab): it's in the queue.
          if (q.status === 409 && (q.body?.error === "qitem_id_reuse" || q.body?.code === "qitem_id_reuse")) return json(res, 200, { ok: true, request: requestId });
          // A timeout or a 5xx may still have filed it: never "sent", never words back (a second try could file it twice).
          if (!q.status || q.status >= 500) {
            heldRefused.delete(heldId);   // maybe filed: no earlier refusal settles it any more
            return json(res, 502, { ok: false, retired: true, unknown: true, why: "We couldn't confirm it went in the queue. Check its queue in Work before you send it again." });
          }
          // Retired but refused: it won't be typed and no request exists, so the page keeps the words, Not sent, with a Retry that files this same
          // request again. Recorded (unless another conversion from here is still on its way), so a Cancel from another tab can tell this settled
          // refusal from a request still being filed.
          // Only the latest conversion's refusal, with none other on its way, settles it. An older one answering after a newer one started (which
          // may have filed it, or timed out and so is "couldn't confirm") records nothing, and its own tab reads "couldn't confirm" too.
          if (heldConverting.has(heldId) || heldLatest.get(heldId) !== attempt)
            return json(res, 502, { ok: false, retired: true, unknown: true, why: "We couldn't confirm it went in the queue. Check its queue in Work before you send it again." });
          markRefused(heldId);
          return json(res, 502, { ok: false, retired: true, why: "It wasn't put in the queue." });
        }
        if (what === "send" && req.method === "POST") {
          // Attribution (asSender): this computer's owner on its own page (the configured customer caller), or behind a door the admitted
          // person; the browser's person pick is a view.
          await asSender(req, viewer);
          if (theDoor && !viewer.human?.address) return json(res, 409, { ok: false, why: viewer.human?.reason ?? NO_SENDER });
          let b; try { b = JSON.parse(await readBody(req) || "{}"); } catch { return json(res, 400, { ok: false, why: "Not a valid message." }); }
          const text = String(b.text ?? "").trim(); if (!text) return json(res, 400, { ok: false, why: "Write a message first." });
          // "Ask about this": one reference line the agent can act on, then the person's words; no new thread.
          const ab = b.about && /^qitem-[A-Za-z0-9-]{8,80}$/.test(String(b.about.item ?? "")) ? b.about : null;
          // A proposed Work slice or release: its folder, as an absolute path the agent can open, inside one of
          // this Studio's roots.
          const kind = !ab && ["slice", "release"].includes(b.about?.kind) ? b.about.kind : null;
          const slice = kind ? absOfRoot(b.about.folder?.root, b.about.folder?.path) : null;
          const oneLine = (t, n) => String(t ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, n);
          const line = ab ? `About ${ab.ref ? String(ab.ref).slice(0, 20) + " " : ""}(${ab.item})${ab.title ? ": " + String(ab.title).slice(0, 160) : ""}\n\n`
            : slice ? `About proposed ${kind} (${slice})${oneLine(b.about.title, 160) ? ": " + oneLine(b.about.title, 160) : ""}\n\n` : "";
          if ((line + text).length > 4000) return json(res, 400, { ok: false, why: `This message is too long. The limit is 4,000 characters${ab ? ", including an attached item" : slice ? ", including the proposal's folder" : ""}. Shorten it and try again.` });
          const [code, s] = await call(viewer, a.key, { method: "POST", body: { text: line + text, request_id: randomUUID().replace(/-/g, ""), conversation: a.conversation ?? null }, ...named(a) });   // null, never dropped by JSON: a first send names no conversation
          if (code === 200) return json(res, 200, { delivered: s.delivery === "delivered" || s.delivery === "verified", outcome: s.delivery });
          if (code === 503 && s?.result === "unknown") return json(res, 200, { delivered: false, unknown: true, why: s.reason });
          // Held by the agent's typing guard (box-chat's 409 held): why, whether Core types it by itself once the agent's input clears
          // (waits), and the held message's id, so the page can say so instead of "Not sent", and let the person cancel it.
          if (code === 409 && s?.result === "held") {
            return json(res, 409, { ok: false, held: true, why: s.reason ?? "Not sent.", waits: s.waits === true, ...(line ? { about: line } : {}),
              ...(typeof s.code === "string" ? { code: s.code } : {}), ...(typeof s.heldId === "string" && HELD_ID.test(s.heldId) ? { heldId: s.heldId } : {}) });
          }
          await fresher(code);   // nothing was sent; the next Send uses the refreshed binding
          // Core refuses a send while the seat is at its own prompt (needs-input, e.g. a selection_prompt). The page says
          // where to answer it instead of only "waiting for input".
          const waiting = code === 409 && (s?.needsInput === true || /needs[-_ ]?input|selection[-_ ]prompt|waiting for input/i.test(`${s?.result ?? ""} ${s?.code ?? ""} ${s?.reason ?? ""}`));
          // Asleep, and this computer's OpenRig refused rather than woke it (it wakes a seat only for queue work yet): said as such, with the
          // queue request that does wake it, and that updating lets messages wake it too. Only Core's own idle stop reads asleep (the last served
          // roster's about.sleep); any other refusal is said as before. What it was about goes back too, for that queue request.
          // The served roster can be older than this refusal (started since, then stopped by a person), so its asleep is confirmed from Core now;
          // unread now, the refusal says Studio couldn't check, never the upgrade advice (CodeRabbit on #5747).
          const servedAsleep = code === 409 && !waiting && agentsServed.good?.agents?.find((x) => x.id === id)?.about?.sleep?.state === "asleep";
          const asleepNow = servedAsleep ? await seatAsleepNow(a.seat) : false;
          if (asleepNow === true) return json(res, 409, { ok: false, asleep: true, cantWake: true, update: true, ...(line ? { about: line } : {}), why: s?.reason ?? "Not sent." });
          if (asleepNow === null) return json(res, code, { ok: false, why: `${s?.reason ?? "Not sent."} Studio couldn't check whether it's asleep right now.` });
          return json(res, code, { ok: false, why: s?.reason ?? "Not sent.", ...(waiting ? { waiting: true } : {}) });
        }
        // A message to a sleeping agent its computer can't wake from a message yet: one queue request (which does wake it), sent as this
        // computer's person (actorOf). The page's id makes a retry file the same request, never a second.
        if (what === "wake-request" && req.method === "POST") {
          // A write like any message to an agent: none where this Studio makes no changes (CodeRabbit on #5747).
          if (cfg.writes !== true) return json(res, 403, { ok: false, why: "Sending to agents isn't turned on for this machine." });
          let b; try { b = JSON.parse(await readBody(req) || "{}"); } catch { return json(res, 400, { ok: false, why: "Not a valid message." }); }
          const text = String(b?.text ?? "").trim(), rid = String(b?.id ?? "");
          if (!text || text.length > 4000 || !/^[a-f0-9]{16,40}$/.test(rid)) return json(res, 400, { ok: false, why: "That message can't go in the queue." });
          // Recorded as the person acting here, as a held message's conversion is: someone admitted with no person of their own goes as the
          // terminal's person, with who acted beside it (door.md; CodeRabbit on #5747).
          const acting = await actingAs(req);
          const who = askActorOf({ ...acting, entityId: acting.viewId, unattributed: acting.unregistered && acting.viewId === UNATTRIBUTED_VIEW });
          const actedBy = actedByOf(acting, who);
          const qitemId = `qitem-wake-${rid}`;
          const q = await daemonPost("/api/queue/create", { body: text, destinationSession: a.seat, sourceSession: who, qitemId,
            summary: text.split("\n")[0].slice(0, 120), nudge: true, tags: [ASK_TAG, ...(actedBy ? [actedByTag(actedBy)] : [])] }).catch(() => ({ status: 0, body: null }));
          // A retry with the same id from the same person to the same seat gets Core's stored row back (200/201): filed once. Core's 409 for a
          // repeated id is another party's, so it's never a delivery (CodeRabbit on #5747).
          if (q.status === 200 || q.status === 201) return json(res, 200, { ok: true, request: qitemId });
          // Core's 409 for a repeated id another party holds: its one real route is the seat's address changing between tries, with a row already
          // filed under the old one, so it may be in a queue: unconfirmed, as a missing answer is (review on #5747).
          const reused = q.status === 409 && (q.body?.error === "qitem_id_reuse" || q.body?.code === "qitem_id_reuse");
          if (!q.status || q.status >= 500 || reused) return json(res, 502, { ok: false, unknown: true, why: "We couldn't confirm it went in the queue. Check its queue in Work before you send it again." });
          // Core's definite refusal is a refusal (409), so the page keeps its words and the way to try again; only no answer or Core's 5xx is
          // unknown (CodeRabbit on #5747).
          return json(res, 409, { ok: false, why: "It wasn't put in the queue." });
        }
      }
      // No Files host: the roots read is an ordinary answer, 200 with the plain reason (no 503 in the browser console); the
      // Files place reads ok:false either way. Any other files route still refuses with 503.
      // A conversation's file mention ("index.html") is the agent's own: resolved from its working folder (Core's seat cwd), within the
      // most specific Files root that holds it, never from the first root (a result read "(not
      // available)"). The root's containment is checked as before; an unknown seat or a folder outside every root changes nothing.
      if (p === "/api/studio/files/resolve" && files && url.searchParams.get("seat") && !url.searchParams.get("root")) {
        const at = seatFolder(cfg.roots, await seatCwdOf(daemon, cfg, String(url.searchParams.get("seat"))).catch(() => null));
        if (at) { url.searchParams.set("root", at.root); url.searchParams.set("path", at.path ? `${at.path}/.` : "."); }
      }
      // A paired machine's shared folder ("m:<machine>:<folder>") through the files bridge, used as this machine's own folders are: tree,
      // read (and an earlier version by ?rev=), versions, the bytes, and a save (places/machinefiles.mjs, through this Core and its
      // host link to that machine's Core). A save names who made it, from this Studio's sign-in, as a save here does. Search stays each
      // machine's own.
      const mfAt = machineRootOf(url.searchParams.get("root") ?? ""), mfRoot = mfAt ? String(url.searchParams.get("root")) : null;
      // Another machine's page at its own address (page/<m:root>/<path>, as this machine's pages are): the same bytes as its raw, so the
      // page's relative links (style.css, img/a.png) land beside it on that machine. Read only; its HTML is sandboxed as any foreign bytes.
      const mfPage = (() => {
        if (!p.startsWith("/api/studio/files/page/")) return null;
        try { const segs = p.slice("/api/studio/files/page/".length).split("/").map(decodeURIComponent), at = machineRootOf(segs[0] ?? "");
          return at ? { at, root: String(segs[0]), rel: segs.slice(1).join("/") } : null; } catch { return null; }
      })();
      if (mfPage) {
        const mf = await placeFor("machinefiles");
        if (req.method !== "GET" || typeof mf !== "function") return json(res, req.method !== "GET" ? 405 : 404, { ok: false, why: "That isn't in this machine's files." });
        const asRaw = Object.create(req, { url: { value: `/api/studio/files/raw?${new URLSearchParams({ root: mfPage.root, path: mfPage.rel })}` } });
        const done = await mf(asRaw, res, { path: `/${encodeURIComponent(mfPage.at.machine)}/raw`, daemon: mfCore, json: (code, obj) => json(res, code, obj), bytes: (r, rel) => sendBytes(res, r, rel, { foreign: true }),
          mirror: cfg.mirrors?.[mfPage.root] ?? null,
          noBytes: (/** @type {number} */ status) => { res.writeHead(status, SEC); res.end(); } });
        if (done !== false) return;
        return json(res, 404, { ok: false, code: "outside_files", why: "That isn't in this machine's files." });
      }
      // A save names its folder in its body: read it once here, and hand it on to this machine's Files when it isn't another machine's.
      let writeBody;
      if (p === "/api/studio/files/write" && req.method === "POST") {
        try { writeBody = JSON.parse(await readBody(req, WRITE_BODY_MAX) || "{}"); } catch (e) {
          const big = String(/** @type {any} */ (e)?.message) === "too large";
          return json(res, big ? 413 : 400, { ok: false, why: big ? WRITE_TOO_LONG : "That edit couldn't be read." });
        }
        const at = machineRootOf(String(writeBody?.root ?? ""));
        if (at) {
          const mf = await placeFor("machinefiles");
          if (typeof mf !== "function") return json(res, 404, { ok: false, why: "That isn't in this machine's files." });
          const a = await actorOf(req).catch(() => null);
          const by = a?.id ? { person: a.id } : null;
          const done = await mf(req, res, { path: `/${encodeURIComponent(at.machine)}/write`, daemon: mfCore, json: (code, obj) => json(res, code, obj), by,
            body: writeBody });
          if (done !== false) return;
        }
      }
      const mfVerb = mfRoot ? p.slice("/api/studio/files/".length) : "";
      if (mfRoot && ["tree", "read", "versions", "raw"].includes(mfVerb)) {
        const mf = await placeFor("machinefiles"), machine = mfAt.machine;
        if (req.method !== "GET" || typeof mf !== "function") return json(res, req.method !== "GET" ? 405 : 404, { ok: false, why: "That isn't in this machine's files." });
        const done = await mf(req, res, { path: `/${encodeURIComponent(machine)}/${mfVerb}`, daemon: mfCore, json: (code, obj) => json(res, code, obj), bytes: (r, rel) => sendBytes(res, r, rel, { foreign: true }),
          mirror: mfVerb === "raw" && mfRoot ? cfg.mirrors?.[mfRoot] ?? null : null,
          noBytes: (/** @type {number} */ status) => { res.writeHead(status, SEC); res.end(); } });
        if (done !== false) return;
      }
      if (mfRoot && p.startsWith("/api/studio/files/")) return json(res, req.method === "GET" ? 404 : 405, { ok: false, code: "outside_files", why: "That isn't done on another machine's files from here." });
      // roots?host=<machine>: that paired machine's shared folders, as "m:<machine>:<folder>" ids an app then reads with tree and read. A
      // bare roots read is unchanged: this machine's own folders (the Files place lists the paired machines itself).
      const mfHost = p === "/api/studio/files/roots" ? url.searchParams.get("host") : null;
      if (mfHost) {
        const mf = await placeFor("machinefiles");
        if (req.method !== "GET" || typeof mf !== "function" || !MACHINE_ID.test(mfHost)) return json(res, 404, { ok: false, why: "That machine isn't connected to this Studio." });
        const done = await mf(req, res, { path: `/${mfHost}/roots`, daemon: mfCore, json: (code, obj) => json(res, code, obj) });
        if (done !== false) return;
      }
      // none: true says outright that no folder is shared here (the Files place's line for a Studio with other machines paired), never
      // matched from the words.
      // A Files edit names who made it: the actor, else nobody (unknown); never anything the browser sent.
      if (files && p === "/api/studio/files/write" && req.method === "POST") {
        const a = await actorOf(req).catch(() => null);
        return files(req, res, url, { by: a?.id ? { person: a.id } : null, body: writeBody });
      }
      if (p.startsWith("/api/studio/files/")) return files ? files(req, res, url) : json(res, p === "/api/studio/files/roots" ? 200 : 503, { ok: false, why: NO_FOLDERS, ...(p === "/api/studio/files/roots" ? { none: true } : {}) });
      // No apps runtime on this Studio: nothing answers the agents' sign-ins and Tailscale (/api/signin*). Said outright (kind), so Sign-ins
      // reads it as not set up here, never as a read that failed.
      if (!cfg.sdkRuntime && /^\/api\/signin(?:\/|$)/.test(p)) return json(res, 404, { ok: false, why: "Not a Studio route.", kind: SIGNIN_UNSET });
      return json(res, 404, { ok: false, why: "Not a Studio route." });
    } catch (e) { return json(res, 500, { ok: false, why: "This machine hit a problem." }); }
  };
  // In all-rigs mode the typing socket confirms its seat with a fresh scoped lookup (the lead rig plus that seat's rig),
  // never a shared snapshot that may carry another rig's minutes-old nodes. Single-rig reads fresh as before.
  const terminal = terminalUpgrade(cfg, (viewer, id) => {
    const a = cfg.agentRigs === "all" ? agentsList?.find((x) => x.seat === id) : null;
    return a ? roster(viewer, { key: a.key, seat: id }) : roster(viewer);
  }, undefined, pairedSeat, pairedTyping, cfg.noShell === true ? async (/** @type {string} */ seat) => (await seatShell(seat, { fresh: true }).catch(() => null)) !== false : null);   // the default connect (`net` here is the network module)
  const team = teamUpgrade(cfg), shell = shellUpgrade(cfg);
  // Every upgrade passes the same Funnel check first (door); a refusal closes before any handshake.
  handler.upgrade = async (req, socket, head) => {
    socket.on("error", () => socket.destroy());   // a reset mid-upgrade never crashes the host
    // An agent opens apps over plain requests only: no terminal, no Herdr socket, no shell.
    if (isAgentRequest(req)) { try { socket.end("HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-length: 0\r\n\r\n"); } catch { socket.destroy(); } return; }
    if (!(await door(req))) { try { socket.end(`HTTP/1.1 403 Forbidden\r\n${req.openrigRefusal ? `x-openrig-refused: ${req.openrigRefusal}\r\n` : ""}connection: close\r\ncontent-length: 0\r\n\r\n`); } catch { socket.destroy(); } return; }
    // Every live connection goes through the door too, and stays open only while the principal's sign-in lasts (holdSession); the local
    // socket's skip it, as its requests do.
    if (theDoor && !fromLocalSocket(req)) {
      const principal = await admitUpgrade(theDoor, req, socket, head, doorMs);
      if (!principal) return;
      if (!holdSession(socket, principal)) return refuseSocket(socket, "403 Forbidden");
      req.openrigPrincipal = principal;
    }
    return upgradeAdmitted(req, socket, head);
  };
  const upgradeAdmitted = (req, socket, head) => {
    const p = new URL(req.url, "http://x").pathname;
    if (cfg.noShell === true && p === "/terminal/ws") return refuseSocket(socket, "404 Not Found", { door: false });   // not the door's refusal: there's no shell here
    return p === "/team/ws" ? team(req, socket, head) : p === "/terminal/ws" ? shell(req, socket, head) : terminal(req, socket, head);
  };
  // Needs you reaches the person (needs-notify.mjs): with Core's network binding, the questions waiting on this machine's person are mailed
  // to the network's owner through the hub. Started with the listening server (handler.needsNotify.start()), never in a test's host.
  let stopNotify = () => {};
  const needsNotify = { start: () => {
    // The mirror's own network copies stay bookkeeping in Work whatever the notify loop does (needsNotify: false included).
    loadMirrored(cfg);
    // The mirror runs inside the notify loop: needsNotify: false turns both off, said once at start so needsMirror: true isn't silently idle.
    if (cfg.needsNotify === false && mirrorOn(cfg)) console.error("studio-ui: needsMirror is on but needsNotify is false, so the box's questions aren't copied to the network's Needs you");
    if (cfg.needsNotify === false || !coreNet || typeof net?.notifyOwner !== "function" || !cfg.dataDir) return;
    stopNotify = startNotify({ cfg, get: (p) => daemon(p), post: (p, b) => daemonPost(p, b), net, prompts: () => promptsOf((p) => daemon(p)), mirror: mirrorOn(cfg) }); }, stop: () => stopNotify() };
  // The preview slots' own listeners. Note: they are NOT behind the door. A door admits requests to Studio's own origins; a slot is a
  // separate origin that serves the team's own app. What guards a slot instead: it serves nothing without
  // its own HttpOnly cookie, which it gives only for a 2-minute HMAC ticket bound to that slot and preview, and a ticket comes only from
  // /api/studio/previews/<id>/open, which IS behind the door. A slot also listens on 127.0.0.1 only. On top of that, the same Funnel
  // marker refusal as Studio's, and while Studio is shared through Funnel where the marker can't guard (exposed), nothing at all.
  handler.previewGuard = (req) => (req.headers?.[FUNNEL_MARKER] !== undefined ? PUBLIC_WORDS.api : exposed().length ? EXPOSED_WORDS.api : null);
  handler.door = door; handler.reach = reach; handler.pressDuties = duties; handler.needsNotify = needsNotify; handler.notesReminder = notesReminder; handler.previews = previews; handler.close = () => { reach.stop(); duties.stop(); needsNotify.stop(); previews.close(); if (theDoor) Promise.resolve().then(() => theDoor.close()).catch(() => {}); notesReminder.stop(); };
  return handler;
}


/** A request's answer that failed after it started (a streamed body that broke once its headers were out, say) ends that request alone:
 *  a 500 when nothing was sent yet, else the connection closes. Never the host: Node exits on an unhandled rejection, so one app page's
 *  stalled stream took the whole Studio down until its service manager restarted it. @param {any} res */
function endFailed(res) {
  if (res.headersSent) { res.destroy(); return; }
  try { json(res, 500, { ok: false, why: "This machine hit a problem." }); } catch { res.destroy(); }
}
/** `fn` for a server event, with whatever it throws or rejects handed to `failed` instead of the process. @param {Function} fn @param {(...a: any[]) => void} failed */
const kept = (fn, failed) => (/** @type {any[]} */ ...a) => { try { Promise.resolve(fn(...a)).catch(() => failed(...a)); } catch { failed(...a); } };

/** Puts the host on a server, with the Funnel check (door) on EVERY event: requests, upgrades, Expect: 100-continue, other expectations and CONNECT (gate every server event). */
export function attachHost(server, handler) {
  server.once("close", () => handler.close?.());
  server.on("request", kept(handler, (_req, res) => endFailed(res)));
  if (handler.upgrade) server.on("upgrade", kept(handler.upgrade, (_req, socket) => socket.destroy()));
  server.on("checkContinue", kept(async (req, res) => {
    if (handler.door && !(await handler.door(req))) {
      res.writeHead(403, { "content-type": "application/json", connection: "close", ...(req.openrigRefusal ? { "x-openrig-refused": req.openrigRefusal } : {}) });
      const pub = req.openrigRefusal === "public", exp = req.openrigRefusal === "exposed";
      return res.end(JSON.stringify(pub ? { ok: false, why: PUBLIC_WORDS.api, reason: "public_without_signin" }
        : exp ? { ok: false, why: EXPOSED_WORDS.api, reason: "funnel_without_signin" } : { ok: false, why: "This machine isn't open here." }));
    }
    res.writeContinue(); return handler(req, res);
  }, (_req, res) => endFailed(res)));
  server.on("checkExpectation", (req, res) => { res.writeHead(417, { connection: "close" }); res.end(); });
  server.on("connect", (req, socket) => { socket.on("error", () => socket.destroy()); try { socket.end("HTTP/1.1 405 Method Not Allowed\r\nconnection: close\r\ncontent-length: 0\r\n\r\n"); } catch { socket.destroy(); } });
  return server;
}

// The registered apps' own pages and calls, from the SDK runtime, behind this origin (surfaces are same-origin
// pages that call their provider's verbs; never frame them cross-origin). Only for the owner; writes need Studio's own page, as above.
// Plus the few root-level files the shipped app pages load by absolute path (/signal.js came back as Studio's own page,
// a module MIME error). An exact list, never a pattern: Studio's own routes stay Studio's. /team/ (Herdr) and /terminal/ (the Terminal
// app's ttyd) are the SDK's terminal pages; their sockets go through teamUpgrade and shellUpgrade.
// /annotations.js and /annotations.css are the SDK's annotation layer, which Apps mounts over the open app (web/places/apps/annotations-host.mjs).
export const SDK_ROOT_FILES = Object.freeze(["/signal.js", "/file-viewer.js", "/annotations.js", "/annotations.css", "/surfaces.json", "/canvas-license.json"]);
// /api/studio/place is the SDK's (it holds the verified role, the label, the account link and the desktop): Apps pages framed here ask for
// it (Files, Desktop, Connections, Home), so it goes to the SDK like the rest of its API. Every other /api/studio/* is ours, and so are
// /api/places/* and Live's /api/live/* (answered below the SDK check, so they must never match it).
export const SDK_PATH = /^\/(team\/|terminal\/|surfaces\/[A-Za-z0-9._-]+\.html|vendor\/|[a-z0-9-]+-assets\/|api\/(?:studio\/place$|(?!(?:studio|places|live)\/))|(?:signal|file-viewer|annotations)\.js$|annotations\.css$|(?:surfaces|canvas-license)\.json$)/;
// Request headers a forward may carry: plain request metadata only. x-openrig-conversation is a conversation key, not an identity.
export const SDK_FORWARD = ["accept", "accept-language", "content-type", "range", "if-none-match", "if-modified-since", "origin", "x-openrig-conversation"];
// Behind a door the SDK loads the same door and asks it again (contract/server-hooks.md), so the credentials a door reads go on too: the
// browser's cookie and Authorization, and x-openrig-signin (the signed pass a sign-in proxy in front of the machine adds, in the SDK's
// public sign-in contract), nothing else. Without a door, never: the loopback SDK takes no one's credentials.
export const DOOR_CREDENTIALS = Object.freeze(["cookie", "authorization", "x-openrig-signin"]);
export const SDK_DOOR_FORWARD = Object.freeze([...SDK_FORWARD, ...DOOR_CREDENTIALS]);
/** Headers for a forward, from an allowlist: one string value per allowed name (a repeated header is dropped, never joined). */
export function forwardHeaders(req, allow) {
  const out = {}, distinct = req.headersDistinct || {};
  for (const k of allow) {
    const all = distinct[k] ?? (req.headers[k] == null ? [] : [req.headers[k]].flat());
    if (all.length === 1 && typeof all[0] === "string") out[k] = all[0];
  }
  return out;
}

/** The upstream answer's headers to pass on, from an allowlist. Node's fetch DECODES a gzip/deflate/br answer (it asks for one by default,
 *  whatever the client sent), so an encoded answer's content-length and content-range describe bytes this host never sends: passed on, the
 *  browser stops at the compressed length (ttyd's gzip index.html arrived as its title only, a blank /team/). The decoded
 *  body goes out without them (chunked). */
export function passHeaders(r, keys) {
  const decoded = Boolean(r.headers.get("content-encoding")), out = {};
  for (const k of keys) { if (decoded && (k === "content-length" || k === "content-range")) continue; const v = r.headers.get(k); if (v) out[k] = v; }
  return out;
}

/** An agent's app request (agentWrite): /api/studio/agent-write/<app>/<drive|focus|annotations>, and where each goes in the apps runtime. */
export const AGENT_WRITE = /^\/api\/studio\/agent-write\/([a-z0-9][a-z0-9-]{0,63})\/(drive|focus|annotations|open)$/;
/** How long an agent's write may wait for its board's turn and read before it's written: inside the daemon's 15 s forward. */
export const AGENT_WRITE_BUDGET_MS = 12_000;
export const AGENT_VERB_PATH = Object.freeze({ drive: "/api/drive", focus: "/api/focus", annotations: "/api/annotations" });
/** The same secret, compared in constant time; an empty one is never a match. */
export function sameSecret(given, want) {
  if (typeof given !== "string" || typeof want !== "string" || !want) return false;
  const a = Buffer.from(given), b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}
/** Where this host sends an agent's app requests: the apps runtime's agent socket (agent-hooks.mjs, which Core gives the runtime as its
 *  server hooks with the door inside), named in the config as agentAppsSocket. Only behind a door, with a local socket, an agent port and
 *  the apps runtime, in the local socket's own 0700 folder, and never the local socket or Files' socket. Else null: no apps for an agent. */
export function agentAppsSocketOf(cfg) {
  const s = cfg?.agentAppsSocket;
  if (!cfg?.door || !cfg.localSocket || !cfg.agentPort || !cfg.sdkRuntime || typeof s !== "string" || !path.isAbsolute(s)) return null;
  if (path.dirname(s) !== path.dirname(cfg.localSocket) || s === cfg.localSocket || s === filesTarget(cfg).socket) return null;
  return s;
}
export const AGENT_NO_APPS = "This machine has no apps for an agent to open.";

async function sdkProxy(req, res, cfg, url, viewer, guard = (r, o) => requestGuard(r, cfg, o), /** @type {string | undefined} */ preread = undefined) {
  const bad = guard(req, { write: req.method !== "GET" && req.method !== "HEAD" });
  if (bad) return json(res, 403, { ok: false, why: bad });
  const agent = typeof viewer?.agent === "string" ? viewer.agent : null;
  if (!viewer?.admitted && !agent) return json(res, 403, { ok: false, why: "Sign in to this machine first." });
  const target = new URL(url.pathname + url.search, cfg.sdkRuntime);
  // An agent (a seat this host checked with Core: agentWrite, agentListener) goes over the apps runtime's agent socket, never the TCP
  // forward, which admits only through the door. Without that socket there's nothing for an agent to open here.
  const agentSock = agent ? agentAppsSocketOf(cfg) : null;
  if (agent && !agentSock) return json(res, 404, { ok: false, why: AGENT_NO_APPS });
  // Sign-ins turned off here (studio.json lists apps without "accounts"): said as that, so the page never reads it as a failed check. After
  // the request check and admission above, so a refused request is refused as before. Only a readable list without it
  // counts; anything unknown goes to the runtime as before.
  if (ACCOUNTS_CALL.test(url.pathname) && appListed(cfg, "accounts") === false) return json(res, 404, { ok: false, why: "Sign-ins is turned off on this machine.", kind: ACCOUNTS_OFF });
  // Built from an allowlist: nothing identity-shaped from the client passes, and no cookie at all. Our loopback owner is never an SDK
  // sign-in. A person behind a door: the door's credentials too, for the runtime's door to decide again. An agent: no credentials at all,
  // only its checked seat in x-openrig-session (the request's own was dropped by the allowlist and replaced here), which the agent socket
  // turns into the apps' identity header. Its Host is the address its page was opened at (the agent port's, which the providers' own
  // same-origin rule compares with the page's Origin), else the runtime's.
  const headers = agent
    ? { ...forwardHeaders(req, SDK_FORWARD), host: req.openrigAgentListener === true ? `127.0.0.1:${cfg.agentPort}` : target.host, "x-openrig-session": agent }
    : forwardHeaders(req, cfg.door ? SDK_DOOR_FORWARD : SDK_FORWARD);
  const body = req.method === "GET" || req.method === "HEAD" ? undefined : preread !== undefined ? preread : await readBody(req, 4 * 1024 * 1024).catch(() => null);
  if (body === null) return json(res, 413, { ok: false, why: "That request is too large." });
  // The time limit is for the runtime's answer, not its body: an app's live stream (/api/events) runs as long as the page keeps it, and
  // pipeBody cancels it when the page goes. (A limit on the whole fetch cut every app's stream at 30 s, and the app fell to polling.)
  // So a runtime that stalls after its headers on an ordinary answer holds this request open until the page leaves; that's the cost
  // of carrying streams, and the page's own request timeout still applies.
  const answer = new AbortController(), late = setTimeout(() => answer.abort(), cfg.sdkAnswerMs ?? 30000);
  // The page going ends the runtime's request, while its answer is still being read (a stalled body too, which no time limit covers here).
  res.once("close", () => { if (!res.writableEnded) answer.abort(); });
  let r; try {
    const init = { method: req.method, headers, body, redirect: "manual", signal: answer.signal };
    r = agentSock ? await socketFetch(agentSock)(target, init) : await fetch(target, init);
  } catch { return json(res, 502, { ok: false, why: "The apps runtime isn't answering." }); } finally { clearTimeout(late); }
  // An app page keeps its own policy (the SDK's); ours isn't imposed on it. It may only be framed by this Studio.
  const out = { "x-content-type-options": "nosniff", "referrer-policy": "same-origin", "content-security-policy": "frame-ancestors 'self'" };
  Object.assign(out, passHeaders(r, ["content-type", "content-length", "content-range", "accept-ranges", "etag", "last-modified", "cache-control", "content-security-policy", "location"]));
  // Sign-ins without Python 3: the Sign in app answers 503 { state: "unavailable", reason: <its one fixed sentence> }. That exact answer is
  // said as what it is (kind signin_no_python, with how to install it); every other answer, other 503s included, passes through as it came.
  if (r.status === 503 && /^\/api\/signin(?:\/|$)/.test(url.pathname) && r.body) {
    const raw = Buffer.from(await r.arrayBuffer().catch(() => new ArrayBuffer(0)));
    let b = null; try { b = raw.length <= 4096 ? JSON.parse(raw.toString("utf8")) : null; } catch { /* not JSON: as it came */ }
    if (b && b.state === "unavailable" && b.reason === SIGNIN_APP_NO_PYTHON) return json(res, 503, { ok: false, why: NO_PYTHON_WHY, kind: SIGNIN_NO_PYTHON });
    res.writeHead(r.status, out); return res.end(raw);
  }
  res.writeHead(r.status, out);
  if (!r.body) return res.end();
  return pipeBody(res, r.body);
}

// Herdr in the browser: the SDK's /team/ (a ttyd running 'herdr session attach') reached through this host, same origin, so its
// own frame-ancestors/Origin rules hold. Only where this host reaches the SDK directly (sdkRuntime).
export const herdrForwarded = (cfg) => Boolean(cfg.sdkRuntime);

// Herdr's socket: /team/ws from Studio's own page, passed through to the SDK's /team/ws for the owner, with the browser's Origin (the SDK
// checks it against this Studio). Nothing else.
// whoIs: the viewer lookup (viewerOf; a test passes a non-owner, since viewerOf answers owner for everyone here).
export function teamUpgrade(cfg, connect = net.connect, whoIs = viewerOf) { return sdkSocket(cfg, "/team/ws", connect, whoIs); }
// The Terminal app's shell: ttyd's /terminal/ws, which the SDK serves for its terminal app, passed through the same way and with the same checks.
export function shellUpgrade(cfg, connect = net.connect, whoIs = viewerOf) { return sdkSocket(cfg, "/terminal/ws", connect, whoIs); }
// A socket the SDK serves for Studio's own page, at exactly wsPath: the request check, an admitted viewer, then the bytes passed through.
function sdkSocket(cfg, wsPath, connect, whoIs) {
  const refuse = (socket, code, why) => { try { socket.end(`HTTP/1.1 ${code} ${why}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`); } catch { socket.destroy(); } };
  return async (req, socket, head) => {
    if (new URL(req.url, "http://x").pathname !== wsPath || !herdrForwarded(cfg)) return refuse(socket, 404, "Not Found");
    if (requestGuard(req, cfg, { socket: true })) return refuse(socket, 403, "Forbidden");
    const viewer = whoIs(req, cfg); if (!viewer?.admitted) return refuse(socket, 403, "Forbidden");
    const key = String(req.headers["sec-websocket-key"] ?? ""); if (!/^[A-Za-z0-9+/=]{16,40}$/.test(key)) return refuse(socket, 400, "Bad Request");
    const origin = typeof req.headers.origin === "string" ? req.headers.origin : "";
    const proto = typeof req.headers["sec-websocket-protocol"] === "string" && /^[A-Za-z0-9 ,._-]{1,200}$/.test(req.headers["sec-websocket-protocol"]) ? req.headers["sec-websocket-protocol"] : "";
    // Behind a door, the SDK asks the same door about this socket: its credentials go on (DOOR_CREDENTIALS, one value each, as for requests).
    const creds = cfg.door ? Object.entries(forwardHeaders(req, DOOR_CREDENTIALS)).map(([k, v]) => `${k}: ${v}\r\n`).join("") : "";
    if (socket.destroyed) return;
    const d = new URL(cfg.sdkRuntime);
    const up = connect(Number(d.port || 80), d.hostname);
    up.on("connect", () => {
      if (socket.destroyed) return up.destroy();
      up.write(`GET ${wsPath} HTTP/1.1\r\nHost: ${d.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n`
        + `${origin ? `Origin: ${origin}\r\n` : ""}${proto ? `Sec-WebSocket-Protocol: ${proto}\r\n` : ""}${creds}\r\n`);
      if (head?.length) up.write(head);
      up.pipe(socket); socket.pipe(up);
    });
    up.on("error", () => socket.destroy()); socket.on("error", () => up.destroy()); socket.on("close", () => up.destroy());
    if (socket.destroyed) up.destroy();
  };
}

// Terminal typing: a WebSocket from Studio's own page, for a running agent in this workspace, passed through to Core's terminal socket for
// THAT agent's seat with the terminal bearer added here (the page never sees it). Frames are Core's own (keys/text/scroll in, screen out).
// A paired machine's agent (Core's relay): /api/studio/machines/<id>/agents/<seat>/terminal/ws goes to Core's
// /api/terminal/<seat>?host=<id>, the same bytes otherwise. paired(id, seat) is the machines place's terminalSeat check: the id is one this Core's
// registry lists now with terminal: true, the seat one that machine lists now; anything else is refused here and nothing opens upstream.
const PAIRED_WS = /^\/api\/studio\/machines\/([^/]+)\/agents\/([^/]+)\/terminal\/ws$/;
const STATUS = { 400: "Bad Request", 404: "Not Found", 409: "Conflict", 503: "Service Unavailable" };
// typing(id, seat), for a paired machine's agent: "on", or "off"/"unknown" (its machine's list says this Studio doesn't type into it, or
// can't be read now). Then the viewer's side goes through wsInputFilter: the screen streams as before, scroll-back passes, and keys and
// text are dropped, decided per message, so an open socket loses typing as soon as the list says so. Core's relay drops them too.
// A local agent's keys go to Core as they are: Core's terminal socket is the one place that decides typing into a shell an agent left
// (Talk: view-only, said beside the terminal; Full terminal: typed as is). gone(seat), where this machine offers no shell (noShell, the
// operator's choice): whether this agent's pane has dropped to its shell; while it has, the viewer's keys and text are dropped, decided per
// message as for a paired agent; the screen and scroll-back stream as before. (A sixth argument that isn't a function is ignored.)
export function terminalUpgrade(cfg, roster, connect = net.connect, paired = null, typing = null, goneOrTiming = null) {
  const gone = typeof goneOrTiming === "function" ? goneOrTiming : null;
  const refuse = (socket, code, why) => { try { socket.end(`HTTP/1.1 ${code} ${why}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`); } catch { socket.destroy(); } };
  return async (req, socket, head) => {
    const pathname = new URL(req.url, "http://x").pathname;
    const m = pathname.match(/^\/api\/studio\/agents\/([^/]+)\/terminal\/ws$/), pm = m ? null : pathname.match(PAIRED_WS);
    if ((!m && !pm) || !cfg.terminalWs) return refuse(socket, 404, "Not Found");
    if (requestGuard(req, cfg, { socket: true })) return refuse(socket, 403, "Forbidden");
    const viewer = viewerOf(req, cfg); if (!viewer.admitted) return refuse(socket, 403, "Forbidden");
    let target, filter = null;
    if (m) {
      let a, r, id; try { id = decodeURIComponent(m[1]); } catch { return refuse(socket, 400, "Bad Request"); }
      try { r = await roster(viewer, id); a = r.list?.find((x) => x.seat === id); } catch { return refuse(socket, 503, "Service Unavailable"); }
      if (!a && rosterReadWhy(r, id)) return refuse(socket, 503, "Service Unavailable");
      // A listed agent's socket opens even when it isn't running: an agent that quit to its shell is still a pane, and Core's terminal
      // socket decides what typing does there (routes/terminal-ws.ts, talk-gate.ts): in Talk it's view-only and says the agent quit, in Full
      // terminal it types as is. This used to refuse the socket and drop keys here, so the tab said "Couldn't connect" and Full couldn't
      // type into the shell it was turned on for. A seat whose session is gone is closed by Core's broker, honestly.
      if (!a) return refuse(socket, 404, "Not Found");
      target = `/api/terminal/${encodeURIComponent(a.seat)}`;
      // Where this machine offers no shell, its pane must not have dropped to its shell: a check that fails is taken as a shell (fails
      // closed), so keys and text wait while the screen still streams. A watch frame (scroll-back) passes first, never waiting on a read.
      if (gone) {
        const seatId = a.seat;
        filter = wsInputFilter({ allow: async (payload) => watchFrame(payload) || !(await Promise.resolve(gone(seatId)).catch(() => true)) });
        filter.on("error", () => socket.destroy()); filter.on("close", () => socket.destroy());
        socket.once("openrig-revoked", () => filter?.revoke?.());   // the sign-in ended: input still being decided doesn't reach Core
      }
    } else {
      if (typeof paired !== "function") return refuse(socket, 404, "Not Found");
      let id, seat, t; try { id = decodeURIComponent(pm[1]); seat = decodeURIComponent(pm[2]); } catch { return refuse(socket, 400, "Bad Request"); }
      try { t = await paired(id, seat); } catch { return refuse(socket, 503, "Service Unavailable"); }
      if (!t?.ok) { const code = STATUS[t?.status] && t.status !== 400 ? t.status : 404; return refuse(socket, code, STATUS[code]); }
      // The registry's own id and the seat it listed, never the page's bytes.
      target = `/api/terminal/${encodeURIComponent(t.seat)}?host=${encodeURIComponent(t.machine.id)}`;
      if (typeof typing === "function") {
        const machineId = t.machine.id, seatId = t.seat;
        filter = wsInputFilter({ allow: async (payload) => watchFrame(payload) || (await typing(machineId, seatId, { stale: true }).catch(() => "unknown")) === "on" });
        filter.on("error", () => socket.destroy()); filter.on("close", () => socket.destroy());
        socket.once("openrig-revoked", () => filter?.revoke?.());
      }
    }
    // The pane's size: a viewer that asked for it (?geometry=1, as a paired terminal does) gets Core's geometry frames, which Core's
    // relay brings back from the machine the pane is on. Only that flag (and talk=1, below) passes; nothing else of the page's query reaches Core.
    if (new URL(req.url, "http://x").searchParams.get("geometry") === "1") target += `${target.includes("?") ? "&" : "?"}geometry=1`;
    // Talk's lines as frames beside the terminal (?talk=1, routes/terminal-ws.ts): the one other flag that passes.
    if (new URL(req.url, "http://x").searchParams.get("talk") === "1") target += `${target.includes("?") ? "&" : "?"}talk=1`;
    const key = String(req.headers["sec-websocket-key"] ?? ""); if (!/^[A-Za-z0-9+/=]{16,40}$/.test(key)) return refuse(socket, 400, "Bad Request");
    // The socket may have gone while the roster was read; never open an upstream for it.
    if (socket.destroyed) return;
    const d = new URL(cfg.daemon);
    // An IPv6 daemon URL (local Core binds and passes its actual address, e.g. http://[::1]:P) has a bracketed URL hostname, which
    // net.connect can't resolve; the socket takes the bare address. Host keeps the bracketed form (correct for the header).
    const up = connect(Number(d.port || 80), d.hostname.replace(/^\[(.*)\]$/, "$1"));
    up.on("connect", () => {
      if (socket.destroyed) return up.destroy();
      up.write(`GET ${target} HTTP/1.1\r\nHost: ${d.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n${cfg.terminalBearer ? `Authorization: Bearer ${cfg.terminalBearer}\r\n` : ""}\r\n`);
      // The viewer's side goes through its filter (every local agent, with the shell check too where this machine offers no shell; a paired
      // one when typing is known), the bytes that came with the upgrade request first.
      const toCore = filter ?? up;
      if (filter) filter.pipe(up);
      if (head?.length) toCore.write(head);
      up.pipe(socket); socket.pipe(toCore);
    });
    up.on("error", () => socket.destroy()); socket.on("error", () => up.destroy()); socket.on("close", () => up.destroy());
    if (socket.destroyed) up.destroy();   // closed between the check above and these listeners
  };
}

/** Where Files (studio-host) listens: always a unix socket in a private (0700) folder, never a network port. Beside a local socket when
 * there is one; otherwise ~/.openrig-studio/files-<port>.sock: studio-host has no sign-in of its own, and a port of its own would
 * be a path straight to the person's files that a Tailscale Funnel (a TCP forward, or any HTTP one, since studio-host never
 * reads the Funnel marker) could reach past every check Studio makes. Files is reached only through Studio's own handler (filesBridge),
 * behind its checks. */
export function filesTarget(cfg, { home = homedir() } = {}) {
  if (cfg.localSocket) return { socket: path.join(path.dirname(cfg.localSocket), "files.sock") };
  return { socket: path.join(home, ".openrig-studio", `files-${Number(cfg.port)}.sock`) };
}
/** Whether this Apps checkout's studio-host takes --socket (Apps 0.2.100 and later). An older one would ignore it and open its default
 *  port, so Files isn't started at all with it: no Files beats Files on an open port. */
export function studioHostTakesSocket(appsRoot, { read = (f) => fs.readFileSync(f, "utf8") } = {}) {
  try { return /arg\(\s*["']--socket["']/.test(read(path.join(appsRoot, "providers/studio-host/host-server.mjs"))); } catch { return false; }
}

/** A response's body as bytes, at most `max` of them (null past that, or on a failed read): from its stream when it has one, so it serves
 *  socketFetch's answer (text, json, arrayBuffer and body) and a native Response alike, never more than `max` in memory. With `until` (a
 *  time in ms), a body still coming then is given up (its stream cancelled) and null: a body that stalls after its headers can't hold the
 *  caller past it. With `signal`, the same happens when it aborts (the viewer left). @param {any} res @param {number} max
 *  @param {number} [until] @param {AbortSignal} [signal] @returns {Promise<Uint8Array | null>} */
export async function readBounded(res, max, until = Infinity, signal = undefined) {
  let timer = null, onAbort = null;
  if (signal?.aborted) { try { await res?.body?.cancel?.(); } catch { /* drained */ } return null; }
  const ends = [];
  if (Number.isFinite(until)) ends.push(new Promise((r) => { timer = setTimeout(() => r(LATE), Math.max(0, until - Date.now())); }));
  if (signal) ends.push(new Promise((r) => { onAbort = () => r(LATE); signal.addEventListener("abort", onAbort, { once: true }); }));
  const late = ends.length ? Promise.race(ends) : null;
  const inTime = (/** @type {Promise<any>} */ p) => (late ? Promise.race([p, late]) : p);
  try {
    const reader = res?.body?.getReader?.();
    if (reader) {
      const chunks = []; let n = 0;
      for (;;) {
        const got = await inTime(reader.read());
        if (got === LATE) { reader.cancel().catch(() => { /* drained */ }); return null; }
        const { done, value } = got; if (done) break;
        n += value.byteLength; if (n > max) { try { await reader.cancel(); } catch { /* drained */ } return null; } chunks.push(value);
      }
      const out = new Uint8Array(n); let at = 0; for (const c of chunks) { out.set(c, at); at += c.byteLength; } return out;
    }
    const got = await inTime(typeof res?.arrayBuffer === "function" ? res.arrayBuffer().then((x) => new Uint8Array(x)) : typeof res?.text === "function" ? res.text().then((x) => new TextEncoder().encode(x)) : Promise.resolve(null));
    const b = got === LATE ? null : got;
    return b && b.byteLength <= max ? b : null;
  } catch { return null; } finally { if (timer) clearTimeout(timer); if (onAbort) signal?.removeEventListener("abort", onAbort); }
}
const LATE = Symbol("late");
/** fetch over a unix socket (enough for the Files bridge and an agent's app requests: status, headers, json(), arrayBuffer(), and body as a
 *  web stream). The URL's host is ignored. */
export function socketFetch(socketPath) {
  return (u, init = {}) => new Promise((resolve, reject) => {
    const url = new URL(u);
    const req = http.request({ socketPath, path: url.pathname + url.search, method: init.method || "GET", headers: { host: "localhost", ...(init.headers || {}) }, signal: init.signal }, (res) => {
      const headers = new Headers(); for (const [k, v] of Object.entries(res.headers)) if (v != null) headers.set(k, Array.isArray(v) ? v.join(", ") : String(v));
      const text = () => new Promise((ok, bad) => { let b = ""; res.setEncoding("utf8"); res.on("data", (d) => { b += d; }); res.on("end", () => ok(b)); res.on("error", bad); });
      const arrayBuffer = () => new Promise((ok, bad) => { const b = []; res.on("data", (d) => { b.push(d); }); res.on("end", () => { const all = Buffer.concat(b); ok(all.buffer.slice(all.byteOffset, all.byteOffset + all.length)); }); res.on("error", bad); });
      resolve({ status: res.statusCode, ok: res.statusCode >= 200 && res.statusCode < 300, headers, text, json: async () => JSON.parse(await text()), arrayBuffer, get body() { return Readable.toWeb(res); } });
    });
    req.on("error", reject); if (init.body) req.write(init.body); req.end();
  });
}

// Files: studio-host as its own process (its containment and raw sandboxing), on loopback; this maps {root id, relative path} onto it.
export const FILES_MS = 15000, FILES_NOT_ANSWERING = "Files isn't answering just now. Try again in a moment.";
// An edit saved through the files bridge: at most what a read shows whole (512 KiB of text).
// WRITE_MAX counts the text as a read does (a read shows 512 Ki characters whole); the request itself is bounded by bytes.
const WRITE_MAX = 512 * 1024, WRITE_BODY_MAX = 4 * 1024 * 1024, WRITE_TOO_LONG = "That's too long to save here. Nothing was changed.";
const GONE = "That file isn't there, so nothing was saved. Open it again.";
const MAYBE_SAVED = "It may have been saved. Open the file again to check before saving again.";
/** Who made a write, for studio-host's journal: one JSON field, person or email, ASCII-escaped so it is a valid header value, and nothing
 *  when it's unknown or past 512 bytes (studio-host then records unknown). @param {unknown} by @returns {string | null} */
export function byHeader(by) {
  if (!by || typeof by !== "object") return null;
  const [k, v] = Object.entries(by)[0] ?? [];
  if (Object.keys(by).length !== 1 || !["person", "email"].includes(String(k)) || typeof v !== "string" || !v.trim()) return null;
  const h = JSON.stringify({ [String(k)]: v.trim() }).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return h.length <= 512 ? h : null;
}
/** The Files root that holds a folder, the most specific one, and the folder's path within it: { root, path } ("" at the root itself), or
 *  null when no root holds it. @param {Record<string, string>} roots @param {string | null} folder */
export function seatFolder(roots, folder) {
  if (typeof folder !== "string" || !path.isAbsolute(folder)) return null;
  const f = path.resolve(folder);
  const hit = Object.entries(roots ?? {}).map(([id, b]) => [id, path.resolve(b)]).filter(([, b]) => f === b || f.startsWith(b + path.sep)).sort((a, b) => b[1].length - a[1].length)[0];
  return hit ? { root: hit[0], path: path.relative(hit[1], f).split(path.sep).join("/") } : null;
}
/** The network Core's binding names (its name and id), and whether its hub can't be reached now (the chooser says so with its name, as of
 *  the last good read): the info fields for a Studio with no openrig.ai enrollment list. @param {any} cn @param {boolean} [withReach] */
export const boundInfo = (cn, withReach = true) => ({
  ...(typeof cn?.network?.name === "string" && cn.network.name.trim() ? { networkName: cn.network.name.trim().slice(0, 120),
    ...(typeof cn.network.id === "string" && cn.network.id ? { networkBoundId: cn.network.id.slice(0, 64) } : {}),
    ...(typeof cn.network.hub === "string" && /^[a-z0-9.-]{1,253}$/i.test(cn.network.hub) ? { networkBoundHub: cn.network.hub } : {}) } : {}),
  ...(withReach && cn?.stale === true ? { networkUnreachable: true, ...(typeof cn.asOf === "string" ? { networkAsOf: cn.asOf } : {}) } : {}) });
/** The same beside this computer's enrollment list: only a binding read live now. A hub out of reach (Core's last roster, stale) adds nothing, so the
 *  header says what the list says and never calls a network connected that isn't. @param {any} cn */
export const deskBoundInfo = (cn) => (cn?.stale === true ? {} : boundInfo(cn, false));
/** A git version as studio-host lists it (a versioned root): the full commit id, never a ref expression. */
const GIT_REV = /^[0-9a-f]{40}$/;
/** A path studio-host answered, relative to one of this machine's folders, or null when it isn't inside that folder. The path is
 *  resolved first, so "<folder>/../x" never passes as inside it. @param {string} base @param {unknown} p @returns {string | null} */
export function relInside(base, p) {
  if (typeof p !== "string" || !path.isAbsolute(p)) return null;
  const b = path.resolve(base), r = path.resolve(p);
  return r.startsWith(b + path.sep) ? r.slice(b.length + 1) : null;
}
/** @param {any} cfg @param {number} internalPort @param {any} [fetchImpl] @param {{ timeoutMs?: number, isFile?: (p: string) => boolean, realpath?: (p: string) => string }} [opts] */
export function filesBridge(cfg, internalPort, fetchImpl = fetch, { timeoutMs = FILES_MS, isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } }, realpath = (p) => fs.realpathSync.native(p) } = {}) {
  const absOf = (root, rel) => {
    const base = Object.hasOwn(cfg.roots, root) ? cfg.roots[root] : null; if (typeof base !== "string" || !base) return null;   // never a prototype name (constructor)
    if (String(rel ?? "").startsWith("/") || String(rel ?? "").includes("\0")) return null;   // relative to the root only
    const f = path.resolve(base, "." + path.sep + String(rel ?? ""));
    return f === base || f.startsWith(base + path.sep) ? f : null;
  };
  const up = (p, q) => `http://127.0.0.1:${internalPort}${p}?${new URLSearchParams(q)}`;
  // A bounded ask of studio-host, and "not answering" (503) said apart
  // from "not there" (404). The bound covers the wait for the answer's start only, so a long video still streams. A page's assembly asks
  // with a shorter bound (what's left of its deadline) and its own signal (the viewer left), either of which ends the wait.
  const ask = async (u, init = {}, ms = timeoutMs) => {
    const { signal: also, ...rest } = /** @type {any} */ (init);
    const ac = new AbortController(), t = setTimeout(() => ac.abort(), Math.max(0, ms));
    const stop = () => ac.abort(); if (also?.aborted) stop(); else also?.addEventListener?.("abort", stop, { once: true });
    try { return await fetchImpl(u, { ...rest, signal: ac.signal }); } catch { return null; } finally { clearTimeout(t); also?.removeEventListener?.("abort", stop); }
  };
  const asJson = async (u) => { const r = await ask(u); if (!r) return undefined; try { return await r.json(); } catch { return undefined; } };
  const notAnswering = (res) => json(res, 503, { ok: false, why: FILES_NOT_ANSWERING });
  /** @param {any} req @param {any} res @param {URL} url @param {{ by?: { person: string } | { email: string } | null }} [opts] */
  return async (req, res, url, { by = null, body = undefined } = {}) => {
    let v = url.pathname.slice("/api/studio/files/".length), root = url.searchParams.get("root") ?? "", rel = url.searchParams.get("path") ?? "";
    // A page's own address (a team's index.html with its style.css and app.js opened unstyled and dead from
    // raw?root=…&path=…, since its relative links resolved to /api/studio/files/style.css). page/<root>/<path> serves the same bytes, the same
    // way as raw, at an address where the page's relative links (style.css, img/a.png, a form posting to itself) land beside it. Any query
    // (a form's own GET) is ignored: the file is the file.
    const asPage = v.startsWith("page/");
    if (asPage) {
      if (req.method !== "GET" && req.method !== "HEAD") return json(res, 405, { ok: false });
      try { const segs = v.slice("page/".length).split("/").map(decodeURIComponent); root = segs[0] ?? ""; rel = segs.slice(1).join("/"); }
      catch { return json(res, 404, { ok: false, code: "outside_files", why: "That isn't in this machine's files." }); }
      v = "raw";
    }
    // writes: whether edits are saved here (write below), so an app shows an edit box only where saving works.
    if (v === "roots") return json(res, 200, { roots: Object.keys(cfg.roots).filter((id) => fs.existsSync(cfg.roots[id])).map((id) => ({ id, name: id })), writes: cfg.writes === true });
    if (v === "resolve") {
      if (req.method !== "GET") return json(res, 405, { ok: false });
      const entry = url.searchParams.get("entry") === "1";
      const file = resolveFileReference(cfg.roots, url.searchParams.get("target"), { root, path: rel, entry });
      // Asked as an entry (a name the page took for a folder), the answer says what it found, so a file with no extension opens as a file.
      const kind = file && entry ? referenceKind(cfg.roots, file) : null;
      return file ? json(res, 200, { file: kind ? { ...file, kind } : file }) : json(res, 404, { ok: false });
    }
    // Search one of this machine's own folders by file name. studio-host bounds it (60 hits, about 2 s of walking, saying when it stopped
    // early) and this bridge bounds the wait. Paths come back relative to the folder; another machine's folders aren't searched here.
    if (v === "search") {
      if (req.method !== "GET") return json(res, 405, { ok: false });
      const base = Object.hasOwn(cfg.roots, root) ? cfg.roots[root] : null, q = String(url.searchParams.get("q") ?? "").trim();
      if (typeof base !== "string" || !base) return json(res, 404, { ok: false, code: "outside_files", why: "That isn't in this machine's files." });
      if (q.length < 2 || q.length > 100) return json(res, 400, { ok: false, why: "Search for 2 to 100 characters." });
      const r = await ask(up("/api/files/search", { q, root: base }));
      if (!r) return notAnswering(res);
      const b = await r.json().catch(() => undefined);
      if (!b?.ok || !Array.isArray(b.hits)) return json(res, r.status === 400 ? 404 : 503, { ok: false, why: r.status === 400 ? "That isn't in this machine's files." : FILES_NOT_ANSWERING });
      const hits = b.hits.map((h) => ({ h, rel: relInside(base, h?.path) })).filter((x) => x.rel)
        .map(({ h, rel }) => ({ name: String(h.name ?? path.basename(rel)), path: rel }));
      // A studio-host that doesn't bound by root returns every root's hits: only this folder's are kept, and the answer says it may be partial.
      return json(res, 200, { hits, ...(b.more === true || hits.length < b.hits.length || b.hits.length >= 60 ? { more: true } : {}) });
    }
    // Save an edit to one text file in one of this machine's own folders, where this Studio makes changes (cfg.writes; the host's own
    // same-origin JSON check runs first). The request to studio-host is built here from scratch: only the file, its text and the change
    // it was read at; never a header the browser sent. by (who made it, from the verified identity only) goes to studio-host's write
    // journal. A file that changed since it was read answers 409 with its current text, and nothing is saved; studio-host keeps the
    // previous bytes as an earlier version. Edits only: a file that isn't there (or isn't a file) isn't made here, and nothing under a
    // .git folder is written (a repository's config can run commands).
    if (v === "write") {
      if (req.method !== "POST") return json(res, 405, { ok: false });
      if (cfg.writes !== true) return json(res, 403, { ok: false, why: "This Studio doesn't make changes." });
      let b; try { b = body !== undefined ? body : JSON.parse(await readBody(req, WRITE_BODY_MAX) || "{}"); } catch (e) {
        const big = String(/** @type {any} */ (e)?.message) === "too large";
        return json(res, big ? 413 : 400, { ok: false, why: big ? WRITE_TOO_LONG : "That edit couldn't be read." });
      }
      const at = absOf(String(b?.root ?? ""), String(b?.path ?? ""));
      if (!at || at === cfg.roots[String(b?.root)]) return json(res, 404, { ok: false, code: "outside_files", why: "That isn't in this machine's files." });
      if (typeof b.content !== "string") return json(res, 400, { ok: false, why: "That edit couldn't be read." });
      if (b.content.length > WRITE_MAX) return json(res, 413, { ok: false, why: WRITE_TOO_LONG });
      if (typeof b.baseMtime !== "number" || !Number.isFinite(b.baseMtime)) return json(res, 400, { ok: false, why: "Open the file again before saving it." });
      if (!isFile(at)) return json(res, 404, { ok: false, code: "gone", why: GONE });
      // .git anywhere on the file's REAL path (a link into a .git folder, or .GIT on a disk that ignores case, is the same folder).
      let real = at; try { real = realpath(at); } catch { /* checked as named */ }
      if ([at, real].some((p) => p.toLowerCase().split(path.sep).includes(".git"))) return json(res, 403, { ok: false, why: "Files in a .git folder aren't saved from here. Nothing was changed." });
      const headers = { "content-type": "application/json", ...(byHeader(by) ? { "x-openrig-by": byHeader(by) } : {}) };
      // Not ask(): a save that was sent and then got no answer (a timeout, a restarted studio-host) may have been made, so it is said
      // as that, never as "try again" (a retry would then read the person's own words as someone else's change). Only a refusal to
      // connect at all is "not answering".
      const ac = new AbortController(), timer = setTimeout(() => ac.abort(), timeoutMs);
      let r = null, unsent = false;
      try { r = await fetchImpl(up("/api/files/write", {}), { method: "POST", headers, body: JSON.stringify({ path: at, content: b.content, baseMtime: b.baseMtime }), signal: ac.signal }); }
      catch (e) { const code = /** @type {any} */ (e)?.code ?? /** @type {any} */ (e)?.cause?.code; unsent = code === "ECONNREFUSED" || code === "ENOENT"; }
      finally { clearTimeout(timer); }
      if (!r) return unsent ? notAnswering(res) : json(res, 503, { ok: false, code: "maybe_saved", why: MAYBE_SAVED });
      const o = await r.json().catch(() => undefined);
      if (r.status === 409 && typeof o?.content === "string") {
        const MAX = 512 * 1024;
        return json(res, 409, { ok: false, conflict: true, why: "It changed since you opened it, so nothing was saved.", text: o.content.slice(0, MAX), truncated: o.content.length > MAX, ...(Number.isFinite(o.mtime) ? { mtime: o.mtime } : {}) });
      }
      if (r.status === 404) return json(res, 404, { ok: false, code: "gone", why: GONE });
      if (r.status === 415) return json(res, 415, { ok: false, why: "This file isn't text, so it can't be saved here. Nothing was changed." });
      if (r.status === 413) return json(res, 413, { ok: false, why: WRITE_TOO_LONG });
      if (r.status === 400 && o?.error === "path outside the pinned roots") return json(res, 404, { ok: false, code: "outside_files", why: "That isn't in this machine's files." });
      if (o?.ok === true) return json(res, 200, { ok: true, ...(Number.isFinite(o.mtime) ? { mtime: o.mtime } : {}) });
      if (r.status === 400 || r.status === 500) return json(res, 500, { ok: false, why: "It couldn't be saved on this machine. Nothing was changed." });
      return json(res, 503, { ok: false, code: "maybe_saved", why: MAYBE_SAVED });
    }
    const abs = absOf(root, rel);
    // code: a stable, machine-readable reason (a box's ready check keys on 404 + code, not on these words, which can change).
    if (!abs) return json(res, 404, { ok: false, code: "outside_files", why: "That isn't in this machine's files." });
    if (v === "tree") {
      const r = await asJson(up("/api/files/tree", { dir: abs }));
      if (r === undefined) return notAnswering(res);
      if (!r?.ok) return json(res, 404, { ok: false, why: r?.error ?? "That folder couldn't be read." });
      // A file's last change as studio-host reads it (mtime), for the browser's Changed column; none when it isn't given.
      const changed = (m) => (Number.isFinite(m) && m > 0 ? { changed: new Date(m).toISOString() } : {});
      return json(res, 200, { entries: [...r.dirs.map((d) => ({ name: d.name, dir: true })), ...r.files.map((f) => ({ name: f.name, dir: false, size: f.size, ...changed(f.mtime) }))] });
    }
    if (v === "read") {
      // ?rev=: one of the file's git versions (a versioned root), by the full commit id its versions list gave; never a ref expression.
      const rev = url.searchParams.get("rev");
      if (rev !== null && !GIT_REV.test(rev)) return json(res, 400, { ok: false, why: "That isn't one of this file's versions." });
      const r = await asJson(up("/api/files/read", { path: abs, ...(rev ? { rev } : {}) }));
      if (r === undefined) return notAnswering(res);
      if (!r?.ok) return json(res, 404, { ok: false, why: r?.error ?? "That file couldn't be read." });
      if (typeof r.content !== "string") return json(res, 415, { ok: false, why: "This file has no text preview." });
      const MAX = 512 * 1024;
      // mtime: the file's last change as studio-host reads it, for an app that shows when it changed (none when it isn't given).
      return json(res, 200, { text: r.content.slice(0, MAX), truncated: r.content.length > MAX, ...(Number.isFinite(r.mtime) ? { mtime: r.mtime } : {}), ...(rev ? { rev } : {}) });
    }
    // The earlier versions studio-host kept of one file (each write through Files keeps the previous bytes), newest first, as paths in
    // the same root, read with read. A studio-host without the verb answers 404, said as "none kept here".
    if (v === "versions") {
      if (req.method !== "GET") return json(res, 405, { ok: false });
      const r = await ask(up("/api/files/versions", { path: abs }));
      if (!r) return notAnswering(res);
      if (r.status === 404) return json(res, 404, { ok: false, why: "This machine's Files doesn't keep earlier versions yet." });
      const b = await r.json().catch(() => undefined);
      if (!b?.ok || !Array.isArray(b.versions)) return json(res, 404, { ok: false, why: b?.error ?? "That file couldn't be read." });
      // A versioned root (store "git"): each version is a commit, read with read's ?rev=. Its by and note are data: one line, capped;
      // by null is unknown, and a note's "file says: …" is the file's own words, never who made the change.
      if (b.store === "git") {
        const line = (/** @type {unknown} */ s, n) => (typeof s === "string" ? s.replace(/[\r\n\t]+/g, " ").trim().slice(0, n) : "");
        const versions = b.versions.filter((x) => GIT_REV.test(String(x?.rev ?? "")) && typeof x?.at === "string")
          .map((x) => ({ rev: x.rev, at: x.at, by: line(x.by, 120) || null, note: line(x.note, 200) }));
        return json(res, 200, { store: "git", versions });
      }
      const base = cfg.roots[root];
      const versions = b.versions.map((x) => ({ rel: relInside(base, x?.path), at: x?.at })).filter((x) => x.rel && typeof x.at === "string")
        .map((x) => ({ path: x.rel, at: x.at }));
      return json(res, 200, { versions });
    }
    if (v === "raw") {
      // Whether the viewer has left, watched from before the first await: a viewer who goes while studio-host answers is gone too.
      // The assembly's own signal ends a file's wait that's still going when they leave.
      const left = new AbortController();
      let gone = !!res.destroyed; res.on("close", () => { gone = true; left.abort(); });
      const r = await ask(up("/api/files/raw", { path: abs }), { headers: req.headers.range ? { range: req.headers.range } : {} });
      if (!r) { res.writeHead(503, SEC); return res.end(); }
      if (!r.ok && r.status !== 206) { res.writeHead(404, SEC); return res.end(); }
      // A page opened at its own address: its own files go into the document (lib/inline-page.mjs), since the sandboxed page's own requests
      // carry no sign-in cookie. Each one read from inside the page's folder, by its real path (no symlink out). A part read (Range) is as it was.
      // Only a page whose size is said and within INLINE_PAGE_MAX is read whole; any other streams as before (never a large page in memory).
      const pageLen = Number(r.headers.get("content-length") ?? NaN);
      // A page under a policy the file server sent beyond its sandbox (script-src, default-src, ...) is sent as it is, as a meta policy is
      // (inline-page.mjs): inlining would change what that policy allows.
      const policy = String(r.headers.get("content-security-policy") ?? "").split(/[;,]/).map((d) => d.trim().split(/\s+/)[0].toLowerCase()).filter(Boolean);
      if (asPage && r.status === 200 && /\.html?$/i.test(rel) && !req.headers.range && Number.isFinite(pageLen) && pageLen <= INLINE_PAGE_MAX && policy.every((d) => d === "sandbox")) {
        const folder = path.dirname(abs);
        let realFolder = null; try { realFolder = realpath(folder); } catch { realFolder = null; }
        // The assembly is tied to the viewer: once they leave (the answer's connection closes) or one deadline for the whole page passes, no
        // further read starts, and a body still coming at the deadline is given up, so an abandoned or stalled preview releases its share of
        // Files (CodeRabbit on #5536).
        const until = Date.now() + timeoutMs;
        const read = async (/** @type {string} */ p, /** @type {number} */ max = INLINE_FILE_MAX) => {
          if (gone || Date.now() > until) return null;
          const cap = Math.min(INLINE_FILE_MAX, Math.max(0, Number(max) || 0));
          const f = path.resolve(folder, p);
          let real = null; try { real = realpath(f); } catch { return null; }
          if (!realFolder || !real.startsWith(realFolder + path.sep)) return null;
          const a = await ask(up("/api/files/raw", { path: f }), { signal: left.signal }, until - Date.now());
          // A file whose size isn't said, or is past what may still be read (its own bound, or what's left of the page's), isn't read: it stays
          // a reference.
          const len = Number(a?.headers.get("content-length") ?? NaN);
          // An answer that names a charset other than UTF-8 is read that way by the browser: it stays a reference (CodeRabbit on #5536).
          const charset = /;\s*charset\s*=\s*"?([^";\s]+)/i.exec(a?.headers.get("content-type") ?? "")?.[1];
          if (!a?.ok || !Number.isFinite(len) || len > cap || (charset && !/^utf-?8$/i.test(charset))) { try { await a?.body?.cancel(); } catch { /* drained */ } return null; }
          return readBounded(a, cap, until, left.signal);
        };
        const bytes = gone ? null : await readBounded(r, INLINE_PAGE_MAX, until, left.signal);
        if (gone) { try { await r.body?.cancel(); } catch { /* drained */ } return res.end(); }
        // The page's body is read now: a read that failed can't fall back to streaming it, so it says Files didn't answer.
        if (!bytes) { res.writeHead(503, SEC); return res.end(); }
        // Only a page that is UTF-8 is rewritten (a UTF-16 byte-order mark, or bytes that aren't UTF-8, go out as they came), and a page with
        // nothing inlined goes out as its original bytes, its own encoding marks and all (CodeRabbit on #5536).
        const utf16 = bytes.length >= 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff));
        let text = null; if (!utf16) { try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { text = null; } }
        const { html, inlined } = text === null ? { html: "", inlined: 0 } : await inlinePage(text, read);
        if (gone) return res.end();
        if (!inlined) return sendBytes(res, new Response(bytes, { status: 200, headers: new Headers(r.headers) }), rel);
        {
          const headers = new Headers(r.headers); headers.delete("content-length"); headers.delete("content-encoding");
          // A UTF-8 byte-order mark (the decoder took it off) goes back on: it may be all that says the page is UTF-8.
          const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
          return sendBytes(res, new Response(bom ? `\uFEFF${html}` : html, { status: 200, headers }), rel);
        }
      }
      return sendBytes(res, r, rel);
    }
    return json(res, 404, { ok: false, why: "Not a Files route." });
  };
}

/** Another machine's bytes are typed here, from the file's name, never as that machine's answer says: a page shows as a page (Core answers
 *  html, css and js as text/plain), and nothing it sends (its type, its policy, its sniffing header) decides how this Studio's origin runs
 *  it. Anything unknown is bytes. */
const FOREIGN_TYPE = Object.freeze({
  html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8", css: "text/css; charset=utf-8", js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8", json: "application/json; charset=utf-8", txt: "text/plain; charset=utf-8", md: "text/plain; charset=utf-8",
  csv: "text/plain; charset=utf-8", svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
  webp: "image/webp", avif: "image/avif", ico: "image/x-icon", bmp: "image/bmp", mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm",
  mov: "video/quicktime", ogv: "video/ogg", mp3: "audio/mpeg", m4a: "audio/mp4", wav: "audio/wav", ogg: "audio/ogg", flac: "audio/flac", pdf: "application/pdf",
  woff: "font/woff", woff2: "font/woff2",
});
/** A picture, film, sound or PDF: shown by the browser's own viewer, which a sandbox would stop (a PDF's viewer most of all). */
const FOREIGN_MEDIA = /^(image\/(?!svg)|video\/|audio\/|application\/pdf$)/;
/** Another machine's file, as this Studio sends it: its type from its name, nosniff (SEC), and this Studio's own sandbox. A page's scripts,
 *  forms and dialogs run in an opaque origin, never as this Studio (no allow-same-origin); anything else that isn't a picture, film, sound
 *  or PDF is sandboxed bare. Only its length and range headers are kept from the far answer. @param {any} res @param {any} r @param {string} rel */
function sendForeignBytes(res, r, rel) {
  const h = passHeaders(r, ["content-length", "content-range", "accept-ranges"]);
  const ext = (/\.([A-Za-z0-9]+)$/.exec(rel)?.[1] ?? "").toLowerCase();
  const type = Object.hasOwn(FOREIGN_TYPE, ext) ? FOREIGN_TYPE[/** @type {keyof typeof FOREIGN_TYPE} */ (ext)] : "application/octet-stream";
  h["content-type"] = type;
  if (/^text\/html/.test(type)) h["content-security-policy"] = "sandbox allow-scripts allow-forms allow-modals; frame-ancestors 'self'";
  else if (!FOREIGN_MEDIA.test(type)) h["content-security-policy"] = "sandbox; frame-ancestors 'self'";
  const base = String(rel).split("/").filter(Boolean).at(-1) ?? "";
  if (base) h["content-disposition"] = inlineDisposition(base);
  res.writeHead(r.status, { ...SEC, ...h });
  return pipeBody(res, r.body);
}

/** One file's bytes, from a Files answer (this machine's studio-host, or a paired machine's through Core), with its own type and Range,
 *  and the sandbox every team-made page or picture opens in. Another machine's bytes go to sendForeignBytes. @param {any} res
 *  @param {Response} r @param {string} rel */
async function sendBytes(res, r, rel, { foreign = false } = {}) {
  if (foreign) return sendForeignBytes(res, r, rel);
  const h = passHeaders(r, ["content-type", "content-length", "content-range", "accept-ranges", "content-security-policy", "x-content-type-options"]);
  // Older studio-host exports use octet-stream for PDFs, and the file server sends some sounds untyped (.ogg): a picture, film, sound or
  // PDF it didn't type as one is named from its file, so the browser's viewer or player takes it. Keep the byte/range stream; never HTML.
  const ext = (/\.([A-Za-z0-9]+)$/.exec(rel)?.[1] ?? "").toLowerCase();
  const named = Object.hasOwn(FOREIGN_TYPE, ext) ? FOREIGN_TYPE[/** @type {keyof typeof FOREIGN_TYPE} */ (ext)] : "";
  if (named && FOREIGN_MEDIA.test(named) && !FOREIGN_MEDIA.test(String(h["content-type"] ?? ""))) h["content-type"] = named;
  // A page or picture a team made always opens in its own opaque origin: never as Studio (no Studio cookies or same-origin API), no
  // forms, no top navigation. The file server's own policy is kept (the SDK's is `sandbox allow-scripts` for html, so a page's own
  // scripts run in that opaque origin); when it sends none, plain `sandbox` applies, which also stops scripts.
  // By its name: this machine's Files names a file's type from its name.
  const risky = /\.(html?|svg)$/i.test(rel);
  if (risky && !h["content-security-policy"]) h["content-security-policy"] = "sandbox";
  // A page whose own scripts run (the file server's `sandbox allow-scripts`) gets its forms and printing too (a team's
  // "Make my summary" form, with a submit listener that calls preventDefault, did nothing: a sandbox without allow-forms blocks the
  // submission before the submit event fires). It adds nothing scripts and links can't already do in that opaque origin: still no Studio
  // origin, no popups, no top navigation. A page with no scripts (plain sandbox) is left as it is.
  if (/\.html?$/i.test(rel) && typeof h["content-security-policy"] === "string") h["content-security-policy"] = formsWithScripts(h["content-security-policy"]);
  // The file's own name for the browser (a PDF viewer's title, a save from "Open the file"), not "raw" from the URL.
  const base = String(rel).split("/").filter(Boolean).at(-1) ?? "";
  if (base) h["content-disposition"] = inlineDisposition(base);
  res.writeHead(r.status, { ...SEC, ...h });   // studio-host's own sandbox CSP for html/svg wins over ours
  return pipeBody(res, r.body);
}

const AGENT_ANSWER_MAX = 1024 * 1024;
/** The stored board an agent's write reads first: the size Studio takes for a write. */
const AGENT_BOARD_MAX = 4 * 1024 * 1024;

/** A fetched body as text, read up to `max` bytes. Past that the read stops, the fetch is cancelled and the answer is null; a body that
 *  stops partway throws. @param {ReadableStream<Uint8Array> | null} body @param {number} max @returns {Promise<string | null>} */
export async function readCapped(body, max) {
  if (!body) return "";
  const rd = body.getReader(); const parts = []; let size = 0;
  for (;;) {
    const { done, value } = await rd.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) { rd.cancel().catch(() => {}); return null; }
    parts.push(value);
  }
  return Buffer.concat(parts).toString("utf8");
}

/** A fetched body to `res`, chunk by chunk. A body that stops partway (its request's timeout, the far side closing) ends this response
 *  only: its headers are out, so the connection closes and the browser sees a cut-off answer; nothing is thrown. A reader that leaves
 *  first cancels the fetch. @param {any} res @param {ReadableStream<Uint8Array>} body */
export async function pipeBody(res, body) {
  // No body (a 416, a 204): the answer is its headers, and it ends. A body that can't be read (already read, locked) ends this answer
  // too: once the headers are out, nothing here may leave it open.
  if (!body) { res.end(); return; }
  let rd; try { rd = body.getReader(); } catch { res.destroy(); return; }
  const leave = () => { rd.cancel().catch(() => {}); };
  // A browser that left before this began (an abandoned seek): its close has already fired, so the read from Core is cancelled here.
  if (res.destroyed) { leave(); return; }
  res.once("close", leave);
  try {
    // Only as fast as the reader takes it: a reader that stops never makes this hold the rest of the body in memory.
    for (;;) {
      if (res.destroyed) return;
      const { done, value } = await rd.read(); if (done) break;
      if (!res.write(value)) await new Promise((ok) => { const go = () => { res.off("drain", go); res.off("close", go); ok(undefined); }; res.once("drain", go); res.once("close", go); });
    }
    res.end();
  } catch { res.destroy(); } finally { res.off("close", leave); }
}

/** A sandbox policy that lets a page's scripts run also lets its forms submit and it print ("Make my summary" and its
 *  Print button): `sandbox allow-scripts` becomes `sandbox allow-scripts allow-forms allow-modals`. allow-modals is what window.print() needs;
 *  it also lets the page's own alert/confirm show, labelled with this Studio's address, from a page the person's own team made. Any other
 *  policy, plain `sandbox` included, is returned as it is. @param {string} csp */
export function formsWithScripts(csp) {
  return String(csp).split(";").map((d) => {
    const t = d.trim().split(/\s+/);
    if (t[0]?.toLowerCase() !== "sandbox" || !t.includes("allow-scripts")) return d;
    const add = ["allow-forms", "allow-modals"].filter((x) => !t.includes(x));
    return add.length ? `${d.replace(/\s+$/, "")} ${add.join(" ")}` : d;
  }).join(";");
}

// Warm Needs you once the host is up (a first Needs read after a restart is slow, with nothing served yet). Needs you's open list is
// ONE read of the whole team's asks, served the same to everyone here (needs.mjs servedWaiting), so one badge read through this host's OWN
// route starts it and its keep-warm; nobody is posed as. Best effort: it never blocks serving, and a failure is just a cold first visit.
/** A GET on this host's own LOCAL route: the unix socket when there is one, else the TCP port (the local page). */
export function localGet(cfg, urlPath, headers = {}) {
  if (cfg.localSocket) return new Promise((resolve) => {
    const r = http.get({ socketPath: cfg.localSocket, path: urlPath, headers: { host: `127.0.0.1:${cfg.port}`, ...headers } }, (res) => { res.resume(); res.on("end", () => resolve({ status: res.statusCode })); });
    r.on("error", () => resolve({ status: 0 })); r.setTimeout(30000, () => { r.destroy(); resolve({ status: 0 }); });
  });
  return fetch(`http://127.0.0.1:${cfg.port}${urlPath}`, { headers }).then((r) => ({ status: r.status }), () => ({ status: 0 }));
}

export async function warmNeeds(cfg, { fetchImpl = null } = {}) {
  const headers = { "x-studio-warm": "1" };
  try { if (fetchImpl) await fetchImpl(`http://127.0.0.1:${cfg.port}/api/places/needs/badge`, { headers }); else await localGet(cfg, "/api/places/needs/badge", headers); } catch { /* best effort */ }
  return 1;
}

// Warm the Agents roster once the host is up (the first Agents read after a UI restart took 19.5 s while Core's
// bindings, ps and nodes reads answered in milliseconds, so the cold part is the roster's first read). One read through this host's OWN
// route, as a local owner visit; it fills the served roster that the first visitor then gets at once. Best effort, never blocking.
export async function warmAgents(cfg, { fetchImpl = null } = {}) {
  try {
    if (fetchImpl) { const r = await fetchImpl(`http://127.0.0.1:${cfg.port}/api/studio/agents`, { headers: { "x-studio-warm": "1" } }); return r?.status ?? 0; }
    return (await localGet(cfg, "/api/studio/agents", { "x-studio-warm": "1" })).status;
  } catch { return 0; }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  // The last guard: a promise some path forgot to catch is logged and the host keeps serving everyone else, instead of exiting (Node's
  // default). Only rejections: after an uncaught exception Node can't promise a sound state, so that still exits and restarts.
  process.on("unhandledRejection", (e) => { console.error(`studio-ui: an unhandled rejection, logged and kept running: ${/** @type {any} */ (e)?.stack ?? e}`); });
  const configFile = arg("--config", "studio-ui.json");
  // A config this Studio can't run (a sign-in configured, a malformed key) stops it with one plain line, not a stack.
  let cfg; try { cfg = loadConfig(configFile); } catch (e) { console.error(`studio-ui: ${/** @type {any} */ (e)?.message ?? e}`); process.exit(1); }
  // The local socket's folder, checked (or made) before anything listens; one that can't be used stops it with one plain line too.
  /** @param {string} sock */
  const localSocketReady = (sock) => { try { return prepareLocalSocket(sock); } catch (e) { console.error(`studio-ui: ${/** @type {any} */ (e)?.message ?? e}`); process.exit(1); } };
  if (cfg.localSocket) localSocketReady(cfg.localSocket);
  let files = null;
  /** @type {((roots: Record<string, string>) => void) | null} */ let restartFiles = null;
  // studio-host listens on a unix socket in a private 0700 folder, never a port (filesTarget): loopback isn't a boundary when another
  // account or a Funnel can reach it, and studio-host has no sign-in of its own. The folder is checked (or made) first. Where that can't
  // be done, or this Apps' studio-host predates --socket, Files is off and Studio says so; it never falls back to a port.
  let filesSock = null;
  if (cfg.appsRoot && Object.keys(cfg.roots).length) {
    let where; try { where = filesTarget(cfg); } catch (e) { console.error(`studio-ui: ${e.message}`); process.exit(1); }
    if (!studioHostTakesSocket(cfg.appsRoot)) console.error("studio-ui: this Apps' studio-host can't listen on a private socket (Apps 0.2.100 and later can), so Files is off");
    else if (cfg.localSocket) { localSocketReady(cfg.localSocket); filesSock = where.socket; }
    else { try { prepareLocalSocket(where.socket); filesSock = where.socket; } catch (e) { console.error(`studio-ui: Files is off: ${e.message}`); } }
  }
  if (filesSock) {
    const sock = filesSock;
    try { if (fs.lstatSync(sock).isSocket()) fs.unlinkSync(sock); } catch { /* none */ }
    // studio-host as a restartable child: each team's launch folders are Files roots, so a reload of roots restarts only
    // this child with the new list (on the same socket), never the UI. The old one is stopped and gone before the new one binds.
    // --by-from-parent: studio-host's write journal takes who made an edit from this host (the x-openrig-by the files bridge sets from the
    // verified identity), honoured only on this private socket. An older studio-host ignores the flag and records no one, as before.
    const startFiles = (roots) => spawn(process.execPath, [path.join(cfg.appsRoot, "providers/studio-host/host-server.mjs"), ...studioHostArgs({ socket: sock, roots, versioned: cfg.versioned })], { stdio: "inherit", env: { ...process.env, STUDIO_PROFILE: "" } });
    let child = startFiles(cfg.roots);
    /** @type {Promise<void>} */ let restarting = Promise.resolve();
    restartFiles = (roots) => {
      restarting = restarting.then(() => new Promise((done) => {
        const old = child, t = setTimeout(() => { try { old.kill("SIGKILL"); } catch { /* gone */ } }, 5000);
        const next = () => { clearTimeout(t); if (sock) { try { if (fs.lstatSync(sock).isSocket()) fs.unlinkSync(sock); } catch { /* none */ } } child = startFiles(roots); console.error(`studio-ui: Files roots changed (${Object.keys(roots).join(", ")}); studio-host restarted`); done(); };
        if (old.exitCode !== null || old.signalCode !== null) next(); else { old.once("exit", next); try { old.kill(); } catch { next(); } }
      }));
    };
    // Stopping the host stops studio-host too: SIGTERM/SIGINT don't run "exit" handlers, so a child would outlive us.
    const stop = () => { try { child.kill(); } catch { /* gone */ } };
    process.on("exit", stop);
    for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, () => { stop(); process.exit(0); });
    files = filesBridge(cfg, 0, socketFetch(sock));
  }
  let handler; try { handler = await createHost(cfg, { files, configFile, ...(restartFiles ? { onRoots: restartFiles } : {}) }); }
  catch (e) { console.error(`studio-ui: ${/** @type {any} */ (e)?.message ?? e}`); process.exit(1); }
  // The TCP port: this computer's own local page (no sign-in).
  const asLocal = (fn) => (req, ...rest) => { req.openrigLocal = true; return fn(req, ...rest); };
  const tcp = Object.assign(asLocal(handler), { upgrade: asLocal(handler.upgrade), door: handler.door });
  const server = attachHost(studioServer(), tcp);
  // A local page on the unix socket only. Every request on it is local, set here and only here.
  if (cfg.localSocket) {
    localSocketReady(cfg.localSocket);
    const asLocalSocket = (fn) => asLocal((req, ...rest) => { req.openrigLocalSocket = true; return fn(req, ...rest); });
    const local = attachHost(studioServer(), Object.assign(asLocalSocket(handler), { upgrade: asLocalSocket(handler.upgrade), door: async () => true }));
    local.listen(cfg.localSocket, () => { try { fs.chmodSync(cfg.localSocket, 0o600); } catch { /* the folder is 0700 either way */ } console.log(`studio-ui: local page on ${cfg.localSocket}`); });
  }
  // The agent listener (loopback, only beside a local socket): every request on it is marked here and only here; it is never "local".
  if (cfg.agentPort && cfg.localSocket) {
    const asAgent = (fn) => (req, ...rest) => { req.openrigAgentListener = true; return fn(req, ...rest); };
    const agents = attachHost(studioServer(), Object.assign(asAgent(handler), { upgrade: asAgent(handler.upgrade), door: async () => true }));
    agents.listen(cfg.agentPort, "127.0.0.1", () => console.log(`studio-ui: agent listener on http://127.0.0.1:${cfg.agentPort}/`));
  }
  // Preview slots: each its own loopback listener and origin (preview-gateway.mjs); none unless configured or a desk.
  if (handler.previews.enabled ?? handler.previews.slots.length) { handler.previews.listen(handler.previewGuard); console.log(`studio-ui: previews on ${handler.previews.origins().join(" ")}`); }
  // Outlive the edge's idle keep-alive (cloudflared keeps origin connections ~90 s), so it never reuses a socket Node just closed
  // (Node's 5 s default): that race gave rare one-off 502s. headersTimeout must exceed keepAliveTimeout.
  server.keepAliveTimeout = 95_000; server.headersTimeout = 96_000;
  server.listen(cfg.port, "127.0.0.1", () => { console.log(`studio-ui: http://127.0.0.1:${cfg.port}/  daemon ${cfg.daemon}  lead ${cfg.lead ?? "-"}  files ${Object.keys(cfg.roots).join(",") || "-"}  writes ${cfg.writes}`); warmNeeds(cfg).catch(() => {}); warmAgents(cfg).catch(() => {}); handler.reach.start(); handler.pressDuties.start(); handler.needsNotify.start(); handler.notesReminder.start(); publishStreams(cfg, storeFor(cfg)); });
}
