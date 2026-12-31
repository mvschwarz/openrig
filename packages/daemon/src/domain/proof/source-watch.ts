import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import type { EventBus } from "../event-bus.js";
import type { ScopeFsDeps } from "../scope/scope-view-projection.js";
import { createProofPolicyRead, nearestExistingAncestor, proofFs, readProjectReadinessAsync, resolveProjectRoot } from "./judgments.js";

export interface ProofSourceWatch {
  close(): void;
  observation(): { state: "watching" | "unavailable"; revision: string };
}
export function proofSourceObservation(c: { get: (key: never) => unknown }) {
  return (c.get("proofSourceWatch" as never) as ProofSourceWatch | undefined)?.observation() ?? { state: "unavailable", revision: "unverified" };
}

/** A needed watch could not be attached: the sources are not observed (distinct from an input that can't be read). */
class WatchFailure extends Error {}

/** Per directory outside the missions root, the entry names that matter there. */
type Shallow = Map<string, Set<string>>;

const within = (p: string, root: string) => p === root || p.startsWith(root + path.sep);
function add(out: Shallow, dir: string, name: string) {
  const names = out.get(dir) ?? new Set<string>();
  names.add(name);
  out.set(dir, names);
}

/** The real location of `p`, resolving its nearest existing ancestor (as containment does), or null if unreadable. */
function canonical(p: string): string | null {
  try {
    const existing = nearestExistingAncestor(path.resolve(p));
    if (existing === null) return null;
    return path.resolve(fs.realpathSync(existing), path.relative(existing, path.resolve(p)));
  } catch { return null; }
}

/** `canonical` for the many paths of one pass, with the same answers: each folder is resolved once, and a path in full
 *  only when it is itself a link (or can't be inspected). Never kept past the pass, since folders can be re-pointed. */
export function createCanonicalRead(): (p: string) => string | null {
  const folders = new Map<string, string | null>();
  return (p) => {
    const target = path.resolve(p), dir = path.dirname(target);
    let real = folders.get(dir);
    if (real === undefined) { real = canonical(dir); folders.set(dir, real); }
    if (real !== null) try {
      // A missing leaf keeps its name under the real folder, as in `canonical`.
      if (!fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) return path.join(real, path.basename(target));
    } catch { /* The full resolution answers. */ }
    return canonical(target);
  };
}

/** How long resolving the paths of one pass may hold the event loop before queue/send requests get a turn. */
const RESOLVE_TURN_MS = 10;

/** Where each path the evaluation read outside the missions root is observed: its parent, shallow, filtered to its
 *  name (for a missing parent, the nearest existing ancestor, filtered to the next segment toward it). A directory
 *  whose real location leaves the project is never watched: the nearest ancestor that stays inside is, filtered to
 *  the next segment. Every watched directory, the missions root included (under its configured and its real name),
 *  is also anchored at each ancestor up to
 *  `top`, filtered to the next segment, so a replaced or re-pointed directory on the way is seen and its watch rebound. */
function shallowWatches(missionsRoot: string, realRoot: string, top: string, project: string, read: Iterable<string>): Shallow {
  const out: Shallow = new Map();
  const inside = (dir: string) => { const real = canonical(dir); return real !== null && within(real, project); };
  // The project may be reached by an alias: real-location paths are bounded by the real project's parent.
  const realTop = path.dirname(project);
  const topOf = (p: string) => (within(p, top) ? top : within(p, realTop) ? realTop : null);
  for (const file of read) {
    const target = path.resolve(file);
    if (within(target, missionsRoot) || within(target, realRoot)) continue;
    let child = target, dir = path.dirname(target);
    while (dir !== child && !proofFs.exists(dir)) { child = dir; dir = path.dirname(dir); }
    const bound = topOf(dir);
    if (bound === null) continue;
    while (dir !== child && dir !== bound && !inside(dir)) { child = dir; dir = path.dirname(dir); }
    if (dir === child || dir === bound) continue;
    add(out, dir, path.basename(child));
  }
  // The missions root is anchored under both its names: a replaced real root must rebind the recursive watch too.
  for (const watched of [...out.keys(), missionsRoot, realRoot]) {
    const bound = topOf(watched);
    if (bound === null) continue;
    for (let p = watched; p !== bound && within(p, bound); p = path.dirname(p)) {
      const parent = path.dirname(p);
      if (parent === bound || inside(parent)) add(out, parent, path.basename(p));
    }
  }
  return out;
}

