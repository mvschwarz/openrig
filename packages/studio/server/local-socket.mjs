// The local socket's folder rule, and an agent seat's shape. Shared by the UI host (server/host.mjs), which listens on the local socket,
// and the apps runtime's hooks (server/agent-hooks.mjs), which listens on a socket beside it in the same folder.
// Copyright 2026 OpenRig contributors. Licensed under the Apache License, Version 2.0.
import fs from "node:fs";
import path from "node:path";
import { homedir } from "node:os";

/** An agent seat address, `member@rig`: what an agent on this machine names itself with. Core's longest seat name is a 40-character
 *  pod, a dash and a 40-character member (81) before the @. */
export const AGENT_SEAT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}@[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

/** The local socket's folder and path, checked strictly before listening. The folder is under the
 * Studio user's home, owned by this process's uid, mode exactly 0700, and not a link; no folder above it is writable by another user
 * (unless sticky); a stale entry at the socket path is removed only if it is a socket. Anything else refuses to start. */
export function prepareLocalSocket(sock, { home = homedir(), uid = process.getuid?.(), fsi = fs } = {}) {
  const dir = path.dirname(sock), rhome = path.resolve(home);
  if (!path.isAbsolute(sock) || !(path.resolve(dir) + path.sep).startsWith(rhome + path.sep)) throw new Error(`the local socket must be inside the Studio user's home (${rhome})`);
  let st; try { st = fsi.lstatSync(dir); } catch { fsi.mkdirSync(dir, { mode: 0o700 }); st = fsi.lstatSync(dir); }
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`the local socket's folder ${dir} must be a real folder`);
  if (uid !== undefined && st.uid !== uid) throw new Error(`the local socket's folder ${dir} must be owned by this user`);
  if ((st.mode & 0o777) !== 0o700) throw new Error(`the local socket's folder ${dir} must have mode 0700`);
  for (let d = path.dirname(dir); ; d = path.dirname(d)) {
    const a = fsi.statSync(d);
    if ((a.mode & 0o022) && !(a.mode & 0o1000)) throw new Error(`a folder above the local socket (${d}) is writable by another user`);
    if (uid !== undefined && a.uid !== uid && a.uid !== 0) throw new Error(`a folder above the local socket (${d}) belongs to another user`);
    if (d === path.dirname(d)) break;
  }
  let e = null; try { e = fsi.lstatSync(sock); } catch { e = null; }
  if (e) { if (!e.isSocket()) throw new Error(`${sock} exists and isn't a socket`); fsi.unlinkSync(sock); }
  return sock;
}
