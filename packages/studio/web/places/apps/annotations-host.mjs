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
//
// Two things the layer can't see for itself, done here through its own hooks:
//   - Another side's marks. The layer reads its board when an app opens (onSurface). While an app is on screen and the page is
//     visible, this module reads that board again every BOARD_POLL_MS and, when it differs from what the page holds, fires the same
//     onSurface event, so the layer reloads it its own way. Never while the person is drawing or editing a mark (see quiet() below).
//   - The app's area changing size (the chat opening beside it): marks tied to an element are re-measured with the layer's refresh()
//     once the stage has stopped resizing for RESIZE_SETTLE_MS.

/** Where the apps runtime serves the SDK's layer (it loads /annotations.css itself, next to it). A variable, so it's a runtime path. */
const LAYER = "/annotations.js";
export const MWORDS = Object.freeze({ markup: "Mark up", markupTitle: "Draw on this app and leave a note" });

/** The SDK's board key: the app's id, or its id, a NUL, then its declared context. NUL can't appear in either, so two never collide. */
export const scopeKey = (/** @type {string | null} */ id, /** @type {string | null} */ context) => (id ? (context ? `${id}\u0000${context}` : id) : null);

/** How often the open app's board is read again, so another side's marks (an agent's, another page's) show while the person watches. */
export const BOARD_POLL_MS = 2000;
/** How long the app's area must stop changing size before marks are re-measured (the chat opening or closing beside it). */
export const RESIZE_SETTLE_MS = 150;

// What each app declared (its context and nested target), with the frame it was declared in. Kept here, outside any one layer: Apps keeps
// a visited app's frame and attaches a new layer each time the app is shown again, and a kept app doesn't load again, so it never declares
// again. Read only for the frame it was declared in: a new frame is a new document that hasn't declared anything yet. Apps drops it with
// the frame (forgetDeclared).
// It's also tied to the document that sent it: a reload keeps the frame element but not its document, and the new document hasn't
// declared anything yet (an app that declares nothing is on its default board).
/** @type {Map<string, { frame: HTMLIFrameElement | null, doc: unknown, context: string | null, target: string | null }>} */ const declared = new Map();
/** The app's frame is gone (Apps dropped it): what it declared goes with it. */
export const forgetDeclared = (/** @type {string} */ id) => { declared.delete(id); };
/** The document a frame holds now, where this page can see it (an app on this Studio's own origin, the only ones heard), else null. */
const docOf = (/** @type {any} */ frame) => { try { return frame?.contentDocument ?? null; } catch { return null; } };
/** What the app's frame declares for its marks now, if it's still that frame and document. */
const heldFor = (/** @type {string | null} */ id, /** @type {any} */ frame) => { const d = id ? declared.get(id) : null; return d && d.frame === frame && d.doc === docOf(frame) ? d : null; };
/**
 * An app's annotation-context or annotation-target message, recorded for it from the document that sent it: whether a layer is up or
 * not, and whether the app is on screen or kept hidden (Apps calls this for every such message from one of its frames). The document is
 * read when the message comes (doc), never later. -> true when what it declares changed.
 * @param {string} id @param {any} frame @param {any} data @param {unknown} [doc]
 */
export function declare(id, frame, data, doc = docOf(frame)) {
  const t = data?.t;
  if (!id || !frame || (t !== "annotation-target" && t !== "annotation-context")) return false;
  const key = t === "annotation-target" ? "target" : "context", raw = t === "annotation-target" ? data.frame : data.id;
  const value = typeof raw === "string" && raw ? raw : null;
  const cur = declared.get(id), d = cur && cur.frame === frame && cur.doc === doc ? cur : { frame, doc, context: null, target: null };
  // The same declaration again is a no-op on purpose (annotation-refresh is the nudge); a change is the same event as a new app.
  if (d === cur && d[key] === value) return false;
  d[key] = value;
  if (d.context || d.target) declared.set(id, d); else declared.delete(id);
  return true;
}

const markId = (/** @type {any} */ r) => (r && typeof r === "object" && typeof r.id === "string" ? r.id : null);
/** JSON with its keys sorted, so two marks with the same fields compare equal whatever order they were written in. */
const canon = (/** @type {any} */ v) => JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));
const copy = (/** @type {unknown[]} */ list) => JSON.parse(JSON.stringify(list));
/** The same marks, in any order: order is the board's to keep, and a reload only for a new order would throw away the person's undo. */
export const sameMarks = (/** @type {unknown[]} */ a, /** @type {unknown[]} */ b) => {
  if (a.length !== b.length) return false;
  const x = a.map(canon).sort(), y = b.map(canon).sort();
  return x.every((v, i) => v === y[i]);
};

