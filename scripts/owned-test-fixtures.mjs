// Generated from owned-test-fixtures.mts by npm run generate:script-entries.
// Temp folders and child processes a node:test test owns. One t.after hook releases them newest first, so a child
// started in a folder has ended before the folder is removed. Register each as soon as it exists.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const owned = new WeakMap();
function defer(t, release) {
    let releases = owned.get(t);
    if (!releases) {
        owned.set(t, (releases = []));
        t.after(async () => {
            const errors = [];
            while (releases.length) {
                try {
                    await releases.pop()();
                }
                catch (error) {
                    errors.push(error);
                    if (error.keepFixtures)
                        break; // a process may still be using the folders registered before it
                }
            }
            if (errors.length) {
                const message = `test fixture cleanup failed: ${errors.map((e) => e.message).join("; ")}`;
                console.error(message); // node:test drops a hook's error when the test itself has already failed
                throw new AggregateError(errors, message);
            }
        });
    }
    releases.push(release);
}
export function tempDir(t, prefix) {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    defer(t, () => rmSync(dir, { recursive: true, force: true }));
    return dir;
}
// A fake leg that waits for $OPENRIG_TEST_RELEASE, and gives up by itself after 500 polls (at least 10 s), so it ends
// even when the release is never written: an unwritable file, or an interrupted run.
export const WAITING_LEG = `#!/bin/sh
: > "$OPENRIG_TEST_MARKER"
n=0
while [ ! -e "$OPENRIG_TEST_RELEASE" ] && [ "$n" -lt 500 ]; do sleep 0.02; n=$((n+1)); done
exit 0
`;
const endsWithin = (closed, ms) => new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    closed.then(() => { clearTimeout(timer); resolve(true); });
});
// A child whose fake leg ends by itself or on `releaseFile`. It stays in the test's process group, so interrupting the
// run still reaches it and its descendants. Cleanup writes the release file and waits for the child's pipes to close,
// which its descendants hold too. After `graceMs` it kills the child. Unless the pipes are then seen to close, whatever
// went wrong on the way, it says so and leaves the folders.
export function ownChild(t, child, releaseFile, { graceMs = 40_000, killedMs = 5_000 } = {}) {
    const closed = new Promise((resolve) => child.on("close", resolve));
    const errors = [];
    // A failed spawn or a refused kill can arrive as an event; unheard, it would crash the test process.
    child.on("error", (error) => errors.push(error));
    defer(t, async () => {
        if (releaseFile) {
            try {
                writeFileSync(releaseFile, "cleanup\n");
            }
            catch (error) {
                errors.push(error);
            }
        }
        let ended = await endsWithin(closed, graceMs);
        if (!ended) {
            try {
                child.kill("SIGKILL");
            }
            catch (error) {
                errors.push(error);
            }
            ended = await endsWithin(closed, killedMs);
        }
        const why = errors.map((error) => error.message).join("; ");
        if (ended) {
            if (why)
                throw new Error(why);
            return;
        }
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
        const error = new Error(`child ${child.pid} or a descendant is not confirmed stopped; its test folders are kept` +
            (why ? ` (${why})` : ""));
        error.keepFixtures = true;
        throw error;
    });
    return closed;
}
