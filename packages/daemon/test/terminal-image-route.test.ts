// POST /api/terminal/:sessionName/image (routes/terminal-ws.ts): the picture is written under the daemon's state folder and its path is
// typed at the agent's prompt through the typing guard (humanInput), with no Enter. It answers delivered only once the path was typed;
// a refused typing answers 409 with the path it wrote; a missing session answers 404 and writes nothing.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Hono } from "hono";

const TOKEN = "test-image-route-token";
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "openrig image home "));   // a space in it, as some homes have
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]).toString("base64");

let app: Hono;
const typed: string[] = [];
const guarded: string[] = [];
let refuse = false;
let alive = true;

beforeAll(async () => {
  process.env.OPENRIG_HOME = HOME;
  vi.resetModules();
  const { registerTerminalWs } = await import("../src/routes/terminal-ws.js");
  app = new Hono();
  app.use("*", async (c, next) => {
    c.set("tmuxAdapter" as never, {
      hasSession: async () => alive,
      sendKeys: async (_s: string, keys: string[]) => { typed.push(`keys:${keys.join(",")}`); return { ok: true }; },
      sendText: async (_s: string, text: string) => {
        typed.push(`text:${text}`);
        return refuse ? { ok: false, code: "input_guard_refused", message: "a draft is at the prompt" } : { ok: true };
      },
      humanInput: async (s: string, write: () => Promise<void>) => { guarded.push(s); await write(); },
    });
    await next();
  });
  registerTerminalWs(app, (() => () => new Response(null, { status: 426 })) as never, { bearerToken: TOKEN });
});

afterAll(() => { fs.rmSync(HOME, { recursive: true, force: true }); });

const post = (session: string, data: unknown) => app.request(`/api/terminal/${encodeURIComponent(session)}/image`, {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
  body: JSON.stringify({ data }),
});

describe("the terminal image route", () => {
  it("types the written file's path through the typing guard, spaces escaped, with no Enter, and answers delivered", async () => {
    typed.length = 0; guarded.length = 0; refuse = false; alive = true;
    const r = await post("dev@rig", PNG);
    expect(r.status).toBe(200);
    const out = await r.json() as { delivered: boolean; path: string };
    expect(out.delivered).toBe(true);
    expect(out.path.startsWith(path.join(HOME, "uploads", "dev@rig"))).toBe(true);
    expect(fs.existsSync(out.path)).toBe(true);
    expect(guarded).toEqual(["dev@rig"]);
    expect(typed).toEqual([`text:${out.path.replace(/([\\ ])/g, "\\$1")} `]);   // no keys frame: never an Enter
  });

  it("a refused typing answers 409 with the path it wrote, never delivered", async () => {
    typed.length = 0; refuse = true; alive = true;
    const r = await post("dev@rig", PNG);
    expect(r.status).toBe(409);
    const out = await r.json() as { error: string; reason: string; path: string };
    expect(out).toMatchObject({ error: "image_not_delivered", reason: "input_guard_refused" });
    expect(fs.existsSync(out.path)).toBe(true);
    expect(typed.some((t) => t.startsWith("keys:"))).toBe(false);
  });

  it("a missing session answers 404 and writes nothing; a non-image answers 400", async () => {
    refuse = false; alive = false;
    const before = fs.existsSync(path.join(HOME, "uploads", "gone@rig"));
    const r = await post("gone@rig", PNG);
    expect(r.status).toBe(404);
    expect(await r.json()).toEqual({ error: "session_not_found" });
    expect(fs.existsSync(path.join(HOME, "uploads", "gone@rig"))).toBe(before);
    alive = true;
    const bad = await post("dev@rig", Buffer.from("#!/bin/sh\n").toString("base64"));
    expect(bad.status).toBe(400);
  });
});
