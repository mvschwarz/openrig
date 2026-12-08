// Detail-view component vocabulary (founder round-2 directive): ONE visual
// language for every detail page — the approved mockup's agent-spec frame is
// the reference primitive. Plain-layer only (ContentLine[]); stylize paints by
// these conventions:
//   field row     "  label:      value"        → dim label / bright value
//   section rule  "  ── title ──────"          → chrome rule / bright title
//   list item     "  ▪ item"                    → uniform glyph
//   link          trailing "(open ▸)"           → the ONE open affordance
// The glance test is the bar: same fact type, same visual place, every page.
import type { Action } from "./types.js";
import type { Token } from "./theme.js";
import { columnIndex, columns } from "./visual-layout.js";

/** First `end` UTF-16 units of `text`, one shorter when that would split a surrogate pair. */
export function sliceWhole(text: string, end: number): string {
  const last = text.charCodeAt(end - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end);
}

export interface ContentLine {
  text: string;
  action?: Action;
  zones?: Array<{ start: number; end: number; action: Action }>;
  /** Explicit semantic paint runs. Their plain text must equal `text`. */
  segs?: Array<{ text: string; token?: Token; bold?: boolean; bg?: Token; inverse?: boolean }>;
}

/** Wrap prose and full references without losing a link's target. Graph/table rows
 * retain their own layout; callers opt in only for detail pages. */
/** Text from outside shown in the terminal: tabs as spaces, and every other control character as a visible \xNN, so it
 *  can't move the cursor, clear the screen or start an escape sequence. */
export function escapeControlChars(text: string): string {
  return text.replace(/\t/g, "    ").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, (ch) => `\\x${ch.charCodeAt(0).toString(16).padStart(2, "0")}`);
}

const detailGraphemes = new Intl.Segmenter();

/** Keep only the current row and its word-wrap suffix, even for a long source line. */
function wrapUnicode(text: string, room: number): string[] {
  const rows: string[] = [];
  let parts: Array<{ text: string; width: number }> = [];
  let indent = "";
  let used = 0;
  const emit = () => {
    let cut = parts.length;
    let at = indent.length;
    for (let i = 0; i < parts.length; i++) {
      if (parts[i]!.text === " " && at >= room / 2) cut = i;
      at += parts[i]!.width;
    }
    rows.push(indent + parts.slice(0, cut).map((part) => part.text).join(""));
    parts = parts.slice(cut);
    while (parts.length && /^\s+$/.test(parts[0]!.text)) parts.shift();
    indent = "    ";
    used = indent.length + parts.reduce((sum, part) => sum + part.width, 0);
  };
  for (const { segment } of detailGraphemes.segment(text)) {
    const width = columns(segment);
    while (parts.length && used + width > room) emit();
    if (indent && parts.length === 0 && /^\s+$/.test(segment)) continue;
    parts.push({ text: segment, width });
    used += width;
  }
  rows.push(indent + parts.map((part) => part.text).join(""));
  return rows;
}

export function wrapDetailLines(lines: ContentLine[], width: number): ContentLine[] {
  const room = Math.max(8, width);
  // A ContentLine is one logical terminal row. YAML block scalars and current
  // source files may contain CR/LF; never emit those inside a physical row.
  const logical = lines.flatMap((line) => line.text.split(/\r\n|\r|\n/).map((text, i) => ({
    ...line, text: escapeControlChars(text),
    ...(i ? { action: undefined, zones: undefined, segs: undefined } : {}),
  })));
  return logical.flatMap((line) => {
    if (line.zones) return [line]; // tab hit zones retain the renderer's existing clipping rules
    if (line.text.startsWith("  ──") && columns(line.text.replace(/─+$/, "")) <= room) return [{ ...line, text: line.text.slice(0, columnIndex(line.text, room)) }];
    if (columns(line.text) <= room) return [line];
    if (/[^\x20-\x7e]/.test(line.text)) {
      return wrapUnicode(line.text, room).map((text, i) => ({ text, ...(i === 0 && line.action ? { action: line.action } : {}) }));
    }
    const result: ContentLine[] = [];
    // Keep the source flat: prepending indent to the remaining suffix on every
    // row repeatedly flattens/copies a large unbroken file line.
    let offset = 0;
    let indent = "";
    while (line.text.length - offset + indent.length > room) {
      const chunk = indent + line.text.slice(offset, offset + room - indent.length + 1);
      const space = chunk.lastIndexOf(" ", room);
      let cut = space >= room / 2 ? space : room;
      // A hard wrap must keep a UTF-16 surrogate pair on the same row.
      const before = chunk.charCodeAt(cut - 1);
      const after = chunk.charCodeAt(cut);
      if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) cut--;
      result.push({ text: chunk.slice(0, cut), ...(result.length === 0 && line.action ? { action: line.action } : {}) });
      offset += cut - indent.length;
      while (offset < line.text.length && /\s/.test(line.text[offset]!)) offset++;
      indent = "    ";
    }
    result.push({ text: indent + line.text.slice(offset) });
    return result;
  });
}

/** fixed label column — one rhythm across every detail page */
export const LABEL_W = 12;
const OPEN = "(open ▸)";

export interface Field {
  label: string;
  value: string;
  /** clicking the row dispatches this (rendered with the standard affordance) */
  link?: Action;
}

export interface Section {
  title?: string;
  fields?: Field[];
  /** pre-built lines (lists, tables) that already follow the vocabulary */
  lines?: ContentLine[];
}

function pad(text: string, width: number): string {
  return text + " ".repeat(Math.max(0, width - columns(text)));
}

export function fieldLine(field: Field): ContentLine {
  const label = pad(`${field.label}:`, LABEL_W);
  const base = `  ${label} ${field.value}`;
  if (!field.link) return { text: base };
  return { text: `${base}  ${OPEN}`, action: field.link };
}

export function sectionRule(title: string, width = 96): ContentLine {
  const head = `  ── ${title} `;
  return { text: head + "─".repeat(Math.max(width - head.length, 4)) };
}

export function listItem(text: string, link?: Action, indent = 2): ContentLine {
  const base = `${" ".repeat(indent)}▪ ${text}`;
  if (!link) return { text: base };
  return { text: `${base}  ${OPEN}`, action: link };
}

/** Assemble a detail page: one spacing rhythm — a blank line before every
 * section rule except the first content block. */
export function detailPage(heading: ContentLine, sections: Section[]): ContentLine[] {
  const lines: ContentLine[] = [heading];
  for (const section of sections) {
    const body: ContentLine[] = [];
    for (const field of section.fields ?? []) body.push(fieldLine(field));
    body.push(...(section.lines ?? []));
    if (body.length === 0) continue;
    lines.push({ text: "" });
    if (section.title) lines.push(sectionRule(section.title));
    lines.push(...body);
  }
  return lines;
}

/** Aligned columns for list-style pages (needs-you, hosts-down): the glance
 * win is fixed columns, not dash-run-ons. */
export function alignedRow(cols: Array<[string, number]>, tail = ""): string {
  return cols.map(([text, width]) => pad(text, width)).join(" ") + tail;
}
