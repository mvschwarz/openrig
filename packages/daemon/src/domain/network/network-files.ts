/**
 * Files that travel with network work: the ones a request or an answer brings here, saved on this machine for the seat to
 * open, and the one a seat sends with its request or its answer.
 *
 * A received file is read whole from the hub by its id (rig_queue_show with fileId), checked against the sha256 the hub listed
 * it with, and saved as this OpenRig's own copy under the daemon's state (state/network-inbound-files), as Slack's inbound
 * files are (state/slack-inbound-media): private to this user, written to a temporary name and then moved into place, one
 * folder per binding and hub item and one per file id, under its own name, so the same file read again is the same file. The item names each by
 * its path, and says plainly which didn't come and why.
 *
 * A sent file is read by the same contained reader Slack uses for an item's evidence (slack-delivery.ts defaultReadLocalImage):
 * an absolute path inside the daemon's shared roots, one open, no link followed out of a root, its size checked before it's read.
 * It may be any kind the hub keeps: a picture, a PDF, a text file or a sound. A picture is told by its first bytes here; the hub
 * types the rest by their bytes and says, in words that come back, when one isn't what its name says.
 */
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { defaultReadLocalImage } from "../gateway/slack/slack-delivery.js";
import { imageTypeOf } from "../files/image-type.js";
import type { AllowlistRoot } from "../files/path-safety.js";
import { HubError, type HubAttachment, type HubSession } from "./hub-client.js";
import { NetworkBindingError } from "./network-bindings.js";

/** The most one file can be, as the hub takes it (the hub's cap). */
export const NETWORK_FILE_MAX_BYTES = 2 * 1024 * 1024;
/** The most files a request holds on the hub (the hub's per-request limit): no more are read for one item. */
export const NETWORK_FILES_PER_ITEM = 4;
/** The kinds the hub keeps, by their names' extensions (pictures, a PDF, text files, sounds). */
export const NETWORK_FILE_EXT: ReadonlySet<string> = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".pdf",
  ".csv", ".tsv", ".txt", ".md", ".markdown", ".json", ".wav", ".mp3", ".m4a"]);
const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
/** Said where a file's kind is refused: the kinds a file may be, in words. */
export const NETWORK_FILE_KINDS_WORDS = "a picture (PNG, JPEG, GIF or WebP), a PDF, a text file (CSV, TSV, TXT, MD or JSON) or a sound (WAV, MP3 or M4A)";

export interface SavedNetworkFile { name: string; localPath: string; mimeType: string; bytes: number; side?: "request" | "answer" }
/** A file that didn't come, and why. `transient`: the hub didn't answer its read (unavailable), so a later read may bring it. */
export interface MissedNetworkFile { name: string; error: string; transient?: boolean }
export interface NetworkFilesResult { stored: SavedNetworkFile[]; failed: MissedNetworkFile[] }

/** Where a binding's files for one hub item are kept. Both ids are reduced to safe characters, and the item's folder carries a
 *  digest of its id as given, so two ids that reduce alike never share one. */
const safeSegment = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80) || "_";
/** A binding's own folder of the files its network brought. */
function bindingInboundDir(home: string, bindingId: string): string {
  return path.join(home, "state", "network-inbound-files", safeSegment(bindingId));
}
export function networkFilesDir(home: string, bindingId: string, hubQitemId: string): string {
  const digest = createHash("sha256").update(hubQitemId).digest("hex").slice(0, 12);
  return path.join(bindingInboundDir(home, bindingId), `${safeSegment(hubQitemId)}-${digest}`);
}

/** A file id as a folder name. An id with capitals carries a digest of itself, so two ids that differ only in case never share a
 *  folder on a case-insensitive disk. */
function idFolder(id: string): string {
  return id === id.toLowerCase() ? id : `${id.toLowerCase()}-${createHash("sha256").update(id).digest("hex").slice(0, 8)}`;
}

/** A file's name made safe to keep on disk: without its folders, in safe characters, no leading dots, at most 80 characters with its
 *  extension kept when it's cut. */
function diskName(name: string): string {
  const base = path.basename(name.replace(/\\/g, "/")).replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "") || "file";
  if (base.length <= 80) return base;
  const ext = path.extname(base).slice(0, 12);
  return `${base.slice(0, 80 - ext.length)}${ext}`;
}

/** A file's name on one line and without its folders, for a line about it. */
function shownName(name: string): string {
  return (path.basename(name.replace(/\\/g, "/")) || name).replace(/\s+/g, " ").trim().slice(0, 120) || "(unnamed)";
}

/** The sha256 of a file already saved at this path, or null when there's none (or it isn't a regular file). */
function savedSha(file: string): string | null {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile()) return null;
    return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  } catch { return null; }
}

