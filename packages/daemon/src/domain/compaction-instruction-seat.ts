/**
 * OPR.0.4.1.09: parse a WELL-FORMED leading frontmatter block for a declared target
 * seat (target_seat / seat / session). Returns null when no well-formed frontmatter
 * exists OR it declares no seat — a generic operator instruction, valid for any seat.
 *
 * rev1-r2 fix (42654c58 blocker): authoritative only inside a leading `---` fence that
 * is BOTH opened AND closed. The body is NEVER scanned. A generic extra with a broken/
 * unclosed `---` fence, or a prose "seat:" line in body text, must default to GENERIC =
 * inject — not be misread as a foreign-seat declaration and silently suppressed in the
 * recovery path. A well-formed frontmatter declaring a DIFFERENT seat still refuses.
 */
export function declaredSeatOf(content: string): string | null {
  const fm = /^\s*---\s*\n([\s\S]*?)\n---/.exec(content);
  if (!fm) return null;
  const m = /^[ \t]*(?:target[_-]?seat|seat|session(?:[_-]?name)?)[ \t]*:[ \t]*["']?([^"'\n#]+?)["']?[ \t]*$/im.exec(fm[1]!);
  return m ? m[1]!.trim() : null;
}
