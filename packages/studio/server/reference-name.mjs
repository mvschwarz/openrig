// @ts-check
// How a path an agent wrote is read before it's looked up, the same for this machine's Files (file-reference.mjs) and another machine's
// shared folders (places/machinefiles.mjs resolve): the query and #anchor dropped (markdown.mjs adds the anchor back), %-escapes decoded,
// a backslash, NUL or "//" refused, and a URI scheme refused unless it's a source line ("limits.ts:42"). null: not a path.
export function referenceName(/** @type {unknown} */ target) {
  if (typeof target !== "string" || !target || target.length > 4096 || /[\\\0]/.test(target) || target.startsWith("//")) return null;
  let name; try { name = decodeURIComponent(target.split(/[?#]/, 1)[0]); } catch { return null; }
  if (/[\\\0]/.test(name) || name.startsWith("//")) return null;
  // A source link may end in :line[:column]; that is not a URI scheme.
  if (/^[a-z][a-z0-9+.-]*:/i.test(name) && !/\.[a-z0-9]+:\d+(?::\d+)?$/i.test(name)) return null;
  return name;
}
// The name with a trailing :line[:column] dropped; a file with the exact name is tried first.
export const withoutLine = (/** @type {string} */ name) => name.replace(/:\d+(?::\d+)?$/, "");