/**
 * A page's save, applied to the board as it is now: only what this page changed since it last read the board. A mark the page added or
 * changed (by id) takes its place on the board, or is added at the end; a mark the page held and no longer does is removed; every other
 * mark (an agent's, another page's, one this page never saw) stays as the board has it. Marks with no id are matched by nothing, so the
 * board's are kept and the page's are ignored (the layer gives every mark an id).
 * @param {unknown[]} board the stored board now @param {unknown[]} base what this page last read (or saved) @param {unknown[]} mine its list now
 */
export function mergeBoard(board, base, mine) {
  const byId = (/** @type {unknown[]} */ list) => new Map(list.flatMap((r) => { const k = markId(r); return k === null ? [] : [/** @type {[string, unknown]} */ ([k, r])]; }));
  const before = byId(base), now = byId(mine);
  const changed = new Map([...now].filter(([k, r]) => !before.has(k) || canon(before.get(k)) !== canon(r)));
  const placed = new Set(), out = [];
  for (const r of board) {
    const k = markId(r);
    if (k !== null && before.has(k) && !now.has(k)) continue;
    if (k !== null && changed.has(k)) { if (!placed.has(k)) { out.push(changed.get(k)); placed.add(k); } continue; }
    out.push(r);
  }
  for (const [k, r] of changed) if (!placed.has(k)) out.push(r);
  return out;
}

/**
 * The store the SDK shell injects, on this Studio's /api/annotations (forwarded to the apps runtime). Reads are fresh (never the
 * shared cache: a cached answer would bring back marks someone just removed); a save that isn't confirmed throws, so it never looks
 * like one that worked.
 *
 * The layer saves its whole list, and that list is only what this page has seen: written as it is, it would erase a mark an agent
 * added since. So a save sends what this page last read (base) with its list, and this Studio applies only this page's own changes
 * (mergeBoard) to the board as it is, in the board's own turn, the one every agent write to it takes too (host.mjs pageBoardSave): no
 * write lands between that read and the save. One whose board can't be read is refused, never written blind. The store keeps, per
 * board, what this page holds (the list it last read or saved): the base for the next save, and what the open-board poll compares the
 * stored board with. held(), busy() and read() are this module's; the layer uses load and save.
 * @param {import("../../types").PlaceCtx} ctx @param {AbortSignal} [signal]
 */
