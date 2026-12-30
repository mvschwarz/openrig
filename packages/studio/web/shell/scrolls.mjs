// The main area's scroll per address, for Back (Back used to restore the story but reset
// its scroll). Kept in this tab's storage, at most `cap` addresses, newest kept; storage that can't be used just means nothing is restored.

/** @param {{ storage?: Storage | null, key?: string, cap?: number }} [o] */
export function createScrolls({ storage = null, key = "openrig.scrolls.v1", cap = 60 } = {}) {
  const read = () => { try { return JSON.parse(storage?.getItem(key) || "{}") || {}; } catch { return {}; } };
  return {
    /** Remember where `url` was scrolled to (0 forgets it). @param {string} url @param {number} top */
    save(url, top) {
      try {
        const all = read();
        delete all[url]; if (top > 0) all[url] = Math.round(top);
        const keys = Object.keys(all); for (const k of keys.slice(0, Math.max(0, keys.length - cap))) delete all[k];
        storage?.setItem(key, JSON.stringify(all));
      } catch {}
    },
    /** Where `url` was scrolled to, or 0. @param {string} url */
    at(url) { const v = read()[url]; return Number.isFinite(v) && v > 0 ? v : 0; },
  };
}

/**
 * Back's restore, as the shell runs it: armed by Back or Forward (popstate, or a document Back reloaded), then taken once, by the next full
 * draw, for its own address. A draw that wasn't Back or Forward takes nothing, and a new visit starts at the top.
 * @param {{ store: ReturnType<typeof createScrolls>, armed?: boolean }} o
 */
export function createBackRestore({ store, armed = false }) {
  return {
    arm() { armed = true; },
    /** The scroll to put back for this draw (0: none), and disarm. @param {string} url @param {boolean} soft */
    take(url, soft) { if (soft || !armed) return 0; armed = false; return store.at(url); },
  };
}
