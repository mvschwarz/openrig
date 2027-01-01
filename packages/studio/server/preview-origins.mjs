// Origin ownership is durable: neither removing a worktree nor changing settings frees its browser origin for another preview.
import fs from "node:fs";
import path from "node:path";

export const previewPortOk = (p) => Number.isInteger(p) && p >= 1024 && p <= 65535;
export function previewOrigin(value) {
  try { const u = new URL(value); return ["http:", "https:"].includes(u.protocol) ? u.origin : null; } catch { return null; }
}
const loopbacks = (port) => [`http://127.0.0.1:${port}`, `http://localhost:${port}`];

/** A configured machine port range, not a count of previews. Legacy ports are preferences inside that range. */
export function previewRange(value) {
  if (value === undefined) return { from: 1024, to: 65535 };
  return previewPortOk(value?.from) && previewPortOk(value?.to) && value.from <= value.to
    ? { from: value.from, to: value.to } : null;
}

/** The single Studio's origin journal. Every used port and face remains reserved, including retired entries. */
export function previewOrigins(dataDir, seeds = []) {
  const file = dataDir ? path.join(dataDir, "preview-origins.json") : null;
  let bindings = [];
  if (file) {
    try {
      const j = JSON.parse(fs.readFileSync(file, "utf8"));
      if (j?.version !== 1 || !Array.isArray(j.bindings)) throw new Error("invalid preview origin journal");
      const ports = new Set(), faces = new Set();
      for (const b of j.bindings) {
        if (Array.isArray(b?.origins)) b.origins = [...new Set(b.origins.map(previewOrigin))];
        if (!previewPortOk(b?.port) || ports.has(b.port) || !Array.isArray(b.origins)
          || b.origins.some((o) => !o || faces.has(o))
          || !(b.id === null || typeof b.id === "string") || typeof b.retired !== "boolean")
          throw new Error("invalid preview origin binding");
        ports.add(b.port); b.origins.forEach((o) => faces.add(o));
      }
      bindings = j.bindings;
    } catch (e) {
      if (e.code !== "ENOENT") throw e; // Lost ownership must never be mistaken for an unused origin.
      // The old pool could have hosted several live documents on each port. Its last holder doesn't establish exclusive ownership.
      // Retire those origins once, rather than admitting a new session where an older preview's document could still be running.
      if (fs.existsSync(path.join(dataDir, "preview-slots.json"))) bindings = seeds.map((s) => ({
        id: null, worktree: null, port: s.port, origins: [...new Set([...loopbacks(s.port), ...(s.origins ?? [s.origin])].map(previewOrigin).filter(Boolean))], retired: true,
      }));
    }
  }
  function save() {
    if (!file) return;
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, bindings }, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } finally { try { fs.unlinkSync(tmp); } catch { /* renamed, or no partial file */ } }
  }
  const sameWorktree = (b, p) => b.worktree === (p.worktree ?? null);
  return {
    entries: () => bindings,
    used: (port) => bindings.some((b) => b.port === port),
    find: (id, p) => bindings.find((b) => !b.retired && b.id === id && sameWorktree(b, p)),
    retire(reg) {
      const changed = [];
      for (const b of bindings) {
        if (b.retired) continue;
        const p = reg.get(b.id);
        if (!p || p.gone || !sameWorktree(b, p)) { b.retired = true; changed.push(b); }
      }
      if (changed.length) try { save(); } catch (e) { changed.forEach(b => { b.retired = false; }); throw e; }
    },
    add(id, p, port) {
      if (bindings.some((b) => b.port === port)) throw new Error("preview port already owned");
      const b = { id, worktree: p.worktree ?? null, port, origins: loopbacks(port), retired: false };
      bindings.push(b);
      try { save(); } catch (e) { bindings.pop(); throw e; }
      return b;
    },
    faces(b, configured) {
      // A removed or rerouted Serve name is not silently handed to another preview either. A conflicting route stays unavailable.
      const given = configured.find((s) => s.port === b.port);
      const wanted = [...new Set([...(given?.origins ?? (given?.origin ? [given.origin] : [])), ...loopbacks(b.port)].map(previewOrigin).filter(Boolean))];
      const allowed = wanted.filter((o) => !bindings.some((other) => other !== b && other.origins.includes(o)));
      const added = allowed.filter((o) => !b.origins.includes(o));
      if (added.length) { b.origins.push(...added); try { save(); } catch (e) { b.origins.splice(b.origins.length - added.length); throw e; } }
      return { port: b.port, origin: allowed[0], origins: allowed };
    },
  };
}
