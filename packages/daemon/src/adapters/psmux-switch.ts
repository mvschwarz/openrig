import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { bindNativeSessionName } from "../domain/terminal/native-session-name.js";
import { canonical } from "../domain/tmux-server-selection.js";

// Native psmux has one server per session. A rename preserves the server,
// processes and launch environment. A cross-server swap-pane is unsupported.
export interface NativeSwitch {
  node: string;
  canonical: string;
  staging: string;
  oldGeneration: string;
  nextGeneration: string;
  oldPane: string;
  nextPane: string;
}

/** The temporary name the predecessor's session takes during the exchange. */
export const parkingName = (staging: string) => staging + "-hold";

/** An exchange that stopped. `renamed`: whether this call sent any rename, which can land even when its reply is lost. */
export class NativeSwitchError extends Error {
  constructor(message: string, readonly renamed: boolean) { super(message); }
}

interface Transport {
  check(temporary: string): void;
  exists(name: string): Promise<boolean>;
  env(name: string, key: string): Promise<string | undefined>;
  run(argv: string[]): Promise<string>;
  address(name: string, pane: string): string;
  /** psmux's data folder, or null where psmux itself refuses to start. */
  registry: string | null;
  /** This OpenRig home's names (`switchHomeNames`): with the staging name, they name this exchange's owner files. It
   * holds under the first, and finds and releases holds under any. */
  owners: readonly string[];
  /** Outlasts a rename psmux answered before making it, and a psmux command that read the data folder during a rename
   * and hasn't yet read its server claims. */
  settle(): Promise<void>;
}

const fields = ["session_name", "session_id", "pid", "start_time", "pane_id", "pane_pid",
  "session_attached", "session_windows", "window_panes"];
const format = fields.map(f => "#{" + f + "}").join("|");
const states = ["ON-", "-NO", "N-O", "NO-"]; // old, new, absent: canonical / staging / parking
const moves = [[0, 2], [1, 0], [2, 1]] as const;
/** Either end of an exchange, or one with the staged process gone: no rename of this pair is half done. */
const ends = ["ON-", "NO-", "O--", "N--"];

// At the start of every command psmux kills each server of its data folder older than 10 s that `servers\<pid>` claims
// and no `.port` or `.pid` names, and a rename deletes the old `.port` before it writes the new one (psmux
// reap_orphaned_servers, RenameSession). So from before the first rename until a final order is read, each server's
// claim is a folder, which psmux can't read as a claim: it skips a server it finds none for. A server writes its claim
// again every 5 s, though not over a folder, so releasing needs only to remove the folder. Each exchange holding the
// server puts its own owner file in it, and the folder goes with the last one.

const code = (error: unknown) => (error as NodeJS.ErrnoException).code;
const text = (path: string) => readFile(path, "utf8").then(body => body.trim(), () => "");
const isFolder = (path: string) => stat(path).then(entry => entry.isDirectory(), () => false);

/** psmux opens its files with FILE_SHARE_DELETE, but a virus scanner may not. */
async function retry<T>(act: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; ++attempt) {
    try { return await act(); } catch (error) {
      if (attempt === 5 || !["EPERM", "EBUSY", "EACCES"].includes(code(error) ?? "")) throw error;
      await new Promise(resolve => setTimeout(resolve, 20 * attempt));
    }
  }
}

/** Each `.pid` body (`pid:creation`) in psmux's data folder whose `.port` is still there: psmux trusts no other
 * (read_tracked_registry), and a session that ended can leave its `.pid` behind. Windows finds the `.port` in any case. */
async function pidBodies(registry: string) {
  const names = await readdir(registry).catch(() => [] as string[]);
  const lower = new Set(names.map(name => name.toLowerCase()));
  const files = names.filter(name => name.endsWith(".pid") && lower.has((name.slice(0, -4) + ".port").toLowerCase()));
  return Promise.all(files.map(name => text(join(registry, name))));
}

/** The `pid:creation` that psmux's `.pid` files give server `pid`, or "" when they don't agree on one. */
const recordFor = (bodies: string[], pid: string) => {
  const named = new Set(bodies.filter(body => body.split(":")[0] === pid));
  return named.size === 1 ? [...named][0]! : "";
};

