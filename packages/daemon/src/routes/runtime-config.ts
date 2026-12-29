import { Hono, type Context } from "hono";
import nodePath from "node:path";
import { OPENRIG_HOME } from "../openrig-compat.js";
import type { CodexRuntimeAdapter } from "../adapters/codex-runtime-adapter.js";

/** What OpenRig wrote into a runtime's config home, and the explicit removal of only that (`rig runtime-config`). */
export const runtimeConfigRoutes = new Hono();

function codexAdapter(c: Context): CodexRuntimeAdapter | undefined {
  return (c.get("runtimeAdapters" as never) as Record<string, unknown> | undefined)?.["codex"] as CodexRuntimeAdapter | undefined;
}

/** The home a request names: an absolute path on this machine, one line. */
function homeOf(value: unknown): string | null {
  return typeof value === "string" && nodePath.isAbsolute(value) && !/[\0\r\n]/.test(value) ? nodePath.resolve(value) : null;
}

// Read only: OpenRig's own additions in that Codex home, what stays and why, and the removal's exact change with its id.
runtimeConfigRoutes.get("/codex", async (c) => {
  const home = homeOf(c.req.query("home"));
  if (!home) return c.json({ ok: false, code: "invalid_home", message: "Name the Codex home as an absolute path (home=...)." }, 400);
  const adapter = codexAdapter(c);
  if (!adapter) return c.json({ ok: false, code: "codex_unavailable", message: "This daemon has no Codex adapter." }, 503);
  return c.json(await adapter.ownAdditions(home));
});

// The removal of exactly the previewed change: `apply` is the preview's id. A home that changed since keeps everything,
// and the answer carries the new preview.
runtimeConfigRoutes.post("/codex/remove", async (c) => {
  const body = await c.req.json().catch(() => ({})) as { home?: unknown; apply?: unknown };
  const home = homeOf(body.home);
  if (!home) return c.json({ ok: false, code: "invalid_home", message: "Name the Codex home as an absolute path (home)." }, 400);
  if (typeof body.apply !== "string" || !body.apply) return c.json({ ok: false, code: "preview_required", message: "Send the preview's id as apply; read it with GET /api/runtime-config/codex." }, 400);
  const adapter = codexAdapter(c);
  if (!adapter) return c.json({ ok: false, code: "codex_unavailable", message: "This daemon has no Codex adapter." }, 503);
  const result = await adapter.ownAdditions(home, { apply: body.apply, backupRoot: nodePath.join(OPENRIG_HOME, "backups", "codex-config") });
  return c.json(result, result.previewChanged ? 409 : 200);
});
