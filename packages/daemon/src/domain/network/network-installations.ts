// This daemon enrolled in an account, so the person connects a seat by a name instead of a hub URL and a token file.
// Enrolling trades a one-time code from the account page for this installation's key. Connecting a seat lists the
// installation's participants with the account, which answers a bearer for a newly listed name, and the account's MCP
// front and rig, where the binding then reaches. A name the installation stops listing is revoked there.
//
// The account replaces the whole list on every change, so changes to one installation's list, and a replaced enrollment,
// run one at a time, each reading what it needs inside its turn. One enroll, connect or disconnect spends at most one
// deadline with the account, waiting for its turn included.
import type Database from "better-sqlite3";
import { randomBytes } from "node:crypto";
import { existsSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { displayLine, displayText } from "../text-cut.js";
import { resolveRigRepresentativeNodeId } from "../queue-owner.js";
import { deriveCanonicalFromEntry } from "../node-inventory.js";
import { NetworkBindingError, readPrivateToken, writePrivateToken, type NetworkBinding, type NetworkBindingStore } from "./network-bindings.js";

/** The account's network an enrollment belongs to: its id (the key), its handle (the network's address) and its label
 *  (the person's renamable name for it). Null until an answer from the account names it. */
export interface EnrolledNetwork { id: string; handle: string | null; label: string | null }

export interface NetworkInstallation {
  id: string;
  site: string;
  /** The account's id for this installation. */
  installationId: string;
  name: string | null;
  allowHttp: boolean;
  createdAt: string;
  network: EnrolledNetwork | null;
  /** Set when the enrollment was unenrolled; the row stays as history. */
  endedAt: string | null;
  /** For an unenrolled enrollment: whether the account confirmed it ended the installation there. */
  accountUnenroll: "confirmed" | "unconfirmed" | null;
  /** The person's choice about sharing this machine's fleet inventory with this network: "on", "off", or null for no
   *  choice, which shares it only on a network they own (fleet-inventory.ts). */
  inventorySharing: "on" | "off" | null;
}

/** An enroll's answer. A replaced enrollment names the bindings it ended, whose names the old installation may still list,
 *  and any cleanup after the switch that didn't finish. */
export interface EnrollResult extends NetworkInstallation {
  replaced?: { endedBindings: Array<{ id: string; localSession: string; participantName: string | null }>; oldAccount?: "confirmed" | "unconfirmed"; problems?: string[] };
}

interface Row {
  id: string; site: string; installation_id: string; name: string | null; allow_http: number; created_at: string;
  network_id: string | null; network_handle: string | null; network_label: string | null; ended_at: string | null; account_unenroll: string | null;
  inventory_sharing: string | null;
}

const project = (row: Row): NetworkInstallation => ({
  id: row.id, site: row.site, installationId: row.installation_id, name: row.name, allowHttp: row.allow_http === 1, createdAt: row.created_at,
  network: row.network_id ? { id: row.network_id, handle: row.network_handle, label: row.network_label } : null,
  endedAt: row.ended_at,
  accountUnenroll: row.account_unenroll === "confirmed" || row.account_unenroll === "unconfirmed" ? row.account_unenroll : null,
  inventorySharing: row.inventory_sharing === "on" || row.inventory_sharing === "off" ? row.inventory_sharing : null,
});

/** An enrollment as a person reads it: the network's label and handle, or that it isn't known yet. */
export function networkName(installation: Pick<NetworkInstallation, "network">): string {
  const network = installation.network;
  if (!network) return "network not yet known";
  const handle = network.handle ? ` (${network.handle})` : "";
  return `${network.label ?? network.id}${handle}`;
}

/** The network an account answer names: its explicit `network` field, or, from an answer without one, the network id in
 *  the rig (`n-<id>`) and the handle in the MCP front (`<site>/n/<handle>/mcp`). Null when neither says. */
export function answeredNetwork(body: unknown): (EnrolledNetwork & { explicit: boolean }) | null {
  const answer = (body ?? {}) as { network?: { id?: unknown; handle?: unknown; label?: unknown }; rig?: unknown; mcp?: unknown };
  const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
  const explicit = text(answer.network?.id);
  if (explicit) return { id: explicit, handle: text(answer.network?.handle), label: text(answer.network?.label), explicit: true };
  const rig = typeof answer.rig === "string" ? /^n-(.+)$/.exec(answer.rig.trim())?.[1] ?? null : null;
  if (!rig) return null;
  const mcp = typeof answer.mcp === "string" ? /\/n\/([^/]+)\/mcp\/?$/.exec(answer.mcp.trim())?.[1] ?? null : null;
  return { id: rig, handle: mcp, label: null, explicit: false };
}

/** Where the installation key lives: `<home>/network-secrets/<installation>/key.json`, private to this user. */
export function networkInstallationKeyFile(home: string, id: string): string {
  if (!/^neti-[0-9a-f]{20}$/.test(id)) throw new NetworkBindingError("invalid_installation_id", `'${id}' isn't a network installation id.`);
  return join(home, "network-secrets", id, "key.json");
}

const NAME = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;

/** The state reason of a binding a replaced enrollment ended: its name belongs to the old installation. */
export const REPLACED_REASON = "replaced by a new enrollment";

/** The state reason of a binding its enrollment's unenroll ended. */
export const UNENROLLED_REASON = "its network was unenrolled";

/** An unenroll's answer: the enrollment as it now stands (ended), the bindings it ended, whether the account confirmed it
 *  ended the installation there, why not when it didn't, and any local cleanup that didn't finish. */
export interface UnenrollResult extends NetworkInstallation {
  endedBindings: Array<{ id: string; localSession: string; participantName: string | null }>;
  account: "confirmed" | "unconfirmed";
  accountProblem?: string;
  problems?: string[];
}

/** A replace whose code renewed a different enrollment here: that one's new key is kept, so the route wakes its export. */
export class RenewedElsewhere extends NetworkBindingError {
  constructor(message: string, readonly renewed: string) { super("already_enrolled", message, 409); }
}

/** The account answered an enroll with already_enrolled, and named the network when it could. */
class AlreadyEnrolled extends NetworkBindingError {
  constructor(message: string, readonly network: EnrolledNetwork | null) { super("already_enrolled", message, 409); }
}

/** The enrollments a ref names exactly: the one whose id here it is, else those whose network id or handle it is. An id
 *  here is unique, while another site's network id or handle can be any text, this id included, so the id is checked first. */
const named = (ref: string, among: NetworkInstallation[]): NetworkInstallation[] => {
  const own = among.find((i) => i.id === ref);
  return own ? [own] : among.filter((i) => i.network?.id === ref || i.network?.handle === ref);
};
/** What to type to name an enrollment among some: its handle when that names only it there, else its id here, which always
 *  does. Each site makes its own handles, so two sites' networks can share one. */
const selector = (i: NetworkInstallation, among: NetworkInstallation[]): string => {
  const handle = i.network?.handle;
  const hits = handle ? named(handle, among) : [];
  return handle && hits.length === 1 && hits[0] === i ? handle : i.id;
};
/** Each enrollment and what to type for it. Two that would read alike also say their site. */
const choices = (among: NetworkInstallation[]): string => [...among].sort((a, b) => {
  for (const [left, right] of [[networkName(a), networkName(b)], [a.site, b.site], [a.id, b.id]]) {
    if (left !== right) return left! < right! ? -1 : 1;
  }
  return 0;
}).map((i) => {
  const name = networkName(i);
  const site = among.some((j) => j !== i && networkName(j) === name) ? ` at ${i.site}` : "";
  return `${name}${site}: ${selector(i, among)}`;
}).join("; ");

/** What's known about the account's side of an ended binding made through it: confirmed dropped, unconfirmed (a removal
 *  that failed or whose answer was lost), or left with an earlier account installation after the enrollment was replaced,
 *  which this daemon's key can neither drop nor confirm. `accountInstallationNow` is the account's id for the binding's
 *  enrollment as it is now. */
export function accountRemoval(binding: NetworkBinding, accountInstallationNow: string | null | undefined): "confirmed" | "unconfirmed" | "old-installation" | null {
  if (!binding.installationId || binding.state === "active") return null;
  if (binding.accountRemovedAt) return "confirmed";
  // The hub refused its credential, so nothing live is left there.
  if (binding.state === "revoked") return null;
  if (binding.accountInstallationId !== accountInstallationNow) return "old-installation";
  return "unconfirmed";
}

/** The command's time with the account ran out before a call was sent. */
class NotSent extends NetworkBindingError {}

/** What the account answers for the installation's participant list. */
interface Identities { participants: Array<{ name: string; state?: string; bearer?: string }>; mcp: string; rig: string }

export type AccountFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; redirect: "error"; signal: AbortSignal })
  => Promise<{ status: number; json(): Promise<unknown>; headers?: { get(name: string): string | null } }>;

