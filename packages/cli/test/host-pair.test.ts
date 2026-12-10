// OPR.0.4.6.MH1 FR-6 — rig host pair <url>: the founder-simple add path.
// One pasted address, one approval on the target, done — and the
// nothing-persists guarantee on every failure leg.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { Command } from "commander";
import { hostCommand, resolvePairTimeoutMs, MAX_PAIR_TIMEOUT_MS, type DoctorDeps } from "../src/commands/host.js";
import { addHostEntry } from "../src/host-registry.js";

describe("rig host pair (OPR.0.4.6.MH1 FR-6)", () => {
  let dir: string;
  let savedHome: string | undefined;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "hostpair-"));
    savedHome = process.env.OPENRIG_HOME;
    process.env.OPENRIG_HOME = dir;
  });
  afterEach(() => {
    if (savedHome === undefined) delete process.env.OPENRIG_HOME;
    else process.env.OPENRIG_HOME = savedHome;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function capture(fn: () => Promise<void>): Promise<{ out: string[]; err: string[]; exitCode: number | undefined }> {
    return new Promise(async (resolve) => {
      const out: string[] = []; const err: string[] = [];
      const ol = console.log; const oe = console.error; const oc = process.exitCode;
      process.exitCode = undefined;
      console.log = (...a: unknown[]) => out.push(a.join(" "));
      console.error = (...a: unknown[]) => err.push(a.join(" "));
      try { await fn(); } finally { console.log = ol; console.error = oe; }
      const exitCode = process.exitCode as number | undefined;
      process.exitCode = oc;
      resolve({ out, err, exitCode });
    });
  }

  function fakeDeps(opts: {
    post?: { status: number; body: unknown };
    poll: Array<{ status: number; body: unknown }>;
  }): DoctorDeps & { postCalls: () => number; posted: unknown[] } {
    let polls = 0;
    let posts = 0;
    const posted: unknown[] = [];
    return {
      run: async () => ({ ok: true, stdout: "", stderr: "", exitCode: 0 }) as never,
      httpGet: async () => {
        const r = opts.poll[Math.min(polls, opts.poll.length - 1)]!;
        polls += 1;
        return { status: r.status, body: JSON.stringify(r.body) };
      },
      httpPost: async (_url, body) => {
        posts += 1;
        posted.push(body);
        const r = opts.post ?? { status: 200, body: { pairId: "p-1", code: "424242", approvalQitemId: "qitem-1" } };
        return { status: r.status, body: JSON.stringify(r.body) };
      },
      tcpProbe: async () => "open" as const,
      postCalls: () => posts,
      posted,
    };
  }

  function run(deps: DoctorDeps, argv: string[]) {
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(hostCommand(deps));
    return prog.parseAsync(["node", "rig", "host", ...argv]);
  }

  it.each([false, true])("approved walk: registry entry with bearer_file + a 0600 token file (json=%s)", async (json) => {
    const deps = fakeDeps({ poll: [{ status: 200, body: { status: "approved", token: "issued-bearer" } }] });
    const { out, err, exitCode } = await capture(() => run(deps, ["pair", "vps-a:7433", "--id", "vps-a", "--timeout", "10", ...(json ? ["--json"] : [])]));
    expect(exitCode).toBeUndefined();
    expect(err).toEqual([]);
    if (json) {
      expect(JSON.parse(out.join("\n"))).toMatchObject({ ok: true, entry: { id: "vps-a", transport: "http" } });
    } else {
      expect(out.join("\n")).toContain("Pairing code: 424242");
      // The person on the target answers however they like (TUI, Steering, Slack); its kernel operator, or a terminal, decides.
      expect(out.join("\n")).toContain("On the target, its person answers the pairing request in the TUI (rig tui, then attention), on Steering, or in Slack: with Approve or Deny, or in their own words. On a 0.7.11 or later target with a kernel operator, the operator reads the answer and decides (a stopped operator's answer waits for it); on a target with no kernel operator, Approve and Deny decide, and typed words are kept and the person is asked again. On an older target any typed reply approves.");
      expect(out.join("\n")).toContain("On a 0.7.11 or later target, anyone at its terminal with its operator bearer token can also decide: rig host approve 424242 (or rig host deny 424242), with OPENRIG_AUTH_BEARER_TOKEN set or --bearer <token>.");
      expect(out.join("\n")).not.toContain("On the target: rig queue update");
      expect(out.join("\n")).toContain("Paired. Host 'vps-a' registered");
      expect(out.join("\n")).toContain("rig host doctor vps-a");
      expect(out.join("\n")).toContain("rig config set feed.subscriptions.vps-a.enabled true");
    }
    expect(fs.existsSync(path.join(dir, "config.json"))).toBe(false);

    const tokenPath = path.join(dir, "secrets", "host-vps-a.token");
    expect(fs.readFileSync(tokenPath, "utf8")).toBe("issued-bearer\n");
    expect(fs.statSync(tokenPath).mode & 0o777).toBe(0o600);
    const yaml = fs.readFileSync(path.join(dir, "hosts.yaml"), "utf8");
    expect(yaml).toContain("id: vps-a");
    expect(yaml).toContain(`bearer_file: ${tokenPath}`);
    expect(yaml).not.toContain("issued-bearer");
  }, 15_000);

  it("a target that says who was asked and who reads the answer is named; one where no agent reads says why", async () => {
    const approved = [{ status: 200, body: { status: "approved", token: "issued-bearer" } }];
    const owned = fakeDeps({ post: { status: 200, body: { pairId: "p-1", code: "424242", approvalQitemId: "qitem-1", person: "alex@external", owner: "lead@rig" } }, poll: approved });
    const a = await capture(() => run(owned, ["pair", "vps-a:7433", "--id", "vps-a", "--timeout", "10"]));
    expect(a.out.join("\n")).toContain("The request went to alex@external on the target.\nlead@rig reads their answer and decides.");
    expect(a.out.join("\n")).not.toContain("On the target, its person answers the pairing request");
    fs.rmSync(path.join(dir, "hosts.yaml"), { force: true }); fs.rmSync(path.join(dir, "secrets"), { recursive: true, force: true });
    const free = fakeDeps({ post: { status: 200, body: { pairId: "p-2", code: "515151", approvalQitemId: "qitem-2", person: "alex@external", owner: null,
      noReader: "no agent reads answers on this host (no receiving agent is set in agents.operator_session, and it has no operator-agent@kernel)" } }, poll: approved });
    const b = await capture(() => run(free, ["pair", "vps-b:7433", "--id", "vps-b", "--timeout", "10"]));
    expect(b.out.join("\n")).toContain("On the target: no agent reads answers on this host (no receiving agent is set in agents.operator_session, and it has no operator-agent@kernel). The request names how to decide directly on the target.");
    // A target that couldn't tell is printed as unknown, never as "nobody reads".
    fs.rmSync(path.join(dir, "hosts.yaml"), { force: true }); fs.rmSync(path.join(dir, "secrets"), { recursive: true, force: true });
    const unknown = fakeDeps({ post: { status: 200, body: { pairId: "p-3", code: "616161", approvalQitemId: "qitem-3", person: "alex@external", owner: null,
      noReader: "OpenRig couldn't tell whether an agent reads answers on this host" } }, poll: approved });
    const c = await capture(() => run(unknown, ["pair", "vps-c:7433", "--id", "vps-c", "--timeout", "10"]));
    expect(c.out.join("\n")).toContain("On the target: OpenRig couldn't tell whether an agent reads answers on this host. The request names how to decide directly on the target.");
    expect(c.out.join("\n")).not.toContain("No agent reads answers there");
  }, 15_000);

  it("--timeout reaches the target, which keeps the request open that long", async () => {
    const deps = fakeDeps({ poll: [{ status: 200, body: { status: "denied" } }] });
    await capture(() => run(deps, ["pair", "http://vps-a:7433", "--timeout", "3600"]));
    expect(deps.posted).toEqual([expect.objectContaining({ timeoutMs: 3_600_000 })]);
  }, 15_000);

  it("a one-second wait sees an approval that is already there: the first poll comes before the target's deadline", async () => {
    // A stand-in target that honours the posted lifetime: approved inside it, expired after it.
    let postedAt = 0;
    let lifeMs = 0;
    const deps: DoctorDeps = {
      run: async () => ({ ok: true, stdout: "", stderr: "", exitCode: 0 }) as never,
      tcpProbe: async () => "open" as const,
      httpPost: async (_url, body) => {
        postedAt = Date.now();
        lifeMs = (body as { timeoutMs: number }).timeoutMs;
        return { status: 200, body: JSON.stringify({ pairId: "p-1", code: "424242", approvalQitemId: "qitem-1" }) };
      },
      httpGet: async () => ({ status: 200, body: JSON.stringify(Date.now() - postedAt > lifeMs ? { status: "expired" } : { status: "approved", token: "issued-bearer" }) }),
    };
    const { out, err, exitCode } = await capture(() => run(deps, ["pair", "vps-a:7433", "--id", "vps-a", "--timeout", "1"]));
    expect(lifeMs).toBe(1000);
    expect(err).toEqual([]);
    expect(exitCode).toBeUndefined();
    expect(out.join("\n")).toContain("Paired. Host 'vps-a' registered");
  }, 15_000);

  it("denied: loud error, exit 1, NOTHING persists", async () => {
    const deps = fakeDeps({ poll: [{ status: 200, body: { status: "denied" } }] });
    const { err, exitCode } = await capture(() => run(deps, ["pair", "http://vps-a:7433", "--timeout", "10"]));
    expect(exitCode).toBe(1);
    expect(err.join("\n")).toContain("DENIED");
    expect(err.join("\n")).toContain("Nothing was persisted");
    expect(fs.existsSync(path.join(dir, "hosts.yaml"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "secrets"))).toBe(false);
  }, 15_000);

  it("a tokenless target's structured refusal is surfaced verbatim", async () => {
    const deps = fakeDeps({
      post: { status: 409, body: { error: "pair_target_no_bearer", message: "this daemon runs without OPENRIG_AUTH_BEARER_TOKEN; pairing has no credential to issue." } },
      poll: [],
    });
    const { err, exitCode } = await capture(() => run(deps, ["pair", "vps-a:7433"]));
    expect(exitCode).toBe(1);
    expect(err.join("\n")).toContain("OPENRIG_AUTH_BEARER_TOKEN");
    expect(fs.existsSync(path.join(dir, "hosts.yaml"))).toBe(false);
  });

  it("registry-write failure AFTER approval removes the token file THIS request created (preflight/add race leg)", async () => {
    // The preflight passes on an empty registry; a conflicting entry then
    // lands DURING the approval wait (the TOCTOU window preflight cannot
    // close — addHostEntry stays authoritative). The cleanup must remove
    // only the token file this request created, and the racing entry's
    // registry state must survive untouched.
    const deps = fakeDeps({ poll: [{ status: 200, body: { status: "approved", token: "issued-bearer" } }] });
    const origGet = deps.httpGet;
    let raced = false;
    deps.httpGet = async (url, headers) => {
      if (!raced) {
        raced = true;
        expect(addHostEntry({ id: "vps-a", transport: "http", url: "http://racer:7433", bearer_env: "RACER_TOKEN" }).ok).toBe(true);
      }
      return origGet(url, headers);
    };
    const { err, exitCode } = await capture(() => run(deps, ["pair", "vps-a:7433", "--id", "vps-a", "--timeout", "10"]));
    expect(exitCode).toBe(1);
    expect(err.join("\n")).toContain("nothing persisted");
    const yaml = fs.readFileSync(path.join(dir, "hosts.yaml"), "utf8");
    expect(yaml).toContain("http://racer:7433");
    expect(yaml).not.toContain("issued-bearer");
    expect(fs.existsSync(path.join(dir, "secrets", "host-vps-a.token"))).toBe(false);
  }, 15_000);

  // B1 fixback (guard code-review 2026-07-07): failed pairs must never
  // clobber/delete pre-existing credential or registry state, and must
  // fail BEFORE the target is contacted.
  it("B1: duplicate-id re-pair fails at PREFLIGHT — registry bytes, token contents and 0600 mode preserved; target NEVER contacted", async () => {
    const secretsDir = path.join(dir, "secrets");
    const tokenPath = path.join(secretsDir, "host-vps-a.token");
    fs.mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(tokenPath, "live-credential\n", { mode: 0o600 });
    expect(addHostEntry({ id: "vps-a", transport: "http", url: "http://old-target:7433", bearer_file: tokenPath }).ok).toBe(true);
    const yamlBefore = fs.readFileSync(path.join(dir, "hosts.yaml"), "utf8");

    const deps = fakeDeps({ poll: [] });
    const { err, exitCode } = await capture(() => run(deps, ["pair", "vps-a:7433", "--id", "vps-a"]));
    expect(exitCode).toBe(1);
    expect(err.join("\n")).toContain("duplicate host id");

    expect(deps.postCalls()).toBe(0);
    expect(fs.readFileSync(path.join(dir, "hosts.yaml"), "utf8")).toBe(yamlBefore);
    expect(fs.readFileSync(tokenPath, "utf8")).toBe("live-credential\n");
    expect(fs.statSync(tokenPath).mode & 0o777).toBe(0o600);
  });

  it("#3269: an id a pull receiver holds fails at PREFLIGHT — no token file written, target NEVER contacted", async () => {
    const yaml = "hosts:\n  - id: vps-a\n    queue_delivery: pull\n";
    fs.writeFileSync(path.join(dir, "hosts.yaml"), yaml);

    const deps = fakeDeps({ poll: [] });
    const { err, exitCode } = await capture(() => run(deps, ["pair", "vps-a:7433", "--id", "vps-a"]));
    expect(exitCode).toBe(1);
    expect(err.join("\n")).toContain("cannot pair as 'vps-a'");
    expect(err.join("\n")).toContain("duplicate host id 'vps-a'");

    expect(deps.postCalls()).toBe(0);
    expect(fs.existsSync(path.join(dir, "secrets", "host-vps-a.token"))).toBe(false);
    expect(fs.readFileSync(path.join(dir, "hosts.yaml"), "utf8")).toBe(yaml);
  });

  it("B1: a pre-existing token file at the derived path rejects the pair before target contact — file untouched", async () => {
    const secretsDir = path.join(dir, "secrets");
    const tokenPath = path.join(secretsDir, "host-vps-a.token");
    fs.mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(tokenPath, "stale-but-not-ours-to-delete\n", { mode: 0o600 });

    const deps = fakeDeps({ poll: [] });
    const { err, exitCode } = await capture(() => run(deps, ["pair", "vps-a:7433"]));
    expect(exitCode).toBe(1);
    expect(err.join("\n")).toContain("never overwritten");

    expect(deps.postCalls()).toBe(0);
    expect(fs.readFileSync(tokenPath, "utf8")).toBe("stale-but-not-ours-to-delete\n");
    expect(fs.statSync(tokenPath).mode & 0o777).toBe(0o600);
    expect(fs.existsSync(path.join(dir, "hosts.yaml"))).toBe(false);
  });

  it("empty-ls hint teaches pair FIRST (FR-6 front-door AC)", async () => {
    const deps = fakeDeps({ poll: [] });
    const { out } = await capture(() => run(deps, ["list"]));
    const text = out.join("\n");
    expect(text).toContain("rig host pair <url>");
    expect(text.indexOf("rig host pair")).toBeLessThan(text.indexOf("rig host add"));
  });

  // rev1-r1 D: the client-side TIMEOUT walk — deny was walked end-to-end,
  // timeout only server-side; this pins the client's nothing-persists leg.
  it("R1-D: approval timeout on the client persists NOTHING (no registry entry, no token file)", async () => {
    const deps = fakeDeps({ poll: [{ status: 200, body: { status: "pending", code: "424242" } }] });
    const { err, exitCode } = await capture(() => run(deps, ["pair", "vps-a:7433", "--id", "vps-a", "--timeout", "1"]));
    expect(exitCode).toBe(1);
    expect(err.join("\n")).toContain("no approval arrived before the timeout");
    expect(err.join("\n")).toContain("Nothing was persisted");
    expect(fs.existsSync(path.join(dir, "hosts.yaml"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "secrets"))).toBe(false);
  }, 15_000);

  // The poll wait must be BOUNDED, not refused. A non-finite or overflowing
  // --timeout (Infinity, 1e999, 1e306) would otherwise make the deadline
  // `Date.now() + Infinity`, so when the target stops answering and polls keep
  // failing, the retry loop never exits. Values that work today (blank, 0, -5)
  // keep their current wait.
  it("preserves today's accepted --timeout values", () => {
    expect(resolvePairTimeoutMs(undefined)).toBe(600_000); // 600 s default
    expect(resolvePairTimeoutMs("")).toBe(600_000);        // blank → default
    expect(resolvePairTimeoutMs("0")).toBe(600_000);       // 0 → default
    expect(resolvePairTimeoutMs("-5")).toBe(1_000);        // negative → 1 s floor
    expect(resolvePairTimeoutMs("30")).toBe(30_000);
    expect(resolvePairTimeoutMs("600")).toBe(600_000);
  });

  it("bounds a non-finite or overflowing --timeout so the wait cannot be infinite", () => {
    expect(resolvePairTimeoutMs("Infinity")).toBe(MAX_PAIR_TIMEOUT_MS);
    expect(resolvePairTimeoutMs("1e999")).toBe(MAX_PAIR_TIMEOUT_MS);
    expect(resolvePairTimeoutMs("1e306")).toBe(MAX_PAIR_TIMEOUT_MS);
    expect(Number.isFinite(resolvePairTimeoutMs("Infinity"))).toBe(true);
  });

  it("still pairs with a huge --timeout — it is bounded, not refused", async () => {
    const deps = fakeDeps({ poll: [{ status: 200, body: { status: "approved", token: "issued-bearer" } }] });
    const { exitCode } = await capture(() => run(deps, ["pair", "vps-a:7433", "--id", "vps-a", "--timeout", "Infinity"]));
    expect(exitCode).toBeUndefined();
    expect(deps.postCalls()).toBe(1);
    expect(fs.existsSync(path.join(dir, "hosts.yaml"))).toBe(true);
  }, 15_000);

  // rev1-r2 B1: path-bearing ids die at the registry-door preflight —
  // they must never reach the token-path join, let alone the target.
  it("B1 (rev1-r2): a path-bearing --id is rejected at preflight; target never contacted, nothing written", async () => {
    const deps = fakeDeps({ poll: [] });
    const { err, exitCode } = await capture(() => run(deps, ["pair", "vps-a:7433", "--id", "../escape"]));
    expect(exitCode).toBe(1);
    expect(err.join("\n")).toContain("not a valid host id");
    expect(deps.postCalls()).toBe(0);
    expect(fs.existsSync(path.join(dir, "secrets"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "hosts.yaml"))).toBe(false);
  });

  // rev1-r2 B3: the token write is exclusive-create ("wx") — a file that
  // appears DURING the approval wait is never overwritten or deleted.
  it("B3 (rev1-r2): a token file appearing during the approval wait is refused — contents preserved, nothing else persists", async () => {
    const tokenPath = path.join(dir, "secrets", "host-vps-a.token");
    const deps = fakeDeps({ poll: [{ status: 200, body: { status: "approved", token: "issued-bearer" } }] });
    const origGet = deps.httpGet;
    let planted = false;
    deps.httpGet = async (url, headers) => {
      if (!planted) {
        planted = true;
        fs.mkdirSync(path.dirname(tokenPath), { recursive: true, mode: 0o700 });
        fs.writeFileSync(tokenPath, "winner-credential\n", { mode: 0o600 });
      }
      return origGet(url, headers);
    };
    const { err, exitCode } = await capture(() => run(deps, ["pair", "vps-a:7433", "--id", "vps-a", "--timeout", "10"]));
    expect(exitCode).toBe(1);
    expect(err.join("\n")).toContain("refusing to overwrite");
    expect(fs.readFileSync(tokenPath, "utf8")).toBe("winner-credential\n");
    expect(fs.existsSync(path.join(dir, "hosts.yaml"))).toBe(false);
  }, 15_000);

  // QA2 fixback: the PRD/proof contract spells the verb `rig host ls` —
  // the alias must resolve to the SAME list behavior, --json included.
  // A target behind a sign-in door admits only a request carrying its pass (Openrig-Door-Pass), kept current in a
  // headers file by the person's renewer. The file is checked before the target is contacted, read again for each request, sent on
  // both pairing requests (never after a redirect), and kept on the new entry.
  it("--headers-file: its headers go on the request and every poll (read each time), no redirect is followed, and the entry keeps it", async () => {
    const file = path.join(dir, "door.headers");
    fs.writeFileSync(file, "Openrig-Door-Pass: pass-one\n", { mode: 0o600 });
    const seen: Array<{ kind: string; url?: string; headers?: Record<string, string>; redirect?: string }> = [];
    let polls = 0;
    const deps: DoctorDeps = {
      run: async () => ({ ok: true, stdout: "", stderr: "", exitCode: 0 }) as never,
      tcpProbe: async () => "open" as const,
      httpPost: async (_url, _body, headers, redirect) => { seen.push({ kind: "post", headers, redirect }); return { status: 200, body: JSON.stringify({ pairId: "p-1", code: "424242" }) }; },
      httpGet: async (url, headers, redirect) => {
        seen.push({ kind: "get", url, headers, redirect });
        if (!url.includes("/api/hosts/pair-request/")) return { status: 200, body: JSON.stringify({ ok: true }) };
        polls += 1;
        if (polls === 1) { fs.writeFileSync(file, "Openrig-Door-Pass: pass-two\n"); return { status: 200, body: JSON.stringify({ status: "pending" }) }; }
        return { status: 200, body: JSON.stringify({ status: "approved", token: "issued-bearer" }) };
      },
    };
    const { err, exitCode } = await capture(() => run(deps, ["pair", "door-a:8443", "--id", "door-a", "--timeout", "10", "--headers-file", file]));
    expect(exitCode).toBeUndefined(); expect(err).toEqual([]);
    expect(seen.slice(0, 3).map((x) => [x.kind, x.headers?.["Openrig-Door-Pass"], x.redirect])).toEqual([["post", "pass-one", "manual"], ["get", "pass-one", "manual"], ["get", "pass-two", "manual"]]);
    // Then pairing's identity check reads the new entry (doctor's legs, starting at its /healthz): the entry's own door pass goes
    // with each read, and no redirect is followed.
    const identityReads = seen.slice(3);
    expect(identityReads[0]?.url).toBe("http://door-a:8443/healthz");
    expect(identityReads.every((x) => x.headers?.["Openrig-Door-Pass"] === "pass-two" && x.redirect === "manual")).toBe(true);
    expect(fs.readFileSync(path.join(dir, "hosts.yaml"), "utf8")).toContain(`headers_file: ${file}`);
  }, 15_000);

  it("--headers-file: a relative path or an unreadable/invalid file is refused before the target is contacted; a redirect stops it with nothing persisted", async () => {
    const deps = fakeDeps({ poll: [{ status: 200, body: { status: "approved", token: "issued-bearer" } }] });
    const rel = await capture(() => run(deps, ["pair", "door-a:8443", "--id", "door-a", "--headers-file", "door.headers"]));
    expect(rel.exitCode).toBe(1); expect(rel.err.join("\n")).toContain("--headers-file needs an absolute path");
    const missing = await capture(() => run(deps, ["pair", "door-a:8443", "--id", "door-a", "--headers-file", path.join(dir, "nope.headers")]));
    expect(missing.exitCode).toBe(1); expect(missing.err.join("\n")).toContain("not readable");
    const bad = path.join(dir, "bad.headers"); fs.writeFileSync(bad, "Authorization: Bearer x\n");
    const owned = await capture(() => run(deps, ["pair", "door-a:8443", "--id", "door-a", "--headers-file", bad]));
    expect(owned.exitCode).toBe(1); expect(owned.err.join("\n")).toContain("can't set Authorization");
    expect(deps.postCalls()).toBe(0);
    const ok = path.join(dir, "ok.headers"); fs.writeFileSync(ok, "Openrig-Door-Pass: p\n");
    const redirected: DoctorDeps = { ...fakeDeps({ poll: [] }), httpPost: async () => ({ status: 302, body: "" }) };
    const r = await capture(() => run(redirected, ["pair", "door-a:8443", "--id", "door-a", "--headers-file", ok]));
    expect(r.exitCode).toBe(1); expect(r.err.join("\n")).toContain("not followed");
    expect(fs.existsSync(path.join(dir, "hosts.yaml"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "secrets", "host-door-a.token"))).toBe(false);
    // The file goes unreadable while waiting for the approval: it stops at once with the reader's words, never a timeout.
    const gone = path.join(dir, "gone.headers"); fs.writeFileSync(gone, "Openrig-Door-Pass: p\n");
    const pollThenGone: DoctorDeps = { ...fakeDeps({ poll: [] }), httpGet: async () => { fs.rmSync(gone); return { status: 200, body: JSON.stringify({ status: "pending" }) }; } };
    const g = await capture(() => run(pollThenGone, ["pair", "door-a:8443", "--id", "door-a", "--timeout", "600", "--headers-file", gone]));
    expect(g.exitCode).toBe(1);
    expect(g.err.join("\n")).toContain("the headers file stopped being usable while waiting");
    expect(g.err.join("\n")).not.toContain("before the timeout");
  }, 15_000);

  it("rig host ls is a working alias of list (PRD FR-3 contract spelling), --json preserved", async () => {
    const deps = fakeDeps({ poll: [{ status: 200, body: { status: "approved", token: "issued-bearer" } }] });
    await capture(() => run(deps, ["pair", "vps-a:7433", "--id", "vps-a", "--timeout", "10"]));

    const human = await capture(() => run(fakeDeps({ poll: [] }), ["ls"]));
    expect(human.exitCode).toBeUndefined();
    expect(human.out.join("\n")).toContain("vps-a");

    const json = await capture(() => run(fakeDeps({ poll: [] }), ["ls", "--json"]));
    expect(json.exitCode).toBeUndefined();
    const rows = JSON.parse(json.out.join("")) as Array<{ id: string; selected: boolean; status: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe("vps-a");
    expect(rows[0]).toHaveProperty("selected");
    expect(rows[0]).toHaveProperty("status");
  }, 20_000);
});