/** Holds server `pid` with owner file `owner` in a folder in place of its claim. */
async function hold(servers: string, pid: string, owner: string, record: string) {
  const folder = join(servers, pid);
  await mkdir(servers, { recursive: true });
  for (let attempt = 1; ; ++attempt) {
    if (!await isFolder(folder)) {
      // Another exchange may put its folder in first.
      await retry(() => unlink(folder)).catch(async error => { if (code(error) !== "ENOENT" && !await isFolder(folder)) throw error; });
      await retry(() => mkdir(folder)).catch(error => { if (code(error) !== "EEXIST") throw error; });
    }
    try {
      return await retry(() => writeFile(join(folder, owner), record, { flag: "wx" }));
    } catch (error) {
      // This exchange holds it already, with the record from when it took it.
      if (code(error) === "EEXIST") return;
      // The server wrote its claim again before the folder went in, or another exchange's release removed the folder.
      if (!["ENOENT", "ENOTDIR"].includes(code(error) ?? "") || attempt === 3) throw error;
    }
  }
}

/** Removes owner file `owner` from server `pid`'s folder, and the folder if no other is left in it. */
async function unhold(servers: string, pid: string, owner: string) {
  await retry(() => unlink(join(servers, pid, owner)));
  await retry(() => rmdir(join(servers, pid))).catch(() => {});
}

/** The servers whose folder may have one of owner files `owners`: one that can't be read counts, since a hold missed
 * costs a lost server and one counted costs a wait or a release that finds nothing. `null` when the servers can't be
 * listed. */
async function heldBy(servers: string, owners: readonly string[]) {
  const pids = await retry(() => readdir(servers))
    .then(names => names.filter(pid => /^\d+$/.test(pid)), error => code(error) === "ENOENT" ? [] : null);
  if (!pids) return null;
  const held = await Promise.all(pids.map(pid => Promise.all(owners.map(owner => retry(() => stat(join(servers, pid, owner)))
    .then(() => true, error => !["ENOENT", "ENOTDIR"].includes(code(error) ?? "")))).then(found => found.includes(true))));
  return pids.filter((_, i) => held[i]);
}

/** An OpenRig home's names for its switch holds, current first: two homes of one Windows user share psmux's data
 * folder. The current name comes from the home's physical folder, as the server selection finds it, so a junction,
 * symlink or short-name spelling of the home gives the same one. The second, while it differs, is the name the home as
 * spelled gave holds before. Both ignore case, as Windows does. */
export function switchHomeNames(home: string): string[] {
  const name = (path: string) => createHash("sha256").update(path.toLowerCase()).digest("hex").slice(0, 16);
  return [...new Set([name(canonical(home)), name(resolve(home))])];
}

/** Waits for a rename psmux answered before making it while the exchange whose staging session is `staging` holds a
 * server, or may: a recovery reads the sessions only after it. */
export async function awaitPendingRenames(registry: string, staging: string, homes: readonly string[], settle: () => Promise<void>) {
  const held = await heldBy(join(registry, "servers"), homes.map(home => staging + "." + home));
  if (!held || held.length) await settle();
}

/** Releases every hold of the exchange whose staging session is `staging`, once its recovery settled the pair without
 * it. A hold already gone counts as released. Fails when the servers can't be listed or another hold can't be removed,
 * after trying each. */
export async function releaseHolds(registry: string, staging: string, homes: readonly string[]) {
  const servers = join(registry, "servers"), owners = homes.map(home => staging + "." + home);
  const held = await heldBy(servers, owners);
  if (!held) throw new Error("psmux's servers folder couldn't be read.");
  const failed: string[] = [];
  for (const pid of held) for (const owner of owners) {
    await unhold(servers, pid, owner).catch((error: unknown) => {
      if (!["ENOENT", "ENOTDIR"].includes(code(error) ?? "")) failed.push(`${pid}: ${(error as Error).message}`);
    });
  }
  if (failed.length) throw new Error("Holds couldn't be removed from " + failed.join("; "));
}

