import { describe, expect, it } from "vitest";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { expectSameBytes } from "./helpers/same-bytes.js";

describe("expectSameBytes", () => {
  it("passes for an unchanged database and fails, naming the page, after one row changes", () => {
    const db = cloneAllMigrationsTestDb();
    try {
      const before = db.serialize();
      expectSameBytes(db.serialize(), before);
      db.exec("CREATE TABLE probe (v TEXT)");
      db.prepare("INSERT INTO probe (v) VALUES ('x')").run();
      const pageSize = db.pragma("page_size", { simple: true }) as number;
      expect(() => expectSameBytes(db.serialize(), before))
        .toThrow(new RegExp(`^bytes differ: actual \\d+ bytes, expected ${before.length} bytes, first difference at byte \\d+ \\(SQLite page \\d+ of ${pageSize} bytes\\)`));
    } finally { db.close(); }
  });

  it("fails when one buffer is a prefix of the other, naming the shorter length as the offset", () => {
    expect(() => expectSameBytes(Buffer.from("abc"), Buffer.from("abcd")))
      .toThrow("bytes differ: actual 3 bytes, expected 4 bytes, first difference at byte 3");
  });

  it("compares a Uint8Array view by its own bytes, not its whole backing store", () => {
    const backing = Buffer.from("xxabcxx");
    expectSameBytes(new Uint8Array(backing.buffer, backing.byteOffset + 2, 3), Buffer.from("abc"));
    expect(() => expectSameBytes(Buffer.from("abd"), Buffer.from("abc"))).toThrow("first difference at byte 2");
  });
});
