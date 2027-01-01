// Preview what your team builds: the one piece host.mjs mounts. It joins discovery and the registry (previews.mjs) to the
// gateway (preview-gateway.mjs) and answers Studio's two routes:
//   GET /api/studio/previews               the team's previews on this machine, by worktree, with their state (never a port)
//   GET /api/studio/previews/<id>/open     a fresh way in: the preview's own origin and a short-lived ticket for it
// Discovery runs at most every few seconds and is shared by everyone asking, so a page's many asset requests cost one look, not one each.
import path from "node:path";
import { discover, machineListeners, registry, previewMeant, PREVIEW_ID } from "./previews.mjs";
import { previewGateway, previewKey, slotsOf, faceFor } from "./preview-gateway.mjs";

export const PREVIEW_API_WORDS = Object.freeze({
  none: "No previews yet. When your team runs its app from a project folder here, it shows up on its own.",
  unknown: "This preview isn't one Studio knows on this machine. It may have a different name now; the list shows what's here.",
  not_set_up: "Previews aren't set up on this Studio yet, so they can't open here.",
  not_here: "Previews open only on the computer that runs them, so this one can't open from here yet.",
  no_slot: "No free port is available in this machine's previews range.",
  port_busy: "This preview's port is busy. Try again when that port is free.",
  origin_state: "Studio couldn't keep this preview's origin. Check that its data folder can be read and written, then try again.",
  stopped: "It isn't running now. Start it again, then reload.",
  removed: "Its worktree is gone, so there's nothing to show.",
});

const portOf = (u) => { try { const x = new URL(u); return Number(x.port || (x.protocol === "https:" ? 443 : 80)); } catch { return null; } };

/**
 * cfg: the host's config (roots, port, frontDoor, previews, dataDir, daemon, sdkRuntime, agentPort). deps: injectable for tests.
 * Returns { route(req, url) -> { status, body } | null, origins(), listen(), close(), refresh() }.
 */
