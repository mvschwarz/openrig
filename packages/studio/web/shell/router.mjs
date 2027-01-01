// The router: URL <-> place + route, link targets -> URLs. Pure (no DOM), so it's testable.
export function makeRouter(places, origin = "http://studio.local") {
  const placeOf = (id) => places.find((p) => p.id === id);
  /** The place that draws a peek kind: Files for 'file', else the one whose peekKinds lists it (the one drawer). */
  const peekPlace = (kind) => (kind === "file" ? placeOf("files") : places.find((p) => Array.isArray(p.peekKinds) && p.peekKinds.includes(kind)) ?? null);
  function parse(href) {
    const url = new URL(href, origin);
    let segs; try { segs = url.pathname.split("/").filter(Boolean).map(decodeURIComponent); } catch { segs = ["\u0000"]; }
    const [first = "", ...rest] = segs;
    const place = placeOf(first) ?? places[0];
    const params = Object.fromEntries(url.searchParams);
    const route = first === place.id ? place.parse(rest, params) : first === "" ? place.parse([], {}) : null;
    // The viewer is for files and results only: a terminal is the agent's Terminal tab, never beside the chat.
    const pk = params.peek ?? "";
    // The one drawer: besides a file, any kind a place declares in peekKinds: ?peek=<kind>:<ref>, drawn by that place.
    const km = /^([a-z][a-z0-9-]{1,23}):([\s\S]{1,600})$/.exec(pk);
    // A paired machine's folder is itself 'm:<machine>:<folder>' (neither part holds a ':'), so its root is the first three parts
    // (split at the first ':' it read root "m" and opened this machine's Files, which had none).
    const fk = pk.slice(5).split(":"), fr = fk[0] === "m" && fk.length >= 4 ? 3 : 1;
    const peek = pk.startsWith("file:") ? { file: { root: fk.slice(0, fr).join(":"), path: fk.slice(fr).join(":") } }
      : km && km[1] !== "file" && peekPlace(km[1]) ? { kind: km[1], ref: km[2] } : null;
    return { place, route: route ?? { unknown: true }, peek };
  }
  function href(t) {
    let out;
    if (t.agent !== undefined) out = "/agents" + placeOf("agents").href({ agent: t.agent, open: t.open, follow: t.follow, tab: t.tab, about: t.about, folder: t.folder, kind: t.kind, ref: t.ref, title: t.title, check: t.check });
    else if (t.file) out = "/files" + placeOf("files").href({ file: t.file });
    else if (t.app !== undefined) out = "/apps" + placeOf("apps").href({ app: t.app });
    else if (t.home !== undefined) out = "/home" + placeOf("home").href(t.home);
    else if (t.needs) out = "/needs" + placeOf("needs").href(t.needs);
    else if (t.work) out = "/work" + placeOf("work").href(t.work);
    else if (t.settings) out = "/settings" + (placeOf("settings")?.href(t.settings) ?? "");
    // People and its What I bring you (/people/<who>/notes). A card's, Needs you's and other people's notes links use it.
    else if (t.people) out = "/people" + (placeOf("people")?.href(t.people) ?? "");
    // An item's link is always its Work item page; the Work place redirects a person's item to Needs you.
    else if (t.item) out = "/work" + placeOf("work").href({ item: t.item });
    else out = "/";
    return t.peek?.file || t.peek?.kind ? withPeek(t.peek, out) : out;
  }
  // The viewer keeps the page under it: the same path and query, with peek= set (or removed when target is null).
  function withPeek(target, href) {
    const u = new URL(href, origin); u.searchParams.delete("peek");
    if (target?.file) u.searchParams.set("peek", `file:${target.file.root}:${target.file.path}`);
    else if (target?.kind && target.kind !== "file" && peekPlace(target.kind) && typeof target.ref === "string" && target.ref) u.searchParams.set("peek", `${target.kind}:${target.ref}`);
    return u.pathname + u.search;
  }
  /** Whether an address is a place's front (what its tab opens: Agents' list, Needs you's cards), not a page inside it (an agent, a card, a
   *  filter). An open drawer doesn't count. @param {string} at @param {string} id */
  function atFront(at, id) {
    const a = parse(at), b = parse(`/${id}`);
    return a.place.id === id && JSON.stringify(a.route) === JSON.stringify(b.route);
  }
  return { parse, href, withPeek, placeOf, peekPlace, atFront };
}
