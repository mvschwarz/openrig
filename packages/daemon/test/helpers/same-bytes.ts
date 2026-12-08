import { expect } from "vitest";

// toEqual walks a Buffer element by element and took seconds on a migrated database (about 1.7 MB);
// Buffer.equals compares the same bytes in well under a millisecond.
export function expectSameBytes(actual: Uint8Array, expected: Uint8Array): void {
  const same = Buffer.from(actual.buffer, actual.byteOffset, actual.byteLength)
    .equals(Buffer.from(expected.buffer, expected.byteOffset, expected.byteLength));
  expect(same, same ? undefined : describeDifference(actual, expected)).toBe(true);
}

function describeDifference(actual: Uint8Array, expected: Uint8Array): string {
  let at = 0;
  const shorter = Math.min(actual.length, expected.length);
  while (at < shorter && actual[at] === expected[at]) at++;
  let where = `byte ${at}`;
  const pageSize = sqlitePageSize(expected);
  if (pageSize !== undefined) where += ` (SQLite page ${Math.floor(at / pageSize) + 1} of ${pageSize} bytes)`;
  return `bytes differ: actual ${actual.length} bytes, expected ${expected.length} bytes, first difference at ${where}`;
}

function sqlitePageSize(bytes: Uint8Array): number | undefined {
  const header = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (header.length < 18 || header.toString("latin1", 0, 16) !== "SQLite format 3\0") return undefined;
  const size = header.readUInt16BE(16);
  // The header stores a 65536-byte page size as 1.
  return size === 1 ? 65536 : size;
}
