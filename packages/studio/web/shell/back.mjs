// "← Back to <piece> · <day>" a Studio page reached from a Press piece's link (a
// front page or journal in its frame, a post's text) carries back=<that piece's path>, and the shell draws one line above the page that
// returns there. It returns to the piece, not its scroll (the frame runs no script, so its scroll can't be read). The address keeps it,
// so a reload keeps the line; an in-place address swap keeps it too (go({ replace: true })); moving on to another page drops it.

/** A Press piece's own path, the only thing back= may name. */
export const BACK_PATH = /^\/home\/\d{4}-\d{2}-\d{2}\/(?:front-page|journals\/[A-Za-z0-9][\w-]{0,79}|posts\/[A-Za-z0-9][\w.-]{0,119})$/;
/** back= from an address's search, when it names a Press piece; else null. @param {string} search */
export const backOf = (search) => { const b = new URLSearchParams(search).get("back"); return b && BACK_PATH.test(b) ? b : null; };
/** A link into Studio from a piece at `back`, carrying it: never on a link into Home itself (the Press keeps its own reading place), never
 *  twice. @param {string} href @param {string | null | undefined} back */
export function withBack(href, back) {
  if (!back || !BACK_PATH.test(back)) return href;
  let u; try { u = new URL(href, "https://studio.invalid"); } catch { return href; }
  if (u.origin !== "https://studio.invalid" || /^\/home(?:\/|$)/.test(u.pathname) || u.searchParams.has("back")) return href;
  u.searchParams.set("back", back);
  return u.pathname + u.search + u.hash;
}
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** The line's words: "← Back to the front page · 5 Dec", "← Back to the Payments journal · 5 Dec", "← Back to <post title> · 5 Dec".
 *  @param {{ kind?: string, name?: string, title?: string }} piece @param {string} date YYYY-MM-DD @param {Date} [now] */
export function backWords(piece, date, now = new Date()) {
  const what = piece?.kind === "front-page" ? "the front page" : piece?.kind === "journal" ? `the ${piece.name || "workstream"} journal` : piece?.title || "the post";
  const y = date.slice(0, 4), day = `${Number(date.slice(8, 10))} ${MON[Number(date.slice(5, 7)) - 1] ?? ""}${y !== String(now.getFullYear()) ? ` ${y}` : ""}`;
  return `← Back to ${what} · ${day}`;
}
