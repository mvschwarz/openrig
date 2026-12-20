// OpenRig UI kit: the button feel's behaviour (its look is in components.css: .or-btn, aria-busy, .bf-stack, .or-sr, .or-progress).
// No dependencies; written for any browser.
// - installButtonFeel(window): native form posts and button-styled links (.or-btn or .btn, or any link with data-working). On a submit no
//   page handler took, the submitter shows its data-working words (or keeps its label) with the spinner, keeps its width, and the top bar
//   starts; a second submit of that form is ignored. The submitter is never disabled: a disabled submitter drops its name and value from
//   the form data. Coming back through the back/forward cache puts everything back. Buttons that call fetch themselves set aria-busy and
//   their words on their own.
// - BUTTON_FEEL_SCRIPT / BUTTON_FEEL_SCRIPT_TAG: the same function as a classic script, for pages answered as plain HTML.
/** Installs the working state and the top bar for native form posts and button-styled links, once per window; returns its parts (tests
 *  use them). Self-contained, written for any browser: BUTTON_FEEL_SCRIPT is this function's own text. */
export function installButtonFeel(win) {
  if (win.__orButtonFeel) return win.__orButtonFeel;
  // GUARD_MS: a press that never navigates (Esc or Stop on a slow submit) releases its guard after this, so the page is
  // never stuck until a reload. Long enough that a slow hand-off to another site isn't sent twice by an impatient second press.
  var GUARD_MS = 10000;
  var doc = win.document, busy = [], sent = [], bar = null, pressed = null, since = 0, sr = null, resetTimer = null;
  function markBusy(el) {
    if (!el || el.getAttribute("aria-busy") === "true") return false;
    var words = el.getAttribute("data-working"), kids = [];
    el.__orWas = { width: el.style.width, minWidth: el.style.minWidth, overflow: el.style.overflow, whiteSpace: el.style.whiteSpace, textOverflow: el.style.textOverflow, kids: null };
    // Freeze both bounds: min-width alone still grows when the spinner appears.
    if (el.offsetWidth) { el.style.width = el.style.minWidth = el.offsetWidth + "px"; }
    el.style.overflow = "hidden"; el.style.whiteSpace = "nowrap"; el.style.textOverflow = "ellipsis";
    // An input's value is what it submits, so only a button or a link changes its words. The label's own nodes are kept, not copied,
    // so a page that drew them (React) still owns them when they come back.
    var ownWorkingLayout = el.querySelector && el.querySelector(".bf-stack");
    if (el.tagName !== "INPUT" && !ownWorkingLayout) {
      for (var i = 0; i < el.childNodes.length; i++) kids.push(el.childNodes[i]);
      el.__orWas.kids = kids;
      var label = doc.createElement("span");
      label.className = "or-busy-label";
      if (words) label.textContent = words;
      else kids.forEach(function (kid) { label.appendChild(kid); });
      el.textContent = "";
      el.appendChild(label);
    }
    el.setAttribute("aria-busy", "true");
    busy.push(el);
    since = Date.now();
    if (resetTimer !== null) win.clearTimeout(resetTimer);
    resetTimer = win.setTimeout(reset, GUARD_MS);
    // The working words for screen readers too: a polite status outside the button.
    if (words && doc.body) {
      if (!sr) { sr = doc.createElement("div"); sr.className = "or-sr"; sr.setAttribute("role", "status"); sr.setAttribute("aria-live", "polite"); }
      if (!sr.parentNode) doc.body.appendChild(sr);
      sr.textContent = words;
    }
    return true;
  }
  function showBar() {
    if (!doc.body) return;
    if (!bar) { bar = doc.createElement("div"); bar.className = "or-progress"; bar.setAttribute("aria-hidden", "true"); }
    if (!bar.parentNode) doc.body.appendChild(bar);
  }
  function reset() {
    if (resetTimer !== null) win.clearTimeout(resetTimer);
    resetTimer = null;
    busy.splice(0).forEach(function (el) {
      var was = el.__orWas || {};
      if (was.kids) { el.textContent = ""; was.kids.forEach(function (k) { el.appendChild(k); }); }
      el.style.width = was.width || ""; el.style.minWidth = was.minWidth || "";
      el.style.overflow = was.overflow || ""; el.style.whiteSpace = was.whiteSpace || ""; el.style.textOverflow = was.textOverflow || "";
      el.removeAttribute("aria-busy");
      el.__orWas = null;
    });
    sent.splice(0).forEach(function (f) { f.__orSent = false; });
    if (bar && bar.parentNode) bar.parentNode.removeChild(bar);
    if (sr) sr.textContent = "";
    since = 0;
  }
  // A guard older than GUARD_MS is released (everything put back) before this press is judged.
  function stale() { if (since && Date.now() - since > GUARD_MS) { reset(); return true; } return false; }
  // A plain click on this link loads another page in this tab (not a new tab, a download, mail, or a jump within this page).
  function navigates(a, here) {
    var target = a.getAttribute("target"), href = a.getAttribute("href"), to, from;
    if ((target && target !== "_self") || a.hasAttribute("download") || href === null) return false;
    try { to = new URL(href, here); from = new URL(here); } catch (x) { return false; }
    if (to.protocol !== "http:" && to.protocol !== "https:") return false;
    return !(to.hash && to.href.split("#")[0] === from.href.split("#")[0]);
  }
  function onSubmit(e) {
    var form = e.target;
    if (!form || form.tagName !== "FORM") return;
    if (form.__orSent && !stale()) { e.preventDefault(); return; }
    if (e.defaultPrevented) return;
    var by = e.submitter || (pressed && pressed.form === form ? pressed : null);
    var target = (by && by.getAttribute("formtarget")) || form.getAttribute("target");
    var method = ((by && by.getAttribute("formmethod")) || form.getAttribute("method") || "").toLowerCase();
    if ((target && target !== "_self") || method === "dialog") return;
    form.__orSent = true;
    sent.push(form);
    markBusy(by || form.querySelector("button:not([type=button]):not([type=reset]), input[type=submit]"));
    showBar();
  }
  function onClick(e) {
    var t = e.target, a;
    if (t && !t.closest) t = t.parentNode;
    if (!t || !t.closest) return;
    pressed = t.closest("button, input[type=submit]");
    a = t.closest("a");
    if (!a || !(a.hasAttribute("data-working") || (a.classList && (a.classList.contains("or-btn") || a.classList.contains("btn"))))) return;
    if (a.getAttribute("aria-busy") === "true" && !stale()) { e.preventDefault(); return; }
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (!navigates(a, win.location.href)) return;
    markBusy(a);
    showBar();
  }
  win.addEventListener("submit", onSubmit);
  win.addEventListener("click", onClick);
  win.addEventListener("pagehide", function () { if (resetTimer !== null) win.clearTimeout(resetTimer); resetTimer = null; });
  win.addEventListener("pageshow", function (e) { if (e.persisted) reset(); });
  win.__orButtonFeel = { markBusy: markBusy, showBar: showBar, reset: reset, stale: stale, navigates: navigates, onSubmit: onSubmit, onClick: onClick, GUARD_MS: GUARD_MS };
  return win.__orButtonFeel;
}
// The same behaviour for pages answered as plain HTML (no app bundle). The function's text holds no "</", so it can sit in a script tag.
export const BUTTON_FEEL_SCRIPT = `(${installButtonFeel.toString()})(window);`;
// The closing tag is written <\/script> so this file can itself sit inside a script element (the reference page inlines it).
export const BUTTON_FEEL_SCRIPT_TAG = `<script>${BUTTON_FEEL_SCRIPT}<\/script>`;
