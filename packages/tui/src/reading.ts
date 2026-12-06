// One passive text/navigation contract for connected and selected local reading.
import { posix as path } from "node:path";
import { fieldLine, listItem, wrapDetailLines, type ContentLine } from "./detail.js";
import type { Action } from "./types.js";

export interface FileTarget { root: string; path: string; anchor?: string }
export interface FileRoot { name: string; path: string }
export interface FileRead {
  root: string; path: string; absolutePath: string; resolvedPath?: string;
  content: string; mtime: string; contentHash: string; size: number;
  truncated: boolean; truncatedAtBytes: number | null; totalBytes: number;
  binary?: boolean;
}
export type FileReadResult = FileRead | { error: string; message?: string };

/** Map only against explicitly served roots, never search another installation. */
export function fileTargetForPath(source: string, roots: FileRoot[]): FileTarget | null {
  const root = [...roots].sort((a, b) => b.path.length - a.path.length)
    .find((r) => source.startsWith(r.path.replace(/\/$/, "") + "/"));
  return root ? { root: root.name, path: source.slice(root.path.replace(/\/$/, "").length + 1) } : null;
}

export function referenceAction(origin: FileTarget, href: string): Action {
  if (/^https?:\/\//i.test(href)) return { type: "external-open", url: href };
  if (/^[a-z][a-z\d+.-]*:/i.test(href) || href.startsWith("//")) return { type: "error", message: "Unsupported reference scheme; no external program opened" };
  try {
    const hash = href.indexOf("#");
    const name = decodeURIComponent(hash < 0 ? href : href.slice(0, hash));
    const anchor = hash < 0 ? undefined : decodeURIComponent(href.slice(hash + 1));
    // Resolve relative to this actual source. An escape remains ../ and is
    // refused by the existing reader; symlink containment remains server-owned.
    const resolved = name ? (name.startsWith("/") ? name : path.normalize(path.join(path.dirname(origin.path), name))) : origin.path;
    return { type: "file-open", target: { root: origin.root, path: resolved, ...(anchor ? { anchor } : {}) } };
  } catch { return { type: "error", message: "Invalid percent-encoding in reference" }; }
}

/** Find inline destinations without treating a balanced path parenthesis as the link's end. */
function markdownReferences(text: string): Array<{ label: string; href: string; start: number; end: number }> {
  const links: Array<{ label: string; href: string; start: number; end: number }> = [];
  const opener = /\[([^\]\n]+)\]\(/g;
  for (let match; (match = opener.exec(text));) {
    const start = opener.lastIndex;
    let end = start;
    let href: string;
    if (text[start] === "<") {
      end = text.indexOf(">", start + 1);
      if (end < 0) continue;
      href = text.slice(start + 1, end++);
      if (!href || /[<>\r\n]/.test(href)) continue;
    } else {
      let depth = 0;
      while (end < text.length && !/[\s<>]/.test(text[end]!)) {
        const char = text[end]!;
        if (char === "\\" && /[()\\]/.test(text[end + 1] ?? "")) { end += 2; continue; }
        if (char === "(") depth++;
        if (char === ")") {
          if (depth === 0) break;
          depth--;
        }
        end++;
      }
      if (depth !== 0 || end === start) continue;
      href = text.slice(start, end).replace(/\\([()\\])/g, "$1");
    }
    const closing = /^(?:\s+"[^"\n]*")?\)/.exec(text.slice(end));
    if (!closing) continue;
    end += closing[0].length;
    links.push({ label: match[1]!, href, start: match.index, end });
    opener.lastIndex = end;
  }
  return links;
}

export function referenceLines(text: string, origin: FileTarget, options: { prosePaths?: boolean } = {}): ContentLine[] {
  const links: ContentLine[] = [];
  const seen = new Set<string>();
  const references = markdownReferences(text);
  for (const { label, href } of references) {
    if (seen.has(href)) continue;
    seen.add(href);
    links.push(listItem(`${label} · ${/^https?:/i.test(href) ? "external URL" : href}`, referenceAction(origin, href)));
  }
  if (options.prosePaths) {
    let prose = "", previous = 0;
    for (const { start, end } of references) { prose += text.slice(previous, start) + " "; previous = end; }
    prose += text.slice(previous);
    for (const match of prose.matchAll(/(?:[\w.-]+\/)+[\w.-]+\.(?:md|txt|ya?ml)(?:#[\w-]+)?/g)) {
      if (!seen.has(match[0])) links.push(listItem(`Reference: ${match[0]} · relative to source`, referenceAction(origin, match[0])));
    }
  }
  return links;
}

function headingSlug(value: string): string {
  return value.trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}_\-\s]/gu, "").replace(/\s/g, "-");
}

