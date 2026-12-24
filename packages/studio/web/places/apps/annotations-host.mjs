// @ts-check
// Annotations in Apps: the Studio SDK's own annotation layer (its /annotations.js and /annotations.css, served by the apps runtime through
// this Studio), mounted over the app that's open. The layer is the SDK's code, used as it ships: this module only gives it the shell it
// attaches to (contract/annotations.md, "Annotation is drawn by the SHELL, over the stage"), a store on this Studio's /api/annotations,
// and the Mark up button. Any app can be marked up without knowing about it; an app that does know may send the four annotation
// messages (contract/shell-protocol.md), and hears {t:"markup", on} when markup turns on or off.
//
// The shell object the layer reads (its attach(shell, { store, persistence })):
//   overlay      where it draws: a host over the stage that takes no clicks itself (the layer turns them on for its own nodes)
//   active()     { id, frame, context } for the app shown now, read at call time
//   scope()      the board's key: the app's id, or its id, a NUL, then the context it declared (composed here, once)
//   target()     where to look for elements: the app's document, or a same-origin frame inside it that the app named
//   markup()     is markup on; onMarkup(fn), onSurface(fn), onRefresh(fn): subscriptions, each returning its unsubscribe
// If the layer can't load (no apps runtime here, or it fails to attach), attachAnnotations answers null and draws nothing: the Apps
// place works as before without it.

/** Where the apps runtime serves the SDK's layer (it loads /annotations.css itself, next to it). A variable, so it's a runtime path. */
const LAYER = "/annotations.js";
export const MWORDS = Object.freeze({ markup: "Mark up", markupTitle: "Draw on this app and leave a note" });

/** The SDK's board key: the app's id, or its id, a NUL, then its declared context. NUL can't appear in either, so two never collide. */
export const scopeKey = (/** @type {string | null} */ id, /** @type {string | null} */ context) => (id ? (context ? `${id}\u0000${context}` : id) : null);

/**
 * The store the SDK shell injects, on this Studio's /api/annotations (forwarded to the apps runtime). Reads are fresh (never the
 * shared cache: a cached answer would bring back marks someone just removed); a save that isn't confirmed throws, so it never looks
 * like one that worked.
 * @param {import("../../types").PlaceCtx} ctx @param {AbortSignal} [signal]
 */
export function annotationStore(ctx, signal) {
  return {
    load: async (/** @type {string} */ scope) => {
      const r = await ctx.api(`/api/annotations?scope=${encodeURIComponent(scope)}`, { fresh: true, ...(signal ? { signal } : {}) });
      return Array.isArray(r?.records) ? r.records : [];
    },
    save: async (/** @type {string} */ scope, /** @type {unknown[]} */ records) => {
      const r = await ctx.api("/api/annotations", { method: "POST", body: { scope, records } });
      if (r?.ok !== true) throw new Error(r?.why || r?.error || "annotations save failed");
    },
  };
}

/**
 * @param {{ stage: HTMLElement, frameOf: (id: string) => HTMLIFrameElement | null, activeId: () => string | null,
 *   onMarkupButton: (cb: (el: HTMLElement | null) => void) => (void | (() => void)), ctx: import("../../types").PlaceCtx, signal?: AbortSignal,
 *   importLayer?: () => Promise<any> }} o
 * @returns {Promise<{ setActive(id: string | null): void, message(data: any, source?: any): boolean, destroy(): void } | null>}
 */
