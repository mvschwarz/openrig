import { createReadStream } from "node:fs";
import { chmod, lstat, lutimes, stat, mkdir, open, readdir, readlink, rename, rmdir, symlink, unlink, utimes } from "node:fs/promises";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { checkRemoteSftpPath, type CopyPlan, type FileCopyResult } from "./file-transfer.js";
import { SftpClient, SftpStatusError, type SftpAttrs } from "./sftp-protocol.js";
import { looksLikePermissionGate } from "../cross-host-executor.js";
import { isWindowsDirectoryCaseSensitive, isWindowsDirectoryLink, replaceWindowsCopiedFile, windowsNamesCollide } from "@openrig/daemon/windows-owned-files";
import { moveLocalEntryNoReplace } from './local-entry-move.js';
import { spawnWindowsJobProcess } from "@openrig/daemon/windows-launch";
import { readWindowsEntryTimes } from "@openrig/daemon/windows-owned-files";

interface Endpoint {
  paths: typeof path.posix;
  stat(file: string): Promise<SftpAttrs | undefined>;
  followsDirectory(file: string): Promise<boolean | undefined>;
  names(file: string): Promise<string[]>;
  link(file: string): Promise<string>;
  mkdir(file: string): Promise<void>;
  rmdir(file: string): Promise<void>;
  remove(file: string): Promise<void>;
  symlink(target: string, file: string, directory?: boolean): Promise<void>;
  read(file: string): AsyncIterable<Buffer>;
  write(file: string, data: AsyncIterable<Buffer>, metadata?: SftpAttrs, originalOwner?: SftpAttrs): Promise<SftpAttrs | void>;
  times(file: string, attrs: SftpAttrs): Promise<void>;
  linkTimes?(file: string, attrs: SftpAttrs): Promise<void>;
  rename(src: string, dst: string, replacing: boolean): Promise<void>;
}
const local: Endpoint = {
  paths: path,
  async stat(file) {
    try {
      if (process.platform === "win32") {
        const entry = await lstat(file, { bigint: true });
        return { size: Number(entry.size), mode: Number(entry.mode), ...readWindowsEntryTimes(file, entry) };
      }
      const s = await lstat(file);
      return { size: s.size, mode: s.mode, uid: s.uid, gid: s.gid, atime: Math.floor(s.atimeMs / 1000), mtime: Math.floor(s.mtimeMs / 1000) };
    }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  },
  names: readdir, link: readlink,
  async followsDirectory(file) { try { return (await stat(file)).isDirectory(); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; } },
  async mkdir(file) { await mkdir(file, { mode: 0o700 }); },
  rmdir,
  remove: unlink,
  async symlink(target, file, directory) { await symlink(target, file, directory ? "dir" : "file"); },
  read: file => createReadStream(file),
  async write(file, data) {
    const handle = await open(file, "wx", 0o600);
    try {
      for await (const chunk of data) {
        let offset = 0;
        while (offset < chunk.length) {
          const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset);
          if (!bytesWritten) throw new Error("Local copy made no write progress");
          offset += bytesWritten;
        }
      }
    } finally { await handle.close(); }
  },
  async times(file, attrs) {
    if (attrs.atime !== undefined && attrs.mtime !== undefined) await utimes(file, attrs.atime, attrs.mtime);
    // Windows chmod preserves the representable read-only/writeable attribute;
    // it cannot install POSIX owner/group/execute permissions or replace a DACL.
    // A Windows directory readonly attribute is Explorer customization state,
    // not directory write permission. Do not pretend chmod can enforce it.
    if (attrs.mode !== undefined && !(process.platform === "win32" && kind(attrs) === 0o040000)) await chmod(file, attrs.mode & 0o7777);
  },
  async linkTimes(file, attrs) {
    // Never use SETSTAT/utimes for links: those follow the referent.
    if (attrs.atime !== undefined && attrs.mtime !== undefined) await lutimes(file, attrs.atime, attrs.mtime);
  },
  async rename(src, dst, replacing) {
    if(!replacing){
      try { await moveLocalEntryNoReplace(src,dst); }
      catch(error){throw Object.assign(error as Error,{path:dst,syscall:'rename'});}
      return;
    }
    if (process.platform === "win32" && replacing && kind(await local.stat(src)) === 0o100000 && kind(await local.stat(dst)) === 0o100000) {
      try { replaceWindowsCopiedFile(dst, src); }
      catch (error) { throw Object.assign(error as Error, {path: dst, syscall: "replace"}); }
    }
    else await rename(src, dst);
  },
};
const kind = (attrs: SftpAttrs | undefined) => (attrs?.mode ?? 0) & 0o170000;
// An 8.3 short name (PROGRA~1, SSH~1, REPORT~2.TXT) can name a different
// Windows entry, including a protected directory. Other tildes are literal.
const windowsShortName = (name: string) => /^[^.~]{1,6}~[1-9][0-9]{0,5}(?:\.[^.]{1,3})?$/.test(name) && name.split(".")[0]!.length <= 8;
const windowsSftpAliasesName = (name: string) => /[. ]$/.test(name) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name) || windowsShortName(name);