/** Daemon start, before any switch recovery: drops each owner file whose server ended, and each of this OpenRig home's
 * whose process number psmux now gives a different server, then each folder left with none. Another home's daemon may
 * be mid-rename, between psmux's removal of its `.pid` and the new one. A crashed exchange's hold on a live server it
 * still names stays until a recovery of that pair releases it. */
export async function dropLeakedHolds(registry: string, alive: (pid: number) => boolean, homes: readonly string[]) {
  const servers = join(registry, "servers"), bodies = await pidBodies(registry);
  for (const pid of (await readdir(servers).catch(() => [] as string[])).filter(pid => /^\d+$/.test(pid))) {
    const owners = await readdir(join(servers, pid)).catch(() => null);
    if (!owners) continue;
    const named = bodies.filter(body => body.split(":")[0] === pid);
    for (const owner of owners) {
      const record = await text(join(servers, pid, owner));
      const mine = homes.some(home => owner.endsWith("." + home));
      if (!alive(Number(pid)) || (mine && record && named.length > 0 && !named.includes(record)))
        await retry(() => unlink(join(servers, pid, owner))).catch(() => {});
    }
    await retry(() => rmdir(join(servers, pid))).catch(() => {});
  }
}

/** psmux numbers panes per session server, so a pane's address names its session. */
export function psmuxPaneAddress(session: string, pane: string): string {
  return `psmux:${Buffer.from(session).toString("base64url")}:${pane}`;
}

/** Where an exchange left the staged pane: under the seat's name on psmux. A tmux pane id is its server's, and stays. */
export function exchangedPaneAddress(stagedPane: string, staging: string, canonical: string): string {
  const staged = psmuxPaneAddress(staging, "");
  return stagedPane.startsWith(staged) ? psmuxPaneAddress(canonical, stagedPane.slice(staged.length)) : stagedPane;
}

/** Every prefix has an inverse. Re-read both generations after every rename,
 * including a lost reply. No removal is safe until the final state is proved. */
