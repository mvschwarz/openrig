// A dialed-in machine's channel history survives a restart of the home daemon. Before, the history lived only in memory, so after a
// restart every dialed-in machine read "never-connected" until it dialed again, though each one connects once to pair; a reader that
// trusts "never connected" (Studio's Needs you counts such a machine out of the uncertain badge) then took a machine that had just
// stopped for one that was never set up.
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReverseChannelHub, type ChannelWire } from "../src/domain/hosts/reverse-channel.js";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const fileIn = () => { const d = mkdtempSync(join(tmpdir(), "rc-history-")); dirs.push(d); return join(d, "state", "reverse-channel-history.json"); };
const wire = (): ChannelWire => ({ send() {}, close() {}, readyState: 1 });
const T0 = Date.parse("2026-12-27T10:00:00.000Z"), H = 3_600_000;
const hubAt = (file: string | undefined, at: { t: number }) => new ReverseChannelHub({ ...(file ? { historyFile: file } : {}), now: () => at.t });

describe("a dialed-in machine's channel history across a home restart", () => {
  it("a channel that ended before the restart reads as down since it ended, with when it connected", () => {
    const file = fileIn(), at = { t: T0 };
    const a = hubAt(file, at);
    const ch = a.attach("office", wire());
    at.t = T0 + H; a.release("office", ch);
    at.t = T0 + 5 * H;
    expect(hubAt(file, at).status("office")).toEqual({ state: "down", lastConnectedAt: new Date(T0).toISOString(), endedAt: new Date(T0 + H).toISOString() });
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("a channel still up when the daemon stopped reads as down since the restart, never since it connected or as never connected", () => {
    const file = fileIn(), at = { t: T0 };
    hubAt(file, at).attach("office", wire());
    at.t = T0 + 48 * H;   // connected for two days, then the home restarted
    expect(hubAt(file, at).status("office")).toEqual({ state: "down", lastConnectedAt: new Date(T0).toISOString(), endedAt: new Date(T0 + 48 * H).toISOString() });
  });

  it("a refusal is kept; Forget takes the machine out of the history; a machine that never dialed is never connected", () => {
    const file = fileIn(), at = { t: T0 };
    const a = hubAt(file, at);
    a.noteRefused("old-mac");
    const ch = a.attach("office", wire()); at.t = T0 + H; a.release("office", ch);
    a.forget("office");
    const b = hubAt(file, at);
    expect(b.status("old-mac")).toEqual({ state: "refused", at: new Date(T0).toISOString(), lastConnectedAt: null });
    expect(b.status("office")).toEqual({ state: "never-connected" });
    expect(b.status("new-box")).toEqual({ state: "never-connected" });
    expect(Object.keys(JSON.parse(readFileSync(file, "utf8")).hosts)).toEqual(["old-mac"]);
  });

  it("without a history file nothing is kept (as before); an unreadable or malformed file is ignored and then rewritten", () => {
    const at = { t: T0 };
    hubAt(undefined, at).attach("office", wire());
    expect(hubAt(undefined, at).status("office")).toEqual({ state: "never-connected" });
    const file = fileIn(), a0 = hubAt(file, at); a0.noteRefused("x");   // makes the folder
    writeFileSync(file, "{ not json");
    const a = hubAt(file, at);
    expect(a.status("x")).toEqual({ state: "never-connected" });
    writeFileSync(file, JSON.stringify({ hosts: { office: { lastConnectedAt: "yesterday" }, "": { lastConnectedAt: new Date(T0).toISOString() }, ok: "no" } }));
    expect(hubAt(file, at).status("office")).toEqual({ state: "never-connected" });
    const ch = a.attach("office", wire()); at.t = T0 + H; a.release("office", ch);
    expect(hubAt(file, at).status("office")).toMatchObject({ state: "down" });
  });
});
