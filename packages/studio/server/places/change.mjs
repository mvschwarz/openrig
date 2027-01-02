// A change, opened in Studio: GET /api/places/change/?target=<repo>@<base>..<revision> answers the files and lines it changed, read from
// a checkout on this machine (lib/change.mjs, which bounds what it reads and where). Work's Change page and its drawer draw it.
import { normalize, seatCwdsOf } from "./lib/context.mjs";
import { readChange } from "./lib/change.mjs";

export async function handle(req, res, args) {
  const { path, daemon, json, cfg } = normalize(args);
  if (req.method !== "GET" || path.replace(/^\/+|\/+$/g, "") !== "") return false;
  const target = new URL(req.url ?? "/", "http://x").searchParams.get("target") ?? "";
  if (!target || target.length > 400) return json(res, 400, { ok: false, why: "Name a change to open." });
  const seatDirs = await seatCwdsOf(daemon, cfg).catch(() => []);
  return json(res, 200, await readChange(target, { roots: cfg?.roots ?? {}, seatDirs }));
}
export default handle;
