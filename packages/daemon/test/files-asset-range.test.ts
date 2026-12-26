// OPR.0.4.4.20 FR-5 + FR-11 — /api/files/asset Range support + .html ?render=1.
//
// FR-5: iOS Safari requires byte-range support (206 + Accept-Ranges) for
// media playback; the curl-probe AC is "a 100-byte range request returns
// 100 bytes, not the whole file". Range lands on THIS route only.
// FR-11: .html serves text/html ONLY under the explicit ?render=1 opt-in.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, realpathSync, readdirSync, readlinkSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { filesRoutes } from "../src/routes/files.js";

describe("GET /api/files/asset — Range + render opt-in", () => {
  let root: string;
  let app: Hono;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "asset-range-"));
    mkdirSync(join(root, "media"), { recursive: true });
    // 1000 deterministic bytes standing in for a video file.
    writeFileSync(join(root, "media", "clip.mp4"), Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251)));
    writeFileSync(join(root, "media", "mock.html"), "<h1>mock</h1>");
    const allowlist = [{ name: "ws", canonicalPath: realpathSync(root) }];
    app = new Hono();
    app.use("*", async (c, next) => {
      c.set("filesAllowlist" as never, allowlist);
      c.set("fileWriteService" as never, null);
      await next();
    });
    app.route("/api/files", filesRoutes());
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const url = (p: string, extra = "") => `/api/files/asset?root=ws&path=${encodeURIComponent(p)}${extra}`;

  it("serves 206 + Accept-Ranges + exactly the requested 100 bytes (the curl-probe AC)", async () => {
    const res = await app.request(url("media/clip.mp4"), { headers: { Range: "bytes=0-99" } });
    expect(res.status).toBe(206);
    expect(res.headers.get("Accept-Ranges")).toBe("bytes");
    expect(res.headers.get("Content-Range")).toBe("bytes 0-99/1000");
    const body = new Uint8Array(await res.arrayBuffer());
    expect(body.length).toBe(100); // 100 bytes, not the whole file
    expect(body[0]).toBe(0);
    expect(body[99]).toBe(99);
  });

  // A large file or range is read from disk as the reader takes it, never whole into memory first: its bytes come in pieces,
  // with the exact length and content, for a range and for the whole file.
  it("streams a large range and a whole file from disk in pieces, with exact bytes and length", async () => {
    const big = Buffer.from(Array.from({ length: 3 * 1024 * 1024 }, (_, i) => (i * 7) % 256));
    writeFileSync(join(root, "media", "reel.mp4"), big);
    const pieces = async (res: Response) => {
      const parts: Buffer[] = [];
      const reader = res.body!.getReader();
      for (;;) { const { done, value } = await reader.read(); if (done) break; parts.push(Buffer.from(value)); }
      return parts;
    };
    const ranged = await app.request(url("media/reel.mp4"), { headers: { Range: "bytes=1000-2098151" } });
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get("Content-Range")).toBe(`bytes 1000-2098151/${big.length}`);
    expect(ranged.headers.get("Content-Length")).toBe("2097152");
    const rangedParts = await pieces(ranged);
    expect(rangedParts.length).toBeGreaterThan(1);
    expect(Buffer.concat(rangedParts).equals(big.subarray(1000, 2098152))).toBe(true);
    const whole = await app.request(url("media/reel.mp4"));
    expect(whole.status).toBe(200);
    expect(whole.headers.get("Content-Length")).toBe(String(big.length));
    const wholeParts = await pieces(whole);
    expect(wholeParts.length).toBeGreaterThan(1);
    expect(Buffer.concat(wholeParts).equals(big)).toBe(true);
  });

  // A HEAD gets the GET's headers with no body: the file is never left open by a body nobody reads. The open-file count reads
  // /proc/self/fd, so it's checked only where that exists (Linux); the HEAD answers are checked everywhere.
  it("a HEAD leaves the file closed, for a range and for the whole file", async () => {
    // Large enough that a read stream would stop at its buffer and wait for a reader, holding the file open.
    writeFileSync(join(root, "media", "long.mp4"), Buffer.alloc(1024 * 1024, 3));
    const real = realpathSync(join(root, "media", "long.mp4"));
    const openOnFile = () => readdirSync("/proc/self/fd").filter((fd) => { try { return readlinkSync(`/proc/self/fd/${fd}`) === real; } catch { return false; } }).length;
    for (let i = 0; i < 10; i++) {
      const ranged = await app.request(url("media/long.mp4"), { method: "HEAD", headers: { Range: "bytes=0-524287" } });
      expect(ranged.status).toBe(206);
      expect(ranged.headers.get("Content-Length")).toBe("524288");
      const whole = await app.request(url("media/long.mp4"), { method: "HEAD" });
      expect(whole.status).toBe(200);
      expect(whole.headers.get("Content-Length")).toBe(String(1024 * 1024));
    }
    if (!existsSync("/proc/self/fd")) return;
    await new Promise((r) => setTimeout(r, 200));
    expect(openOnFile()).toBe(0);
  });

  // A request the client already left (while the server was still working on it) opens no file for a body nobody reads, for a
  // range and for the whole file. The open-file count reads /proc/self/fd, so it's checked only where that exists (Linux).
  it("a GET whose client already left leaves the file closed", async () => {
    writeFileSync(join(root, "media", "gone.mp4"), Buffer.alloc(1024 * 1024, 5));
    const real = realpathSync(join(root, "media", "gone.mp4"));
    const openOnFile = () => readdirSync("/proc/self/fd").filter((fd) => { try { return readlinkSync(`/proc/self/fd/${fd}`) === real; } catch { return false; } }).length;
    for (let i = 0; i < 10; i++) {
      const left = new AbortController();
      left.abort();
      const ranged = await app.request(url("media/gone.mp4"), { headers: { Range: "bytes=0-524287" }, signal: left.signal });
      expect(ranged.status).toBe(206);
      const whole = await app.request(url("media/gone.mp4"), { signal: left.signal });
      expect(whole.status).toBe(200);
    }
    if (!existsSync("/proc/self/fd")) return;
    await new Promise((r) => setTimeout(r, 200));
    expect(openOnFile()).toBe(0);
  });

  it("serves interior and open-ended ranges with the correct byte slice", async () => {
    const mid = await app.request(url("media/clip.mp4"), { headers: { Range: "bytes=500-509" } });
    expect(mid.headers.get("Content-Range")).toBe("bytes 500-509/1000");
    const midBody = new Uint8Array(await mid.arrayBuffer());
    expect(midBody[0]).toBe(500 % 251);

    const tail = await app.request(url("media/clip.mp4"), { headers: { Range: "bytes=990-" } });
    expect(tail.status).toBe(206);
    expect(tail.headers.get("Content-Range")).toBe("bytes 990-999/1000");
    expect((await tail.arrayBuffer()).byteLength).toBe(10);

    const suffix = await app.request(url("media/clip.mp4"), { headers: { Range: "bytes=-50" } });
    expect(suffix.status).toBe(206);
    expect(suffix.headers.get("Content-Range")).toBe("bytes 950-999/1000");
  });

  it.each(["bytes=-1000", "bytes=-2000"])("serves the whole representation for a satisfiable long suffix %s", async (range) => {
    const res = await app.request(url("media/clip.mp4"), { headers: { Range: range } });
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe("bytes 0-999/1000");
    expect(res.headers.get("Content-Length")).toBe("1000");
    const body = new Uint8Array(await res.arrayBuffer());
    expect(body).toEqual(Uint8Array.from({ length: 1000 }, (_, i) => i % 251));
  });

  it("clamps an over-long end and rejects unsatisfiable ranges with 416", async () => {
    const clamped = await app.request(url("media/clip.mp4"), { headers: { Range: "bytes=900-5000" } });
    expect(clamped.status).toBe(206);
    expect(clamped.headers.get("Content-Range")).toBe("bytes 900-999/1000");

    const past = await app.request(url("media/clip.mp4"), { headers: { Range: "bytes=1000-" } });
    expect(past.status).toBe(416);
    expect(past.headers.get("Content-Range")).toBe("bytes */1000");

    const zeroSuffix = await app.request(url("media/clip.mp4"), { headers: { Range: "bytes=-0" } });
    expect(zeroSuffix.status).toBe(416);
    expect(zeroSuffix.headers.get("Content-Range")).toBe("bytes */1000");

    const garbage = await app.request(url("media/clip.mp4"), { headers: { Range: "bytes=zz" } });
    expect(garbage.status).toBe(416);
  });

  it("no-Range requests keep the 200 whole-file shape and now advertise Accept-Ranges", async () => {
    const res = await app.request(url("media/clip.mp4"));
    expect(res.status).toBe(200);
    expect(res.headers.get("Accept-Ranges")).toBe("bytes");
    expect((await res.arrayBuffer()).byteLength).toBe(1000);
    expect(res.headers.get("Content-Type")).toBe("video/mp4");
  });

  it(".html stays text/plain by default and renders text/html ONLY under ?render=1", async () => {
    const plain = await app.request(url("media/mock.html"));
    expect(plain.headers.get("Content-Type")).toContain("text/plain");

    const rendered = await app.request(url("media/mock.html", "&render=1"));
    expect(rendered.headers.get("Content-Type")).toContain("text/html");
    expect(await rendered.text()).toBe("<h1>mock</h1>");

    // The opt-in is .html-scoped: render=1 on a non-html asset changes nothing.
    const video = await app.request(url("media/clip.mp4", "&render=1"));
    expect(video.headers.get("Content-Type")).toBe("video/mp4");
  });
});
