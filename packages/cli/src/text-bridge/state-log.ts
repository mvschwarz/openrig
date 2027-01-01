// The bridge's durable records: one JSON object per line, appended and fsynced before the bridge acts on it, so a crash
// leaves the record of what was about to happen. These files hold aliases, ids and hashes, never a phone number.
import { createHash } from "node:crypto";
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, writeSync } from "node:fs";

/** JSON with sorted keys and undefined dropped: the same envelope always hashes the same (recording-relay.ts does this). */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function canonicalSha256(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

export class JsonlLog<T extends object> {
  constructor(readonly path: string) {}

  /** Every record in order. A line that doesn't parse (a write cut short by a crash) is skipped and reported. */
  readAll(onBadLine?: (lineNumber: number) => void): T[] {
    if (!existsSync(this.path)) return [];
    const out: T[] = [];
    readFileSync(this.path, "utf8").split("\n").forEach((line, i) => {
      if (!line.trim()) return;
      try {
        const parsed = JSON.parse(line) as unknown;
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) out.push(parsed as T);
        else onBadLine?.(i + 1);
      } catch {
        onBadLine?.(i + 1);
      }
    });
    return out;
  }

  /** Append one record and fsync it before returning. Throws when it can't be made durable. */
  append(record: T): void {
    const fd = openSync(this.path, "a", 0o600);
    try {
      writeSync(fd, `${JSON.stringify(record)}\n`, undefined, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
}
