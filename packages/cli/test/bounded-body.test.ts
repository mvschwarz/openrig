// #5129 combined round, review F1: the routing report's body is capped in UTF-8 bytes while it arrives, before decoding
// or parsing, so an oversized answer costs at most the cap plus one chunk.
import { describe, expect, it } from "vitest";
import { ResponseTooLargeError, readBoundedJson, readBoundedText } from "../src/bounded-body.js";
import { parseRoutingReport } from "../src/routing-report.js";

const enc = new TextEncoder();

/** A response whose body is the given chunks, counting how many bytes were pulled from it. */
function chunked(chunks: Uint8Array[], headers: Record<string, string> = {}) {
  const counter = { pulled: 0 };
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = chunks[index++];
      if (!next) { controller.close(); return; }
      counter.pulled += next.byteLength;
      controller.enqueue(next);
    },
  });
  return { counter, response: new Response(stream, { status: 200, headers }) };
}

describe("readBoundedText", () => {
  it("reads a body within the cap whole, keeping a multibyte character split across chunks", async () => {
    const bytes = enc.encode("héllo — 日本");
    // Split inside the two-byte é and inside a three-byte character.
    const { response } = chunked([bytes.slice(0, 2), bytes.slice(2, 12), bytes.slice(12)]);
    expect(await readBoundedText(response, 1_024)).toBe("héllo — 日本");
  });

  it("counts UTF-8 bytes, not UTF-16 length: a multibyte body under the cap in characters is over it in bytes", async () => {
    const text = "日".repeat(400); // 400 UTF-16 code units, 1,200 UTF-8 bytes
    expect(text.length).toBeLessThan(1_000);
    const { response } = chunked([enc.encode(text)]);
    await expect(readBoundedText(response, 1_000)).rejects.toBeInstanceOf(ResponseTooLargeError);
  });

  it("stops pulling an endless body just past the cap", async () => {
    const counter = { pulled: 0 };
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) { counter.pulled += 4_096; controller.enqueue(new Uint8Array(4_096)); },
    });
    await expect(readBoundedText(new Response(stream), 64 * 1_024)).rejects.toThrow("larger than 65536 bytes");
    // The cap plus the chunk that crossed it, and at most a little read-ahead: bounded, whatever the body's size.
    expect(counter.pulled).toBeLessThanOrEqual(64 * 1_024 + 3 * 4_096);
  });

  it("refuses a declared Content-Length over the cap before reading a byte", async () => {
    const { counter, response } = chunked([new Uint8Array(10)], { "content-length": "999999" });
    await expect(readBoundedText(response, 1_000)).rejects.toBeInstanceOf(ResponseTooLargeError);
    expect(counter.pulled).toBeLessThanOrEqual(10);
  });

  it("a response without a body reads as empty", async () => {
    expect(await readBoundedText(new Response(null, { status: 204 }), 10)).toBe("");
  });
});

describe("readBoundedJson", () => {
  it("parses only what passed the cap", async () => {
    const { response } = chunked([enc.encode(JSON.stringify({ a: "ü" }))]);
    expect(await readBoundedJson(response, 100)).toEqual({ a: "ü" });
    const { response: big } = chunked([enc.encode(JSON.stringify({ a: "ü".repeat(100) }))]);
    await expect(readBoundedJson(big, 100)).rejects.toBeInstanceOf(ResponseTooLargeError);
  });
});

describe("parseRoutingReport's own cap (the second line) counts UTF-8 bytes", () => {
  it("refuses a report whose UTF-16 length is under 1 MiB but whose UTF-8 size is over it", () => {
    const message = "日".repeat(400_000); // 400,000 code units, 1,200,000 UTF-8 bytes
    const report = { scope: "host", findings: [{ kind: "state", code: "stopped", seat: "a@b", message }], unavailable: [] };
    expect(JSON.stringify(report).length).toBeLessThan(1_048_576);
    expect(parseRoutingReport(report, { scope: "host" })).toBeNull();
  });
});