function fenceTracker() {
  let fence: { marker: string; length: number; column: number } | null = null;
  const lists: Array<{ column: number; parent: number; empty: boolean }> = [];
  const thematicBreak = /^ {0,3}([*_-])(?: *\1){2,} *$/;
  let paragraph = false;
  return (row: string): boolean => {
    // CommonMark measures list padding in columns, with tabs at four-column stops.
    let added = 0;
    row = row.replace(/\t/g, (_tab, index: number) => {
      const spaces = 4 - (index + added) % 4;
      added += spaces - 1;
      return " ".repeat(spaces);
    });
    const indent = row.match(/^ */)![0].length;
    const blank = /^ *$/.test(row);
    let content: string;
    if (fence && (blank || indent >= fence.column)) {
      content = row.slice(fence.column);
    } else {
      // A fenced block ends with its list item, even without a closing fence.
      fence = null;
      let previousItem = lists.at(-1);
      if (!blank) {
        while (lists.length && lists.at(-1)!.column > indent) previousItem = lists.pop();
        for (const list of lists) list.empty = false;
      } else {
        // The marker line already used an empty item's one initial blank line.
        while (lists.at(-1)?.empty) lists.pop();
      }
      let column = lists.at(-1)?.column ?? 0;
      content = row.slice(column);
      let item: RegExpMatchArray | null;
      while ((item = content.match(/^ {0,3}([-+*]|\d{1,9}[.)])( +|$)/))) {
        if (thematicBreak.test(content)) break;
        // Returning to the old item's parent permits a sibling or a new list.
        const itemBoundary = previousItem?.parent === column;
        const empty = /^ *$/.test(content.slice(item[0].length));
        // Empty items cannot interrupt paragraphs; an ordered interruption must start at 1.
        if (paragraph && !itemBoundary && (empty || (/^\d/.test(item[1]!) && Number(item[1]!.slice(0, -1)) !== 1))) break;
        const padding = item[2]!.length;
        const width = item[0].length - padding
          + (padding > 0 && padding <= 4 && content.length > item[0].length ? padding : 1);
        lists.push({ parent: column, column: column + width, empty });
        column += width;
        content = content.slice(width);
        paragraph = false;
      }
    }
    const marker = content.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (marker) {
      const run = marker[1]!;
      const tail = marker[2]!;
      if (!fence) {
        if (run[0] === "`" && tail.includes("`")) { paragraph = true; return false; }
        fence = { marker: run[0]!, length: run.length, column: lists.at(-1)?.column ?? 0 };
      } else if (run[0] === fence.marker && run.length >= fence.length && /^[ \t]*$/.test(tail)) {
        fence = null;
      }
      paragraph = false;
      return true;
    }
    const heading = /^ {0,3}#{1,6}(?:\s|$)/.test(content)
      || (paragraph && /^ {0,3}(?:=+|-+) *$/.test(content));
    paragraph = !fence && !/^ *$/.test(content) && !heading && !thematicBreak.test(content)
      && (paragraph || !/^ {4}/.test(content));
    return fence !== null;
  };
}

export function fileLines(result: FileReadResult | null | undefined, target: FileTarget, width = 80): ContentLine[] {
  const lines: ContentLine[] = [
    { text: `READ · ${target.root || "unmapped source"} / ${target.path}${target.anchor ? `#${target.anchor}` : ""}` },
    listItem("Back · Esc", { type: "back" }),
  ];
  if (!result) return wrapDetailLines([...lines, { text: "Current file read pending; no previous bytes shown." }], width);
  if ("error" in result) return wrapDetailLines([...lines, { text: `Cannot read: ${result.error}` }, { text: result.message ?? "Reader unavailable" }], width);
  lines.push(fieldLine({ label: "source", value: result.absolutePath }),
    { text: `Read from disk · modified ${result.mtime}` },
    { text: `${result.totalBytes} bytes · SHA-256 ${result.contentHash}` },
    { text: result.truncated ? `TRUNCATED at ${result.truncatedAtBytes} bytes of ${result.totalBytes}; incomplete content.` : "Complete file read · refresh reads disk again" });
  if (result.binary || /\x00/.test(result.content)) return wrapDetailLines([...lines, { text: "Binary / non-UTF-8 file; text is not displayed." }], width);
  const sourceRows = result.content.split(/\r\n|\r|\n/);
  let start = 0;
  if (target.anchor) {
    const slugs = new Map<string, number>();
    const inFence = fenceTracker();
    const found = sourceRows.findIndex((row) => {
      if (inFence(row)) return false;
      const heading = row.match(/^ {0,3}#{1,6}\s+(.+?)(?:\s+#+)?\s*$/);
      if (!heading) return false;
      const slug = headingSlug(heading[1]!);
      let n = slugs.get(slug) ?? 0;
      let unique = n ? `${slug}-${n}` : slug;
      while (slugs.has(unique)) unique = `${slug}-${++n}`;
      slugs.set(slug, n);
      slugs.set(unique, 0);
      return unique === target.anchor;
    });
    if (found < 0) lines.push({ text: `Heading not found: #${target.anchor}${result.truncated ? " in the returned prefix" : ""}; showing from start.` });
    else { start = found; lines.push({ text: `Showing from #${target.anchor} · source line ${start + 1}` }); }
    lines.push(listItem("Read from start", { type: "file-open", target: { root: target.root, path: target.path } }));
  }
  const origin = { ...target, path: result.resolvedPath ?? result.path };
  lines.push({ text: "" });
  const inFence = fenceTracker();
  for (const row of sourceRows.slice(start)) {
    lines.push({ text: row });
    if (!inFence(row)) lines.push(...referenceLines(row, origin));
  }
  return wrapDetailLines(lines, width);
}

export function externalLines(url: string, width: number): ContentLine[] {
  return wrapDetailLines([{ text: "EXTERNAL URL" }, { text: "No browser opened. Use v to select/copy this destination." }, { text: url }, listItem("Back · Esc", { type: "back" })], width);
}
