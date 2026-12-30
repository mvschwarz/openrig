// A Studio with no one set up names its person from People: "Add me", only while Core lists no one.
// The host's own route (POST /api/studio/people/self) runs Core's `rig gateway human add` through the host's one addHuman, then makes the
// new person this browser's Viewing as pick. This module holds its rules: the name, the id, the prefill and the server's own words.
import fs from "node:fs";
import os from "node:os";
import { execFile } from "node:child_process";
import { ENTITY } from "./bind-people.mjs";

/** The route's refusals, each a plain sentence with what's true. */
export const SELF_WORDS = Object.freeze({
  // Another tab (or person) added someone first: the page reads People again and shows them; with one person Studio views as them.
  someone: "Someone is already set up on this Studio.",
  unread: "Core's list of people couldn't be read, so no one was added. Try again in a moment.",
  badName: "Write your name, up to 60 characters.",
  failed: (/** @type {string} */ why) => `You weren't added: ${why || "OpenRig didn't say why"}.`,
});

export const NAME_MAX = 60;
/** The name as Core records it: trimmed, one line, 1-60 characters; else null. @param {unknown} v */
export function nameOf(v) {
  if (typeof v !== "string") return null;
  const n = v.replace(/\s+/g, " ").trim();
  return n && n.length <= NAME_MAX && !/[\u0000-\u001f\u007f]/.test(n) ? n : null;
}
/** Core's id for the person: a slug of the name that passes Core's entity rule (bind-people's ENTITY), else "me". @param {string} name */
export function idOfName(name) {
  const slug = String(name ?? "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/^-+|-+$/g, "");
  return slug && ENTITY.test(slug) ? slug : "me";
}

/** The computer user's full name, from what the system records: on Linux the GECOS field of the user's /etc/passwd line (its first part),
 *  on macOS `id -F`. "" when there's none, or when what's there is only the login name standing in for one. Pure.
 *  @param {{ platform: string, user: string, passwd?: string | null, idF?: string | null }} o */
export function fullNameFrom({ platform, user, passwd = "", idF = "" }) {
  let raw = "";
  if (platform === "linux") {
    const line = String(passwd ?? "").split("\n").find((l) => l.split(":")[0] === user);
    raw = line?.split(":")[4]?.split(",")[0] ?? "";
  } else if (platform === "darwin") raw = String(idF ?? "");
  const n = nameOf(raw) ?? "";
  // Never the short login name (an id, not a name): a GECOS field or `id -F` that only repeats it is no name.
  return n && n.toLowerCase() !== String(user ?? "").toLowerCase() ? n : "";
}
/** `id -F`: the macOS user's full name. */
const idF = () => new Promise((ok, no) => { execFile("id", ["-F"], { timeout: 2000 }, (e, out) => (e ? no(e) : ok(String(out)))); });
/** Read it from this machine, never failing: "" on any error. @param {{ platform?: string, userInfo?: () => { username: string },
 *  readPasswd?: () => Promise<string>, runIdF?: () => Promise<string> }} [io] */
export async function ownFullName(io = {}) {
  const platform = io.platform ?? process.platform;
  try {
    const user = (io.userInfo ?? os.userInfo)().username;
    if (platform === "linux") return fullNameFrom({ platform, user, passwd: await (io.readPasswd ?? (() => fs.promises.readFile("/etc/passwd", "utf8")))() });
    if (platform === "darwin") return fullNameFrom({ platform, user, idF: await (io.runIdF ?? idF)() });
  } catch { /* unreadable: no prefill */ }
  return "";
}
