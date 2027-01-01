import { createHash } from "node:crypto";
import { createReadStream, promises as fs, constants } from "node:fs";
import os from "node:os";
import path from "node:path";
import { launchExecutable } from "./seat-launch-environment.js";
import { resolveHerdrSocketPath } from "./terminal/herdr-transport.js";

/**
 * Herdr in the browser (/team/), from a Studio on this computer. The Studio SDK serves /team/ from STUDIO_TEAM_SOCKET and starts
 * only its shell terminal itself, so Core starts the team listener: the SDK's own `tools/start-terminal.mjs team`, a ttyd
 * that attaches each browser connection to this computer's existing Herdr session (`herdr session attach <session>`). It
 * never creates a session, opens a workspace or launches an agent.
 */
export interface StudioTeamListener {
  /** The SDK's tools/start-terminal.mjs. */
  entry: string;
  /** The listener's own private socket (STUDIO_TEAM_SOCKET), in a folder Core made for it. Never Herdr's socket. */
  socket: string;
  /** Herdr's own server socket, which the listener attaches to. Core only checks it is there; it never removes or changes it. */
  herdrSocket: string;
  /** What start-terminal.mjs and the SDK's Herdr client require: the listener's socket, the Herdr CLI and its SHA-256 (the client
   *  refuses a binary that doesn't match), Herdr's socket and the session. */
  environment: NodeJS.ProcessEnv;
}

/** A listener to start, or why this computer has none (said by the SDK's /team/ as not configured). */
export type StudioTeamPlan = { listener: StudioTeamListener } | { absent: string };

// The SDK's Herdr client takes a session name of this shape only (tools/herdr-client.mjs).
const SESSION = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
// A Unix socket path is at most about 100 bytes; start-terminal.mjs refuses a longer one.
const SOCKET_MAX_BYTES = 100;

export async function sha256(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** An executable at an absolute path, or null. */
async function executable(file: string | undefined): Promise<string | null> {
  if (!file || !path.isAbsolute(file)) return null;
  try { await fs.access(file, constants.X_OK); return (await fs.stat(file)).isFile() ? path.normalize(file) : null; } catch { return null; }
}

/** A folder only this user can use, made if needed: never a symlink or another user's folder. */
async function privateFolder(dir: string, uid: number | undefined): Promise<boolean> {
  try {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const st = await fs.lstat(dir);
    if (!st.isDirectory() || (uid !== undefined && st.uid !== uid)) return false;
    await fs.chmod(dir, 0o700);
    return true;
  } catch { return false; }
}

/** Where the listener's socket goes: under the Studio's own folder, or, when that path is too long for a socket, a per-Studio
 *  folder in the temp folder, as the SDK does for its shell terminal. Never Herdr's own socket: a HERDR_SOCKET_PATH set to the
 *  listener's usual path gets the listener the folder's other name. */
async function listenerSocket(studioDir: string, uid: number | undefined, herdrSocket: string): Promise<string | null> {
  let dir = path.join(studioDir, "run", "team");
  if (Buffer.byteLength(path.join(dir, "team.sock")) > SOCKET_MAX_BYTES) {
    dir = path.join(os.tmpdir(), `openrig-team-${createHash("sha256").update(studioDir).digest("hex").slice(0, 12)}`);
  }
  const socket = ["team.sock", "team-listener.sock"].map(name => path.join(dir, name))
    .find(file => path.resolve(file) !== path.resolve(herdrSocket))!;
  if (Buffer.byteLength(socket) > SOCKET_MAX_BYTES) return null;
  return await privateFolder(dir, uid) ? socket : null;
}

/** Whether this computer can have Herdr in the browser, and the listener if so. Read once when Studio starts. */
export async function studioTeamPlan(input: { sdkRoot: string; studioDir: string; environment: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform; uid?: number }): Promise<StudioTeamPlan> {
  const env = input.environment;
  if ((input.platform ?? process.platform) === "win32") return { absent: "Herdr in the browser isn't available on Windows." };
  const entry = path.join(input.sdkRoot, "tools", "start-terminal.mjs");
  try { await fs.access(entry); } catch { return { absent: "This Studio's SDK has no team terminal." }; }
  const searchPath = env.PATH ?? "";
  const find = (name: string) => { try { return launchExecutable(name, searchPath, process.cwd()); } catch { return undefined; } };
  const ttyd = await executable(env.STUDIO_TTYD_BIN || find("ttyd"));
  if (!ttyd) return { absent: "ttyd isn't installed on this computer." };
  const herdr = await executable(env.STUDIO_HERDR_BIN || find("herdr"));
  if (!herdr) return { absent: "Herdr isn't installed on this computer." };
  const session = env.HERDR_SESSION || "default";
  if (!SESSION.test(session)) return { absent: `Herdr's session name '${session}' isn't one the browser terminal can attach.` };
  const uid = input.uid ?? process.getuid?.();
  const herdrSocket = resolveHerdrSocketPath(env);
  // The SDK's team client runs `herdr session attach <session>`, which goes to the session's own location (and starts a server there if
  // none is running); it doesn't follow HERDR_SOCKET_PATH. So only a Herdr at its own location can be reached; any other socket would get
  // a browser typing into a fresh, empty session.
  if (path.resolve(herdrSocket) !== path.resolve(resolveHerdrSocketPath({ ...env, HERDR_SOCKET_PATH: undefined }))) {
    return { absent: "Herdr in the browser works only with Herdr's own socket for the session, and HERDR_SOCKET_PATH points somewhere else." };
  }
  const socket = await listenerSocket(input.studioDir, uid, herdrSocket);
  if (!socket) return { absent: "No private folder for the team terminal's socket could be made." };
  let digest: string;
  try { digest = await sha256(herdr); } catch { return { absent: "The Herdr CLI couldn't be read." }; }
  return { listener: { entry, socket, herdrSocket, environment: {
    STUDIO_TEAM_SOCKET: socket, STUDIO_TTYD_BIN: ttyd, STUDIO_HERDR_BIN: herdr, STUDIO_HERDR_SHA256: digest,
    HERDR_SOCKET_PATH: herdrSocket, STUDIO_HERDR_SESSION: session,
  } } };
}
