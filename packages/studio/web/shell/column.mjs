// @ts-check
// The sidebar column at wide widths: the person's own collapse choice (S.col: «, », ⌘B, or a click on the open place again) and a route's
// own "no sidebar" (S.sideless: a place calls ctx.sideless(true), e.g. Home while the Press is empty, after its read). The column is hidden
// when either says so, but only the person's choice is ever flipped by a toggle, and a route without a sidebar takes no toggle at all, so
// that choice is intact on the next route that has one. Phones (narrow) keep their own rail; this is never asked there.

/** The shell's parts it shows or hides: the kit shell, the main area (its colpad keeps » clear of the page) and the » button.
 *  @typedef {{ sh: { toggleAttribute(name: string, force?: boolean): boolean } | null, main: { classList: { toggle(c: string, force?: boolean): boolean } } | null,
 *    open: { hidden: boolean } | null }} ColumnParts */

/** @param {{ col: boolean, sideless: boolean }} S the shell's state @param {() => ColumnParts} parts */
export function column(S, parts) {
  const apply = () => {
    const { sh, main, open } = parts();
    sh?.toggleAttribute("sidebar-collapsed", S.col || S.sideless);   // the kit hides .ors-side on it (wide widths only)
    main?.classList.toggle("colpad", S.col && !S.sideless);
    if (open) open.hidden = !S.col || S.sideless;                     // nothing to show back while the route has no sidebar
  };
  return {
    apply,
    /** A render: a new route has a sidebar until it says otherwise; a soft redraw of the same route (a background refresh) keeps what it
     *  said, so its column doesn't flash back before its read says it again. -> this render's ctx.sideless, which a render that has ended
     *  can't call. @param {AbortSignal} signal the render's @param {{ keep?: boolean }} [o] keep: the same route, redrawn */
    route(signal, { keep = false } = {}) {
      if (!keep) S.sideless = false;
      return (/** @type {boolean} */ on) => { if (signal.aborted) return; S.sideless = !!on; apply(); };
    },
    /** The person's toggle (« » ⌘B): flips their choice, unless this route has no sidebar. -> whether it flipped. */
    toggle() {
      if (S.sideless) return false;
      S.col = !S.col; apply(); return true;
    },
  };
}
