import { readFileSync, statSync } from "node:fs";
import { validateHeaderName, validateHeaderValue } from "node:http";

// A host's extra request headers (hosts.yaml `headers_file`): a private file of `Name: value` lines, such as an access
// gateway's service-token headers, sent on every request to that host's `url` and to nowhere else. The file is read
// when a request is made, as `bearer_file` is. Its values are never put in a result, error or log: errors name the file
// and a line number only. The format is one HTTP header per line.

/** Names the file can't set: the request sets its own address, credential and body headers, and OpenRig re-stamps its
 *  own x-openrig-* identity headers at each forwarding boundary. */
const REQUEST_OWNED = new Set(["authorization", "host", "content-type", "content-length"]);

/** `ignored`: names the host's transport can't carry, left out (see headers_carried), each said once in the daemon's log. */
export type HostHeadersResult = { ok: true; headers: Record<string, string>; ignored?: string[] } | { ok: false; detail: string };

/** Left-out names already said, so a file read for every request warns once per name and line. */
const warnedIgnored = new Set<string>();

/** The extra headers a host entry names, or none. A named file that can't be read, holds no header, or has a line that
 *  isn't `Name: value` fails, as a configured bearer pointer that doesn't resolve fails: the request isn't sent without
 *  the headers its owner configured. Blank lines are skipped. */
export function readHostHeaders(host: { id: string; headers_file?: string; headers_carried?: readonly string[] },
  readFile: (path: string) => string = (path) => readFileSync(path, "utf-8")): HostHeadersResult {
  const file = host.headers_file;
  if (!file) return { ok: true, headers: {} };
  let text: string;
  try { text = readFile(file); }
  catch { return { ok: false, detail: `headers file ${file} not readable for host ${host.id}` }; }
  const headers: Record<string, string> = Object.create(null);
  const seen = new Set<string>();
  let ignored: string[] | undefined;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    const match = /^([^:\s]+):[ \t]*(\S(?:.*\S)?)$/.exec(line);
    if (!match) return { ok: false, detail: `headers file ${file} line ${i + 1} must be Name: value (host ${host.id})` };
    const name = match[1]!;
    try { validateHeaderName(name); validateHeaderValue(name, match[2]!); }
    catch { return { ok: false, detail: `headers file ${file} line ${i + 1} must be Name: value (host ${host.id})` }; }
    const lower = name.toLowerCase();
    if (REQUEST_OWNED.has(lower) || lower.startsWith("x-openrig-")) {
      return { ok: false, detail: `headers file ${file} line ${i + 1} can't set ${name}: the request sets it (host ${host.id})` };
    }
    if (seen.has(lower)) return { ok: false, detail: `headers file ${file} names ${name} twice (host ${host.id})` };
    seen.add(lower);
    // A host whose transport carries only some names (a reverse host's channel carries only the door's pass from this file): any
    // other name would be dropped on the way, so it's left out and said, by file, line and name, while the rest still goes.
    if (host.headers_carried && !host.headers_carried.some((carried) => carried.toLowerCase() === lower)) {
      const note = `headers file ${file} line ${i + 1} sets ${name}, which doesn't reach host ${host.id}: its channel carries only ${host.headers_carried.join(", ")} from this file, so ${name} is left out`;
      (ignored ??= []).push(note);
      if (!warnedIgnored.has(note)) { warnedIgnored.add(note); console.warn(`warning: ${note}`); }
      continue;
    }
    headers[name] = match[2]!;
  }
  if (seen.size === 0) return { ok: false, detail: `headers file ${file} has no headers for host ${host.id}` };
  return { ok: true, headers, ...(ignored ? { ignored } : {}) };
}

/** Whether a headers file can be read by users other than its owner (group or other bits set), for a warning only: the
 *  file holds credentials and is meant to be 0600. Null when it can't be read or the platform has no such bits. */
export function headersFileOpenToOthers(file: string, stat: (path: string) => { mode: number } = statSync): boolean | null {
  if (process.platform === "win32") return null;
  try { return (stat(file).mode & 0o077) !== 0; } catch { return null; }
}

/** What a request with extra headers does with a redirect: it isn't followed, because fetch would carry the headers to
 *  the new address, even another origin. The caller's own "error" choice is kept. `fileRead`: a configured headers file was
 *  read for this request, so a redirect isn't followed even when nothing from it is sent (a reverse host's file with no door
 *  pass), as before the filter left such a file's headers out: a door's redirect to its login page is reported, not followed. */
export function redirectWithHeaders(headers: Record<string, string>, requested: "follow" | "manual" | "error" | undefined,
  fileRead = false): "follow" | "manual" | "error" | undefined {
  if (Object.keys(headers).length === 0 && !fileRead) return requested;
  return requested === "error" ? "error" : "manual";
}

/** The failure detail for a redirect that wasn't followed because the host has extra headers. */
export function redirectNotFollowed(status: number): string {
  return `redirected (HTTP ${status}); not followed, so this host's extra headers didn't go to another address`;
}