export function annotationStore(ctx, signal) {
  /** @type {Map<string, unknown[]>} */ const held = new Map();
  /** @type {Map<string, Promise<void>>} */ const saves = new Map();
  let saving = 0, loading = 0;
  // A board whose latest save failed holds marks only the layer has (drawn while the board couldn't be read): until a save or a load of
  // it works, the poll never reloads over them.
  /** @type {Set<string>} */ const unsaved = new Set();
  // The board the layer's list is now: the one whose load began last and has answered. Until a new board's load answers, the layer still
  // holds the board it came from (the SDK moves its scope before its read replaces its list: app/annotations.js loadSurface), so a save in
  // that moment names the new board but carries the old board's list (KpHtb). Written as it is, it would copy the old board's marks into
  // the new one. So it's never written as it is: only the marks the person drew then (ids the old board's list doesn't have) are kept for
  // the board they were drawn on, pending, and saved there once that board's load answers, in the list the layer then shows. Existing marks
  // never move between boards, and the person never draws again. A poll's reload of the same board leaves it as it is.
  /** @type {string | null} */ let current = null;
  /** @type {Map<string, unknown[]>} */ const pending = new Map();
  /** @type {Map<string, { resolve: () => void, reject: (e: unknown) => void }[]>} */ const waiting = new Map();
  let loads = 0;
  // Saves this page made to a board (each accepted save counts), so a load begun before one knows it answers an older board (KpHtY); and
  // the list of the latest save that failed, the page's own marks the board doesn't have yet.
  /** @type {Map<string, number>} */ const edits = new Map();
  /** @type {Map<string, unknown[]>} */ const mineUnsaved = new Map();
  // The list of the latest save this page began on each board, from the moment it begins: until its answer comes back, held is still the
  // board as last read, so a load answering meanwhile must hand back this list (KpHtY).
  /** @type {Map<string, unknown[]>} */ const latest = new Map();
  /** A list with these marks in it: each replaces the one of its id, or is added at the end. */
  const withMarks = (/** @type {unknown[]} */ list, /** @type {unknown[]} */ marks) => {
    const out = copy(list);
    for (const r of marks) { const k = markId(r), i = out.findIndex((x) => markId(x) === k); if (i >= 0) out[i] = copy([r])[0]; else out.push(copy([r])[0]); }
    return out;
  };
  /** The stored board, or null when it couldn't be read. */
  const read = async (/** @type {string} */ scope, /** @type {AbortSignal} */ sig = signal) => {
    const r = await ctx.api(`/api/annotations?scope=${encodeURIComponent(scope)}`, { fresh: true, ...(sig ? { signal: sig } : {}) });
    return Array.isArray(r?.records) ? /** @type {unknown[]} */ (r.records) : null;
  };
  const store = {
    load: async (/** @type {string} */ scope) => {
      loading++;
      const mine = ++loads;
      const answer = await answerOf(scope, mine);
      // Marks drawn for this board while the layer still held another's: they join what the layer now shows, and are saved to this board.
      return mine === loads && pending.has(scope) ? flush(scope, answer) : answer;
    },
    save: (/** @type {string} */ scope, /** @type {unknown[]} */ records) => {
      if (current === null || scope === current) return post(scope, records);
      // The layer's list is still the board it came from: keep only what the person drew now, for the board it names (see `current`).
      const was = new Set([held.get(current), latest.get(current), mineUnsaved.get(current)].flatMap((l) => (l ?? []).map(markId)).filter((k) => k !== null));
      const drawn = records.filter((r) => { const k = markId(r); return k !== null && !was.has(k); });
      // The layer saves its whole list, so its new marks NOW are what waits: a mark drawn and then undone or deleted is gone (never merged
      // in, or it would come back and be saved). None left: nothing waits, and the saves that were waiting settle.
      if (!drawn.length) {
        pending.delete(scope);
        if (!mineUnsaved.has(scope)) unsaved.delete(scope);
        const w = waiting.get(scope) ?? []; waiting.delete(scope); for (const x of w) x.resolve();
        return Promise.resolve();
      }
      pending.set(scope, copy(drawn));
      unsaved.add(scope);   // truthfully not on its board yet: no poll reloads over it
      return /** @type {Promise<void>} */ (new Promise((resolve, reject) => { const w = waiting.get(scope) ?? []; w.push({ resolve: () => resolve(undefined), reject }); waiting.set(scope, w); }));
    },
    held: (/** @type {string} */ scope) => held.get(scope) ?? null,
    busy: () => saving > 0,
    /** Whether a layer's load is under way (its board isn't held yet because it's still being read, not because the read failed). */
    loading: () => loading > 0,
    /** Whether this board's latest save failed (or marks drawn for it are still waiting for its load), so the layer holds marks the board
     *  doesn't yet. */
    unsaved: (/** @type {string} */ scope) => unsaved.has(scope),
    /** The marks waiting for this board's load (drawn while the layer still held another board). */
    pending: (/** @type {string} */ scope) => copy(pending.get(scope) ?? []),
    read,
  };
  /** The board's marks for the layer when its read answers (KpHtY's rules), and `current` moved to it when it's the newest load. */
  async function answerOf(/** @type {string} */ scope, /** @type {number} */ mine) {
      // A read that failed isn't an empty board: the marks this page last held for it stay shown, and stay its base. Only an answer that
      // says the board is empty is one; a board never read stays without a base.
      const since = edits.get(scope) ?? 0;
      const records = await read(scope).finally(() => { loading--; });
      // The newest load started is the one the layer's list becomes (an older one answering late doesn't move it back).
      if (mine === loads) current = scope;
      // What the page holds that this read can't know: the list of a save that failed (only the page has it), else the last one it saved.
      const newer = () => copy((unsaved.has(scope) ? mineUnsaved.get(scope) : null) ?? latest.get(scope) ?? held.get(scope) ?? []);
      if (!records) return unsaved.has(scope) ? newer() : copy(held.get(scope) ?? []);
      // A save was made since this read began: the board as read is still the base, but the page's newer list stands, and so does its
      // unsaved state (KpHtY: returning the older board made the layer drop a mark whose save had just failed).
      if ((edits.get(scope) ?? 0) !== since) {
        if (unsaved.has(scope)) { held.set(scope, copy(records)); return newer(); }
        return newer();
      }
      unsaved.delete(scope); mineUnsaved.delete(scope); latest.delete(scope);
      held.set(scope, copy(records));
      return records;
  }
  /**
   * The board's pending marks join the layer's list for it and are saved to it now, in the board's own turn. Sent even when its read
   * failed: the base is then what this page held for it (none, for a board never read), so the host's merge only adds these marks and
   * removes nothing. A save that fails leaves them the board's unsaved list, still shown. The waiting saves settle with this one.
   */
  function flush(/** @type {string} */ scope, /** @type {unknown[]} */ answer) {
    const list = withMarks(answer, pending.get(scope) ?? []); pending.delete(scope);
    const w = waiting.get(scope) ?? []; waiting.delete(scope);
    unsaved.add(scope);
    const run = post(scope, list);
    run.then(() => { for (const x of w) x.resolve(); }, (e) => { for (const x of w) x.reject(e); });
    return list;
  }
  // One board's saves go one after another, so each carries the baseline the save before it left: two at once from the same base would
  // bring back a mark the second removed after the first added it.
  function post(/** @type {string} */ scope, /** @type {unknown[]} */ records) {
      edits.set(scope, (edits.get(scope) ?? 0) + 1); latest.set(scope, copy(records));
      saving++;
      const run = (saves.get(scope) ?? Promise.resolve()).then(async () => {
        const r = await ctx.api("/api/annotations", { method: "POST", body: { scope, base: held.get(scope) ?? [], records } });
        if (r?.ok !== true) { unsaved.add(scope); mineUnsaved.set(scope, copy(records)); throw new Error(r?.why || r?.error || "annotations save failed"); }
        held.set(scope, copy(records)); unsaved.delete(scope); mineUnsaved.delete(scope);
      }).finally(() => { saving--; });
      const tail = run.catch(() => {}); saves.set(scope, tail); void tail.then(() => { if (saves.get(scope) === tail) saves.delete(scope); });
      return run;
  }
  return store;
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
  let markupOn = false, shown = activeId(), shownFrame = shown ? frameOf(shown) : null, /** @type {any} */ layer = null, button = null, gone = false;
  // The shell's drawer: the chat beside the app. Its keys are its own while marking (see stirKey and escapeForLayer).
  const inDrawer = (/** @type {any} */ t) => !!t?.closest?.("#viewer");
  // The page's own timers (a window's, so a test page can bring its own clock).
  const timers = win && typeof win.setTimeout === "function" ? win : globalThis;
  const later = (/** @type {() => void} */ fn, /** @type {number} */ ms) => timers.setTimeout(fn, ms);
  const cancel = (/** @type {any} */ t) => { if (t != null) timers.clearTimeout(t); };
  const said = (/** @type {string | null} */ id) => heldFor(id, id ? frameOf(id) : null);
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

  // Is the person drawing or editing a mark? The layer doesn't expose its draft or drag, so this reads the overlay the layer draws in:
  //   - a pointer pressed on the overlay and not yet released (drawing a shape, or dragging a mark): pointerdown on the overlay sets it,
  //     pointerup or pointercancel anywhere on the page clears it;
  //   - a press, a release, a key or typed input on the overlay, or a key on the page while markup is on (the layer's shortcuts: delete,
  //     undo, a tool), since the last poll: a reload waits a whole poll after the person last touched a mark, so it never lands between a
  //     release and the save that follows it. Not a key typed in the chat beside the app or in a text field outside the overlay (the
  //     sidebar's search): that's the person writing, not marking, and it mustn't hold back an agent's marks;
  //   - the keyboard focus in a text field inside the overlay (the note being typed);
  //   - a save of this page's still on its way.
  let pressed = false, stirred = false;
  const press = () => { pressed = true; stirred = true; };
  const release = () => { if (pressed) { pressed = false; stirred = true; } };
  const stir = () => { stirred = true; };
  const writing = (/** @type {any} */ t) => !!t && !overlay.contains?.(t) && (inDrawer(t) || t.isContentEditable === true || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName ?? ""));
  const stirKey = (/** @type {KeyboardEvent} */ e) => { if (markupOn && !writing(e?.target)) stirred = true; };
  const typing = () => {
    const el = /** @type {any} */ (doc?.activeElement);
    if (!el || !overlay.contains?.(el)) return false;
    return el.isContentEditable === true || el.tagName === "INPUT" || el.tagName === "TEXTAREA";
  };
  const quiet = () => !pressed && !stirred && !typing() && !store?.busy();
  overlay.addEventListener?.("pointerdown", press, true);
  overlay.addEventListener?.("keydown", stir, true);
  overlay.addEventListener?.("input", stir, true);
  win?.addEventListener?.("pointerup", release, true);
  win?.addEventListener?.("pointercancel", release, true);
  win?.addEventListener?.("keydown", stirKey, true);

  // The open app's board, read again while it's on screen. One read at a time, one timer at a time; it runs only with a store (a
  // runtime that persists marks), an app shown and the page visible, and stops when the page hides, the app changes or this goes.
  let pollTimer = /** @type {any} */ (null), pollGen = 0, /** @type {AbortController | null} */ pollRead = null;
  const visible = () => doc?.visibilityState !== "hidden";
  const stopPoll = () => { pollGen++; cancel(pollTimer); pollTimer = null; pollRead?.abort(); pollRead = null; };
  const schedulePoll = () => {
    cancel(pollTimer); pollTimer = null;
    if (gone || !store || !activeId() || !visible()) return;
    const gen = pollGen;
    pollTimer = later(() => { pollTimer = null; if (gen === pollGen) void pollOnce(gen); }, BOARD_POLL_MS);
  };
  const startPoll = () => { stopPoll(); schedulePoll(); };
  const pollOnce = async (/** @type {number} */ gen) => {
    const id = activeId(), scope = shell.scope();
    if (gone || !store || !id || !scope || !visible()) return;
    // Busy: no read this time; the next poll looks again.
    if (!quiet()) { stirred = false; return schedulePoll(); }
    // A new document that loaded while the person was busy: the layer reads its board now (that is its reload).
    if (loadedWhileBusy) { loadedWhileBusy = false; reloadFor(id); return schedulePoll(); }
    const ac = new AbortController(); pollRead = ac;
    /** @type {unknown[] | null} */ let board = null;
    try { board = await store.read(scope, ac.signal); } catch { board = null; }
    if (pollRead === ac) pollRead = null;
    if (gen !== pollGen || gone) return;
    const mine = store.held(scope);
    // Reload only the board read for the app still shown, and only if the person is still not drawing (the read took a moment): when it
    // differs from what the page holds, or when the page holds nothing for it because its load's read failed (never while that load is
    // still under way), so a board whose first read failed shows once a read works; never while a save the person made since has failed,
    // so a mark drawn during the same outage isn't replaced before it's saved.
    const differs = mine ? !sameMarks(board ?? [], mine) : !store.loading();
    if (board && differs && !store.unsaved(scope) && activeId() === id && shell.scope() === scope && quiet()) each(surfaceListeners, id);
    // The app itself may have moved what a mark is anchored to (an agent's drive op redraws it), with nothing for the layer to notice: each
    // quiet read also re-measures, so a mark follows its element within a poll, in any app.
    else if (activeId() === id && quiet()) each(refreshListeners);
    schedulePoll();
  };
  const onVisibility = () => { if (visible()) startPoll(); else stopPoll(); };
  doc?.addEventListener?.("visibilitychange", onVisibility);
  // While marking, Esc on the page is the layer's (it puts the drawing tool down): marked handled before the shell's own Esc listener sees
  // it, so it doesn't also close the conversation beside the app. The layer still gets it: this neither stops nor swallows the key. An Esc
  // inside the drawer is the drawer's and its composer's, as when not marking.
  const escapeForLayer = (/** @type {KeyboardEvent} */ e) => { if (markupOn && e.key === "Escape" && !inDrawer(e.target)) e.preventDefault(); };
  win?.addEventListener?.("keydown", escapeForLayer, true);

  // The app's area resized (the chat opened or closed beside it, the window changed): re-measure once it has settled.
  let settleTimer = /** @type {any} */ (null), /** @type {ResizeObserver | null} */ resized = null;
  const RO = /** @type {any} */ (win)?.ResizeObserver ?? globalThis.ResizeObserver;
  if (typeof RO === "function") {
    try {
      resized = new RO(() => {
        cancel(settleTimer);
        settleTimer = later(() => { settleTimer = null; if (!gone) { try { layer?.refresh?.(); } catch (err) { console.error(err); } } }, RESIZE_SETTLE_MS);
      });
      resized?.observe(stage);
    } catch { resized = null; }
  }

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

  // The app on screen loading a new document in its frame (a link inside it, a reload) is the same event as a new app for the layer: the
  // old document's declaration no longer applies (heldFor), so the board is the new document's (its default until it declares again).
  // Never while the person is drawing or editing (an app's own timer or live reload): then it's told at the poll's next quiet moment.
  // A board whose last save failed isn't read over (as the poll keeps it): its marks are only re-measured. A new document that declares
  // another context has another scope, whose board loads as usual.
  let watched = /** @type {any} */ (null), loadedWhileBusy = false;
  const reloadFor = (/** @type {string} */ id) => { if (store?.unsaved(shell.scope())) each(refreshListeners); else each(surfaceListeners, id); };
  const onFrameLoad = () => {
    if (gone || !shown || watched !== shownFrame) return;
    if (!quiet()) { loadedWhileBusy = true; return; }
    reloadFor(shown);
  };
  const watch = (/** @type {any} */ frame) => {
    if (watched === frame) return;
    watched?.removeEventListener?.("load", onFrameLoad); watched = frame ?? null; watched?.addEventListener?.("load", onFrameLoad);
  };
  watch(shownFrame);

  const api = {
    /** The app shown now changed (or the same app has a new frame): markup goes off for the one left, and the board is the next app's. */
    setActive(/** @type {string | null} */ id) {
      if (gone) return;
      const frame = id ? frameOf(id) : null;
      if (id === shown && frame === shownFrame) return;
      // Markup belongs to the app being marked; it doesn't follow the person into the next one.
      if (markupOn) setMarkup(false, shown);
      shown = id; shownFrame = frame; watch(frame); loadedWhileBusy = false;
      each(surfaceListeners, id);
      // The poll follows the app on screen: the one left stops, the next one (if any) starts.
      startPoll();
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
      const before = shell.scope();
      if (declare(id, frame, data)) {
        // Another board (a new context): the same event as a new app. The same board (a new target only): the guarded reload a new
        // document gets (KpHtl): it waits for a quiet poll while the person draws, and over a board whose save failed it only re-measures.
        if (shell.scope() !== before) each(surfaceListeners, id);
        else if (!quiet()) loadedWhileBusy = true;
        else reloadFor(id);
      }
      return true;
    },
    destroy() {
      if (gone) return;
      if (markupOn) tell(activeId(), { t: "markup", on: false });
      gone = true;
      stopPoll(); cancel(settleTimer); settleTimer = null;
      try { resized?.disconnect(); } catch { /* already gone */ }
      doc?.removeEventListener?.("visibilitychange", onVisibility);
      win?.removeEventListener?.("keydown", escapeForLayer, true);
      overlay.removeEventListener?.("pointerdown", press, true);
      overlay.removeEventListener?.("keydown", stir, true);
      overlay.removeEventListener?.("input", stir, true);
      win?.removeEventListener?.("pointerup", release, true);
      win?.removeEventListener?.("pointercancel", release, true);
      win?.removeEventListener?.("keydown", stirKey, true);
      try { layer?.detach?.(); } catch (err) { console.error(err); }
      if (win && /** @type {any} */ (win).studioAnnotations === layer) delete /** @type {any} */ (win).studioAnnotations;
      button?.remove(); button = null;
      if (typeof unslot === "function") unslot();
      overlay.remove(); restorePosition();
      // What the app declared stays: its frame may be kept for the next layer (forgetDeclared lets it go with the frame).
      markupListeners.clear(); surfaceListeners.clear(); refreshListeners.clear(); watch(null);
      // The layer's stylesheet goes with the last layer on the page.
      try { if (!doc.querySelector?.(".studio-annotations")) doc.querySelector?.("link[data-studio-annotations]")?.remove(); } catch { /* no document */ }
    },
  };
  signal?.addEventListener("abort", () => api.destroy(), { once: true });
  startPoll();
  return api;
}
