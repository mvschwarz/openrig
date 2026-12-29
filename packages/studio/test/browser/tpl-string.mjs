// The ONE template-to-string helper for the Node tests. The places draw with lit-html, which needs a DOM; the suite runs on bare
// node with no dependencies on purpose. So the Node tests read a template as the HTML a browser would hold after lit-html drew it, and keep
// checking words and markup as text. The real drawing, in place, is checked in a browser by the test/browser/*.html harnesses.
//
// The rules follow lit-html and the browser's own serialization:
//   - a child value is text: it escapes & < > (a quote in text stays a quote, as the DOM gives it back);
//   - an attribute value escapes & " < >;
//   - null, undefined, nothing and "" draw nothing; an array or any iterable draws each item; a nested template draws in place;
//   - trusted() (unsafeHTML) is drawn as given; repeat() draws each row; live() draws its value;
//   - `name=${v}` is quoted, as a browser serializes it; `name=${nothing}` or `name="${nothing}"` leaves the attribute out;
//   - `?name=${v}` is a boolean attribute; `@event=${fn}` and `.prop=${v}` aren't in the markup, except `.textContent=${v}`, which is the
//     element's text (as the browser serializes it).
import { nothing, repeat, trusted, live } from "../../web/shell/tpl.mjs";

const ENT = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
const text = (v) => String(v).replace(/[&<>]/g, (c) => ENT[c]);
const attr = (v) => String(v ?? "").replace(/[&<>"]/g, (c) => ENT[c]);
const DIRECTIVE = { trusted: trusted("")._$litDirective$, repeat: repeat([], (x) => x, () => "")._$litDirective$, live: live("")._$litDirective$ };

// Where each binding sits in its template: in text, in a comment, in a tag (an unquoted attribute value follows) or in a quoted value.
function places(strings) {
  let state = "text"; const out = [];
  for (let i = 0; i < strings.length - 1; i++) {
    const s = strings[i];
    for (let j = 0; j < s.length; j++) {
      const c = s[j];
      if (state === "text") { if (s.startsWith("<!--", j)) { state = "comment"; j += 3; } else if (c === "<" && /[A-Za-z]/.test(s[j + 1] ?? "")) state = "tag"; }
      else if (state === "comment") { if (s.startsWith("-->", j)) { state = "text"; j += 2; } }
      else if (state === "tag") { if (c === ">") state = "text"; else if (c === '"') state = "dq"; else if (c === "'") state = "sq"; }
      else if ((state === "dq" && c === '"') || (state === "sq" && c === "'")) state = "tag";
    }
    out.push(state);
  }
  return out;
}

/** A template, or any value a template can hold, as the HTML a browser would hold. */
export function toHtml(v) {
  if (v === null || v === undefined || v === nothing || v === "") return "";
  if (typeof v !== "object") return text(v);
  if (v._$litType$) return template(v);
  const d = v._$litDirective$;
  if (d === DIRECTIVE.trusted) return v.values[0] === nothing || v.values[0] == null ? "" : String(v.values[0]);
  if (d === DIRECTIVE.repeat) { const [items, a, b] = v.values, row = b === undefined ? a : b; return [...items].map((x, i) => toHtml(row(x, i))).join(""); }
  if (d === DIRECTIVE.live) return toHtml(v.values[0]);
  if (d) throw new Error(`toHtml: a directive this helper doesn't know (${d.name ?? "unnamed"})`);
  if (typeof v[Symbol.iterator] === "function") return [...v].map(toHtml).join("");
  // A DOM node (Work's trust slot, filled by its own read) is inserted as it is: its HTML when it has any, else nothing yet.
  if (typeof v.nodeType === "number" || "parentNode" in v) return typeof v.outerHTML === "string" ? v.outerHTML : "";
  throw new Error(`toHtml: a value lit-html wouldn't draw as text: ${Object.keys(v).join(", ")}`);
}

function template(t) {
  const { strings, values } = t, where = places(strings);
  let out = strings[0], content = null;
  for (let i = 0; i < values.length; i++) {
    const x = values[i]; let next = strings[i + 1];
    if (where[i] === "text") out += toHtml(x);
    else if (where[i] === "comment") { /* a binding in a comment draws nothing */ }
    else if (where[i] === "dq" || where[i] === "sq") {
      const q = where[i] === "dq" ? '"' : "'", whole = new RegExp(`\\s[^\\s"'>=/]+=${q}$`).exec(out);
      if (x === nothing && whole && next.startsWith(q)) { out = out.slice(0, whole.index); next = next.slice(1); }   // the attribute is left out
      else out += x === nothing ? "" : attr(x);
    } else {
      const m = /\s([?@.]?)([^\s"'>=/]+)=$/.exec(out); if (!m) throw new Error(`toHtml: a binding where lit-html can't put one: …${out.slice(-40)}`);
      out = out.slice(0, m.index);
      if (m[1] === "?") { if (x && x !== nothing) out += ` ${m[2]}=""`; }
      else if (m[1] === "" && x !== nothing) out += ` ${m[2]}="${attr(x)}"`;
      // .textContent is the element's text, as a browser would serialize it (the page writes it by hand, so lit keeps no part inside).
      else if (m[1] === "." && m[2] === "textContent" && x !== nothing && x != null) content = text(x);
    }
    if (content !== null && where[i + 1] !== "dq" && where[i + 1] !== "sq") {
      const gt = next.indexOf(">");
      if (gt >= 0) { next = next.slice(0, gt + 1) + content + next.slice(gt + 1); content = null; }
    }
    out += next;
  }
  return out;
}

/** A plain object made into a container a place's main() / sidebar() can draw into: it keeps, as `innerHTML`, the HTML lit-html would
 *  draw (through lit-html's own render() hook: a container already carrying a part, `_$litPart$`, is handed each value to draw). */
export function fakeEl(el = {}) {
  if (!("innerHTML" in el)) el.innerHTML = "";
  el.ownerDocument = { createElement: () => ({ style: {}, parentNode: null, _$litPart$: { _$AI: (v) => { el.innerHTML = toHtml(v); } } }) };
  el.replaceChildren = (root) => { if (root) root.parentNode = el; el.innerHTML = ""; };
  el.addEventListener ??= () => {};
  return el;
}