/** How long one enroll, connect or disconnect may spend with the account in all, waiting for its turn included. */
export const ACCOUNT_DEADLINE_MS = 30_000;

/** One change at a time to an installation's participant list, across the stores each request makes. */
const listTurns = new Map<string, Promise<void>>();
async function inListTurn<T>(installationId: string, run: () => Promise<T>): Promise<T> {
  const before = listTurns.get(installationId) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => { release = resolve; });
  const chain = before.then(() => mine);
  listTurns.set(installationId, chain);
  try {
    await before;
    return await run();
  } finally {
    release();
    if (listTurns.get(installationId) === chain) listTurns.delete(installationId);
  }
}

export class NetworkInstallationStore {
  private readonly fetch: AccountFetch;
  constructor(
    private readonly db: Database.Database,
    private readonly home: string,
    private readonly opts: { fetch?: AccountFetch; selfHostId: () => string | null; now?: () => Date; newId?: () => string; timeoutMs?: number;
      /** The name a person knows this machine by (machine-name.ts), sent with an enroll so the account can show it. */
      machineName?: () => string | null },
  ) {
    this.fetch = opts.fetch ?? ((url, init) => fetch(url, init));
  }

  /** The active enrollments. */
  list(): NetworkInstallation[] {
    return (this.db.prepare("SELECT * FROM network_installations WHERE ended_at IS NULL ORDER BY created_at, id").all() as Row[]).map(project);
  }

  /** Every enrollment, unenrolled ones included: what a binding made through an ended one reads its history from. */
  all(): NetworkInstallation[] {
    return (this.db.prepare("SELECT * FROM network_installations ORDER BY created_at, id").all() as Row[]).map(project);
  }

  /** Trade the account page's one-time code for an installation's key. One OpenRig can be enrolled in several networks at
   *  a site, and a code's network is known only once the account has taken it: before the code goes, each enrollment here
   *  whose network isn't known yet learns it (best effort), so an already_enrolled answer names the one it means. With
   *  `replace` (bare for the one enrollment at the site, or naming one of several) that enrollment's turn comes first, so
   *  its wait counts against the same deadline: a wait that runs out sends no code, and the new key takes the old one's
   *  place only after the account accepted the new code. */
  async enroll(bindings: NetworkBindingStore, input: { code: unknown; site: unknown; allowHttp?: unknown; replace?: unknown; shareInventory?: unknown }): Promise<EnrollResult> {
    // The person chose to share this machine's fleet inventory as they enrolled (rig network enroll --share-inventory). It's
    // written with the enrollment's own record, so a choice made while a replace still waits on the account stands. Without
    // it, the enrollment keeps the choice it has: none, for a new one.
    return this.enrollOnce(bindings, { ...input, share: input.shareInventory === true });
  }