/**
 * Push invalidation over the existing bus; existing client quiet refresh is the missed-event repair.
 * The missions root is watched recursively. Anything else the readiness evaluation reads (project and policy files,
 * including absent nearer ones, and accepted evidence elsewhere in the project) is watched at its parent directory,
 * not recursively, so sibling checkouts and build trees are never subscribed to.
 */
export async function watchProofSources(missionsRoot: string, invalidate: () => void, bus: EventBus, scopeChanged?: () => void): Promise<ProofSourceWatch> {
  missionsRoot = path.resolve(missionsRoot);
  let projectRoot = path.dirname(missionsRoot);
  try { projectRoot = resolveProjectRoot(missionsRoot) ?? projectRoot; } catch { /* Legacy roots keep the missions root's parent. */ }
  const top = path.dirname(path.resolve(projectRoot));
  // The authority boundary in real terms: what the readers' containment check accepts.
  const project = canonical(projectRoot) ?? path.resolve(projectRoot);
  // Keep the full semantic read, but let queue/send requests run between missions.
  const basis = async () => {
    const read = new Set<string>();
    const note = (p: string) => { read.add(p); return p; };
    const io: ScopeFsDeps = {
      exists: (p) => proofFs.exists(note(p)),
      readFile: (p) => proofFs.readFile(note(p)),
      ...(proofFs.readBytes ? { readBytes: (p: string) => proofFs.readBytes!(note(p)) } : {}),
      ...(proofFs.hashFile ? { hashFile: (p: string) => proofFs.hashFile!(note(p)) } : {}),
      listDir: (p) => proofFs.listDir(note(p)),
      isDirectory: (p) => proofFs.isDirectory(note(p)),
    };
    const result = await readProjectReadinessAsync(missionsRoot, createProofPolicyRead(), undefined, io, note);
    const hash = createHash("sha256").update(JSON.stringify(result.missions.map(m => [m.name, m.revision]))).digest("hex");
    // A file read through a link inside the project depends on its real location too: observe both.
    // A source that changes between turns raises its own watch event, which discards this read and starts another;
    // one this read is the first to need is read again once it is watched (see `resubscribe`).
    const resolveRead = createCanonicalRead();
    let turn = performance.now();
    for (const file of [...read]) {
      const real = resolveRead(file);
      if (real !== null && real !== path.resolve(file) && within(real, project)) read.add(real);
      if (performance.now() - turn < RESOLVE_TURN_MS) continue;
      await new Promise<void>(resolve => setImmediate(resolve));
      turn = performance.now();
    }
    return { hash, watches: shallowWatches(missionsRoot, canonical(missionsRoot) ?? missionsRoot, top, project, read) };
  };
  // failed latches for this instance: a watcher that errored is not trusted to be replaced by a later read.
  let closed = false, failed = false, covered = false, readable = false;
  let revision = "unavailable", timer: NodeJS.Timeout | undefined;
  let scopeDirty = false;
  let reading = true, dirty = false;
  const notifyScope = () => { try { scopeChanged?.(); } catch { /* A later event or explicit refresh retries the view read. */ } };
  let wanted: Shallow = new Map();
  const shallow = new Map<string, fs.FSWatcher>();
  let recursive: fs.FSWatcher | undefined;
  // The real location the recursive watch was attached at (it follows a linked root to that directory); null if
  // it could not be established.
  let recursiveReal: string | null = null;
  const notify = (next: string) => { try { bus.emit({ type: "proof.sources_changed", scope: missionsRoot, revision: next }); } catch { /* Quiet refresh remains the repair path. */ } };
  /** A directory at or below `changed` may have been replaced: its watches are dropped, to be reattached by path. */
  const stale = (changed: string) => {
    for (const [dir, watcher] of shallow) if (within(dir, changed)) { watcher.close(); shallow.delete(dir); }
    if (recursive && (within(missionsRoot, changed) || (recursiveReal !== null && within(recursiveReal, changed)))) { recursive.close(); recursive = undefined; }
  };
  const onEvent = (dir: string | null) => (_event: string, filename: string | Buffer | null) => {
    if (closed) return;
    if (dir !== null) {
      // No filename (null, or none given): anything here may have been replaced, so every watch at or below this
      // directory is rebound by path on the next read (the recursive root too, if it lies below).
      if (filename == null) stale(dir);
      else if (!wanted.get(dir)?.has(filename.toString())) return;
      else stale(path.join(dir, filename.toString()));
    }
    if (filename == null || _event === "rename" || /(?:^|[\\/])(?:SPEC\.md|README\.md|mission\.yaml)$/.test(filename.toString())) scopeDirty = true;
    schedule();
  };
  const onError = () => {
    if (closed) return;
    failed = true; covered = false; revision = "unavailable";
    invalidate(); notify("unavailable"); notifyScope();
  };
  const watchDir = (dir: string, recursiveWatch: boolean) => {
    try {
      const watcher = fs.watch(dir, { recursive: recursiveWatch, persistent: false }, onEvent(recursiveWatch ? null : dir));
      watcher.on("error", onError);
      return watcher;
    } catch (e) { throw new WatchFailure(`${dir}: ${(e as Error).message}`); }
  };
  /** Attach watches for directories newly needed (the recursive root too, if it was dropped), then release ones no
   *  longer needed (new coverage first). Returns whether this read needed anything not covered before it: a watch, or
   *  a name in a watched directory, whose events were ignored while the read ran. */
  const resubscribe = (next: Shallow): boolean => {
    let added = false;
    const real = canonical(missionsRoot);
    if (recursive && real !== recursiveReal) { recursive.close(); recursive = undefined; }
    if (!recursive) { recursive = watchDir(missionsRoot, true); recursiveReal = real; added = true; }
    for (const [dir, names] of next) {
      if (shallow.has(dir)) {
        for (const name of names) if (!wanted.get(dir)?.has(name)) added = true;
        continue;
      }
      shallow.set(dir, watchDir(dir, false));
      added = true;
    }
    wanted = next;
    for (const [dir, watcher] of shallow) if (!next.has(dir)) { watcher.close(); shallow.delete(dir); }
    return added;
  };
  /** Read the sources and keep the subscriptions in step with what was read, even when the result is unchanged.
   *  Coverage is certified only by a read whose every dependency was already watched before it; if the dependencies
   *  keep moving past a small budget, the sources are reported unobserved rather than read forever. */
  const evaluate = async (): Promise<{ hash: string; covered: boolean }> => {
    let read = await basis();
    for (let i = 0; ; i++) {
      if (closed) return { hash: revision, covered: false };
      // A root whose real location is unknown or outside the project has no anchors there: never certified.
      // Coverage belongs to this candidate, just like the hash; neither escapes a discarded read.
      if (!resubscribe(read.watches)) return { hash: read.hash, covered: recursiveReal !== null && within(recursiveReal, project) };
      if (i === 2) return { hash: read.hash, covered: false };
      read = await basis();
    }
  };
  const observed = () => !closed && !failed && covered && readable;
  const schedule = () => {
    dirty = true;
    if (timer || reading || closed) return;
    timer = setTimeout(async () => {
      timer = undefined;
      if (closed) return;
      reading = true; dirty = false;
      try {
        if (scopeDirty) { scopeDirty = false; notifyScope(); }
        const before = observed();
        const candidate = await evaluate();
        if (closed || dirty) return;
        const next = candidate.hash;
        covered = candidate.covered && !failed;
        readable = true;
        // Deduplicate on what clients see: the revision and whether the sources are observed. Losing or regaining
        // coverage is news even when the proof result itself did not change.
        if (next === revision && observed() === before) return;
        revision = next;
        invalidate();
        notify(observed() ? revision : "unavailable");
      } catch (e) {
        if (closed) return;
        // Never report the sources as watched after a failed read or a watch that could not be attached.
        readable = false;
        if (e instanceof WatchFailure) covered = false;
        revision = "unavailable";
        invalidate();
        notify("unavailable");
      } finally {
        reading = false;
        if (dirty && !closed) schedule();
      }
    }, 40);
    timer.unref();
  };
  try {
    recursiveReal = canonical(missionsRoot);
    recursive = watchDir(missionsRoot, true);
    try {
      const candidate = await evaluate();
      if (!dirty) { revision = candidate.hash; covered = candidate.covered && !failed; readable = true; }
    } catch (e) {
      if (e instanceof WatchFailure) throw e;
      // Direct reads name unavailable inputs; watching may recover them.
      covered = true;
    }
  } catch {
    closed = true;
    recursive?.close();
    for (const watcher of shallow.values()) watcher.close();
    invalidate(); notify("unavailable"); notifyScope();
    return { close() {}, observation: () => ({ state: "unavailable", revision }) };
  } finally {
    reading = false;
    if (dirty && !closed) schedule();
  }
  return {
    observation: () => ({ state: observed() ? "watching" : "unavailable", revision }),
    close: () => {
      closed = true;
      if (timer) clearTimeout(timer);
      recursive?.close();
      for (const watcher of shallow.values()) watcher.close();
      shallow.clear();
    },
  };
}