async function withDirectoryProbe<T>(side: Endpoint, parent: string, inspect: (name: string) => Promise<T>): Promise<T | undefined> {
  const name = `.openrig-probe-${randomUUID()}`;
  const dir = side.paths.join(parent, name);
  try { await side.mkdir(dir); }
  catch (error) {
    if (error instanceof SftpStatusError ? [2, 3, 4, 8].includes(error.code)
      : ["EACCES", "EPERM", "ENOENT", "EROFS"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
    throw new Error(`Could not confirm creation of SFTP copy probe ${dir}: ${String(error)}`, { cause: error });
  }
  try { return await inspect(name); }
  finally {
    try { await side.rmdir(dir); }
    catch (error) { throw new Error(`Could not remove SFTP copy probe ${dir}: ${String(error)}`, { cause: error }); }
  }
}

function ownershipWarning(file: string, before: SftpAttrs, after: SftpAttrs): string | undefined {
  const differences = (["uid", "gid"] as const).flatMap(key => {
    const oldId = before[key], newId = after[key];
    if (oldId !== undefined && oldId === newId) return [];
    return [`${key.toUpperCase()} ${oldId ?? "unknown"} → ${newId ?? "unknown"}`];
  });
  if (differences.length) return `Destination ownership for ${file}: ${differences.join(", ")}.`;
}

export function buildSftpArgv(plan: CopyPlan): string[] {
  const remote = plan.src.kind === "remote" ? plan.src : plan.dst;
  if (!remote.host) throw new Error("SFTP requires one remote endpoint");
  return ["-o", "ConnectTimeout=10", "-o", "StrictHostKeyChecking=yes", ...(remote.host.user ? ["-l", remote.host.user] : []), "-s", "--", remote.host.target, "sftp"];
}

/** Native OpenSSH subsystem transport. Never invokes a local or remote shell. */
export function spawnSftpTransport(file: string, argv: string[]): ChildProcessWithoutNullStreams {
  return (process.platform === "win32"
    ? spawnWindowsJobProcess(file, argv, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true })
    : spawn(file, argv, { stdio: "pipe", windowsHide: true })) as ChildProcessWithoutNullStreams;
}

export async function runNativeSftpCopy(plan: CopyPlan, start: (argv: string[]) => ChildProcessWithoutNullStreams = argv => spawnSftpTransport("ssh", argv)): Promise<FileCopyResult> {
  const remotePlan = plan.src.kind === "remote" ? plan.src : plan.dst;
  const hasDrive = (file: string) => /^\/?[A-Za-z]:[\\/]/.test(file);
  const driveQualified = hasDrive(remotePlan.path);
  const hasAliasedComponent = remotePlan.path.split(/[\\/]/).some(name => name !== "." && name !== ".." && windowsSftpAliasesName(name));
  let client: SftpClient | undefined;
  let stderr = "", staged: string | undefined, filesTransferred = 0, bytesTransferred = 0;
  let spawnError: NodeJS.ErrnoException | undefined;
  let transportExit: number | null = null;
  let directoryReplacementAttempted = false;
  let retainedOriginal: string | undefined;
  let publishedDestination: string | undefined;
  let unknownPreviewSize = false;
  let originalConfirmed = false;
  let originalMoveAttempted = false;
  const changes: string[] = [];
  const warnings: string[] = [];
  try {
    if (driveQualified && hasAliasedComponent) {
      throw new Error(`Unqualified Windows SFTP path: ${JSON.stringify(remotePlan.path)}`);
    }
    const child = start(buildSftpArgv(plan));
    child.once("error", (error: NodeJS.ErrnoException) => { spawnError = error; });
    child.once("exit", code => { transportExit = code; });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (text: string) => { stderr = (stderr + text).slice(-65536); });
    client = new SftpClient(child);
    await client.ready;
    let remotePathStyle: Promise<boolean> | undefined;
    const usesWindowsPaths = () => remotePathStyle ??= client!.realpath(".").then(hasDrive);
    if (hasAliasedComponent && await usesWindowsPaths()) {
      throw new Error(`Unqualified Windows SFTP path: ${JSON.stringify(remotePlan.path)}`);
    }
    const remote: Endpoint = {
      paths: path.posix, stat: file => client!.lstat(file), names: file => client!.readdir(file),
      followsDirectory: async file => { const attrs=await client!.stat(file); return attrs ? kind(attrs) === 0o040000 : undefined; },
      link: file => client!.readlink(file), mkdir: file => client!.mkdir(file), rmdir: file => client!.rmdir(file), remove: file => client!.remove(file), symlink: (target, file) => client!.symlink(target, file),
      read: file => client!.read(file),
      write: async (file, data, metadata, originalOwner) =>
        client!.write(file, data, metadata, await usesWindowsPaths() ? 0o200 : 0o7777, undefined, originalOwner),
      times: async (file, attrs) => {
        if (kind(attrs) === 0o040000 && kind(await client!.lstat(file)) !== 0o040000) throw new Error(`SFTP directory metadata target changed: ${file}`);
        await client!.setTimes(file, attrs);
        if (kind(attrs) === 0o040000) {
          const verified = await client!.lstat(file);
          if (kind(verified) !== 0o040000
            || !await usesWindowsPaths() && attrs.mode !== undefined && (verified!.mode! & 0o7777) !== (attrs.mode & 0o7777)
            || attrs.atime !== undefined && attrs.mtime !== undefined && (verified?.atime !== attrs.atime || verified.mtime !== attrs.mtime)) {
            throw new Error(`SFTP directory metadata was not preserved: ${file}`);
          }
        }
      }, rename: (src, dst, replacing) => client!.rename(src, dst, replacing),
      ...(client.extensionVersions.get("lsetstat@openssh.com") === "1"
        ? { linkTimes: (file: string, attrs: SftpAttrs) => client!.setLinkTimes(file, attrs) } : {}),
    };
    const source = plan.src.kind === "local" ? local : remote;
    const destination = plan.dst.kind === "local" ? local : remote;
    const checkRemote = (file: string) => {
      const checked = checkRemoteSftpPath(file, remotePlan.host!.id);
      if (!checked.ok) throw new Error(checked.error);
    };
    const posixUpload = destination === remote && process.platform === "win32" && !await usesWindowsPaths();
    const directories = new Map<string, string[]>();
    const snapshotSource = async (dir: string, dst: string, marker?: string): Promise<void> => {
      const entries = source === local
        ? (await readdir(dir, { withFileTypes: true })).map(entry => ({ name: entry.name, directory: entry.isDirectory() }))
        : (await client!.readDirectory(dir)).map(({ name, mode }) => ({ name, directory: mode === undefined ? undefined : (mode & 0o170000) === 0o040000 }));
      if (marker && entries.some(({ name }) => name.toLowerCase() === marker)) {
        throw new Error("Source and destination overlap on a shared filesystem; choose a destination outside the source tree");
      }
      directories.set(dir, entries.map(entry => entry.name));
      for (const { name, directory } of entries) {
        // SFTP normalizes certain Windows names and transports both separators.
        if (windowsSftpAliasesName(name) && await usesWindowsPaths()) {
          throw new Error(`Unqualified Windows SFTP directory entry: ${JSON.stringify(name)}`);
        }
        if (!name || name === "." || name === ".." || /[\/\\\0]/.test(name)
          || (destination === local && process.platform === "win32" && /[\x01-\x1f<>:"|?*]/.test(name))) {
          throw new Error(`Unrepresentable directory entry: ${JSON.stringify(name)}`);
        }
        const child = source.paths.join(dir, name);
        const childTarget = destination.paths.join(dst, name);
        checkRemote(source === remote ? child : childTarget);
        if (directory ?? (kind(await source.stat(child)) === 0o040000)) await snapshotSource(child, childTarget, marker);
      }
    };
    const copy = async (src: string, dst: string, beforeProbe?: { sourceMtime?: number; destinationMtime?: number }): Promise<void> => {
      const attrs = await source.stat(src), existing = await destination.stat(dst);
      if (!attrs) throw new Error(`Source not found: ${src}`);
      if (kind(attrs) === 0o040000) {
        if (existing && kind(existing) !== 0o040000) {
          if (kind(existing) !== 0o100000 && kind(existing) !== 0o120000) throw new Error(`Unsupported destination type: ${dst}`);
          const directoryStage = destination.paths.join(destination.paths.dirname(dst), `.openrig-copy-${randomUUID()}`);
          const firstChange = changes.length;
          const firstWarning = warnings.length;
          try { await copy(src, directoryStage); }
          catch (error) { staged ??= directoryStage; throw error; }
          for (let i = firstChange; i < changes.length; i++) changes[i] = changes[i]!.replace(directoryStage, dst);
          for (let i = firstWarning; i < warnings.length; i++) warnings[i] = warnings[i]!.replace(directoryStage, dst);
          if (plan.dryRun) return;
          staged = directoryStage;
          const original = destination.paths.join(destination.paths.dirname(dst), `.openrig-replaced-${randomUUID()}`);
          originalMoveAttempted = true;
          retainedOriginal = original; originalConfirmed = false;
          await destination.rename(dst, original, false); originalConfirmed = true;
          try { await destination.rename(directoryStage, dst, false); staged = undefined; }
          catch (error) {
            originalConfirmed = false;
            try { await destination.rename(original, dst, false); retainedOriginal = undefined; }
            catch (restore) { throw new AggregateError([error, restore], `Directory replacement failed and original recovery is unconfirmed: ${dst}`); }
            throw error;
          }
          originalConfirmed = false;
          publishedDestination = dst;
          try { await destination.remove(original); }
          catch (error) {
            // Windows OpenSSH uses RMDIR for directory links. Both operations
            // are nonrecursive; POSIX unlink succeeds before this fallback.
            if (kind(existing) !== 0o120000) throw error;
            try { await destination.rmdir(original); }
            catch (cleanup) { throw new AggregateError([error, cleanup], `Original link cleanup is unconfirmed: ${original}`); }
          }
          retainedOriginal = publishedDestination = undefined;
          return;
        }
        // Windows stat's directory 0666/0444 bits are not POSIX traversal or
        // DACL information. Keep known remote directory permissions, or the
        // private creation mode for a new directory, until identity/ACL mapping
        // can provide an actual permission translation.
        const directoryAttrs = posixUpload ? { ...attrs, mode: existing?.mode ?? 0o040700 } : attrs;
        if (!existing) { changes.push(`cd ${dst}`); if (!plan.dryRun) await destination.mkdir(dst); }
        else {
          const sourceMtime = beforeProbe ? beforeProbe.sourceMtime : attrs.mtime;
          const destinationMtime = beforeProbe ? beforeProbe.destinationMtime : existing.mtime;
          const timeChanged = sourceMtime !== undefined && sourceMtime !== destinationMtime;
          const mask = destination === local && process.platform === "win32" ? 0 : 0o7777;
          const modeChanged = directoryAttrs.mode !== undefined && existing.mode !== undefined && (directoryAttrs.mode & mask) !== (existing.mode & mask);
          if (timeChanged || modeChanged) changes.push(`.d..${timeChanged ? "t" : "."}${modeChanged ? "p" : "."} ${dst}`);
        }
        const names = directories.get(src);
        if (!names) throw new Error(`Source directory changed during copy: ${src}`);
        if (destination === local && process.platform === "win32" && windowsNamesCollide(names)) {
          let selected=dst;
          while(!await local.stat(selected)){
            const parent=path.dirname(selected);if(parent===selected)throw new Error("Cannot establish destination case sensitivity");selected=parent;
          }
          if(!isWindowsDirectoryCaseSensitive(selected))throw new Error(`Directory contains names that collide on Windows: ${src}`);
        }
        const borrowedMode = !plan.dryRun && !(destination === local && process.platform === "win32")
          && existing?.mode !== undefined && names.length && (existing.mode & 0o700) !== 0o700 ? existing.mode & 0o7777 : undefined;
        if (borrowedMode !== undefined) {
          try { await destination.times(dst, { mode: 0o040000 | borrowedMode | 0o700 }); }
          catch (error) {
            try { await destination.times(dst, { mode: 0o040000 | borrowedMode }); }
            catch (restore) { throw new AggregateError([error,restore],`Directory access change failed and original permissions could not be restored: ${dst}`); }
            throw error;
          }
        }
        let childError: unknown;
        let qualified = false;
        try {
          if (destination === remote && names.length > 1) {
            if (plan.dryRun) {
              warnings.push(`Cannot verify whether all source names are distinct without writing to ${dst}.`);
            } else {
              const distinct = await withDirectoryProbe(remote, dst, async marker => {
                const probe = remote.paths.join(dst, marker);
                const created: string[] = [];
                try {
                  for (const name of names) {
                    const entry = remote.paths.join(probe, name);
                    if (await remote.stat(entry)) return false;
                    await remote.mkdir(entry);
                    created.push(entry);
                  }
                  return true;
                } catch (error) {
                  if (error instanceof SftpStatusError && [2, 3, 4, 8].includes(error.code)) return undefined;
                  throw error;
                } finally {
                  for (const entry of created.reverse()) await remote.rmdir(entry);
                }
              });
              if (distinct === false) throw new Error(`Source names collide on the SFTP destination: ${dst}`);
              if (distinct === undefined) warnings.push(`SFTP could not check whether all source names are distinct in ${dst}.`);
            }
          }
          qualified = true;
          for (const name of names) {
            await copy(source.paths.join(src, name), destination.paths.join(dst, name));
          }
        } catch (error) { childError = error; }
        try {
          if (!plan.dryRun) {
            const finalAttrs = !qualified && existing
              ? beforeProbe ? { ...existing, mtime: beforeProbe.destinationMtime } : existing
              : directoryAttrs;
            await destination.times(dst, finalAttrs);
          }
        } catch (error) {
          if (borrowedMode !== undefined) {
            try { await destination.times(dst, { mode: 0o040000 | borrowedMode }); }
            catch (restore) { throw new AggregateError([childError, error, restore].filter(Boolean), `Directory metadata failed and original permissions could not be restored: ${dst}`); }
          }
          if (childError) throw new AggregateError([childError, error], `Copy and directory metadata finalization failed: ${dst}`);
          throw error;
        }
        if (childError) throw childError;
        return;
      }
      const isLink = kind(attrs) === 0o120000;
      if (!isLink && kind(attrs) !== 0o100000) throw new Error(`Unsupported special file: ${src}`);
      const replacingDirectory = kind(existing) === 0o040000;
      if (replacingDirectory && (await destination.names(dst)).length) throw new Error(`Cannot replace nonempty directory with file: ${dst}`);
      const target = isLink ? await source.link(src) : undefined;
      const directory = isLink && destination === local && process.platform === "win32" ? await source.followsDirectory(src) : undefined;
      if (isLink && kind(existing) === 0o120000 && target === await destination.link(dst)) {
        if (directory === undefined || directory === isWindowsDirectoryLink(dst)) {
          if (destination.linkTimes && attrs.mtime !== undefined && attrs.mtime !== existing?.mtime) {
            changes.push(`.L..t. ${dst}`);
            if (!plan.dryRun) await destination.linkTimes(dst, attrs);
          }
          return;
        }
      }
      if (!isLink && kind(existing) === 0o100000 && attrs.size === existing?.size && attrs.mtime === existing?.mtime) {
        const mask = destination === local && process.platform === "win32" ? 0o200 : 0o7777;
        if (!posixUpload && attrs.mode !== undefined && existing?.mode !== undefined && (attrs.mode & mask) !== (existing.mode & mask)) {
          changes.push(`.f...p ${dst}`);
          if (!plan.dryRun) await destination.times(dst, attrs);
        }
        return;
      }
      changes.push(`${isLink ? "cL" : ">f"} ${dst}`);
      if (!isLink) {
        filesTransferred++;
        if (attrs.size !== undefined) bytesTransferred += attrs.size;
        else if (plan.dryRun) unknownPreviewSize = true;
      }
      if (plan.dryRun) return;
      staged = destination.paths.join(destination.paths.dirname(dst), `.openrig-copy-${randomUUID()}`);
      let ownerWarning: string | undefined;
      if (isLink) {
        // NTFS distinguishes directory and file links. Inspect only target type;
        // copy the original link text, never recursively copy its referent.
        await destination.symlink(target!, staged, directory);
        await destination.linkTimes?.(staged, attrs);
      }
      else {
        let observedBytes = 0;
        const sizeMismatch = () => Object.assign(new Error(`Source byte count differs from captured size during copy: ${src}`),
          source === local ? { path: src, syscall: "read" } : {});
        const verifiedSource = async function* () {
          for await (const chunk of source.read(src)) {
            observedBytes += chunk.length;
            if (attrs.size !== undefined && observedBytes > attrs.size) throw sizeMismatch();
            yield chunk;
          }
          // EOF is a protocol success, but not a complete copy when LSTAT had
          // advertised more bytes. Refuse before metadata/rename publication.
          if (attrs.size !== undefined && observedBytes !== attrs.size) throw sizeMismatch();
        };
        const fileAttrs = posixUpload ? { ...attrs, mode: kind(existing) === 0o100000 ? existing!.mode : 0o600 } : attrs;
        const originalOwner = destination === remote && kind(existing) === 0o100000 && !await usesWindowsPaths() ? existing : undefined;
        const stagedAttrs = await destination.write(staged, verifiedSource(), fileAttrs, originalOwner);
        if (attrs.size === undefined) bytesTransferred += observedBytes;
        if (destination !== remote) await destination.times(staged, attrs);
        if (originalOwner && stagedAttrs) ownerWarning = ownershipWarning(dst, originalOwner, stagedAttrs);
      }
      if (replacingDirectory) {
        directoryReplacementAttempted = true;
        const original = destination.paths.join(destination.paths.dirname(dst), `.openrig-replaced-${randomUUID()}`);
        retainedOriginal = original;
        try { await destination.rename(dst, original, false); }
        catch (error) {
          if (error instanceof SftpStatusError) retainedOriginal = undefined;
          throw error;
        }
        originalConfirmed = true;
        let publishing = false;
        try {
          if ((await destination.names(original)).length) throw new Error(`Cannot replace nonempty directory with file: ${dst}`);
          publishing = true;
          await destination.rename(staged, dst, false);
          staged = undefined;
        }
        catch (error) {
          if (publishing && destination === remote && !(error instanceof SftpStatusError)) throw error;
          originalConfirmed = false;
          try { await destination.rename(original, dst, false); retainedOriginal = undefined; }
          catch (restore) { throw new AggregateError([error, restore], `Replacement failed and empty directory recovery is unconfirmed: ${dst}`); }
          throw error;
        }
        originalConfirmed = false;
        publishedDestination = dst;
        await destination.rmdir(original);
        retainedOriginal = publishedDestination = undefined;
      } else await destination.rename(staged, dst, existing !== undefined);
      staged = undefined;
      if (ownerWarning) warnings.push(ownerWarning);
    };
    // Local native I/O must retain literal NTFS names rather than Win32 device
    // aliases or trailing-dot/space normalization. All descendants inherit this
    // namespace prefix; remote SFTP paths keep their original protocol syntax.
    const normalize = (side: Endpoint, file: string) => side === local && process.platform === "win32"
      ? path.toNamespacedPath(path.resolve(file)) : side.paths.normalize(file);
    // A contents suffix must not make LSTAT follow a directory link.
    const entryPath = (file: string) => file === "/" || /^\/?[A-Za-z]:\/$/.test(file)
      ? file : file.replace(/\/$/, "");
    const src = entryPath(normalize(source, plan.src.path));
    const dst = entryPath(normalize(destination, plan.dst.path));
    checkRemote(source === remote ? src : dst);
    const attrs = await source.stat(src), existing = await destination.stat(dst);
    if (!attrs) throw new Error(`Source not found: ${src}`);
    const contents = /[\\/]$/.test(plan.src.path) && kind(attrs) === 0o040000;
    const directoryRequested = (destination === local && process.platform === "win32" ? /[\\/]$/ : /\/$/).test(plan.dst.path);
    if (directoryRequested && existing && kind(existing) !== 0o040000) {
      throw new Error(`Destination must be a directory: ${dst}`);
    }
    const appendSource = (directoryRequested || kind(existing) === 0o040000) && !contents;
    const target = appendSource ? destination.paths.join(dst, source.paths.basename(src)) : dst;
    if (destination === remote && appendSource) {
      checkRemote(target);
      const name = source.paths.basename(src);
      if (windowsSftpAliasesName(name) && (driveQualified || await usesWindowsPaths())) {
        throw new Error(`Unqualified Windows SFTP directory entry: ${JSON.stringify(name)}`);
      }
    }
    let beforeProbe: { sourceMtime?: number; destinationMtime?: number } | undefined;
    if (kind(attrs) === 0o040000) {
      // SFTP v3 doesn't expose file identities comparable to local ones.
      // Only a fresh marker visible through both endpoints proves overlap,
      // even when their spellings differ (for example Windows and a WSL mount).
      let checked = false;
      if (!plan.dryRun) {
        const targetAttrs = target === dst ? existing : existing && await destination.stat(target);
        const parent = kind(targetAttrs) === 0o040000 ? target : destination.paths.dirname(existing ? target : dst);
        if (parent === target) beforeProbe = { sourceMtime: attrs.mtime, destinationMtime: targetAttrs?.mtime };
        checked = await withDirectoryProbe(destination, parent, async marker => {
          await snapshotSource(src, target, marker);
          return true;
        }) ?? false;
      }
      if (!checked) {
        warnings.push("SFTP could not verify whether the source and destination overlap on a shared filesystem.");
        await snapshotSource(src, target);
      } else {
        warnings.push("SFTP found no overlap in the source tree. Whether the endpoints share a filesystem is unknown.");
      }
    }
    if (directoryRequested && !existing && !contents) {
      changes.push(`cd ${dst}`);
      if (!plan.dryRun) await destination.mkdir(dst);
    }
    await copy(src, target, beforeProbe);
    return { ok: true, failedStep: "none", transport: "sftp", exitCode: 0, stdout: changes.join("\n"), stderr, filesTransferred, ...(unknownPreviewSize ? {} : { bytesTransferred }), ...(warnings.length ? { warnings } : {}) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // Node filesystem errors carry their local path and syscall. SFTP status
    // errors and transport errors do not: a local rename/open failure must not
    // send the operator looking for a problem on the remote host.
    const localError = error as NodeJS.ErrnoException | undefined;
    const localFilesystemFailure = typeof localError?.path === "string"
      && typeof localError.syscall === "string" && !localError.syscall.startsWith("spawn");
    const missingSsh = spawnError?.code === "ENOENT" || localError?.code === "ENOENT" && localError.syscall?.startsWith("spawn");
    const failedStep = missingSsh ? "ssh-missing" : localFilesystemFailure ? "local-copy-failed" : looksLikePermissionGate(stderr) ? "permission-gate" : transportExit === 255 ? "ssh-unreachable" : "remote-command-failed";
    return { ok: false, failedStep, transport: "sftp", exitCode: transportExit || 1, stdout: changes.join("\n"), stderr: [stderr, message].filter(Boolean).join("\n"), ...(warnings.length ? { warnings } : {}), ...(staged || retainedOriginal ? { hint: [staged ? `Staging path may contain incomplete data: ${staged}; ${directoryReplacementAttempted || originalMoveAttempted ? "inspect the destination after the attempted type replacement." : "existing destination was not removed."}` : "",
      publishedDestination ? `Replacement succeeded at ${publishedDestination}, but backup cleanup is unconfirmed: ${retainedOriginal}` : retainedOriginal ? `${originalConfirmed ? "Original entry retained at" : "Original recovery path (existence unconfirmed)"}: ${retainedOriginal}` : ""].filter(Boolean).join(" ") } : {}) };
  } finally { await client?.close(); }
}