  private async enrollOnce(bindings: NetworkBindingStore, input: { code: unknown; site: unknown; allowHttp?: unknown; replace?: unknown; share: boolean }): Promise<EnrollResult> {
    const code = typeof input.code === "string" ? input.code.trim() : "";
    if (!code || /\s/.test(code)) throw new NetworkBindingError("invalid_code", "Give the one-time code the account page shows.");
    const site = validSite(input.site, input.allowHttp === true);
    const instance = this.instance();
    const until = this.deadline();
    // Same-code retries can rekey one installation before identities delivery. Keep acceptance and key writes in order;
    // distinct codes (including other networks) remain independent. Waiting spends the original command's deadline.
    return inListTurn(`enroll:${JSON.stringify([site, instance, code])}`, async () => {
      const atSite = this.list().filter((i) => i.site === site);
      const allowHttp = input.allowHttp === true ? 1 : 0;
      const named = typeof input.replace === "string" && input.replace.trim() !== "";
      if ((input.replace === true || named) && atSite.length > 0) {
        const target = named ? this.select(input.replace, atSite, "--replace --network <network>")
          : atSite.length === 1 ? atSite[0]! : this.selectionNeeded(atSite, "--replace --network <network>", `This OpenRig is enrolled in ${atSite.length} networks at ${site}.`);
        return inListTurn(target.id, async () => {
          const current = this.list().find((i) => i.id === target.id);
          if (!current) throw new NetworkBindingError("network_not_found", "That enrollment ended while this replacement waited. Enroll without --replace; the code wasn't sent.", 404);
          const next = await this.exchange(site, code, instance, until);
          const known = this.list().find((i) => i.site === site && i.installationId === next.installation.id);
          if (known) {
            // The choice goes with the enrollment the person named; a renewal of another one keeps that one's choice.
            const kept = this.keepRetry(known, next.key, next.network, known.id === current.id && input.share);
            if (known.id === current.id) return kept;
            throw new RenewedElsewhere(
              `The account renewed ${networkName(known)} (${known.id}); its new key is kept here. ${networkName(current)} (${current.id}) wasn't replaced. Use a code for the network you want to replace.`, known.id);
          }
          return this.replace(bindings, current, next, allowHttp, instance, until, input.share);
        });
      }
      if (named) throw new NetworkBindingError("network_not_found", `This OpenRig has no enrollment at ${site} to replace. Enroll without --replace.`, 404);

      await this.learnUnknown(bindings, atSite, until);
      let next;
      try {
        next = await this.exchange(site, code, instance, until);
      } catch (error) {
        if (error instanceof AlreadyEnrolled) throw this.alreadyEnrolled(site, error.network);
        throw error;
      }
      // The account's same-code retry answers with the installation this daemon already holds: its new key takes the place
      // of the one here, so a key the account just gave is never thrown away.
      const known = this.list().find((i) => i.site === site && i.installationId === next.installation.id);
      if (known) return this.keepRetry(known, next.key, next.network, input.share);
      const id = this.opts.newId?.() ?? `neti-${randomBytes(10).toString("hex")}`;
      const cleanup = writePrivateToken(networkInstallationKeyFile(this.home, id), next.key);
      try {
        this.db.prepare("INSERT INTO network_installations (id, site, installation_id, name, allow_http, created_at, inventory_sharing) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(id, site, next.installation.id, next.installation.name, allowHttp, (this.opts.now?.() ?? new Date()).toISOString(), input.share ? "on" : null);
      } catch (error) {
        cleanup();
        throw error;
      }
      this.recordNetwork(id, next.network && { ...next.network, explicit: true });
      return this.get(id);
    });
  }

  /** Keep a same-installation retry's accepted key, without ending bindings or a different selected enrollment. */
  private keepRetry(installation: NetworkInstallation, key: string, network: EnrolledNetwork | null, share = false): NetworkInstallation {
    const file = networkInstallationKeyFile(this.home, installation.id);
    const staged = `${file}.next`;
    rmSync(staged, { force: true });
    writePrivateToken(staged, key);
    renameSync(staged, file);
    if (share) this.db.prepare("UPDATE network_installations SET inventory_sharing = 'on' WHERE id = ?").run(installation.id);
    this.recordNetwork(installation.id, network && { ...network, explicit: true });
    return this.get(installation.id);
  }

  /** Each enrollment given whose network isn't known yet, and that lists at least one name, sends its own list again (the
   *  same names and leads, so nothing changes there) and keeps what the answer says. A failure, or an enrollment with no
   *  names, leaves it not yet known, which is never read as a duplicate. */
  private async learnUnknown(bindings: NetworkBindingStore, among: NetworkInstallation[], until: number): Promise<void> {
    const by = Math.min(until, Date.now() + Math.floor((this.opts.timeoutMs ?? ACCOUNT_DEADLINE_MS) / 3));
    for (const unknown of among.filter((i) => !i.network)) {
      // Learning is optional: a busy enrollment keeps its turn without holding up another network's code.
      if (listTurns.has(unknown.id)) continue;
      try {
        await inListTurn(unknown.id, async () => {
          const current = this.get(unknown.id);
          // Never an empty list: it would ask the account to drop nothing and, before the account names networks in its
          // answers, it reads back no network (`rig` is '' for an installation with no participants). One with no names
          // stays not yet known until a connect or a newer account answer names it.
          if (!current.network && !current.endedAt && this.listedNames(bindings, current).length > 0) {
            await this.setParticipants(bindings, current, () => this.listedNames(bindings, current), by);
          }
        });
      } catch { /* best effort: it stays not yet known */ }
    }
  }

  /** The account already has this OpenRig in the code's network: name that enrollment and how to replace it. */
  private alreadyEnrolled(site: string, network: EnrolledNetwork | null): NetworkBindingError {
    const atSite = this.list().filter((i) => i.site === site);
    const match = network ? atSite.find((i) => i.network?.id === network.id) : undefined;
    if (match) {
      return new NetworkBindingError("already_enrolled", `This OpenRig is already enrolled in ${networkName(match)} at ${site} (${match.id}), the network this code is for. It's still connected; carry on with rig network connect. To swap that enrollment for a new one, run rig network enroll <code> --site ${site} --replace --network ${selector(match, atSite)}.`, 409);
    }
    if (!network) {
      // The account didn't say which network: the code's network is one this OpenRig already has, which may be any here.
      return new NetworkBindingError("already_enrolled", `The account says this OpenRig is already connected to this code's network.${atSite.length ? ` Enrolled here at ${site}: ${choices(atSite)}. To swap one of them for a new enrollment, run rig network enroll <code> --site ${site} --replace --network <network>.` :" No enrollment here holds it: if you removed it on this machine, remove it on the account page too, then enroll with a new code."}`, 409);
    }
    const which = `the network ${network.label ?? network.id}${network.handle ? ` (${network.handle})` : ""}`;
    return new NetworkBindingError("already_enrolled", `The account says this OpenRig is already connected to ${which}, but no enrollment here holds it. If you removed it on this machine, remove it on the account page too, then enroll with a new code.${atSite.length ? ` Enrolled here at ${site}: ${choices(atSite)}.` : ""}`, 409);
  }

  /** The one enrollment a ref names among some: its id here, else its network's id or handle (named()), or a label exactly
   *  one has. */
  private select(raw: unknown, among: NetworkInstallation[], how: string): NetworkInstallation {
    const ref = typeof raw === "string" ? raw.trim() : "";
    const exact = named(ref, among);
    if (exact.length === 1) return exact[0]!;
    const labeled = among.filter((i) => i.network?.label === ref);
    if (exact.length === 0 && labeled.length === 1) return labeled[0]!;
    if (exact.length > 1 || labeled.length > 1) return this.selectionNeeded(among, how, `'${ref}' names more than one enrollment here.`);
    throw new NetworkBindingError("network_not_found", `No enrollment here is '${ref}'.${among.length ? ` Enrolled: ${choices(among)}.` : ""}`, 404);
  }

  /** A multi-network operation with no destination: list the choices and how to name one. */
  private selectionNeeded(among: NetworkInstallation[], how: string, lead: string): never {
    throw new NetworkBindingError("network_selection_needed", `${lead} Name the network with ${how}: ${choices(among)}.`, 409);
  }

  /** The code, with this daemon's host id, for an account installation and its key. */
  private async exchange(site: string, code: string, instance: string, until: number): Promise<{ installation: { id: string; name: string | null }; key: string; network: EnrolledNetwork | null }> {
    let answer;
    try {
      // The machine's name is display only: the account keys the installation on `instance`. Without a name, none is sent.
      const name = (() => { try { return this.opts.machineName?.() ?? null; } catch { return null; } })();
      answer = await this.call(site, "POST", "/api/connector/enroll", null, { code, instance, ...(name ? { name } : {}) }, until);
    } catch (error) {
      if (error instanceof NotSent) throw new NetworkBindingError(error.code, `${error.message} The code wasn't sent, so it's still good while it's current: try again.`, 503);
      if (error instanceof NetworkBindingError && error.code === "account_unavailable") {
        throw new NetworkBindingError("account_unavailable", `${error.message} Whether the account took the code is unknown: try again with the same code, and if it's refused, get a new one.`, 503);
      }
      throw error;
    }
    if (answer.status !== 200) {
      const error = errorCode(answer.body);
      if (answer.status === 409 && error === "already_enrolled") {
        const network = answeredNetwork(answer.body);
        throw new AlreadyEnrolled("The account says this OpenRig is already connected to this code's network.", network && { id: network.id, handle: network.handle, label: network.label });
      }
      if (answer.status === 400 || answer.status === 409) {
        throw new NetworkBindingError(error ?? "enroll_refused", `The account refused the code (${error ?? answer.status}). Get a new code from your account page.`, answer.status);
      }
      throw new NetworkBindingError("account_unavailable", `The account couldn't answer (${answer.status}). If the code is still current, try again with it; otherwise get a new one.`, 503);
    }
    const body = (answer.body ?? {}) as { installation?: { id?: unknown; name?: unknown }; key?: unknown };
    if (typeof body.installation?.id !== "string" || typeof body.key !== "string" || !body.key || /\s/.test(body.key)) {
      throw new NetworkBindingError("account_unexpected", "The account's answer to the enroll had no installation or key.", 502);
    }
    const network = answeredNetwork(answer.body);
    return { installation: { id: body.installation.id, name: typeof body.installation.name === "string" ? body.installation.name : null }, key: body.key,
      network: network?.explicit ? { id: network.id, handle: network.handle, label: network.label } : null };
  }

  /** The new key goes in beside the old one and takes its place, then the row and the old installation's active bindings
   *  change in one transaction. A failure before that commits leaves the row and bindings as they were and puts the old
   *  key back (with no old key, it removes the new one), though the account has already made the new installation.
   *  Moving key files happens outside the transaction, so a put-back or cleanup that also fails is named in the error,
   *  with where each key is. After the commit the replace has happened. The old key, kept until then, asks the account to
   *  end the old installation, which drops its names there (best effort: a lost or refused key doesn't undo the replace).
   *  The ended bindings are returned with whether that was confirmed, and any cleanup that didn't finish. */
  private async replace(bindings: NetworkBindingStore, old: NetworkInstallation,
    nextEnroll: { installation: { id: string; name: string | null }; key: string; network: EnrolledNetwork | null }, allowHttp: number, instance: string, until: number, share: boolean): Promise<EnrollResult> {
    const next = nextEnroll.installation;
    const key = nextEnroll.key;
    // The new installation's network, unless another active enrollment here holds it; otherwise it's learned later.
    const network = nextEnroll.network && !this.list().some((i) => i.id !== old.id && i.site === old.site && i.network?.id === nextEnroll.network!.id)
      ? nextEnroll.network : null;
    const file = networkInstallationKeyFile(this.home, old.id);
    const staged = `${file}.next`;
    const kept = `${file}.prev`;
    const ending = bindings.active().filter((b) => b.installationId === old.id);
    rmSync(staged, { force: true });
    const cleanup = writePrivateToken(staged, key);
    const hadKey = existsSync(file);
    let movedOld = false;
    let movedNew = false;
    try {
      if (hadKey) { renameSync(file, kept); movedOld = true; }
      renameSync(staged, file);
      movedNew = true;
      this.db.transaction(() => {
        // The sharing choice was made for the old network: it stays only when the new code is known to be for the same one.
        // --share-inventory sets it on in this same write.
        const sameNetwork = !!old.network && !!nextEnroll.network && old.network.id === nextEnroll.network.id;
        this.db.prepare("UPDATE network_installations SET installation_id = ?, name = ?, allow_http = ?, network_id = ?, network_handle = ?, network_label = ?, inventory_sharing = CASE WHEN ? THEN 'on' WHEN ? THEN inventory_sharing ELSE NULL END WHERE id = ?")
          .run(next.id, next.name, allowHttp, network?.id ?? null, network?.handle ?? null, network?.label ?? null, share ? 1 : 0, sameNetwork ? 1 : 0, old.id);
        bindings.markDisconnected(ending.map((b) => b.id), REPLACED_REASON);
      })();
    } catch (error) {
      // Putting a key back or removing the staged one can fail too (a full or read-only disk). Then say where each key
      // is, from the moves that finished, and say the new key is held nowhere only when that's established.
      const byHand: string[] = [];
      const newKeyAt: string[] = [];
      try {
        if (!hadKey) rmSync(file, { force: true });
        else if (movedOld) renameSync(kept, file);
      } catch (restore) {
        const why = (restore as Error).message.slice(0, 200);
        if (movedNew) newKeyAt.push(file);
        byHand.push(hadKey
          ? `The earlier key couldn't be put back (${why}); it's at ${kept}${movedNew ? `, and ${file} holds the new installation's key` : ""}. Move ${kept} back to ${file} before you go on.`
          : `The new key couldn't be removed (${why}): delete ${file} by hand.`);
      }
      try { cleanup(); } catch (left) {
        if (!movedNew) newKeyAt.push(staged);
        byHand.push(`The staged new key couldn't be removed (${(left as Error).message.slice(0, 200)}): delete ${staged} by hand.`);
      }
      const failed = `The account accepted the new code, but this daemon couldn't switch to it (${(error as Error).message.slice(0, 200)})`;
      const held = newKeyAt.length === 0 ? "whose key nothing here holds" : `whose key is in ${newKeyAt.join(" and ")} until then`;
      throw new NetworkBindingError("replace_failed", byHand.length === 0
        ? `${failed}, so nothing here changed. The account now has a new installation ${held}: remove it on the account page, then enroll again with a new code.`
        : `${failed}. Its record and bindings here are unchanged, but its key files need a step by hand. ${byHand.join(" ")} The account now has a new installation ${held}: remove it on the account page, then enroll again with a new code.`, 500);
    }
    const problems: string[] = [];
    // The replacement has committed. The account is asked, with the earlier key, to end the old installation. An earlier
    // key that can't be read, or wasn't here at all (the lost-key case --replace is for), leaves that end unconfirmed, as
    // unenroll does, and nothing is sent without it.
    let ended: string | null;
    if (!hadKey) {
      ended = `this daemon had no earlier key at ${file} to ask with`;
    } else {
      try {
        ended = await this.endAtAccount(old.site, readPrivateToken(kept, () => `The earlier key isn't at ${kept}.`), instance, until);
      } catch (error) {
        ended = (error as Error).message;
      }
    }
    const oldAccount: "confirmed" | "unconfirmed" = ended === null ? "confirmed" : "unconfirmed";
    if (ended === null) {
      for (const binding of bindings.list()) {
        if (binding.installationId === old.id && binding.accountInstallationId === old.installationId && !binding.accountRemovedAt) bindings.markAccountRemoved(binding.id);
      }
    } else {
      problems.push(`The account couldn't confirm it ended the old installation (${ended}): remove it on the account page so its names stop being listed.`);
    }
    try {
      rmSync(kept, { force: true });
    } catch (error) {
      problems.push(`The earlier key's backup at ${kept} couldn't be removed (${(error as Error).message.slice(0, 200)}). It's no longer used; remove it by hand.`);
    }
    for (const binding of ending) {
      // Already ended in the transaction; this removes its credential, and a failure says how to retry.
      try { bindings.disconnect(binding.id, REPLACED_REASON); } catch (error) { problems.push((error as Error).message); }
    }
    return { ...this.get(old.id), replaced: { endedBindings: ending.map((b) => ({ id: b.id, localSession: b.localSession, participantName: b.participantName })),
      oldAccount, ...(problems.length ? { problems } : {}) } };
  }

  /** Ask the account to end the installation a key belongs to, which revokes its participants there. Null when the account
   *  confirmed it (an installation already ended answers the same); otherwise why not. Never throws for the account's side. */
  private async endAtAccount(site: string, key: string, instance: string, until: number): Promise<string | null> {
    let answer;
    try {
      answer = await this.call(site, "POST", "/api/connector/unenroll", key, { instance }, until);
    } catch (error) {
      return (error as Error).message;
    }
    if (answer.status === 200) return null;
    if (answer.status === 401) return "the account doesn't recognize the installation's key";
    if (answer.status === 404) return "this account doesn't offer ending an installation from here yet";
    return `the account answered ${answer.status}${errorCode(answer.body) ? ` (${errorCode(answer.body)})` : ""}`;
  }

  /** The enrollment a name-only connect goes through: the one named; the only one; or, with several, the one the seat's
   *  latest connection went through. With several and nothing to go on, the choices are listed rather than guessed, since
   *  a guess could put the seat on the wrong network. */
  private choose(bindings: NetworkBindingStore, session: unknown, network: unknown): NetworkInstallation {
    const all = this.list();
    if (all.length === 0) throw new NetworkBindingError("not_enrolled", "This daemon isn't enrolled in an account. Run rig network enroll <code> --site <site> first, or connect with --hub and --token-file.", 404);
    if (typeof network === "string" && network.trim()) return this.select(network, all, "--network <network>");
    if (all.length === 1) return all[0]!;
    const seat = bindings.freeSeat(session);
    const enrolled = new Set(all.map((i) => i.id));
    // The seat's latest connection: its bindings in the order they were made, by creation time and then insertion order
    // (two made in the same millisecond), neither of which contact or cleanup changes.
    const made = this.db.prepare("SELECT installation_id AS installationId FROM network_bindings WHERE node_id = ? AND installation_id IS NOT NULL ORDER BY created_at, rowid")
      .all(seat.nodeId) as Array<{ installationId: string }>;
    const earlier = made.filter((b) => enrolled.has(b.installationId)).at(-1);
    if (earlier) return all.find((i) => i.id === earlier.installationId)!;
    return this.selectionNeeded(all, "--network <network>", `This OpenRig is enrolled in ${all.length} networks, and ${seat.session} hasn't connected through any of them.`);
  }

  /** Connect a seat as a participant name: list it with the account, then bind to the account's MCP front with the new
   *  bearer. The seat is checked first, so a refusal here sends nothing. A name the account keeps without a bearer had
   *  its answer lost earlier: it's dropped and listed again for a fresh one. */
  async connect(bindings: NetworkBindingStore, input: { session: unknown; name: unknown; network?: unknown }): Promise<NetworkBinding> {
    // One deadline with the account covers the whole connect, waiting for a turn included: a connect whose enrollment
    // ended while it waited chooses again from the enrollments as they are now, within the time it has left.
    let deadline: number | undefined;
    for (;;) {
      const installation = this.choose(bindings, input.session, input.network);
      bindings.freeSeat(input.session);
      const name = typeof input.name === "string" ? input.name.trim() : "";
      if (!NAME.test(name)) throw new NetworkBindingError("invalid_name", `'${name}' isn't a participant name: lowercase letters, digits and inner dashes, up to 32.`);
      const until = (deadline ??= this.deadline());
      const made = await inListTurn(installation.id, async () => {
        // In this installation's turn: checked again, with the enrollment as it is now (a replace may have run while this
        // waited), and every list sent reads the names to keep afresh.
        const current = this.get(installation.id);
        // Unenrolled while this waited: nothing is sent with its key, and the connect is answered as one made after it.
        if (current.endedAt) return null;
        const connecting = { ...bindings.freeSeat(input.session), name };
        if (this.listedNames(bindings, current).includes(name)) throw new NetworkBindingError("participant_already_connected", `${name} is already connected here.`, 409);
        const others = () => this.listedNames(bindings, current).filter((n) => n !== name);
        let answer = await this.setParticipants(bindings, current, () => [...others(), name], until, connecting);
        let bearer = answer.participants.find((p) => p.name === name)?.bearer;
        if (!bearer) {
          await this.setParticipants(bindings, current, others, until);
          answer = await this.setParticipants(bindings, current, () => [...others(), name], until, connecting);
          bearer = answer.participants.find((p) => p.name === name)?.bearer;
          if (!bearer) throw new NetworkBindingError("account_unexpected", `The account listed ${name} without a bearer, twice.`, 502);
        }
        try {
          return bindings.create({ session: input.session, hubUrl: answer.mcp, hubSeat: `${name}@${answer.rig}`, token: bearer,
            allowHttp: current.allowHttp, installation: { id: current.id, name, account: current.installationId } });
        } catch (error) {
          // Best effort: nothing here holds that bearer, so the account is asked to stop listing the name. If that fails,
          // the error says so, whatever failed here; the account may still list it.
          let unconfirmed = "";
          try {
            await this.setParticipants(bindings, current, others, until);
          } catch (drop) {
            unconfirmed = ` OpenRig couldn't confirm the account dropped ${name} again (${(drop as Error).message}); it may still list it.`;
          }
          if (!unconfirmed) throw error;
          if (error instanceof NetworkBindingError) throw new NetworkBindingError(error.code, `${error.message}${unconfirmed}`, error.status);
          throw new NetworkBindingError("binding_write_failed", `The binding couldn't be saved here (${(error as Error).message.slice(0, 200)}).${unconfirmed}`, 500);
        }
      });
      if (made) return made;
    }
  }

  /** After a binding made through the account ended here, the account stops listing its name, which revokes it there.
   *  Only an answered list that no longer has the name marks it removed; a failed or lost one leaves it unconfirmed. */
  async removeAtAccount(bindings: NetworkBindingStore, binding: NetworkBinding): Promise<NetworkBinding> {
    const installation = this.list().find((i) => i.id === binding.installationId);
    if (!installation || accountRemoval(binding, installation.installationId) !== "unconfirmed") return binding;
    const until = this.deadline();
    return inListTurn(installation.id, async () => {
      // Read again in the turn: what ran while this waited decides. Unenrolled: the account's answer to ending the installation
      // covers this name (removalOf reports it), and its key is gone, so nothing is sent. Replaced: the enrollment moved to
      // another account installation, which can't drop this name. Already confirmed: nothing to ask.
      const current = this.get(installation.id);
      const fresh = bindings.get(binding.id)!;
      if (current.endedAt || accountRemoval(fresh, current.installationId) !== "unconfirmed") return fresh;
      try {
        await this.setParticipants(bindings, current, () => this.listedNames(bindings, current), until);
      } catch (error) {
        throw new NetworkBindingError("account_update_unconfirmed",
          `${fresh.id} is ${fresh.state} here, but OpenRig couldn't confirm that the account dropped ${fresh.participantName} (${(error as Error).message}). Run \`rig network disconnect ${fresh.id}\` again.`, 502);
      }
      return bindings.get(binding.id)!;
    });
  }

  /** The fleet inventory snapshot (`fleet-inventory.ts`), whole, with this installation's key: the account's answer as it
   *  came, with a 429's `Retry-After` in seconds. It lists no participant and changes nothing else at the account. A key
   *  that's gone, or an account that can't be reached in time, throws as the other calls do. */
  async putInventory(installation: NetworkInstallation, snapshot: unknown): Promise<{ status: number; body: unknown; retryAfterSeconds: number | null }> {
    const key = readPrivateToken(networkInstallationKeyFile(this.home, installation.id),
      (file) => `The installation key for ${installation.id} isn't at ${file}.`);
    return this.call(installation.site, "PUT", "/api/connector/inventory", key, snapshot, this.deadline());
  }

  /** The network's machine directory (GET /api/connector/machines, machine-directory.ts) with this installation's key,
   *  reporting this build's version and capabilities in the request's headers: the account's answer as it came. A key
   *  that's gone, or an account that can't be reached in time, throws as the other calls do. */
  async readDirectory(installation: NetworkInstallation, report: { coreVersion: string | null; capabilities: readonly string[] }): Promise<{ status: number; body: unknown }> {
    const key = readPrivateToken(networkInstallationKeyFile(this.home, installation.id),
      (file) => `The installation key for ${installation.id} isn't at ${file}.`);
    const headers: Record<string, string> = { "X-OpenRig-Capabilities": report.capabilities.join(",") };
    if (report.coreVersion) headers["X-OpenRig-Core-Version"] = report.coreVersion.slice(0, 40);
    const answer = await this.call(installation.site, "GET", `/api/connector/machines?instance=${encodeURIComponent(this.instance())}`, key, undefined, this.deadline(), headers);
    return { status: answer.status, body: answer.body };
  }

  /** Whether this enrollment's network is its person's own: the account's `ownAccount` (GET /api/connector/studio), true
   *  exactly when the account that owns the network has this machine registered as its own computer. Null, with why, when
   *  that isn't known: an older account that doesn't say, or a refusal. An account that can't be reached in time throws,
   *  as the other calls do. Unknown is never read as the person's own. */
  async ownAccount(installation: NetworkInstallation): Promise<{ ownAccount: boolean | null; reason: string | null }> {
    const key = readPrivateToken(networkInstallationKeyFile(this.home, installation.id),
      (file) => `The installation key for ${installation.id} isn't at ${file}.`);
    const answer = await this.call(installation.site, "GET", `/api/connector/studio?instance=${encodeURIComponent(this.instance())}`, key, undefined, this.deadline());
    if (answer.status !== 200) return { ownAccount: null, reason: errorCode(answer.body) ?? `http_${answer.status}` };
    const own = (answer.body as { ownAccount?: unknown } | null)?.ownAccount;
    return typeof own === "boolean" ? { ownAccount: own, reason: null } : { ownAccount: null, reason: "not_said" };
  }

  /** The person's choice about sharing this machine's fleet inventory with one network: "on", "off", or "auto" for no
   *  choice, which shares it only on a network they own. `ref` names the enrollment as unenroll's does. */
  setInventorySharing(ref: unknown, sharing: unknown): NetworkInstallation {
    const value = sharing === "on" || sharing === "off" ? sharing : sharing === "auto" ? null : undefined;
    if (value === undefined) throw new NetworkBindingError("invalid_sharing", "Choose on, off or auto.");
    const target = this.select(ref, this.list(), "rig network sharing <network>");
    this.db.prepare("UPDATE network_installations SET inventory_sharing = ? WHERE id = ?").run(value, target.id);
    return this.get(target.id);
  }

  /** `accountRemoval` against this binding's enrollment as it is now. A binding whose enrollment was unenrolled reads what
   *  the account said about ending that installation, which revoked every name it listed. */
  removalOf(binding: NetworkBinding): ReturnType<typeof accountRemoval> {
    const now = binding.installationId ? this.all().find((i) => i.id === binding.installationId) : undefined;
    if (now?.endedAt && binding.state !== "active" && binding.state !== "revoked" && !binding.accountRemovedAt
      && binding.accountInstallationId === now.installationId) return now.accountUnenroll ?? "unconfirmed";
    return accountRemoval(binding, now?.installationId);
  }

  /** The network a binding was made through, for status: its enrollment's network, or only the enrollment when its network
   *  isn't known yet, and whether that enrollment was unenrolled (the account page is then the remedy for a name the
   *  account didn't confirm dropping). Null for a binding made with --hub. */
  networkOf(binding: NetworkBinding): { enrollment: string; network: EnrolledNetwork | null; ended: boolean } | null {
    const installation = binding.installationId ? this.all().find((i) => i.id === binding.installationId) : undefined;
    return installation ? { enrollment: installation.id, network: installation.network, ended: installation.endedAt !== null } : null;
  }

  /** End one enrollment, leaving the others and their bindings as they are. In its turn: its active bindings end here
   *  first; the account is asked to end the installation, which revokes its names there; then each binding's credential,
   *  the installation key and the row's active state go. The local half always completes. The account's half is reported
   *  as confirmed only when the account answered so; otherwise as unconfirmed, with the account page as the remedy. */
  async unenroll(bindings: NetworkBindingStore, ref: unknown): Promise<UnenrollResult> {
    const target = this.select(ref, this.list(), "rig network unenroll <network>");
    const instance = this.instance();
    const until = this.deadline();
    return inListTurn(target.id, async () => {
      const current = this.get(target.id);
      // Another unenroll ended it while this waited: its outcome is the answer, and nothing is asked again or recorded over it.
      if (current.endedAt) return { ...current, endedBindings: [], account: current.accountUnenroll ?? "unconfirmed" };
      const ending = bindings.active().filter((b) => b.installationId === current.id);
      bindings.markDisconnected(ending.map((b) => b.id), UNENROLLED_REASON);
      const file = networkInstallationKeyFile(this.home, current.id);
      let accountProblem: string | null;
      try {
        accountProblem = await this.endAtAccount(current.site, readPrivateToken(file, () => `The installation key for ${current.id} isn't at ${file}.`), instance, until);
      } catch (error) {
        accountProblem = (error as Error).message;
      }
      const account: "confirmed" | "unconfirmed" = accountProblem === null ? "confirmed" : "unconfirmed";
      if (account === "confirmed") {
        for (const binding of bindings.list()) {
          if (binding.installationId === current.id && binding.accountInstallationId === current.installationId && !binding.accountRemovedAt
            && binding.state !== "active") bindings.markAccountRemoved(binding.id);
        }
      }
      const problems: string[] = [];
      for (const binding of ending) {
        try { bindings.disconnect(binding.id, UNENROLLED_REASON); } catch (error) { problems.push((error as Error).message); }
      }
      // Ended before its key goes: a stop between the two leaves an ended enrollment, whose key the credential sweep removes,
      // never an active one without its key. The account's answer is recorded with it.
      this.db.prepare("UPDATE network_installations SET ended_at = ?, account_unenroll = ? WHERE id = ?")
        .run((this.opts.now?.() ?? new Date()).toISOString(), account, current.id);
      try {
        rmSync(dirname(file), { recursive: true, force: true });
      } catch (error) {
        problems.push(`The installation key at ${file} couldn't be removed (${(error as Error).message.slice(0, 200)}); it's no longer used, and the credential sweep tries again later.`);
      }
      return { ...this.get(current.id), endedBindings: ending.map((b) => ({ id: b.id, localSession: b.localSession, participantName: b.participantName })),
        account, ...(accountProblem !== null ? { accountProblem } : {}), ...(problems.length ? { problems } : {}) };
    });
  }

  private get(id: string): NetworkInstallation {
    return project(this.db.prepare("SELECT * FROM network_installations WHERE id = ?").get(id) as Row);
  }

  private listedNames(bindings: NetworkBindingStore, installation: NetworkInstallation): string[] {
    return bindings.active().filter((b) => b.installationId === installation.id && b.participantName).map((b) => b.participantName!);
  }

  /** The one name the account knows a seat by: its canonical `{pod}-{member}@{rig}` from the node, whether it connected by
   *  that address or its physical session name. A seat with no pod (a flat legacy rig) keeps the name it connected with.
   *  Deliberately the derived name, not the inventory's `canonicalSessionName ?? derived` form other views use: that one is
   *  the physical session, which a staged or renamed seat changes, and the account compares this string exactly. */
  private seatName(nodeId: string, connectedAs: string): string {
    const node = this.db.prepare("SELECT n.logical_id AS logicalId, r.name AS rigName FROM nodes n JOIN rigs r ON r.id = n.rig_id WHERE n.id = ?")
      .get(nodeId) as { logicalId: string; rigName: string } | undefined;
    return (node && deriveCanonicalFromEntry(node)) ?? connectedAs;
  }

  private instance(): string {
    const instance = this.opts.selfHostId();
    if (!instance) throw new NetworkBindingError("instance_unknown", "This daemon hasn't resolved its host id yet. Try again once it's fully up.", 503);
    return instance;
  }

  private deadline(): number {
    return Date.now() + (this.opts.timeoutMs ?? ACCOUNT_DEADLINE_MS);
  }

  private async setParticipants(bindings: NetworkBindingStore, installation: NetworkInstallation, names: () => string[], until: number, connecting?: { nodeId: string; name: string; session: string }): Promise<Identities> {
    const instance = this.instance();
    const repair = `Get a new code from the account page and run rig network enroll <code> --site ${installation.site} --replace.`;
    const key = readPrivateToken(networkInstallationKeyFile(this.home, installation.id),
      (file) => `The installation key for ${installation.id} isn't at ${file}. ${repair}`);
    const put = () => {
      const participants = names();
      const candidates = bindings.active().filter((binding) => binding.installationId === installation.id && binding.participantName)
        .map((binding) => ({ name: binding.participantName!, nodeId: binding.nodeId, session: binding.localSession }));
      if (connecting) candidates.push(connecting);
      const leads = [...new Set(candidates.filter((candidate) => {
        if (!participants.includes(candidate.name)) return false;
        const node = this.db.prepare("SELECT rig_id FROM nodes WHERE id = ?").get(candidate.nodeId) as { rig_id: string } | undefined;
        return node && resolveRigRepresentativeNodeId(this.db, node.rig_id) === candidate.nodeId;
      }).map((candidate) => candidate.name))];
      // Which local seat each listed name is, the one connecting in this request included, so the account can tell a seat
      // reconnecting from another seat taking a disconnected name. The account compares it exactly, so it's the seat's one
      // canonical name, whichever spelling connected it.
      const localSessions = Object.fromEntries(candidates.filter((candidate) => participants.includes(candidate.name))
        .map((candidate) => [candidate.name, this.seatName(candidate.nodeId, candidate.session)]));
      // Keep the existing string list: older services ignore the additive top-level lead and local-seat declarations.
      return this.call(installation.site, "PUT", "/api/connector/identities", key, { instance, participants,
        ...(leads.length ? { leads } : {}), ...(Object.keys(localSessions).length ? { localSessions } : {}) }, until);
    };
    let answer = await put();
    // The account couldn't apply a drop while something else changed this installation: the list is read and sent once more.
    if (answer.status === 409 && errorCode(answer.body) === "drop_failed") answer = await put();
    if (answer.status !== 200) {
      const error = errorCode(answer.body);
      if (answer.status === 409 && error === "drop_failed") {
        throw new NetworkBindingError("account_busy", "The account was changing this installation's participants at the same time. Try again.", 503);
      }
      if (answer.status === 409) {
        const message = error === "name_taken" ? refusalMessage(answer.body) : null;
        throw new NetworkBindingError(error ?? "name_taken", message ?? "Another connection to the account already uses that name. Choose another.", 409);
      }
      if (answer.status === 401) throw new NetworkBindingError(error ?? "not_enrolled", `The account doesn't recognize this installation any more. ${repair}`, 401);
      if (answer.status === 400) throw new NetworkBindingError(error ?? "bad_names", "The account refused the participant names.", 400);
      throw new NetworkBindingError("account_unavailable", `The account couldn't answer (${answer.status}). Try again.`, 503);
    }
    const body = (answer.body ?? {}) as Partial<Identities>;
    if (!Array.isArray(body.participants) || typeof body.mcp !== "string" || typeof body.rig !== "string") {
      throw new NetworkBindingError("account_unexpected", "The account's answer had no participants, MCP front or rig.", 502);
    }
    // The answer is what this account installation now lists: a binding that ended while listed under it, whose name
    // isn't in the answer, is confirmed dropped. A name listed under an earlier installation is never confirmed here.
    const listed = new Set(body.participants.map((p) => p.name));
    for (const ended of bindings.list()) {
      if (ended.installationId === installation.id && ended.participantName && !listed.has(ended.participantName)
        && accountRemoval(ended, installation.installationId) === "unconfirmed") {
        bindings.markAccountRemoved(ended.id);
      }
    }
    this.recordNetwork(installation.id, answeredNetwork(body));
    return body as Identities;
  }

  /** Keep what an account answer says this enrollment's network is. An explicit `network` field is the account's word and
   *  wins; one read from the rig and MCP front only fills what isn't known. A network another active enrollment here already
   *  holds is left unrecorded, so this one stays not yet known rather than failing the call the answer came with. */
  private recordNetwork(id: string, network: ReturnType<typeof answeredNetwork>): void {
    if (!network) return;
    const sql = network.explicit
      ? "UPDATE network_installations SET network_id = ?, network_handle = COALESCE(?, network_handle), network_label = COALESCE(?, network_label) WHERE id = ?"
      : "UPDATE network_installations SET network_id = COALESCE(network_id, ?), network_handle = COALESCE(network_handle, ?), network_label = COALESCE(network_label, ?) WHERE id = ?";
    try {
      this.db.prepare(sql).run(network.id, network.handle, network.label, id);
    } catch (error) {
      if (!String((error as { code?: unknown }).code ?? "").startsWith("SQLITE_CONSTRAINT")) throw error;
    }
  }

  private async call(site: string, method: string, path: string, key: string | null, payload: unknown, until: number,
    extraHeaders: Record<string, string> = {}): Promise<{ status: number; body: unknown; retryAfterSeconds: number | null }> {
    const left = until - Date.now();
    if (left <= 0) throw new NotSent("account_unavailable", `The account at ${site} wasn't reached in time: this command's time with the account ran out.`, 503);
    let res;
    try {
      // The key goes only to the site the person enrolled at: a redirect isn't followed with it, and a stalled call ends.
      res = await this.fetch(new URL(path, site).toString(), {
        method,
        headers: { "Content-Type": "application/json", ...extraHeaders, ...(key ? { Authorization: `Bearer ${key}` } : {}) },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
        redirect: "error",
        signal: AbortSignal.timeout(left),
      });
    } catch (error) {
      const cause = (error as { cause?: { message?: unknown } }).cause?.message;
      if (typeof cause === "string" && /redirect/i.test(cause)) {
        throw new NetworkBindingError("account_redirected", `The account at ${site} answered with a redirect, which isn't followed with the installation key. Use the site's own URL.`, 502);
      }
      throw new NetworkBindingError("account_unavailable", `The account at ${site} couldn't be reached: ${(error as Error).message.slice(0, 200)}.`, 503);
    }
    let body: unknown = null;
    try { body = await res.json(); } catch { /* no JSON body */ }
    // Whole seconds only; an HTTP date or anything else reads as no hint.
    const retryAfter = res.headers?.get("retry-after")?.trim() ?? "";
    return { status: res.status, body, retryAfterSeconds: /^\d{1,6}$/.test(retryAfter) ? Number(retryAfter) : null };
  }
}

function errorCode(body: unknown): string | null {
  const error = (body as { error?: unknown } | null)?.error;
  return typeof error === "string" && /^[a-z][a-z0-9_]*$/.test(error) ? error : null;
}

/** Account advice is plain display text, not a serialized error body or terminal formatting. */
function refusalMessage(body: unknown): string | null {
  const message = (body as { message?: unknown } | null)?.message;
  // Bound work before stripping terminal sequences from account-supplied text.
  if (typeof message !== "string" || message.length > 4096) return null;
  const text = displayLine(message);
  if (!text) return null;
  try { JSON.parse(text); return null; } catch { return displayText(text); }
}

/** The account's site: https, or plain http on the person's choice, with no credential in it. */
function validSite(raw: unknown, allowHttp: boolean): string {
  if (typeof raw !== "string" || !raw.trim()) throw new NetworkBindingError("invalid_site", "Give the account's site URL with --site.");
  let url: URL;
  try { url = new URL(raw.trim()); } catch { throw new NetworkBindingError("invalid_site", `'${raw}' isn't a URL.`); }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new NetworkBindingError("invalid_site", "The site must use https (or http).");
  if (url.username || url.password) throw new NetworkBindingError("invalid_site", "The site URL can't hold a credential.");
  if (url.protocol === "http:" && !allowHttp) {
    throw new NetworkBindingError("http_not_allowed", `${url.origin} is plain http, so the installation key and every participant's token would cross the network unencrypted, where they can be read. Use the site's https URL, or enroll again with --allow-http to accept that.`);
  }
  return url.origin + "/";
}
