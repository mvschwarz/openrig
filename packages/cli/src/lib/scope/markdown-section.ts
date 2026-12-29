// Byte-equivalent CLI/daemon twins, pinned by scope-audit-parity.test.ts.
// Select section boundaries outside fenced examples and HTML comment blocks;
// return the original body bytes for the checkbox and scaffold readers.
export function markdownSectionBody(markdown: string, heading: RegExp, boundary = /^##?\s/): string | null {
  let start: number | null = null;
  let fence: { marker: string; length: number } | null = null;
  let comment = false;
  for (const match of markdown.matchAll(/[^\n]*(?:\n|$)/g)) {
    const raw = match[0];
    const line = raw.replace(/\r?\n$/, "");
    if (comment) {
      if (line.includes("-->")) comment = false;
      continue;
    }
    if (!fence && /^ {0,3}<!--/.test(line)) {
      comment = !line.includes("-->");
      continue;
    }
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1]![0] === fence.marker && marker[1]!.length >= fence.length
        && /^[ \t\r]*$/.test(marker[2]!)) fence = null;
      continue;
    }
    if (marker && (marker[1]![0] !== "`" || !marker[2]!.includes("`"))) {
      fence = { marker: marker[1]![0]!, length: marker[1]!.length };
      continue;
    }
    if (start === null) {
      if (heading.test(line)) start = match.index + raw.length;
    } else if (boundary.test(line)) {
      return markdown.slice(start, match.index);
    }
  }
  return start === null ? null : markdown.slice(start);
}
