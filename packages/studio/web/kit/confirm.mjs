// OpenRig UI kit: confirmations. Keyboard focus for a question asked in place (.or-notice.confirm):
//
//   <button data-act="signout">Sign out</button>
//   <div class="or-notice confirm" role="alertdialog"><p>Sign out of Claude?</p><div class="or-actions">
//     <button class="or-btn danger">Sign out</button> <button class="or-btn" data-keep>Cancel</button></div></div>
//
// installConfirm(root, "[data-keep]"): a confirmation drawn under root takes its name from its question (its first p or b, unless it has a
// name), and focus goes to its safe button, the one `keep` selects. Esc presses that button. When the confirmation closes, focus goes back
// to the button that opened it, or to that button drawn again. A redraw moves nothing while focus has a place. It watches the DOM, so any
// way of drawing works. Dependency-free; without a MutationObserver (on a server) it does nothing.

const ASK = '.or-notice.confirm[role="alertdialog"]';
const sameData = (a, b) => JSON.stringify({ ...a.dataset }) === JSON.stringify({ ...b.dataset });
let ids = 0;

/**
 * Wire every confirmation drawn under root. Returns a function that unwires it.
 * @param {HTMLElement} root
 * @param {string} keep the safe button's selector, inside a confirmation
 */
export function installConfirm(root, keep) {
  if (typeof MutationObserver !== "function") return () => {};
  const doc = root.ownerDocument, open = new Map();   // each open confirmation, with the press that opened it
  let pressed = null, back = null;
  // An element's ancestors up to root: the opener's own place, for when a draw replaces the opener.
  const around = (el) => { const out = []; for (let n = el.parentElement; n && root.contains(n); n = n.parentElement) out.push(n); return out; };
  // Focus is on nothing: a removed or disabled button leaves it on the page, or on what holds root (a shell with focus in its shadow does have a place).
  const lost = () => { const at = doc.activeElement; return !at || at.disabled || (at.contains(root) && !at.shadowRoot?.activeElement); };
  const giveBack = () => {
    if (!lost()) { back = null; return; }
    for (const up of back.within) {
      if (!up.isConnected) continue;
      const all = [...up.querySelectorAll("button")], was = back.button;
      const to = all.find((b) => b === was) ?? (was && all.find((b) => sameData(b, was))) ?? all.find((b) => !b.disabled);
      if (!to) continue;
      if (!to.disabled) { back = null; to.focus({ preventScroll: true }); }   // disabled while its request runs: it takes focus once it's ready
      return;
    }
  };
  const sync = () => {
    const now = new Set(root.querySelectorAll(ASK));
    for (const [ask, press] of open) if (!now.has(ask)) { open.delete(ask); back = press; }
    for (const ask of now) {
      const stay = ask.querySelector(keep);
      if (!open.has(ask)) {
        open.set(ask, pressed ?? { button: null, within: around(ask) });
        const question = ask.querySelector("p, b");
        if (question && !ask.hasAttribute("aria-label") && !ask.hasAttribute("aria-labelledby")) { question.id ||= `or-confirm-${++ids}`; ask.setAttribute("aria-labelledby", question.id); }
        stay?.focus();
      } else if (pressed?.ask === ask && lost() && !stay?.disabled) stay?.focus();   // its own press was refused, or asked something more
    }
    if (back) giveBack();
  };
  const onClick = (e) => { const button = e.target.closest?.("button"); back = null; pressed = button && { button, ask: button.closest(ASK), within: around(button) }; };
  const onKey = (e) => {
    const stay = e.key === "Escape" && !e.defaultPrevented ? e.target.closest?.(ASK)?.querySelector(keep) : null;
    if (stay && !stay.disabled) { e.preventDefault(); stay.click(); }   // a drawer around it keeps open
  };
  const seen = new MutationObserver(sync);
  seen.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["disabled"] });
  root.addEventListener("click", onClick, true);
  root.addEventListener("keydown", onKey);
  return () => { seen.disconnect(); root.removeEventListener("click", onClick, true); root.removeEventListener("keydown", onKey); };
}