function writePrivate(file: string, bytes: Uint8Array): void {
  const temp = path.join(path.dirname(file), `.network-inbound-${randomUUID()}.tmp`);
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    try { fs.writeFileSync(fd, bytes); } finally { fs.closeSync(fd); }
    fs.renameSync(temp, file);
  } catch (error) {
    try { fs.unlinkSync(temp); } catch { /* the write's own error is the one to report */ }
    throw error;
  }
}

/**
 * Save an item's files here: each read whole from the hub by its id, through the item they're listed on (the hub finds any hop's
 * file through it), checked against the listed sha256 and size, and kept under networkFilesDir. A file saved before with the same
 * bytes is used as it is, without reading the hub again. At most NETWORK_FILES_PER_ITEM are read. It never throws: each file
 * that can't come is named with why, and the rest still come; one the hub didn't answer for is marked transient (filesWait).
 * A refused credential throws its HubError: it's the pass's to stop on.
 */
export async function saveNetworkFiles(hub: Pick<HubSession, "file">, home: string,
  where: { bindingId: string; hubQitemId: string }, files: readonly HubAttachment[]): Promise<NetworkFilesResult> {
  const stored: SavedNetworkFile[] = [];
  const failed: MissedNetworkFile[] = [];
  const dir = networkFilesDir(home, where.bindingId, where.hubQitemId);
  const seen = new Set<string>();
  for (const file of files) {
    const name = shownName(file.name || file.id);
    if (seen.has(file.id)) continue;
    seen.add(file.id);
    if (seen.size > NETWORK_FILES_PER_ITEM) { failed.push({ name, error: `only the first ${NETWORK_FILES_PER_ITEM} files of an item are read` }); continue; }
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(file.id) || !/^[0-9a-f]{64}$/.test(file.sha256)) { failed.push({ name, error: "the hub listed it without an id and sha256 this OpenRig can check" }); continue; }
    if (file.size > NETWORK_FILE_MAX_BYTES) { failed.push({ name, error: `it's ${file.size} bytes, over the ${NETWORK_FILE_MAX_BYTES}-byte cap` }); continue; }
    // In a folder of its id, under its own name: a file sent on from here goes under the name it came with.
    const localPath = path.join(dir, idFolder(file.id), diskName(file.name));
    const side = file.side ? { side: file.side } : {};
    try {
      if (savedSha(localPath) === file.sha256) { stored.push({ name, localPath, mimeType: file.mimeType, bytes: fs.statSync(localPath).size, ...side }); continue; }
      const read = await hub.file(where.hubQitemId, file.id);
      const bytes = Buffer.from(read.data, "base64");
      const sha = createHash("sha256").update(bytes).digest("hex");
      if (bytes.length > NETWORK_FILE_MAX_BYTES) { failed.push({ name, error: `it came as ${bytes.length} bytes, over the ${NETWORK_FILE_MAX_BYTES}-byte cap` }); continue; }
      if (sha !== file.sha256 || read.sha256 !== file.sha256) { failed.push({ name, error: "its bytes didn't match the sha256 the hub listed it with, so it wasn't kept" }); continue; }
      fs.mkdirSync(path.dirname(localPath), { recursive: true, mode: 0o700 });
      // Every folder from the daemon's own down to the file's is a real folder: one put there as a link never takes the write elsewhere.
      if (!unlinkedBelow(path.join(home, "state", "network-inbound-files"), path.dirname(localPath))) { failed.push({ name, error: "a folder where it would be kept is a link, so it wasn't kept" }); continue; }
      writePrivate(localPath, bytes);
      stored.push({ name, localPath, mimeType: read.mimeType || file.mimeType, bytes: bytes.length, ...side });
    } catch (error) {
      if (error instanceof HubError && error.kind === "revoked") throw error;
      failed.push({ name, error: `it couldn't be read from the hub: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300),
        ...(error instanceof HubError && error.kind === "unavailable" ? { transient: true } : {}) });
    }
  }
  return { stored, failed };
}

/** An item's files, saved here (saveNetworkFiles) where the hub hands them out one by one (it offers rig_queue_show's fileId); on
 *  one that doesn't, or whose tool list can't be read now, each is named as not come, with why. */
export async function receiveNetworkFiles(hub: Pick<HubSession, "file" | "offers">, home: string,
  where: { bindingId: string; hubQitemId: string }, files: readonly HubAttachment[]): Promise<NetworkFilesResult> {
  let offered: boolean;
  try { offered = await hub.offers("rig_queue_show", "fileId"); } catch { offered = false; }
  if (!offered) return { stored: [], failed: files.map((f) => ({ name: shownName(f.name || f.id), error: "this network's hub doesn't hand out its files to this OpenRig" })) };
  return saveNetworkFiles(hub, home, where, files);
}

/** How long an item whose file the hub didn't answer for waits for a later read before it comes without that file. */
export const NETWORK_FILE_RETRY_MS = 10 * 60_000;
const fileWaits = new Map<string, number>();

/**
 * Whether to leave an item (`key`: its binding and hub id) for a later pass because a file of it wasn't read for a passing reason
 * (the hub didn't answer). It waits from the first such read for up to NETWORK_FILE_RETRY_MS, and then comes with that file named as
 * not come, so one file that never reads holds back only its own item, never the rest of the pass, and never for good.
 */
export function filesWait(key: string, result: NetworkFilesResult, nowMs: number): boolean {
  if (!result.failed.some((f) => f.transient)) { fileWaits.delete(key); return false; }
  const since = fileWaits.get(key) ?? nowMs;
  if (nowMs - since >= NETWORK_FILE_RETRY_MS) { fileWaits.delete(key); return false; }
  if (!fileWaits.has(key) && fileWaits.size >= 1000) fileWaits.delete(fileWaits.keys().next().value!);
  fileWaits.set(key, since);
  return true;
}

/** The item's lines about its files: each saved one by its path (Slack's own form: `- <path> (<name>, <type>, <n> bytes)`), and
 *  each that didn't come, with why. Empty when there were none. */
export function networkFileLines(result: NetworkFilesResult, heading: string): string[] {
  if (!result.stored.length && !result.failed.length) return [];
  // Words the hub gave (a type, an error) stay on their line: a line break or control character in them never makes a line of its own.
  const oneLine = (s: string) => s.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").trim();
  const shownType = (t?: string) => (t && /^[A-Za-z0-9.+-]{1,64}\/[A-Za-z0-9.+-]{1,64}$/.test(t) ? `, ${t}` : "");
  return [
    ...(result.stored.length ? [heading, ...result.stored.map((f) => `- ${f.localPath} (${oneLine(f.name)}${shownType(f.mimeType)}, ${f.bytes} bytes)`)] : []),
    ...result.failed.map((f) => `FILE TRANSFER FAILED: ${oneLine(f.name)} — ${oneLine(f.error)}`),
  ];
}

/** Whether `dir`, at or under `base`, is reached with no link on the way: its real path is the one its name gives. */
function unlinkedBelow(base: string, dir: string): boolean {
  try {
    const rel = path.relative(base, dir);
    if (rel.startsWith("..") || path.isAbsolute(rel)) return false;
    return fs.realpathSync(dir) === path.join(fs.realpathSync(base), rel);
  } catch { return false; }
}

/** A binding's own folder of files its network brought (saveNetworkFiles), a root a file may be sent on from as it is: a seat
 *  hands a file it received on without copying it into a shared root first. Only that binding's: a file one network brought
 *  never goes out through another. */
export function networkInboundRoot(home: string, bindingId: string): AllowlistRoot {
  const dir = bindingInboundDir(home, bindingId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return { name: "network-inbound-files", canonicalPath: fs.realpathSync(dir) };
}

/** The daemon's own folder for a request's file given as bytes (stageNetworkSendFile), a root a request's file may be read from. */
export function networkSendRoot(home: string): AllowlistRoot {
  const dir = path.join(home, "state", "network-outbound-files");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return { name: "network-outbound-files", canonicalPath: fs.realpathSync(dir) };
}

const TYPE_EXT: Record<string, string> = { "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp", "application/pdf": ".pdf",
  "text/csv": ".csv", "text/tab-separated-values": ".tsv", "text/plain": ".txt", "text/markdown": ".md", "application/json": ".json",
  "audio/wav": ".wav", "audio/mpeg": ".mp3", "audio/mp4": ".m4a" };

/**
 * Keep a file given as bytes ({ name, mimeType?, data: base64 }) in the daemon's own folder (networkSendRoot), in a folder named by
 * its sha256 and under a safe form of its own name (the name the other side sees), private to this user, and return its path. A
 * name without a kind's extension takes one from its mimeType. Throws `invalid_file` (nothing written) for anything that isn't one
 * such file up to the cap.
 */
export function stageNetworkSendFile(home: string, given: unknown): string {
  const f = (given ?? {}) as Record<string, unknown>;
  const refuse = (m: string) => { throw new NetworkBindingError("invalid_file", m); };
  if (typeof f.data !== "string" || !f.data) refuse("The file's data is its bytes as base64.");
  // Over the cap by its length alone, it isn't decoded at all.
  if ((f.data as string).length > Math.ceil(NETWORK_FILE_MAX_BYTES / 3) * 4 + 4096) refuse(`The file is over the ${NETWORK_FILE_MAX_BYTES}-byte cap.`);
  const bytes = Buffer.from(f.data as string, "base64");
  if (!bytes.length || bytes.toString("base64").replace(/=+$/, "") !== (f.data as string).replace(/\s+/g, "").replace(/=+$/, "")) refuse("The file's data isn't base64.");
  if (bytes.length > NETWORK_FILE_MAX_BYTES) refuse(`The file is ${bytes.length} bytes, over the ${NETWORK_FILE_MAX_BYTES}-byte cap.`);
  let base = diskName(String(f.name ?? ""));
  const typed = typeof f.mimeType === "string" ? TYPE_EXT[f.mimeType.toLowerCase()] : undefined;
  if (!NETWORK_FILE_EXT.has(path.extname(base).toLowerCase()) && typed) base = diskName(`${base}${typed}`);
  if (!NETWORK_FILE_EXT.has(path.extname(base).toLowerCase())) refuse(`${base} can't go with a request: only ${NETWORK_FILE_KINDS_WORDS} can, by its name's extension or its mimeType.`);
  const sha = createHash("sha256").update(bytes).digest("hex");
  const dir = path.join(networkSendRoot(home).canonicalPath, sha.slice(0, 16));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, base);
  if (savedSha(file) !== sha) writePrivate(file, bytes);
  return file;
}

/** A file to send, read now, or why it can't go: `skipped` for the seat, and `reader`'s reason, said to the other side naming the
 *  file only, or null when the reference isn't a file on this machine (a link, say). */
export type NetworkSendFile = { name: string; data: string; sha256: string } | { name: string; skipped: string; reason: string | null };

/**
 * Read the file a seat names to send (`ref`, an absolute path) inside the daemon's shared roots (`roots`), as an answer's file
 * has always been read: one of the kinds the hub keeps, at most NETWORK_FILE_MAX_BYTES, and a picture that is one by its first
 * bytes. `where` names this machine in a reason ("this OpenRig"). `scope`: the root names a scoped caller's grant allows, when
 * `roots` are those only, so a file in another shared root is said to be outside its grant, not outside every root.
 */
export function readNetworkSendFile(ref: string, roots: AllowlistRoot[], where: string, withWhat: "an answer" | "a request" = "an answer",
  scope: readonly string[] | null = null): NetworkSendFile {
  const name = path.basename(ref) || ref;
  if (!path.isAbsolute(ref)) return { name, skipped: "it isn't an absolute path to a file on this machine", reason: null };
  const ext = path.extname(ref).toLowerCase();
  if (!NETWORK_FILE_EXT.has(ext)) {
    return { name, skipped: `only ${NETWORK_FILE_KINDS_WORDS} can go with ${withWhat}`, reason: `only ${NETWORK_FILE_KINDS_WORDS} can travel with ${withWhat}` };
  }
  const unreadable = `it couldn't be read on ${where}`;
  const read = defaultReadLocalImage(ref, { roots }, NETWORK_FILE_MAX_BYTES, NETWORK_FILE_EXT);
  if (!read) return { name, skipped: `it isn't a file that can go with ${withWhat}`, reason: unreadable };
  if ("skipped" in read) {
    const outside = read.skipped.startsWith("outside the shared roots");
    // The reader's size skip reads "<n> bytes is over the <cap>-byte attachment cap" (slack-delivery.ts); the other side hears the
    // size in MB, rounded up so it never reads as within the cap.
    const size = /^(\d+) bytes is over /.exec(read.skipped)?.[1];
    return { name, skipped: outside ? scope ? `it isn't inside a shared root this caller's grant may read (${scope.length ? scope.join(", ") : "it names none"})`
        : "it isn't inside one of this OpenRig's shared roots (rig config get files.allowlist lists them)"
      : read.skipped === "missing or unreadable" ? "it's missing or can't be read" : read.skipped,
      reason: outside ? `it isn't in a folder shared on ${where}`
        : size ? `it's ${(Math.ceil(Number(size) / 104857.6) / 10).toFixed(1)} MB, and a file can travel with ${withWhat} up to 2 MB`
        : unreadable };
  }
  // A file with another name elsewhere (a hard link) could be any file of this user's, whatever root it's named in: it doesn't go.
  try { if (fs.statSync(ref).nlink > 1) return { name, skipped: "it has another name elsewhere on this machine (a hard link), so it can't be told to be the shared root's", reason: unreadable }; }
  catch { return { name, skipped: "it's missing or can't be read", reason: unreadable }; }
  const bytes = Buffer.from(read.bytes);
  if (IMAGE_EXT.has(ext) && !imageTypeOf(bytes)) {
    return { name, skipped: "its contents aren't a PNG, JPEG, GIF or WebP image (an image is told by its first bytes, not its name)",
      reason: "it's named like an image, but it isn't a PNG, JPEG, GIF or WebP image" };
  }
  return { name: read.filename, data: bytes.toString("base64"), sha256: createHash("sha256").update(bytes).digest("hex") };
}
