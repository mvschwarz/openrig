// "Fit to my phone": FR-7's one exception. A viewer that chooses it
// gets the agent's pane at its own width, held on a lease, one holder at a time, shown to every other viewer, and given
// back on a missed lease, an explicit release, idling or disconnect. Real tmux on a private server through the real
// TmuxAdapter; a control-mode client stands in for a native client (Herdr, tmux attach) that sizes the window otherwise.
// The cases that matter: (1) a stale holder never undoes a newer holder's width, and the give-back respects a newer
// pin; (2) only an explicit fit takes over; (3) the others are told who holds it.
import { afterAll, describe, expect, it, vi } from "vitest";
import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { TerminalSessionBroker, type TerminalSubscriber } from "../src/terminal/TerminalSessionBroker.js";
import { withWindowPin } from "../src/terminal/window-pin.js";
import { tmuxFixtureName } from "../../../test/tmux-fixture-sweep.js";

const pexec = promisify(execFile);
const SOCK = tmuxFixtureName("fitphone");
const env: NodeJS.ProcessEnv = { ...process.env };
delete env.TMUX;
const exec = async (cmd: string): Promise<string> =>
  (await pexec("sh", ["-c", cmd.startsWith("tmux ") ? `tmux -L ${SOCK} ${cmd.slice(5)}` : cmd], { env })).stdout;
