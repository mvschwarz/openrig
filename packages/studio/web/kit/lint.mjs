// The kit's one lint for the products that use it (kit 1.7.0): type and colour come from the kit's
// tokens, so a product's own code holds no px font sizes and no hex colours. It lands with a per-product BASELINE that may only go down:
// today's counts are written once, a change that adds one fails, and a change that removes some lowers the baseline (--update), so each
// page rebuilt on the kit takes the count toward zero without the lint blocking work that's already there.
//
//   node <kit>/lint.mjs --root <dir> [--skip a,b] [--baseline <file>] [--update] [--list]
//
// --root: the product's source folder. --skip: path prefixes under it to leave out (the product's pinned kit copies, vendored code). The
// baseline file is { "fontPx": n, "hex": n }. --update writes the current counts, but only when they're not higher. --list prints each hit.
// Legitimate exceptions (a terminal palette, a brand logo's colours) are kept in the count; the baseline carries them.
import fs from "node:fs";
import path from "node:path";

const EXT = /\.(css|mjs|js|jsx|tsx|ts|html)$/;
// A px font size: font-size: 13px, fontSize: 13 / "13px" in a style object, or the size inside a font shorthand (font: 500 13px/20px …).
const FONT_PX = [/font-size\s*:\s*\d+(?:\.\d+)?px/g, /fontSize\s*:\s*["']?\d+(?:\.\d+)?(?:px)?["']?/g, /\bfont\s*:\s*[^;"'`}]*?\b\d+(?:\.\d+)?px/g];
// A hex colour in a value position (after ':', whitespace, '(' or ','), so an anchor like href="#add" isn't one.
const HEX = /(?<=[:\s(,])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\b/g;

/** Every file under root (minus skipped prefixes) the lint reads. */
export function sources(root, skip = []) {
  const out = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name), rel = path.relative(root, full).split(path.sep).join("/");
      if (e.name === "node_modules" || e.name.startsWith(".") || skip.some((s) => rel === s || rel.startsWith(`${s.replace(/\/$/, "")}/`))) continue;
      if (e.isDirectory()) walk(full); else if (EXT.test(e.name)) out.push({ rel, text: fs.readFileSync(full, "utf8") });
    }
  };
  walk(root);
  return out;
}

// Comments, blanked with their line breaks kept so line numbers hold (1.7.1): a comment's "#158" is an issue number, not a colour, and a
// size a comment mentions isn't one the page uses. A block comment starts at a line's start, after whitespace or after "{" (JSX's {/* */}),
// so a glob such as "lib/**/x" in a string isn't one; a line comment starts the same way, so "https://" isn't one.
export function uncomment(text) {
  const blank = (m) => m.replace(/[^\n]/g, " ");
  return text.replace(/(^|[\s{])\/\*[\s\S]*?\*\//g, (m, pre) => pre + blank(m.slice(pre.length)))
    .replace(/<!--[\s\S]*?-->/g, blank)
    .replace(/(^|\s)\/\/[^\n]*/gm, (m, pre) => pre + blank(m.slice(pre.length)));
}

/** The hits in some sources, comments left out: { fontPx: [{ file, line, text }], hex: [...] }. */
export function lint(files) {
  const hits = { fontPx: [], hex: [] };
  for (const { rel, text } of files) {
    const lines = uncomment(text).split("\n");
    lines.forEach((l, i) => {
      for (const re of FONT_PX) for (const m of l.matchAll(re)) hits.fontPx.push({ file: rel, line: i + 1, text: m[0] });
      for (const m of l.matchAll(HEX)) hits.hex.push({ file: rel, line: i + 1, text: m[0] });
    });
  }
  return hits;
}

/** Counts against a baseline: { ok, counts, baseline, over: [...keys], under: [...keys] }. */
export function check(hits, baseline) {
  const counts = { fontPx: hits.fontPx.length, hex: hits.hex.length };
  const over = Object.keys(counts).filter((k) => counts[k] > (baseline?.[k] ?? 0));
  const under = Object.keys(counts).filter((k) => counts[k] < (baseline?.[k] ?? 0));
  return { ok: over.length === 0, counts, baseline, over, under };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2), arg = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
  const root = path.resolve(arg("--root") ?? "."), skip = (arg("--skip") ?? "").split(",").filter(Boolean), file = arg("--baseline");
  const hits = lint(sources(root, skip));
  const baseline = file && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
  const r = check(hits, baseline);
  if (args.includes("--list")) for (const k of ["fontPx", "hex"]) for (const h of hits[k]) console.log(`${k} ${h.file}:${h.line} ${h.text}`);
  console.log(`kit lint: ${r.counts.fontPx} px font sizes, ${r.counts.hex} hex colours${baseline ? ` (baseline ${baseline.fontPx} / ${baseline.hex})` : ""}`);
  if (args.includes("--update") && file) {
    if (baseline && !r.ok) { console.error(`refused: ${r.over.join(", ")} went UP; the baseline only goes down`); process.exit(1); }
    fs.writeFileSync(file, `${JSON.stringify(r.counts, null, 2)}\n`); console.log(`kit lint: baseline written (${file})`);
  } else if (!r.ok) { console.error(`kit lint: ${r.over.join(", ")} went up past the baseline; use the kit's tokens (--list shows each hit)`); process.exit(1); }
  else if (r.under.length) console.log(`kit lint: ${r.under.join(", ")} fell; lower the baseline with --update`);
}