export function previewService(cfg, { listeners = () => machineListeners(), git, everyMs = 3000, now = () => Date.now(), key, reserved = [] } = {}) {
  const slots = slotsOf({ previews: cfg.previews }, { port: cfg.port, frontDoor: cfg.frontDoor });
  const configuredRoutes = slotsOf({ previews: { slots: cfg.previews?.routes ?? [] } });
  // Read at each look, not once: Core changes Studio's roots without a restart (a team folder added), and its previews follow.
  const rootsNow = () => Object.values(cfg.roots ?? {}).filter(Boolean);
  // Never a preview: this Studio, port+1 (Core reserves it beside the UI port), its agent listener, its slots, the daemon, the SDK runtime.
  const ownPorts = [cfg.port, cfg.port + 1, cfg.agentPort, portOf(cfg.daemon), portOf(cfg.sdkRuntime)].filter(Number.isInteger);
  const enabled = slots.length > 0 || !!cfg.previews?.range;
  const dataDir = cfg.dataDir ?? cfg.previewDataDir;
  const reg = registry(dataDir, { now });
  let list = [], at = -Infinity, pending = null;

  async function refresh({ force = false } = {}) {
    if (!force && now() - at < everyMs) return list;
    if (pending) return pending;
    // Cleared once this look has settled, never from inside it: a look with no roots finishes without awaiting anything, so a
    // `finally` there ran before `pending` was even set, and the settled look stood in for every later one (no discovery until a restart).
    const look = (async () => {
      try {
        const roots = rootsNow();
        const found = roots.length ? await discover({ roots, never: [...ownPorts, ...slots.map((s) => s.port), ...(gw0?.slots ?? []).map((s) => s.port)], listeners: await listeners(), ...(git ? { git } : {}) }) : [];
        list = reg.refresh(found); gw0?.sync(); at = now();
      } catch { /* keep the last good list */ }
      return list;
    })();
    pending = look;
    look.finally(() => { if (pending === look) pending = null; });
    return look;
  }
  const live = async (id) => { const p = (await refresh()).find((x) => x.id === id && x.state === "running"); return p ? { port: p.port, host: p.host ?? "127.0.0.1" } : null; };
  // Made on first use, so a host built for a test (or a Studio nobody previews on) writes no key and no slot file.
  let gw0 = null;
  const studioOrigins = [...(cfg.origins ?? []), `http://127.0.0.1:${cfg.port}`, `http://localhost:${cfg.port}`];
  const gw = () => (gw0 ??= previewGateway({ slots, key: key ?? previewKey(dataDir), reg, live, studioOrigin: studioOrigins[0], studioOrigins, dataDir, now, reserved, range: cfg.previews?.range, excludePorts: ownPorts, routes: configuredRoutes }));
  // From another device: can this person's own way into Studio reach the previews? If not, and they came in on a
  // Tailscale name, the commands that share each slot on their tailnet (the person or their lead runs them; nothing does it by itself).
  const hereFor = (id, from) => {
    const slot = gw0?.slotOf(id);
    if (!slot) return null;
    const reachable = from === undefined || !!faceFor(slot, from);
    const tailnet = /\.ts\.net(?::\d+)?$/i.test(String(from ?? ""));
    return { reachable, ...(!reachable && tailnet ? { share: [`tailscale serve --bg --https=${slot.port} http://127.0.0.1:${slot.port}`] } : {}) };
  };

  const rootOf = (w) => rootsNow().find((r) => w === r || w.startsWith(r + path.sep));
  const card = (p) => ({ id: p.id, project: p.project, branch: p.branch, label: `${p.project} · ${p.branch}`, state: p.state,
    // Where it lives, relative to its shared folder: tells two worktrees of one branch apart without showing the machine's paths.
    folder: (() => { const r = rootOf(p.worktree); return r ? path.relative(r, p.worktree) || "." : path.basename(p.worktree); })(),
    link: `/apps/preview/${p.id}`, seenAt: p.seenAt,
    // Running on every address, not only this machine's own: reachable outside Studio too (a dev server started with --host 0.0.0.0).
    ...(p.state === "running" && p.open ? { open: true } : {}) });

  return {
    get slots() { return gw0?.slots ?? slots; }, enabled, refresh, origins: () => gw0?.origins() ?? [],
    async route(req, url) {
      const p = url.pathname;
      if (p === "/api/studio/previews" && req.method === "GET") {
        const all = (await refresh()).map((p) => ({ ...card(p), ...(hereFor(p.id, req.headers?.host) ? { here: hereFor(p.id, req.headers?.host) } : {}) }));
        return { status: 200, body: { previews: all, ready: enabled, ...(all.length ? {} : { why: PREVIEW_API_WORDS.none }) } };
      }
      const m = p.match(/^\/api\/studio\/previews\/(.+)\/(open|frame)$/);   // the id has one "/" (encoded or not)
      if (m && req.method === "GET") {
        let id = ""; try { id = decodeURIComponent(m[1]); } catch { /* not an id */ }
        if (!PREVIEW_ID.test(id)) return { status: 404, body: { ok: false, why: PREVIEW_API_WORDS.unknown } };
        const list = await refresh({ force: true });
        // A link by the worktree's folder name opens the one preview it meant (the answer names the real id; the page shows it).
        const one = list.find((x) => x.id === id) ?? previewMeant(list, id);
        if (!one) return { status: 404, body: { ok: false, why: PREVIEW_API_WORDS.unknown } };
        id = one.id;
        if (!enabled) return { status: 503, body: { ok: false, preview: card(one), why: PREVIEW_API_WORDS.not_set_up } };
        // From the Host the person used to reach Studio; with none (a caller in this process), the slot's first origin as before. Behind a
        // door, the admitted sign-in's exp: the preview's cookie ends with it.
        const exp = req.openrigPrincipal?.exp;
        const o = await gw().openUrl(id, url.searchParams.get("to") ?? "/", { ...(req.headers?.host ? { from: String(req.headers.host) } : {}), ...(exp !== undefined ? { exp } : {}) });
        if (o.why === "not_here") return { status: 409, body: { ok: false, preview: card(one), why: PREVIEW_API_WORDS.not_here, here: hereFor(id, req.headers?.host) } };
        if (o.why) return { status: o.why === "unknown" ? 404 : 503, body: { ok: false, preview: card(one), why: PREVIEW_API_WORDS[o.why] ?? PREVIEW_API_WORDS.unknown } };
        // A stopped or removed preview still opens ITS own slot (which says so honestly); the card carries the same state for Studio's bar.
        // top: for a slot behind a sign-in door (https), the first open in a tab goes there at top level and comes back (Apps decides).
        if (m[2] === "frame") {
          // A same-origin envelope can admit exactly this newly allocated origin without widening an already open Studio page's CSP.
          const esc = (x) => String(x).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
          return { status: 200, html: `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(one.project)}</title><style>html,body{margin:0;height:100%}iframe{border:0;width:100%;height:100%}</style><iframe title="${esc(card(one).label)}" src="${esc(o.to)}" allow="clipboard-read; clipboard-write"></iframe>`,
            headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff",
              "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; frame-src ${o.origin}; frame-ancestors 'self'; base-uri 'none'` } };
        }
        return { status: 200, body: { ok: true, preview: card(one), to: o.to, frame: `/api/studio/previews/${encodeURIComponent(id)}/frame`, origin: o.origin, ...(o.origin.startsWith("https:") && o.top ? { top: o.top } : {}) } };
      }
      return null;
    },
    listen(guard = null) { const g = gw(), servers = g.listen(guard); this.close = () => g.close(); return servers; },
    close() {},
  };
}