const tmux = async (...args: string[]): Promise<string> => (await pexec("tmux", ["-L", SOCK, ...args], { env })).stdout.trim();
const available = (() => { try { execFileSync("sh", ["-c", "command -v tmux"], { stdio: "ignore" }); return true; } catch { return false; } })();
const size = (session: string) => tmux("display-message", "-p", "-t", session, "#{window_width}x#{window_height}");
const ownSizing = (target: string) => tmux("show-options", "-w", "-v", "-t", target, "window-size");
const record = (target: string) => tmux("show-options", "-q", "-w", "-v", "-t", target, "@openrig-window-size-prior");
const until = async (check: () => Promise<boolean>) => {
  for (let i = 0; i < 100; i++) { if (await check()) return; await new Promise((r) => setTimeout(r, 50)); }
  throw new Error("timed out");
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** A viewer that opted in to geometry, keeping every fit notice it was told. */
function viewer() {
  const fits: Array<{ holder: string | null; you: boolean }> = [];
  const sub: TerminalSubscriber = { send: () => {}, close: () => {}, geometry: () => {}, fit: (holder, you) => { fits.push({ holder, you }); } };
  return { sub, fits, last: () => fits.at(-1) };
}

describe.skipIf(!available)("Fit to my phone (real tmux)", () => {
  const clients: ChildProcess[] = [];
  afterAll(async () => {
    for (const client of clients) client.kill();
    await tmux("kill-server").catch(() => {});
  });
  async function nativeSession(name: string): Promise<void> {
    await tmux("new-session", "-d", "-s", name, "-x", "120", "-y", "40");
    const client = spawn("tmux", ["-L", SOCK, "-C", "attach-session", "-t", name], { env, stdio: ["pipe", "ignore", "ignore"] });
    clients.push(client);
    client.stdin!.write("refresh-client -C 150x45\n");
    await until(async () => (await size(name)) === "150x45");
  }
  const broker = (name: string, o: Record<string, unknown> = {}) => new TerminalSessionBroker(name, new TmuxAdapter(exec), { pollMs: 20, livenessMs: 1000, fitLeaseMs: 60_000, ...o });

  it("a fit sizes the pane to the phone, tells every viewer who holds it, and an explicit release gives the native size back", async () => {
    await nativeSession("fit-basic");
    const b = broker("fit-basic"), phone = viewer(), desk = viewer();
    try {
      await b.attach(phone.sub); await b.attach(desk.sub);
      expect(await b.fitTo(phone.sub, 46, 30, "Maya's iPhone")).toBe(true);
      expect(await size("fit-basic")).toBe("46x30");
      expect(phone.last()).toEqual({ holder: "Maya's iPhone", you: true });
      expect(desk.last()).toEqual({ holder: "Maya's iPhone", you: false }, );
      expect(await b.releaseFit(phone.sub, "released")).toBe(true);
      expect(await record("fit-basic")).toBe("");
      expect(await ownSizing("fit-basic")).toBe("");
      await until(async () => (await size("fit-basic")) === "150x45");
      expect(desk.last()).toEqual({ holder: null, you: false });
    } finally { await b.dispose(); }
  });

  it("with no client attached (an agent nobody has opened in tmux), the give-back still puts the pane's own size back", async () => {
    // tmux resizes a window only for its clients: giving window-size back alone left the agent at the phone's width (an 80x24
    // pane fitted to 36x17 stayed 36x17 after the lease lapsed, a release, and the phone leaving).
    await tmux("new-session", "-d", "-s", "fit-noclient", "-x", "120", "-y", "40");
    const b = broker("fit-noclient", { fitLeaseMs: 300 }), phone = viewer();
    try {
      await b.attach(phone.sub);
      expect(await b.fitTo(phone.sub, 46, 30, "phone")).toBe(true);
      expect(await size("fit-noclient")).toBe("46x30");
      expect(await b.fitTo(phone.sub, 40, 25, "phone")).toBe(true);   // a second fit by the same viewer keeps the first size to give back
      expect(await b.releaseFit(phone.sub, "released")).toBe(true);
      expect(await size("fit-noclient")).toBe("120x40");
      expect(await record("fit-noclient")).toBe("");
      // and a missed lease
      expect(await b.fitTo(phone.sub, 46, 30, "phone")).toBe(true);
      await until(async () => (await size("fit-noclient")) === "120x40");
      await until(async () => phone.last()?.holder === null);
      expect(phone.last()).toEqual({ holder: null, you: false });
    } finally { await b.dispose(); }
  });

  it("only an explicit fit takes over: connecting, typing and renewing never do; a missed lease gives the size back", async () => {
    await nativeSession("fit-lease");
    // A lease well over the 150 ms renewals, so a loaded machine can't lapse it between two of them.
    const b = broker("fit-lease", { fitLeaseMs: 900 }), phone = viewer(), desk = viewer();
    try {
      await b.attach(phone.sub);
      await b.fitTo(phone.sub, 50, 30, "phone");
      await b.attach(desk.sub);                                   // connecting
      await b.input({ type: "text", text: "" }, desk.sub).catch(() => {});   // typing
      expect(b.renewFit(desk.sub)).toBe(false);                    // renewing someone else's
      expect(await size("fit-lease")).toBe("50x30");
      expect(desk.last()?.holder).toBe("phone");
      // The phone renews while it types: the lease holds past its length.
      for (let i = 0; i < 4; i++) { await sleep(150); expect(b.renewFit(phone.sub)).toBe(true); }
      expect(await size("fit-lease")).toBe("50x30");
      // Then the phone goes quiet (iOS suspended it, with no close): the lease lapses and the size comes back.
      await until(async () => (await size("fit-lease")) === "150x45");
      await until(async () => (await record("fit-lease")) === "");   // the record goes just after the size comes back
      await until(async () => desk.last()?.holder === null);
      expect(desk.last()).toEqual({ holder: null, you: false });
    } finally { await b.dispose(); }
  });

  it("a stale holder's lease, renewal or release never undoes a newer holder's width", async () => {
    await nativeSession("fit-stale");
    const b = broker("fit-stale", { fitLeaseMs: 300 }), first = viewer(), second = viewer();
    try {
      await b.attach(first.sub); await b.attach(second.sub);
      await b.fitTo(first.sub, 50, 30, "first");
      await b.fitTo(second.sub, 60, 28, "second");                 // an explicit takeover
      expect(await size("fit-stale")).toBe("60x28");
      expect(b.renewFit(first.sub)).toBe(false);
      expect(await b.releaseFit(first.sub, "lease")).toBe(false);
      expect(await b.releaseFit(first.sub, "disconnected")).toBe(false);
      b.detach(first.sub);
      await sleep(200); b.renewFit(second.sub); await sleep(200);   // the first fit's lease time passes; the second renews
      expect(await size("fit-stale")).toBe("60x28");
      expect(first.fits.at(-1)?.holder).toBe("second");
    } finally { await b.dispose(); }
    await until(async () => (await size("fit-stale")) === "150x45");
  });

  it("the holder disconnecting gives the size back; idling past the idle limit does too", async () => {
    await nativeSession("fit-gone");
    const b = broker("fit-gone"), phone = viewer(), desk = viewer();
    try {
      await b.attach(desk.sub); await b.attach(phone.sub);
      await b.fitTo(phone.sub, 44, 30, "phone");
      b.detach(phone.sub);
      await until(async () => (await size("fit-gone")) === "150x45");
      await until(async () => desk.last()?.holder === null);
    } finally { await b.dispose(); }
    await nativeSession("fit-idle");
    const c = broker("fit-idle", { fitIdleMs: 100 }), p2 = viewer();
    try {
      await c.attach(p2.sub);
      await c.fitTo(p2.sub, 44, 30, "phone");
      await sleep(200); c.renewFit(p2.sub);                         // renewing without typing: idle
      await until(async () => (await size("fit-idle")) === "150x45");
    } finally { await c.dispose(); }
  });

  it("with the explicit fixed web geometry, a fit's release goes back to that geometry, and the broker's teardown gives the native size back", async () => {
    await nativeSession("fit-fixed");
    const b = broker("fit-fixed", { fixedGeometry: true }), phone = viewer();
    await b.attach(phone.sub);
    expect(await size("fit-fixed")).toBe("90x27");
    await b.fitTo(phone.sub, 46, 30, "phone");
    expect(await size("fit-fixed")).toBe("46x30");
    await b.releaseFit(phone.sub, "released");
    expect(await size("fit-fixed")).toBe("90x27");
    expect(await ownSizing("fit-fixed")).toBe("manual");
    await b.dispose();
    expect(await record("fit-fixed")).toBe("");
    await until(async () => (await size("fit-fixed")) === "150x45");
  });

  it("a person's own fixed window isn't taken; a size out of range is refused", async () => {
    await nativeSession("fit-manual");
    await tmux("resize-window", "-t", "=fit-manual:", "-x", "113", "-y", "31");
    const b = broker("fit-manual"), phone = viewer();
    try {
      await b.attach(phone.sub);
      await expect(b.fitTo(phone.sub, 46, 30, "phone")).rejects.toMatchObject({ code: "fit_unavailable" });
      await expect(b.fitTo(phone.sub, 5, 30, "phone")).rejects.toMatchObject({ code: "fit_bad_size" });
      expect(await size("fit-manual")).toBe("113x31");
      expect(await record("fit-manual")).toBe("");
    } finally { await b.dispose(); }
  });
  it("a window an earlier Herdr tile pinned gets its own sizing back when Studio opens it: never left manual with nobody holding it", async () => {
    // Herdr tiles no longer pin (tmux's own rule sizes the window whenever no fit holds it). A window an earlier tile pinned (manual, with
    // the tile's size record) stayed manual after every viewer left, through a daemon restart and a switch to "latest".
    await nativeSession("fit-tile");
    await tmux("set-option", "-w", "-t", "=fit-tile:", "@openrig-pin-width", "100");
    await tmux("set-option", "-w", "-t", "=fit-tile:", "@openrig-pin-height", "30");
    await tmux("set-option", "-w", "-t", "=fit-tile:", "window-size", "manual");
    await tmux("resize-window", "-t", "=fit-tile:", "-x", "100", "-y", "30");
    const b = broker("fit-tile"), phone = viewer();
    try {
      await b.attach(phone.sub);
      await until(async () => (await ownSizing("=fit-tile:")) === "");
      expect(await tmux("show-options", "-q", "-w", "-v", "-t", "=fit-tile:", "@openrig-pin-width")).toBe("");
      expect(await tmux("show-options", "-q", "-w", "-v", "-t", "=fit-tile:", "@openrig-pin-height")).toBe("");
      await until(async () => (await size("fit-tile")) === "150x45");   // the attached client sizes it again
      expect(await b.fitTo(phone.sub, 46, 30, "an iPhone")).toBe(true);
      expect(await b.releaseFit(phone.sub, "released")).toBe(true);
      expect(await ownSizing("=fit-tile:")).toBe("");
      await until(async () => (await size("fit-tile")) === "150x45");
    } finally { await b.dispose(); }
  });

  it("a person's own fixed window and a window another pin holds keep their sizing: only an earlier tile's pin is cleared", async () => {
    const { unpinTileWindow } = await import("../src/domain/terminal/tile-attach.js");
    const adapter = new TmuxAdapter(exec);
    await tmux("new-session", "-d", "-s", "fit-own", "-x", "90", "-y", "30");
    await tmux("set-option", "-w", "-t", "=fit-own:", "window-size", "manual");
    expect(await unpinTileWindow(adapter, "fit-own")).toBe(false);
    expect(await ownSizing("=fit-own:")).toBe("manual");
    await tmux("new-session", "-d", "-s", "fit-held", "-x", "90", "-y", "30");
    await tmux("set-option", "-w", "-t", "=fit-held:", "@openrig-pin-width", "90");
    await tmux("set-option", "-w", "-t", "=fit-held:", "@openrig-pin-height", "30");
    await tmux("set-option", "-w", "-t", "=fit-held:", "window-size", "manual");
    await tmux("set-option", "-w", "-t", "=fit-held:", "@openrig-window-size-prior", `manual ${process.ppid}.1`);   // a live holder
    expect(await unpinTileWindow(adapter, "fit-held")).toBe(false);
    expect(await ownSizing("=fit-held:")).toBe("manual");
    // Holders that have all stopped (a daemon that stopped mid-fit over a tile's pin) don't hold it: the record goes, and the size from
    // before that fit comes back.
    await tmux("set-option", "-w", "-t", "=fit-held:", "@openrig-window-size-prior", `manual ${process.pid}.999999`);
    await tmux("set-option", "-w", "-t", "=fit-held:", "@openrig-fit-before", "100x35");
    expect(await unpinTileWindow(adapter, "fit-held")).toBe(true);
    expect(await ownSizing("=fit-held:")).toBe("");
    expect(await record("fit-held")).toBe("");
    expect(await tmux("show-options", "-q", "-w", "-v", "-t", "=fit-held:", "@openrig-fit-before")).toBe("");
  });

  /** The sizes a window passed through, as tmux resized it (its window-resized hook, appended to a file). */
  async function sizeLog(name: string): Promise<() => Promise<string[]>> {
    const file = `${(await import("node:os")).tmpdir()}/openrig-fit-sizes-${SOCK}-${name}`;
    await exec(`rm -f '${file}'`);
    await tmux("set-hook", "-w", "-t", `=${name}:`, "window-resized", `run-shell "echo #{window_width}x#{window_height} >> '${file}'"`);
    return async () => (await exec(`cat '${file}' 2>/dev/null || true`)).split("\n").filter(Boolean);
  }

  it("a fit goes straight to the phone's size: never tmux's default size on the way", async () => {
    await nativeSession("fit-flash");
    const sizes = await sizeLog("fit-flash");
    const b = broker("fit-flash"), phone = viewer();
    try {
      await b.attach(phone.sub);
      expect(await b.fitTo(phone.sub, 46, 30, "an iPhone")).toBe(true);
      await until(async () => (await sizes()).includes("46x30"));
      expect([...new Set(await sizes())]).toEqual(["46x30"]);   // nothing in between (tmux's default size, the session's own)
    } finally { await b.dispose(); }
  });

  it("with window-size manual set globally (the person's own tmux), the give-back still puts the size from before the fit back", async () => {
    await nativeSession("fit-global");
    const b = broker("fit-global"), phone = viewer();
    try {
      await b.attach(phone.sub);
      expect(await b.fitTo(phone.sub, 46, 30, "an iPhone")).toBe(true);
      await tmux("set-option", "-g", "window-size", "manual");
      expect(await b.releaseFit(phone.sub, "released")).toBe(true);
      expect(await size("fit-global")).toBe("150x45");
      expect(await ownSizing("=fit-global:")).toBe("");
    } finally { await tmux("set-option", "-g", "window-size", "latest").catch(() => {}); await b.dispose(); }
  });

  // A real terminal client (a Herdr tile, a person's own tmux attach) on a pty: util-linux script, so Linux only.
  const ptyClient = (name: string) => {
    // tmux won't attach inside script without a TERM; the window is the client's 45 rows less tmux's status line.
    const c = spawn("script", ["-qfc", `stty cols 150 rows 45; exec tmux -L ${SOCK} attach -t ${name}`, "/dev/null"], { env: { ...env, TERM: "xterm-256color" }, stdio: ["pipe", "ignore", "ignore"] });
    clients.push(c);
    return c;
  };
  const linuxScript = process.platform === "linux" && (() => { try { execFileSync("sh", ["-c", "command -v script"], { stdio: "ignore" }); return true; } catch { return false; } })();

  it.skipIf(!linuxScript)("under the lease, a native client typing after a fit takes the size and viewers are told; typing in Studio takes it back", async () => {
    await tmux("new-session", "-d", "-s", "fit-take", "-x", "120", "-y", "40");
    const tty = ptyClient("fit-take");
    await until(async () => (await size("fit-take")) === "150x44");
    const b = broker("fit-take", { livenessMs: 150 }), phone = viewer();
    try {
      await b.attach(phone.sub);
      expect(await b.fitTo(phone.sub, 46, 30, "an iPhone")).toBe(true);
      expect(await size("fit-take")).toBe("46x30");
      await sleep(1100);   // tmux counts a client's activity in whole seconds
      tty.stdin!.write("x");
      await until(async () => phone.last()?.holder === "a terminal on this computer");
      expect(phone.last()).toEqual({ holder: "a terminal on this computer", you: false });
      await until(async () => (await size("fit-take")) === "150x44");
      expect(await b.fitTo(phone.sub, 46, 30, "an iPhone")).toBe(true);
      expect(await size("fit-take")).toBe("46x30");
      expect(phone.last()).toEqual({ holder: "an iPhone", you: true });
    } finally { await b.dispose(); }
  });

  it.skipIf(!linuxScript)("under the lease, the holder typing after a native client keeps the size: only typing after the holder's own takes it", async () => {
    await tmux("new-session", "-d", "-s", "fit-race", "-x", "120", "-y", "40");
    const tty = ptyClient("fit-race");
    await until(async () => (await size("fit-race")) === "150x44");
    const b = broker("fit-race", { livenessMs: 1500 }), phone = viewer();
    try {
      await b.attach(phone.sub);
      expect(await b.fitTo(phone.sub, 46, 30, "an iPhone")).toBe(true);
      await sleep(1100);
      tty.stdin!.write("x"); await sleep(300);
      await b.input({ type: "text", text: "" }, phone.sub).catch(() => {});   // the phone types after the desk, before the next tick
      await sleep(2200);
      expect(await size("fit-race")).toBe("46x30");
      expect(phone.last()).toEqual({ holder: "an iPhone", you: true });
    } finally { await b.dispose(); }
  });

  it.skipIf(!linuxScript)("under \"latest\" (tmux's own rule for native clients), a native client's typing never takes a held fit", async () => {
    await tmux("new-session", "-d", "-s", "fit-latest", "-x", "120", "-y", "40");
    const tty = ptyClient("fit-latest");
    await until(async () => (await size("fit-latest")) === "150x44");
    const b = broker("fit-latest", { livenessMs: 150, sizing: "latest" }), phone = viewer();
    try {
      await b.attach(phone.sub);
      expect(await b.fitTo(phone.sub, 46, 30, "an iPhone")).toBe(true);
      await sleep(1100); tty.stdin!.write("x"); await sleep(600);
      expect(await size("fit-latest")).toBe("46x30");
      expect(phone.last()).toEqual({ holder: "an iPhone", you: true });
    } finally { await b.dispose(); }
  });

  it("a page whose lease lapsed can't give back the fit another viewer took since; only \"Give the size back\" releases someone else's", async () => {
    // The case: A fits, locks the phone (the lease lapses), B fits, A comes back and leaves Type. A's leave must not undo B's width.
    await tmux("new-session", "-d", "-s", "fit-lapsed", "-x", "120", "-y", "40");
    const b = broker("fit-lapsed", { fitLeaseMs: 200 }), a = viewer(), other = viewer();
    try {
      await b.attach(a.sub); await b.attach(other.sub);
      expect(await b.fitTo(a.sub, 46, 30, "A")).toBe(true);
      await until(async () => a.last()?.holder === null);           // A's lease lapsed: given back
      expect(await b.fitTo(other.sub, 50, 20, "B")).toBe(true);
      for (let i = 0; i < 3; i++) { await sleep(60); b.renewFit(other.sub); }
      expect(await b.releaseFit(a.sub, "released")).toBe(false);    // A leaving Type: its own fit only, and it has none
      expect(await size("fit-lapsed")).toBe("50x20");
      expect(other.last()).toEqual({ holder: "B", you: true });
      expect(await b.releaseFit(a.sub, "given-back")).toBe(true);    // A choosing "Give the size back": a person's explicit act
      expect(await size("fit-lapsed")).toBe("120x40");
      await until(async () => other.last()?.holder === null);
    } finally { await b.dispose(); }
  });

  it("a viewer joining is told the fit state, nobody included, so a reconnected page stops saying it's fitted", async () => {
    await tmux("new-session", "-d", "-s", "fit-join", "-x", "120", "-y", "40");
    const b = broker("fit-join"), late = viewer();
    try {
      await b.attach(late.sub);
      expect(late.fits).toEqual([{ holder: null, you: false }]);
    } finally { await b.dispose(); }
  });

  it("a fit that moves to another window gives the first window back first: no pin or phone size left behind", async () => {
    await tmux("new-session", "-d", "-s", "fit-move", "-x", "120", "-y", "40");
    const first = await tmux("display-message", "-p", "-t", "=fit-move:", "#{window_id}");
    const b = broker("fit-move"), phone = viewer();
    try {
      await b.attach(phone.sub);
      expect(await b.fitTo(phone.sub, 46, 30, "phone")).toBe(true);
      await tmux("new-window", "-t", "=fit-move:");                  // the session's current window changes
      expect(await b.fitTo(phone.sub, 44, 28, "phone")).toBe(true);
      expect(await record(first)).toBe("");
      expect(await ownSizing(first)).toBe("");
      expect(await size(first)).toBe("120x40");
      await b.releaseFit(phone.sub, "released");
    } finally { await b.dispose(); }
  });

  it("a viewer whose socket closes while its fit is being made leaves no pin behind: a reconnect's fit and give-back restore the size", async () => {
    // Its leave came before the fit was recorded, so there was nothing to give back then; kept, the fit's pin record held the window at
    // the phone's size for good, past every later fit and give-back (a page that lost its connection just after a key in Type).
    for (const gap of [0, 20, 60]) {
      const name = `fit-drop-${gap}`;
      await tmux("new-session", "-d", "-s", name, "-x", "80", "-y", "24");
      const first = broker(name), phone = viewer();
      await first.attach(phone.sub);
      const fitting = first.fitTo(phone.sub, 118, 28, "a Mac").catch(() => false);
      if (gap) await sleep(gap);
      first.detach(phone.sub);   // the last viewer: this broker tears down
      await fitting;
      await sleep(100);
      expect(await record(name), `${gap} ms: no holder left once the first broker is gone`).toBe("");
      const again = broker(name), back = viewer();
      try {
        await again.attach(back.sub);
        expect(await again.fitTo(back.sub, 118, 29, "a Mac")).toBe(true);
        expect(await again.releaseFit(back.sub, "given-back")).toBe(true);
        expect(await size(name), `${gap} ms`).toBe("80x24");
        expect(await record(name), `${gap} ms`).toBe("");
        expect(await ownSizing(name).catch(() => ""), `${gap} ms: the window's own sizing is back (unset)`).toBe("");
      } finally { await again.dispose(); await first.dispose(); }
    }
  });

  it("a fit a newer one overtook while it was resizing leaves no holder behind: the newer fit's give-back restores the size", async () => {
    // The older fit had recorded its pin holder but wasn't the broker's fit yet, so no give-back would have released it, and the
    // window stayed at a phone's size after every later give-back.
    await tmux("new-session", "-d", "-s", "fit-overtaken", "-x", "120", "-y", "40");
    const adapter = new TmuxAdapter(exec);
    const resize = adapter.resizeWindow.bind(adapter);
    let release!: () => void, reached!: () => void;
    let hold: Promise<void> | null = new Promise<void>((r) => { release = r; });
    const atResize = new Promise<void>((r) => { reached = r; });
    adapter.resizeWindow = async (...args: Parameters<TmuxAdapter["resizeWindow"]>) => {
      if (hold) { const h = hold; hold = null; reached(); await h; }
      return resize(...args);
    };
    const b = new TerminalSessionBroker("fit-overtaken", adapter, { pollMs: 20, livenessMs: 1000, fitLeaseMs: 60_000 }), first = viewer(), second = viewer();
    try {
      await b.attach(first.sub); await b.attach(second.sub);
      const older = b.fitTo(first.sub, 50, 30, "first");
      await atResize;                                               // its holder is recorded; its resize hasn't happened
      const newer = b.fitTo(second.sub, 60, 28, "second");
      release();
      expect(await older).toBe(false);
      expect(await newer).toBe(true);
      expect(await size("fit-overtaken")).toBe("60x28");
      expect((await record("fit-overtaken")).split(" ")).toHaveLength(2);   // the prior and one holder: the newer fit's
      expect(await b.releaseFit(second.sub, "given-back")).toBe(true);
      expect(await record("fit-overtaken")).toBe("");
      expect(await size("fit-overtaken")).toBe("120x40");
      expect(await ownSizing("fit-overtaken").catch(() => "")).toBe("");
    } finally { await b.dispose(); }
  });

  /** A TmuxAdapter whose next readWindow after arm() waits until the test lets it go (a fit's first read of its window). */
  function heldFirstRead() {
    const adapter = new TmuxAdapter(exec);
    const read = adapter.readWindow.bind(adapter);
    let release!: () => void, reached!: () => void;
    let hold: Promise<void> | null = null;
    const atRead = new Promise<void>((r) => { reached = r; });
    adapter.readWindow = async (...args: Parameters<TmuxAdapter["readWindow"]>) => {
      if (hold) { const h = hold; hold = null; reached(); await h; }
      return read(...args);
    };
    const arm = () => { hold = new Promise<void>((r) => { release = r; }); };
    return { adapter, atRead, arm, release: () => release() };
  }

  it("Undo while the fit is still being made: the fit never takes the window", async () => {
    await tmux("new-session", "-d", "-s", "fit-undo-early", "-x", "120", "-y", "40");
    const { adapter, atRead, arm, release } = heldFirstRead();
    const b = new TerminalSessionBroker("fit-undo-early", adapter, { pollMs: 20, livenessMs: 1000, fitLeaseMs: 60_000 }), phone = viewer();
    try {
      await b.attach(phone.sub);
      arm();
      const fitting = b.fitTo(phone.sub, 50, 30, "phone");
      await atRead;
      expect(await b.releaseFit(phone.sub, "released")).toBe(false);   // nothing held yet
      release();
      expect(await fitting).toBe(false);
      expect(await size("fit-undo-early")).toBe("120x40");
      expect(await record("fit-undo-early")).toBe("");
    } finally { await b.dispose(); }
  });

  it("one viewer letting go never cancels another viewer's newer fit that is still being made", async () => {
    await tmux("new-session", "-d", "-s", "fit-undo-other", "-x", "120", "-y", "40");
    const { adapter, atRead, arm, release } = heldFirstRead();
    const b = new TerminalSessionBroker("fit-undo-other", adapter, { pollMs: 20, livenessMs: 1000, fitLeaseMs: 60_000 }), first = viewer(), second = viewer();
    try {
      await b.attach(first.sub); await b.attach(second.sub);
      arm();
      const older = b.fitTo(first.sub, 50, 30, "first");
      await atRead;
      const newer = b.fitTo(second.sub, 60, 28, "second");
      expect(await b.releaseFit(first.sub, "released")).toBe(false);
      release();
      expect(await older).toBe(false);
      expect(await newer).toBe(true);
      expect(await size("fit-undo-other")).toBe("60x28");
      expect(await b.releaseFit(second.sub, "released")).toBe(true);
      expect(await size("fit-undo-other")).toBe("120x40");
    } finally { await b.dispose(); }
  });

  it("a fit that starts between a release's two steps takes the size from before both, so its own give-back restores it", async () => {
    await tmux("new-session", "-d", "-s", "fit-between", "-x", "120", "-y", "40");
    const b = broker("fit-between"), first = viewer(), second = viewer();
    try {
      await b.attach(first.sub); await b.attach(second.sub);
      expect(await b.fitTo(first.sub, 50, 30, "first")).toBe(true);
      const win = await tmux("display-message", "-p", "-t", "=fit-between:", "#{window_id}");
      // Hold the window's queue, so the first fit's release (its clear, then its pin's release) and the second fit line up around it.
      let open!: () => void;
      const blocker = withWindowPin(win, () => new Promise<void>((r) => { open = r; }));
      const releasing = b.releaseFit(first.sub, "released");   // its clear waits behind the blocker
      const fitting = b.fitTo(second.sub, 60, 28, "second");    // queued after the clear, before the pin's release
      await sleep(300);
      open(); await blocker;
      expect(await releasing).toBe(true);
      expect(await fitting).toBe(true);
      expect(await size("fit-between")).toBe("60x28");
      expect(await b.releaseFit(second.sub, "released")).toBe(true);
      expect(await size("fit-between")).toBe("120x40");
      expect(await record("fit-between")).toBe("");
      expect(await ownSizing("fit-between").catch(() => "")).toBe("");
    } finally { await b.dispose(); }
  });

  it("a sizing setting that can't be read during a fit keeps the fit and its sizing: the liveness tick goes on", async () => {
    await nativeSession("fit-badsetting");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let reads = 0;
    const sizing = (): "lease" | "latest" => { reads += 1; if (reads > 1) throw new Error("the settings file isn't valid"); return "lease"; };
    const b = broker("fit-badsetting", { livenessMs: 50, sizing }), phone = viewer();
    try {
      await b.attach(phone.sub);
      expect(await b.fitTo(phone.sub, 50, 30, "phone")).toBe(true);
      await until(async () => reads > 4);
      expect(await size("fit-badsetting")).toBe("50x30");
      expect(phone.last()).toEqual({ holder: "phone", you: true });
      expect(warn.mock.calls.filter(([m]) => String(m).includes("sizing setting couldn't be read"))).toHaveLength(1);
      expect(await b.releaseFit(phone.sub, "released")).toBe(true);
      await until(async () => (await size("fit-badsetting")) === "150x45");
    } finally { warn.mockRestore(); await b.dispose(); }
  });

  it.each(["release", "teardown", "orphan"] as const)("failed %s give-back preserves the original dimensions for the next fit", async (path) => {
    const name = `fit-retry-${path}`;
    await tmux("new-session", "-d", "-s", name, "-x", "120", "-y", "40");
    const adapter = new TmuxAdapter(exec), phone = viewer();
    const restore = adapter.restoreWindowOption.bind(adapter), resize = adapter.resizeWindow.bind(adapter);
    let fail = false;
    vi.spyOn(adapter, "restoreWindowOption").mockImplementation(async (target, option, value) => {
      if (option === "window-size" && fail) { fail = false; return { ok: false, code: "injected", message: "give-back failed" }; }
      return restore(target, option, value);
    });
    const make = () => new TerminalSessionBroker(name, adapter, { pollMs: 20, livenessMs: 60_000, fitLeaseMs: 60_000 });
    const first = make(); let next = first;
    let unblock = () => {}; let pending: Promise<boolean> | null = null;
    try {
      await first.attach(phone.sub);
      if (path === "orphan") {
        let entered!: () => void;
        const atResize = new Promise<void>((r) => { entered = r; });
        const gate = new Promise<void>((r) => { unblock = r; });
        vi.spyOn(adapter, "resizeWindow").mockImplementationOnce(async (...args) => {
          const result = await resize(...args); entered(); await gate; return result;
        });
        pending = first.fitTo(phone.sub, 46, 30, "phone");
        await atResize;
        fail = true;
        // Cancel without starting another holder: the recorded pin is released as an orphan.
        expect(await first.releaseFit(phone.sub, "released")).toBe(false);
        unblock();
        expect(await pending).toBe(false);
      } else {
        expect(await first.fitTo(phone.sub, 46, 30, "phone")).toBe(true);
        fail = true;
        if (path === "teardown") await first.dispose();
        else expect(await first.releaseFit(phone.sub, "released")).toBe(true);
      }
      expect(await size(name)).toBe("46x30");
      expect(await record(name)).not.toBe("");
      expect(await tmux("show-options", "-q", "-w", "-v", "-t", `=${name}:`, "@openrig-fit-before")).toBe("120x40");
      if (path === "teardown") { next = make(); await next.attach(phone.sub); }
      expect(await next.fitTo(phone.sub, 60, 20, "retry")).toBe(true);
      expect(await next.releaseFit(phone.sub, "released")).toBe(true);
      expect(await size(name)).toBe("120x40");
      expect(await record(name)).toBe("");
      expect(await tmux("show-options", "-q", "-w", "-v", "-t", `=${name}:`, "@openrig-fit-before")).toBe("");
    } finally {
      unblock(); await pending?.catch(() => {});
      await next.dispose(); if (next !== first) await first.dispose();
      vi.restoreAllMocks();
    }
  });

  it("successful give-back clears saved dimensions inside the window queue before a newer fit", async () => {
    const name = "fit-clear-queued";
    await tmux("new-session", "-d", "-s", name, "-x", "120", "-y", "40");
    const adapter = new TmuxAdapter(exec), first = viewer(), second = viewer();
    const restore = adapter.restoreWindowOption.bind(adapter);
    let entered!: () => void, unblock!: () => void, held = false;
    const atClear = new Promise<void>((r) => { entered = r; });
    const gate = new Promise<void>((r) => { unblock = r; });
    vi.spyOn(adapter, "restoreWindowOption").mockImplementation(async (target, option, value) => {
      if (option === "@openrig-fit-before" && value === null && !held) {
        held = true; entered(); await gate;
      }
      return restore(target, option, value);
    });
    const b = new TerminalSessionBroker(name, adapter, { pollMs: 20, livenessMs: 60_000, fitLeaseMs: 60_000 });
    let releasing: Promise<boolean> | null = null, fitting: Promise<boolean> | null = null;
    try {
      await b.attach(first.sub); await b.attach(second.sub);
      expect(await b.fitTo(first.sub, 46, 30, "first")).toBe(true);
      releasing = b.releaseFit(first.sub, "released");
      await atClear;
      expect(await ownSizing(name)).not.toBe("manual");
      fitting = b.fitTo(second.sub, 60, 20, "second");
      await sleep(30);
      expect(await size(name)).toBe("46x30"); // the new fit cannot pass the queued cleanup
      unblock();
      expect(await releasing).toBe(true); expect(await fitting).toBe(true);
      expect(await tmux("show-options", "-q", "-w", "-v", "-t", `=${name}:`, "@openrig-fit-before")).toBe("120x40");
      expect(await b.releaseFit(second.sub, "released")).toBe(true);
      expect(await size(name)).toBe("120x40");
    } finally {
      unblock(); await Promise.all([releasing, fitting]).catch(() => {});
      await b.dispose(); vi.restoreAllMocks();
    }
  });

  it("after a daemon crashed mid-fit, the next fit's give-back restores the size that fit recorded, not the phone's", async () => {
    await tmux("new-session", "-d", "-s", "fit-crash", "-x", "120", "-y", "40");
    // What a crash leaves: the window pinned at the phone's size, its record naming a holder that's gone, and the recorded size.
    await tmux("set-option", "-w", "-t", "=fit-crash:", "window-size", "manual");
    await tmux("set-option", "-w", "-t", "=fit-crash:", "@openrig-window-size-prior", "inherit 999999.1");
    await tmux("set-option", "-w", "-t", "=fit-crash:", "@openrig-fit-before", "120x40");
    await tmux("resize-window", "-t", "=fit-crash:", "-x", "46", "-y", "30");
    const b = broker("fit-crash"), phone = viewer();
    try {
      await b.attach(phone.sub);
      expect(await b.fitTo(phone.sub, 50, 20, "phone")).toBe(true);
      expect(await b.releaseFit(phone.sub, "released")).toBe(true);
      expect(await size("fit-crash")).toBe("120x40");
      expect(await record("fit-crash")).toBe("");
      expect(await tmux("show-options", "-q", "-w", "-v", "-t", "=fit-crash:", "@openrig-fit-before")).toBe("");
    } finally { await b.dispose(); }
  });
});
