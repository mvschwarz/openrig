// The page's side of Live's one upstream (server/live.mjs): ONE EventSource per page to /api/live/stream, shared by everything on the page
// that wants to know when work moves (Work's open item, Needs you, the Live views). Each listener gets every event batch and the status
// ("up", "down", "gap"). While it's up, a place re-reads only what an event names, instead of polling. While it's down, the place keeps its
// own poll, as before. The EventSource opens with the first listener and closes with the last, so a page that doesn't use it costs nothing.

/** @type {WeakMap<any, any>} one client per window */
const clients = new WeakMap();

/** The page's Live client: { listen(fn) -> off, status() }. fn gets { events } or { status }. No EventSource (tests, an old browser): null. */
export function liveClient(win = globalThis) {
  if (typeof win?.EventSource !== "function") return null;
  let c = clients.get(win);
  if (c) return c;
  const fns = new Set(); let es = null, status = "connecting", suspended = false;
  const shut = () => { es?.close(); es = null; status = "connecting"; };
  const tell = (msg) => { for (const fn of [...fns]) { try { fn(msg); } catch { /* one listener's fault stays its own */ } } };
  const open = () => {
    es = new win.EventSource("/api/live/stream");
    es.addEventListener("batch", (e) => { let events; try { events = JSON.parse(e.data); } catch { return; } if (Array.isArray(events)) tell({ events }); });
    es.addEventListener("status", (e) => { let s; try { s = JSON.parse(e.data)?.status; } catch { return; } if (s === "up" || s === "down" || s === "gap") { if (s !== "gap") status = s; tell({ status: s }); } });
    // The browser reconnects by itself; until the host says "up" again, places poll.
    es.onerror = () => { if (status !== "down") { status = "down"; tell({ status: "down" }); } };
  };
  c = {
    listen(fn) {
      fns.add(fn);
      if (!es && !suspended) open();
      if (status === "up") { try { fn({ status: "up" }); } catch { /* its own */ } }
      return () => { fns.delete(fn); if (!fns.size) shut(); };
    },
    status: () => status,
  };
  // Full navigations can keep the document in the browser's back/forward cache. Stop its wire while away; its existing listeners
  // resume on return, and "up" makes each place catch up before it claims to be current again.
  win.addEventListener?.("pagehide", () => { suspended = true; shut(); });
  win.addEventListener?.("pageshow", () => { suspended = false; if (fns.size && !es) { open(); tell({ status: "gap" }); } });
  clients.set(win, c);
  return c;
}

/** Whether a Live event is about this request (queue.* and qitem.* carry its qitemId). */
export const aboutItem = (event, id) => !!event && typeof event.qitemId === "string" && event.qitemId === id;
