// Generated from gate-lane-lock.mts by npm run generate:script-entries.
import net from "node:net";
import { writeFileSync, readFileSync, existsSync, unlinkSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
export const GATE_LANE_PORT = Number(process.env.OPENRIG_GATE_LANE_PORT ?? "40404");
export async function acquireGateLane({ port = GATE_LANE_PORT, holderInfoPath }) {
    // Port zero selects a fresh ephemeral port and defeats the shared lock name.
    // Refuse bad configuration before bind or the naming-only holder-file write.
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return { ok: false, reason: "bind-error", message: "Gate lane port must be an integer from 1 to 65535." };
    }
    // P1 + P2: bind 127.0.0.1 explicitly; do NOT pass reusePort — exclusivity is the mutex.
    // This port names a mutex, not a service. A local probe must not leave a
    // connection open that keeps server.close() and gate release waiting.
    const server = net.createServer((socket) => socket.destroy());
    const bound = await new Promise((resolve) => {
        server.once("error", (err) => resolve({ ok: false, err }));
        server.listen(port, "127.0.0.1", () => resolve({ ok: true }));
    });
    if (!bound.ok) {
        if (bound.err?.code !== "EADDRINUSE") {
            return { ok: false, reason: "bind-error", message: String(bound.err?.message ?? bound.err) };
        }
        // Port busy. A gate holder announces itself via the holder-info file; anything else is foreign load
        // → fail-closed (never run a gate lane beside unknown load).
        if (existsSync(holderInfoPath)) {
            try {
                const holder = JSON.parse(readFileSync(holderInfoPath, "utf8"));
                if (holder && typeof holder.pid === "number" && typeof holder.startedAt === "string") {
                    return { ok: false, reason: "gate-holder", holder: holder };
                }
            }
            catch { /* corrupt info → treat as foreign, fail-closed */ }
        }
        return { ok: false, reason: "foreign-holder" };
    }
    // P4: the bind IS the lock. Announce the holder BEST-EFFORT for naming only — a holder-info write
    // failure must NEVER lose the already-held lane (a contending gate then just sees honest-unknown).
    try {
        mkdirSync(dirname(holderInfoPath), { recursive: true });
        writeFileSync(holderInfoPath, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    }
    catch { /* naming-only, best-effort */ }
    const release = () => new Promise((resolve) => {
        try {
            unlinkSync(holderInfoPath);
        }
        catch { /* best-effort */ }
        server.close(() => resolve());
    });
    return { ok: true, release };
}
