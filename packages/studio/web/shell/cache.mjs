// Taps feel instant (no full load per tap). A shared stale-while-revalidate layer under ctx.api, for GETs only:
//   - a place's FIRST read of a URL in a render gets the last good answer at once (its own copy) and the host is asked again behind it;
//     when the fresh answer differs, onChange(url) lets the shell redraw;
//   - a SECOND read of the same URL in the same render (a poll, "Check again", a re-read after a send) always goes to the host;
//   - a write (any other method) or reset() empties the cache, so nothing read after a send shows a pre-send answer;
//   - a failure never replaces a last good answer, and the read behind carries no page signal, so an aborted read is never shared.
// The first read of a URL ever still waits for the host, as before.

/**
 * @param {(path: string, init?: object) => Promise<any>} api  the plain host fetch ({ok:false,...} on failure, never throws)
 * @param {{ onChange?: (path: string) => void, now?: () => number, minAgeMs?: number }} [opts]
 */
export function swrCache(api, { onChange = () => {}, now = () => Date.now(), minAgeMs = 3000 } = {}) {
  const good = new Map();      // path -> { text, at, seq }
  const flying = new Map();    // path -> Promise (one read behind per path)
  let gen = 0;                 // bumped by every write and reset: a read that started before it is never stored
  let seq = 0;                 // each read's start order: an answer never replaces one from a read that STARTED later:
                               // a slow read behind finishing after a newer poll must not put back the older answer and redraw it
  const invalidate = () => { gen++; good.clear(); flying.clear(); };
  const isGet = (init) => !init?.method || String(init.method).toUpperCase() === "GET";
  const keep = (path, body, g, s) => {
    if (g !== gen || !body || typeof body !== "object" || body.ok === false) return false;
    const was = good.get(path);
    if (was && was.seq > s) return false;
    const text = JSON.stringify(body);
    good.set(path, { text, at: now(), seq: s });
    return !was || was.text !== text;
  };
  function behind(path) {
    if (flying.has(path)) return flying.get(path);
    const g = gen, s = ++seq;
    const p = Promise.resolve(api(path, {})).then((body) => { if (keep(path, body, g, s)) onChange(path); }, () => {})
      .finally(() => { if (flying.get(path) === p) flying.delete(path); });
    flying.set(path, p);
    return p;
  }
  /** One render's reader: remembers which urls this render has read, so a second read of one goes to the host.
   *  opts.fresh makes every read of this reader bypass hits - for a publisher that must never answer from a hit; the
   *  answer still lands in the cache through keep(), so the shared readers see it instead of replaying an older one. */
  function reader(opts = {}) {
    const alwaysFresh = opts.fresh === true;
    const seen = new Set();
    const read = async (path, init = {}) => {
      if (!isGet(init)) {
        invalidate();
        const r = await api(path, init);
        invalidate();   // and anything that started reading while the write ran
        return r;
      }
      const hit = good.get(path);
      if (hit && !seen.has(path) && !alwaysFresh && !init.fresh) {
        seen.add(path);
        if (now() - hit.at >= minAgeMs) behind(path);
        return JSON.parse(hit.text);
      }
      if (!seen.has(path) && !hit) read.missed++;   // a first read the cache couldn't answer (the timing record's 'cached')
      seen.add(path);
      const g = gen, s = ++seq;
      const { fresh, notify, ...rest } = init;
      const body = await api(path, rest);
      const changed = keep(path, body, g, s);
      if (notify && changed) onChange(path);   // a background poll asks the shell to redraw through its typing/touched guard
      return body;
    };
    read.seen = seen; read.missed = 0;
    return read;
  }
  return { reader, reset: invalidate, has: (path) => good.has(path), size: () => good.size, gen: () => gen };   // gen: the write generation, for readers that must reject answers predating a write
}

/** True while the person is typing in the view, or has an unsent draft there: a redraw would lose it. */
export function busyTyping(root, active) {
  const field = (el) => !!el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName ?? ""));
  if (active && root?.contains?.(active) && field(active)) return true;
  for (const el of root?.querySelectorAll?.("textarea, input[type=text], input:not([type])") ?? []) if (String(el.value ?? "").trim()) return true;
  return false;
}