export async function attachAnnotations({ stage, frameOf, activeId, onMarkupButton, ctx, signal, importLayer = () => import(LAYER) }) {
  if (!stage || signal?.aborted) return null;
  // The layer and the runtime's disclosure, together. Without the write capability the layer keeps marks in memory and says
  // "session only", as the SDK shell does; persistence decides whether it may say "persisted".
  const [mod, meta] = await Promise.all([
    Promise.resolve().then(importLayer).catch((err) => { console.warn("studio-ui: annotations aren't available here:", err?.message ?? err); return null; }),
    Promise.resolve(ctx.api("/api/contract", { fresh: true, ...(signal ? { signal } : {}) })).catch(() => null),
  ]);
  if (!mod || typeof mod.attach !== "function" || signal?.aborted) return null;
  const capable = Array.isArray(meta?.capabilities) && meta.capabilities.includes("annotations.write");
  const store = capable ? annotationStore(ctx, signal) : null;

  const doc = stage.ownerDocument ?? globalThis.document;
  const win = doc?.defaultView ?? globalThis.window;
  const origin = win?.location?.origin ?? globalThis.location?.origin;
  /** @type {Set<(on: boolean) => void>} */ const markupListeners = new Set();
  /** @type {Set<(id: string | null) => void>} */ const surfaceListeners = new Set();
  /** @type {Set<() => void>} */ const refreshListeners = new Set();
  // What each app declared (its context and nested target), with the frame it was declared in: Apps draws a new frame when an app is
  // opened again, and a new document hasn't declared anything yet.
  /** @type {Map<string, { frame: HTMLIFrameElement | null, context: string | null, target: string | null }>} */ const declared = new Map();
  let markupOn = false, shown = activeId(), shownFrame = shown ? frameOf(shown) : null, layer = null, button = null, gone = false;
  const said = (/** @type {string | null} */ id) => { const d = id ? declared.get(id) : null; return d && d.frame === frameOf(id) ? d : null; };
  const each = (/** @type {Set<Function>} */ set, ...args) => { for (const fn of [...set]) { try { fn(...args); } catch (err) { console.error(err); } } };

  // The overlay host sits over the stage; the stage is its positioned parent.
  const restorePosition = (() => {
    let pos = ""; try { pos = win?.getComputedStyle?.(stage)?.position ?? ""; } catch { /* no styles: leave it */ }
    if (pos !== "static") return () => {};
    const was = stage.style.position; stage.style.position = "relative";
    return () => { stage.style.position = was; };
  })();
  const overlay = doc.createElement("div");
  overlay.className = "ap-annotations";
  overlay.setAttribute("data-app-annotations", "");
  Object.assign(overlay.style, { position: "absolute", inset: "0", zIndex: "30", pointerEvents: "none" });
  stage.append(overlay);

  // Only to an app on this Studio's own origin: another origin gets no control messages.
  const tell = (/** @type {string | null} */ id, /** @type {any} */ msg) => {
    const f = id ? frameOf(id) : null;
    if (!f?.contentWindow || !origin) return;
    try { if (new URL(f.src, win?.location?.href ?? origin).origin === origin) f.contentWindow.postMessage(msg, origin); } catch { /* gone or unreadable */ }
  };
  // One path for the button and the message: two places flipping this would be two places computing one property.
  const setMarkup = (/** @type {boolean} */ on, id = activeId()) => {
    if (markupOn === Boolean(on)) return;
    markupOn = Boolean(on);
    if (button) { button.setAttribute("aria-pressed", String(markupOn)); button.classList?.toggle("on", markupOn); }
    tell(id, { t: "markup", on: markupOn });
    each(markupListeners, markupOn);
  };

  const shell = Object.freeze({
    overlay,
    active: () => { const id = activeId(); return { id, frame: id ? frameOf(id) : null, context: said(id)?.context ?? null }; },
    scope: () => { const id = activeId(); return scopeKey(id, said(id)?.context ?? null); },
    // The SDK shell's own walk: the app's document, or the same-origin frame it named with its rect in top-window coordinates (a nested
    // frame's rect is relative to its parent's viewport, so the offsets are added). A cross-origin named frame is spatial only: a rect and
    // no document, never the app's own document in its place.
    target: () => {
      const id = activeId(), outer = id ? frameOf(id) : null;
      if (!outer) return null;
      const outerRect = outer.getBoundingClientRect();
      const own = () => { try { return outer.contentDocument ? { doc: outer.contentDocument, rect: outerRect } : null; } catch { return null; } };
      const frameId = said(id)?.target ?? null;
      if (!frameId) return own();
      try {
        const nested = outer.contentDocument?.getElementById(frameId);
        if (!nested || nested.tagName !== "IFRAME") return own();
        let inner = null; try { inner = /** @type {HTMLIFrameElement} */ (nested).contentDocument; } catch { inner = null; }
        if (inner) {
          const r = nested.getBoundingClientRect();
          return { doc: inner, rect: { left: outerRect.left + r.left, top: outerRect.top + r.top, width: r.width, height: r.height } };
        }
        return { spatialOnly: true, rect: outerRect };
      } catch { return own(); }
    },
    markup: () => markupOn,
    onMarkup: (/** @type {(on: boolean) => void} */ fn) => { markupListeners.add(fn); return () => { markupListeners.delete(fn); }; },
    onSurface: (/** @type {(id: string | null) => void} */ fn) => { surfaceListeners.add(fn); return () => { surfaceListeners.delete(fn); }; },
    onRefresh: (/** @type {() => void} */ fn) => { refreshListeners.add(fn); return () => { refreshListeners.delete(fn); }; },
  });

  try {
    layer = mod.attach(shell, { store, persistence: meta?.annotations?.persistence ?? null });
  } catch (err) {
    console.warn("studio-ui: annotations didn't attach:", err?.message ?? err);
    overlay.remove(); restorePosition();
    return null;
  }
  // Read by an agent driving this page, as on the SDK's own shell (annotate, list, remove, refresh).
  if (win) /** @type {any} */ (win).studioAnnotations = layer;

  // The Mark up button, in the slot Apps gives it. Drawn again if Apps hands a new slot; removed if it hands none.
  const unslot = onMarkupButton((el) => {
    if (gone) return;
    button?.remove(); button = null;
    if (!el) return;
    button = doc.createElement("button");
    button.type = "button"; button.className = "or-btn small ap-markup"; button.textContent = MWORDS.markup; button.title = MWORDS.markupTitle;
    button.setAttribute("data-app-markup", ""); button.setAttribute("aria-pressed", String(markupOn)); button.classList?.toggle("on", markupOn);
    button.addEventListener("click", () => setMarkup(!markupOn));
    el.append(button);
  });

  const api = {
    /** The app shown now changed (or the same app has a new frame): markup goes off for the one left, and the board is the next app's. */
    setActive(/** @type {string | null} */ id) {
      if (gone) return;
      const frame = id ? frameOf(id) : null;
      if (id === shown && frame === shownFrame) return;
      // Markup belongs to the app being marked; it doesn't follow the person into the next one.
      if (markupOn) setMarkup(false, shown);
      shown = id; shownFrame = frame;
      each(surfaceListeners, id);
    },
    /**
     * An app's message to the shell. Call it only with messages from this Studio's own origin; when `source` is given, only the app shown
     * now is heard (a background frame still holds a live channel). Answers true when it was one of the annotation messages.
     */
    message(/** @type {any} */ data, /** @type {any} */ source) {
      if (gone || !data || typeof data !== "object") return false;
      const t = data.t;
      if (t !== "open-markup" && t !== "annotation-refresh" && t !== "annotation-target" && t !== "annotation-context") return false;
      const id = activeId(), frame = id ? frameOf(id) : null;
      if (!id || (source !== undefined && (!frame || source !== frame.contentWindow))) return true;
      // A request, not a seizure: the button stays the visible truth.
      if (t === "open-markup") { setMarkup(data.on !== false); return true; }
      // Re-measure without reloading the board or touching undo.
      if (t === "annotation-refresh") { each(refreshListeners); return true; }
      const key = t === "annotation-target" ? "target" : "context", raw = t === "annotation-target" ? data.frame : data.id;
      const value = typeof raw === "string" && raw ? raw : null;
      const d = said(id) ?? { frame, context: null, target: null };
      // The same declaration again is a no-op on purpose (annotation-refresh is the nudge); a change is the same event as a new app.
      if (d[key] === value) return true;
      d[key] = value;
      if (d.context || d.target) declared.set(id, d); else declared.delete(id);
      each(surfaceListeners, id);
      return true;
    },
    destroy() {
      if (gone) return;
      if (markupOn) tell(activeId(), { t: "markup", on: false });
      gone = true;
      try { layer?.detach?.(); } catch (err) { console.error(err); }
      if (win && /** @type {any} */ (win).studioAnnotations === layer) delete /** @type {any} */ (win).studioAnnotations;
      button?.remove(); button = null;
      if (typeof unslot === "function") unslot();
      overlay.remove(); restorePosition();
      markupListeners.clear(); surfaceListeners.clear(); refreshListeners.clear(); declared.clear();
      // The layer's stylesheet goes with the last layer on the page.
      try { if (!doc.querySelector?.(".studio-annotations")) doc.querySelector?.("link[data-studio-annotations]")?.remove(); } catch { /* no document */ }
    },
  };
  signal?.addEventListener("abort", () => api.destroy(), { once: true });
  return api;
}