export async function arrangeSessions(pair: NativeSwitch, direction: "commit" | "rollback" | "finish", io: Transport) {
  const { canonical, staging, node, oldGeneration, nextGeneration } = pair;
  // The seat's name goes into psmux's command line and formats as it is, so it must be the name psmux keeps the
  // session under. A seat can be bound to member@rig, a legacy r00- name or a kept one (session-name.ts).
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.@-]*$/.test(canonical) || bindNativeSessionName(canonical).physical !== canonical
      || !/^openrig-switch-[a-z0-9]{26}$/.test(staging)
      || !oldGeneration || !nextGeneration || oldGeneration === nextGeneration)
    throw new NativeSwitchError("Unrecognized native switch names or generations.", false);
  const parking = parkingName(staging);
  const names = [canonical, staging, parking];
  const seen = new Map<string, string>();
  async function read(name: string) {
    if (!await io.exists(name)) return null;
    const [line, owner, generation] = await Promise.all([
      io.run(["-t", "=" + name, "display-message", "-p", format]),
      io.env(name, "OPENRIG_NODE_ID"), io.env(name, "OPENRIG_OCCUPANT_GENERATION"),
    ]);
    const values = line.trim().split("|");
    if (values[0] !== name || owner !== node || !/^\$\d+$/.test(values[1] ?? "")
        || !/^%\d+$/.test(values[4] ?? "") || ![2, 3, 5].every(i => /^[1-9]\d*$/.test(values[i] ?? "")))
      throw new Error("Unexpected native session " + name);
    const role = generation === oldGeneration ? "O" : generation === nextGeneration ? "N" : null;
    const pane = values[4]!;
    if (!role || (role === "O" ? io.address(canonical, pane) !== pair.oldPane : io.address(staging, pane) !== pair.nextPane))
      throw new Error("Unexpected native pane or generation for " + name);
    // The server and its pane: a client attaching changes neither.
    const identity = values.slice(1, 6).join("|");
    if (seen.has(role) && seen.get(role) !== identity) throw new Error("The server or pane changed during exchange.");
    seen.set(role, identity);
    return { role, pane, values };
  }
  const want = direction === "rollback" ? 0 : 3;
  let expected = direction === "commit" ? 0 : undefined;
  if (!io.registry) throw new NativeSwitchError("psmux's data folder isn't an absolute path, so its servers couldn't be kept through the exchange.", false);
  const registry = io.registry, servers = join(registry, "servers"), owners = io.owners.map(home => staging + "." + home);
  let final = false, renamed = false, settled = false;
  try {
    // Each rename, and a read after each wait, with room to undo a rename that lands during one.
    for (let pass = 0; pass < 2 * (moves.length + 1); ++pass) {
      io.check(parking);
      const slots = await Promise.all(names.map(read));
      const state = slots.map(s => s?.role ?? "-").join("");
      const index = states.indexOf(state);
      const steady = ends.includes(state);
      final = steady;
      // Either session may exit at any point: the one this direction ends with, alone under its own name, is an end
      // too, though a commit starts from the original order.
      const alone = state === states[want]![0] + "--" && (direction !== "commit" || expected !== 0);
      // After a wait the order is read afresh: a late rename may have landed.
      if (expected !== undefined && !settled && !alone && expected !== index) throw new Error("Unexpected runtime switch state " + state);
      if (index === want || alone) {
        // A rename psmux answered before making it may still land, sent here or for an earlier call: while this pair
        // holds a server, or may, wait, then read again.
        const held = settled ? [] : await heldBy(servers, owners);
        if (held === null || held.length) {
          // A wait voids the read before it.
          await io.settle(); settled = true; final = false; continue;
        }
        return { current: io.address(canonical, slots[0]!.pane),
          retiring: slots[1] ? io.address(staging, slots[1].pane) : null };
      }
      // The staged process can exit at any point of the exchange. If the exact
      // predecessor is the only survivor, put it back under its own name.
      const loneOld = direction === "rollback" && (state === "--O" || state === "-O-");
      if ((!loneOld && index < 0) || direction === "finish") throw new Error("Cannot reconcile native sessions in state " + state);
      const forward = !loneOld && index < want;
      const [a, b] = loneOld ? [state.indexOf("O"), 0] as const : moves[forward ? index : index - 1]!;
      const [from, to] = forward || loneOld ? [a, b] : [b, a];
      const values = slots[from]!.values;
      // Only a detached session with one pane is renamed, and a commit that hasn't started will rename each one.
      for (const [i, slot] of slots.entries())
        if (slot && (i === from || (direction === "commit" && index === 0)) && slot.values.slice(6).join("|") !== "0|1|1")
          throw new Error("Expected the exact detached single-pane session " + names[i]);
      const condition = fields.map((f, i) => "#{==:#{" + f + "}," + values[i] + "}")
        .reduceRight((right, left) => "#{&&:" + left + "," + right + "}");
      const bodies = await pidBodies(registry);
      for (const pid of new Set(slots.flatMap(slot => slot ? [slot.values[2]!] : [])))
        await hold(servers, pid, owners[0]!, recordFor(bodies, pid));
      io.check(parking);
      final = false;
      const before = renamed;
      renamed = true;
      settled = false;
      const result = await io.run(["-t", "=" + names[from], "if-shell", "-F", condition,
        "rename-session " + names[to], "display-message -p switch-refused"]);
      if (result.includes("switch-refused")) {
        renamed = before; final = steady;
        throw new Error("The native session changed before rename.");
      }
      expected = loneOld ? undefined : index + (forward ? 1 : -1);
    }
    throw new Error("Incomplete native session exchange.");
  } catch (error) {
    throw new NativeSwitchError((error as Error).message, renamed);
  } finally {
    // In any other order a rename may still land: the holds stay until this pair's recovery reads a final one. In a
    // final order they go, including any this call placed before a hold or the lease failed.
    if (final) {
      // Servers that can't be listed keep their holds, for this pair's recovery or the daemon's next start.
      const held = await heldBy(servers, owners) ?? [];
      // Even with no rename sent here: one psmux queued for an earlier call may still be landing, so after the wait
      // the order is read again, and a rename that landed in it keeps the holds.
      if (held.length && !settled) {
        await io.settle();
        final = await Promise.all(names.map(read)).then(slots => ends.includes(slots.map(s => s?.role ?? "-").join("")), () => false);
      }
      if (final) for (const pid of held) for (const owner of owners) await unhold(servers, pid, owner).catch(() => {});
    }
  }
}
