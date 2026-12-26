// @ts-check
// Pure Press query rules, shared by the browser route and the sandbox frame's link writer. No rendering or platform imports.
const KINDS = ["front-page", "journal", "post"], DAY = /^\d{4}-\d{2}-\d{2}$/;
const AUTHOR = /^(?:pod:[A-Za-z0-9][\w.-]{0,63})?(?:[A-Za-z0-9][\w.-]*)?@[A-Za-z0-9][\w.-]{0,79}$/;
/** @typedef {{ q?: string, fkind?: string, ws?: string, author?: string, read?: string }} FindRoute */
/** @param {Record<string, string>} [params] @returns {FindRoute} */
export function parseFind(params = {}) {
  /** @type {FindRoute} */ const r = {};
  const q = String(params.q ?? "").replace(/\s+/g, " ").trim();
  if (q && q.length <= 200) r.q = q;
  if (KINDS.includes(params.kind ?? "")) r.fkind = params.kind;
  if (/^[a-z0-9][a-z0-9-]{0,63}$/.test(params.ws ?? "")) r.ws = params.ws;
  if ((params.author ?? "").length <= 160 && AUTHOR.test(params.author ?? "") && !/^pod:[^@]*$/.test(params.author ?? "")) r.author = params.author;
  if (DAY.test(params.read ?? "")) { const t = Date.parse(`${params.read}T00:00:00Z`); if (Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === params.read) r.read = params.read; }
  return r;
}
/** @param {FindRoute} [r] */
export const findParams = (r = {}) => ({ q: r.q ?? "", kind: r.fkind ?? "", ws: r.ws ?? "", author: r.author ?? "", read: r.read ?? "" });
