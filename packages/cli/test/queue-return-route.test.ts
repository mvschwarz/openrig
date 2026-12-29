import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queueCommand, type QueueDeps } from "../src/commands/queue.js";

// `rig queue create --return-route`: a session with no address of its own can hand over a goal with `auto`, and the CLI prints
// the address OpenRig issued and how to read the team's questions there. Without the flag, create is unchanged.
describe("queue create --return-route", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const saved = { session: process.env.OPENRIG_SESSION_NAME, rigged: process.env.RIGGED_SESSION_NAME, pane: process.env.TMUX_PANE,
    node: process.env.OPENRIG_NODE_ID, riggedNode: process.env.RIGGED_NODE_ID };
  let posted: Array<Record<string, unknown>>;
  let stderr: string[];
  let exit: typeof process.exitCode;
  beforeEach(() => {
    // Keep asserting the exact POSIX receipt on all test hosts.
    Object.defineProperty(process, "platform", { value: "linux" });
    delete process.env.OPENRIG_SESSION_NAME; delete process.env.RIGGED_SESSION_NAME; delete process.env.TMUX_PANE;
    delete process.env.OPENRIG_NODE_ID; delete process.env.RIGGED_NODE_ID; // run from inside a seat, these would make every create a seat's
    posted = []; stderr = []; exit = process.exitCode;
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { stderr.push(args.join(" ")); });
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });
  afterEach(() => {
    Object.defineProperty(process, "platform", platform);
    vi.restoreAllMocks();
    process.exitCode = exit;
    for (const [key, value] of [["OPENRIG_SESSION_NAME", saved.session], ["RIGGED_SESSION_NAME", saved.rigged], ["TMUX_PANE", saved.pane],
      ["OPENRIG_NODE_ID", saved.node], ["RIGGED_NODE_ID", saved.riggedNode]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const deps = (route: string | null, advisories?: unknown[]): QueueDeps => ({
    lifecycleDeps: { readFile: () => null, exists: () => false, fetch: async () => ({ ok: true }) } as QueueDeps["lifecycleDeps"],
    clientFactory: () => ({
      post: async (_url: string, body: Record<string, unknown>) => {
        posted.push(body);
        return { status: 201, data: { qitemId: body.qitemId, sourceSession: route ?? body.sourceSession, destinationSession: body.destinationSession,
          state: "pending", body: body.body, ...(route ? { returnRoute: route, returnRouteBasis: "issued-actor" } : {}),
          ...(advisories ? { advisories } : {}) } };
      },
    }) as unknown as ReturnType<QueueDeps["clientFactory"]>,
  });
  const create = (d: QueueDeps, extra: string[]) => queueCommand(d).parseAsync(["create", "--destination", "operator-agent@kernel",
    "--body", "Goal: add word counts", "--summary", "the goal", "--no-nudge", ...extra], { from: "user" });
  // The receipt's answer advice is conditional: only a person's conversation gets the answer's return when it closes a question.
  const answerLine = "If this address is the person's conversation, record their answer to a question that arrives there by closing it, with the "
    + "same OPENRIG_SESSION_NAME in front (a seat's permission ask there is decided with rig seat decide-permission instead): rig queue update <id> "
    + "--state done --closure-reason no-follow-on --resolution-file <a file holding their words>";
  const routeLines = () => stderr.filter(l => l.startsWith("Return route: ") || l.startsWith("If this address is the person's conversation"));
  // The background wait: rig queue wait naming this request, which ends on new work and when someone else closes a task taken
  // or sent here (an answer given in Studio to a question this conversation claimed; a seat's answer closing this request),
  // and prints the next wait naming those tasks.
  const waitLine = " Where your app wakes you when a background command ends, start this wait in the background now. It ends on any "
    + "pending task there, so claim each one it brings first (claiming isn't answering). It also ends when someone else closes a task you "
    + "took or sent, this one included (a seat answers a request by closing it, and the person can answer a question in Studio): read "
    + "that task with rig queue show <id> --full and tell them what was recorded "
    + "there and by whom, instead of asking again. After you handle what it brought, start the next wait it printed, at the same address. "
    + "Keep it with the openrig plugin too (its hooks check only for two hours after each Claude Code turn): ";
  // A conversation nothing wakes between turns hears that limit once, plainly, with no promise of delivery in the background.
  const noWakeLine = "If this is the person's conversation, your app doesn't wake you when a background command ends (Codex doesn't) and no "
    + "openrig plugin is working here, tell them once, now: you can collect the team's questions while you're working in a turn, but nothing "
    + "wakes this conversation between turns, so a question that comes later waits until they next write. Don't promise delivery in the background.";

  it("auto needs no address of its own: it sends the request without a source and prints the issued address", async () => {
    await create(deps("conversation-3f2a9c1b7e44@kernel"), ["--return-route", "auto"]);
    expect(posted).toHaveLength(1);
    const wire = JSON.parse(JSON.stringify(posted[0])); // what the client sends
    expect(wire).toMatchObject({ returnRoute: "auto" });
    expect(wire).not.toHaveProperty("sourceSession");
    const line = stderr.find(l => l.startsWith("Return route: conversation-3f2a9c1b7e44@kernel."));
    expect(line).toContain("OPENRIG_SESSION_NAME='conversation-3f2a9c1b7e44@kernel' rig queue list --owned --state pending,in-progress");
    expect(line).toContain("in front of your other queue commands for this work");
  });

  // Slice 15: the handover line, as proven in place: check the address at each wake, first, and start the wait where the app
  // wakes on a background command's end, unless the openrig plugin's hooks already bring the tasks (#3964 O1).
  it("auto's route line says to check that address first at each wake, and gives the background wait", async () => {
    await create(deps("conversation-3f2a9c1b7e44@kernel"), ["--return-route", "auto"]);
    expect(stderr.filter(l => l.startsWith("Return route: "))).toEqual(["Return route: conversation-3f2a9c1b7e44@kernel. This work's questions "
      + "and its seats' prompts (not choice dialogs) come there as tasks. At each wake, before anything else, check that address first: "
      + "OPENRIG_SESSION_NAME='conversation-3f2a9c1b7e44@kernel' rig queue list --owned --state pending,in-progress, and put "
      + "OPENRIG_SESSION_NAME='conversation-3f2a9c1b7e44@kernel' in front of your other queue commands for this work." + waitLine
      + `OPENRIG_SESSION_NAME='conversation-3f2a9c1b7e44@kernel' rig queue wait --claimed ${String(posted[0]!.qitemId)}`]);
    expect(routeLines().at(-1)).toBe(answerLine);
  });

  // PowerShell reads a bare < as an operator, so the Windows receipt quotes the answer file's placeholder as it quotes the id. This
  // checks the text on every host; the PowerShell run below executes it on Windows.
  it("on Windows the receipt's close quotes the answer file's placeholder, as it quotes the id", async () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    await create(deps("conversation-3f2a9c1b7e44@kernel"), ["--return-route", "auto"]);
    const close = routeLines().at(-1)!.split("instead): ")[1]!;
    expect(close).toContain("rig queue update '<id>' --state done --closure-reason no-follow-on --resolution-file '<a file holding their words>'");
    expect(close).not.toContain("--resolution-file <");
  });

  it.runIf(platform.value === "win32")("runs the receipt's commands in Windows PowerShell and restores the session", async () => {
    Object.defineProperty(process, "platform", platform);
    const route = "conversation-3f2a9c1b7e44@kernel";
    await create(deps(route), ["--return-route", "auto"]);
    const [routeLine, closeLine] = routeLines();
    const check = routeLine!.split("check that address first: ")[1]!.split(". Use the same PowerShell wrapper")[0]!;
    const wait = routeLine!.split("after each Claude Code turn): ")[1]!;
    const fixture = mkdtempSync(join(tmpdir(), "openrig-return-route-"));
    // The answer goes in a real file, and the receipt's file placeholder becomes that file's path inside its quotes.
    const answerFile = join(fixture, "answer.txt");
    const close = closeLine!.split("instead): ")[1]!.replace("<id>", "qitem-answer").replace("<a file holding their words>", answerFile);
    const script = [
      "$ErrorActionPreference = 'Stop'",
      "if ($PSVersionTable.PSVersion.ToString() -notlike '5.1.*') { throw 'Expected Windows PowerShell 5.1' }",
      "$env:OPENRIG_SESSION_NAME = 'original@kernel'",
      "function rig {",
      "  [Console]::WriteLine((ConvertTo-Json -InputObject (@($env:OPENRIG_SESSION_NAME) + $args) -Compress))",
      // The file the close names reaches rig as one argument and can be read: print what it holds.
      "  $file = [Array]::IndexOf($args, '--resolution-file')",
      "  if ($file -ge 0) { [Console]::WriteLine((Get-Content -Raw -LiteralPath $args[$file + 1])) }",
      "  if ($env:OPENRIG_TEST_FAIL -eq '1') { rig-native.cmd; return }",
      "  cmd.exe /d /c exit 0",
      "}",
      check,
      "$env:OPENRIG_SESSION_NAME",
      "Remove-Item Env:OPENRIG_SESSION_NAME",
      wait,
      "if (Test-Path Env:OPENRIG_SESSION_NAME) { throw 'Wait leaked its route' }",
      close,
      "if (Test-Path Env:OPENRIG_SESSION_NAME) { throw 'Close leaked its route' }",
      "$env:OPENRIG_TEST_FAIL = '1'",
      "$env:OPENRIG_SESSION_NAME = 'original@kernel'",
      `try { ${close}; throw 'Close succeeded despite native failure' } catch { if ($_.Exception.Message -ne 'rig exited with code 7') { throw } }`,
      "if ($env:OPENRIG_SESSION_NAME -ne 'original@kernel') { throw 'Failed close leaked its route' }",
      "if ($ErrorActionPreference -ne 'Stop') { throw 'Caller preference changed' }",
      "Remove-Item Env:OPENRIG_SESSION_NAME",
      "function rig { throw 'Rig failed' }",
      `try { ${check} } catch { if ($_.Exception.Message -ne 'Rig failed') { throw } }`,
      "if (Test-Path Env:OPENRIG_SESSION_NAME) { throw 'Failed check leaked its route' }",
    ].join("\n");
    let lines: string[];
    try {
      writeFileSync(answerFile, "Yes, proceed");
      writeFileSync(join(fixture, "rig-native.cmd"), "@echo off\r\nif \"%~1\"==\"stderr\" echo daemon unavailable 1>&2\r\nexit /b 7\r\n");
      const result = spawnSync("powershell.exe", [
        "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64"),
      ], {
        encoding: "utf8", timeout: 15000, env: { ...process.env, PATH: fixture + delimiter + process.env.PATH },
      });
      if (result.error) throw result.error;
      expect(result.status, result.stderr).toBe(0);
      lines = result.stdout.trim().split(/\r?\n/);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
    // The wait is one rig queue wait at the route: it waits and reads in rig itself, so the receipt's command has no loop.
    const closed = JSON.stringify([route, "queue", "update", "qitem-answer", "--state", "done", "--closure-reason", "no-follow-on", "--resolution-file", answerFile]);
    expect(lines).toEqual([
      JSON.stringify([route, "queue", "list", "--owned", "--state", "pending,in-progress"]),
      "original@kernel",
      JSON.stringify([route, "queue", "wait", "--claimed", String(posted[0]!.qitemId)]),
      closed, "Yes, proceed",
      closed, "Yes, proceed",
    ]);
  });

  // Slice 15: the record the openrig plugin's hooks read. Only an issued address on this host's daemon is recorded with the
  // conversation's key; no key, no tag.
  it("auto records this conversation's key beside the issued address, after the tags it was given", async () => {
    const key = vi.fn(() => "claude:1a2b3c4d.5000:4242");
    await create({ ...deps("conversation-3f2a9c1b7e44@kernel"), conversationKey: key }, ["--return-route", "auto", "--tags", "mission:m"]);
    expect(JSON.parse(JSON.stringify(posted[0])).tags).toEqual(["mission:m", "conversation-key:claude:1a2b3c4d.5000:4242"]);
    expect(key).toHaveBeenCalledTimes(1);
  });

  // An OpenRig seat that asks for auto (an operator handing a team its goal) would get an address no conversation reads: the openrig
  // plugin's hooks exit in a seat, and nothing wakes a seat there, so the team's questions would wait unseen. The task goes without a
  // route, and the seat is told where a question for the person goes.
  it("in an OpenRig seat, auto sends no route and says where a question for the person goes", async () => {
    for (const [session, node] of [["operator@kernel", "01NODE"], ["dev-build@starter", undefined]] as const) {
      posted = []; stderr = [];
      process.env.OPENRIG_SESSION_NAME = session;
      if (node) process.env.OPENRIG_NODE_ID = node; else delete process.env.OPENRIG_NODE_ID;
      const key = vi.fn(() => "claude:1a2b3c4d.5000:4242");
      await create({ ...deps(null), conversationKey: key }, ["--return-route", "auto"]);
      expect(posted, session).toHaveLength(1);
      const wire = JSON.parse(JSON.stringify(posted[0]));
      expect(wire, session).not.toHaveProperty("returnRoute");
      expect(wire, session).not.toHaveProperty("tags");
      expect(key).not.toHaveBeenCalled();
      expect(stderr.filter(l => l.startsWith("Return route: ")), session).toEqual([]);
      expect(stderr.find(l => l.startsWith("--return-route auto wasn't used")), session)
        .toContain("rig queue create --destination <their id>@external --human-intent decision");
    }
    // A person's conversation that names its own issued address, as its route line says, isn't a seat: auto is kept.
    posted = []; stderr = [];
    delete process.env.OPENRIG_NODE_ID;
    process.env.OPENRIG_SESSION_NAME = "conversation-3f2a9c1b7e44@kernel";
    await create(deps("conversation-3f2a9c1b7e44@kernel"), ["--return-route", "auto"]);
    expect(JSON.parse(JSON.stringify(posted[0]))).toMatchObject({ returnRoute: "auto" });
    expect(stderr.some(l => l.startsWith("--return-route auto wasn't used"))).toBe(false);
  });

  // #3964 review F1: only OpenRig sets the key. One given with --tags (another conversation's, copied off a row) is dropped,
  // never refused; with auto, the derived one is the only key the create carries.
  it("drops a conversation key given with --tags and records only the one it derived", async () => {
    const given = "conversation-key:claude:1a2b3c4d.6000:5151";
    await create({ ...deps("conversation-3f2a9c1b7e44@kernel"), conversationKey: () => "claude:1a2b3c4d.5000:4242" },
      ["--return-route", "auto", "--tags", `mission:m,${given}`]);
    expect(JSON.parse(JSON.stringify(posted[0])).tags).toEqual(["mission:m", "conversation-key:claude:1a2b3c4d.5000:4242"]);
    // No key derived, or no auto: the given one is still dropped, and the create goes on with its other tags.
    await create({ ...deps("conversation-3f2a9c1b7e44@kernel"), conversationKey: () => null }, ["--return-route", "auto", "--tags", `mission:m,${given}`]);
    process.env.OPENRIG_SESSION_NAME = "front@kernel";
    await create(deps(null), ["--tags", given]);
    expect(posted).toHaveLength(3);
    expect(JSON.parse(JSON.stringify(posted[1])).tags).toEqual(["mission:m"]);
    expect(JSON.parse(JSON.stringify(posted[2]))).not.toHaveProperty("tags");
  });

  it("handoff and handoff-and-complete drop a conversation key given with --tags, since the next item keeps the work's issued address", async () => {
    process.env.OPENRIG_SESSION_NAME = "lead@starter";
    for (const verb of ["handoff", "handoff-and-complete"]) {
      posted = [];
      await queueCommand(deps(null)).parseAsync([verb, "qitem-goal", "--to", "dev-build@starter", "--summary", "the fix",
        "--tags", "mission:m,conversation-key:claude:1a2b3c4d.6000:5151", "--no-nudge"], { from: "user" });
      expect(JSON.parse(JSON.stringify(posted[0])).tags, verb).toEqual(["mission:m"]);
      posted = [];
      // Only a key given: the next item keeps the work's own tags, as with no --tags.
      await queueCommand(deps(null)).parseAsync([verb, "qitem-goal", "--to", "dev-build@starter", "--summary", "the fix",
        "--tags", "conversation-key:claude:1a2b3c4d.6000:5151", "--no-nudge"], { from: "user" });
      expect(JSON.parse(JSON.stringify(posted[0])), verb).not.toHaveProperty("tags");
    }
  });

  it("records no key when none can be derived, without auto, or on another host's daemon", async () => {
    // The control: a derivable key on a local auto create is recorded, so the absences below aren't vacuous.
    await create({ ...deps("conversation-3f2a9c1b7e44@kernel"), conversationKey: () => "claude:1a2b3c4d.5000:4242" }, ["--return-route", "auto"]);
    expect(JSON.parse(JSON.stringify(posted[0])).tags).toEqual(["conversation-key:claude:1a2b3c4d.5000:4242"]);
    await create({ ...deps("conversation-3f2a9c1b7e44@kernel"), conversationKey: () => null }, ["--return-route", "auto"]);
    expect(JSON.parse(JSON.stringify(posted[1]))).not.toHaveProperty("tags");
    const key = vi.fn(() => "claude:1a2b3c4d.5000:4242");
    process.env.OPENRIG_SESSION_NAME = "front@kernel";
    await create({ ...deps("front@kernel"), conversationKey: key }, ["--return-route", "self"]);
    await create({ ...deps(null), conversationKey: key }, []);
    await create({ ...deps("conversation-3f2a9c1b7e44@kernel@host-a"), conversationKey: key }, ["--return-route", "auto", "--host", "host-b"]);
    expect(posted).toHaveLength(5);
    for (const sent of posted.slice(2)) expect(JSON.parse(JSON.stringify(sent))).not.toHaveProperty("tags");
    expect(key).not.toHaveBeenCalled();
  });

  it("without the flag, or with self, a session with no address still needs one, as before", async () => {
    for (const extra of [[], ["--return-route", "self"]]) {
      process.exitCode = undefined;
      await create(deps(null), extra);
      expect(process.exitCode).toBe(1);
    }
    expect(posted).toEqual([]);
    expect(stderr.some(l => l.includes("--source is required"))).toBe(true);
  });

  it.each(["create", "handoff", "handoff-and-complete"] as const)("%s says so when the route wasn't carried to another host", async verb => {
    const message = "The return route front@kernel wasn't carried: this daemon doesn't know its own host id.";
    const d: QueueDeps = {
      lifecycleDeps: { readFile: () => null, exists: () => false, fetch: async () => ({ ok: true }) } as QueueDeps["lifecycleDeps"],
      clientFactory: () => ({
        post: async (_url: string, body: Record<string, unknown>) => {
          posted.push(body);
          const row = { qitemId: "qitem-x", sourceSession: "front@kernel", destinationSession: "dev-build@starter", state: "pending", body: "goal" };
          const advisories = [{ code: "return_route_not_carried", message }];
          return { status: 201, data: verb === "create" ? { ...row, advisories } : { closed: { ...row, state: "handed-off" }, created: row, advisories } };
        },
      }) as unknown as ReturnType<QueueDeps["clientFactory"]>,
    };
    process.env.OPENRIG_SESSION_NAME = "front@kernel";
    await queueCommand(d).parseAsync(verb === "create"
      ? ["create", "--destination", "dev-build@starter", "--body", "goal", "--summary", "goal", "--return-route", "self", "--host", "host-b", "--no-nudge"]
      : [verb, "qitem-x", "--to", "dev-build@starter", "--host", "host-b", "--no-nudge"], { from: "user" });
    expect(stderr).toContain(`Warning: ${message}`);
  });

  it("a route on another host than the work's is recorded, and the receipt doesn't promise its prompts there; a local route's receipt is unchanged", async () => {
    const respond = (returnRoute: string): QueueDeps => ({
      lifecycleDeps: { readFile: () => null, exists: () => false, fetch: async () => ({ ok: true }) } as QueueDeps["lifecycleDeps"],
      clientFactory: () => ({
        post: async (_url: string, body: Record<string, unknown>) => {
          posted.push(body);
          return { status: 201, data: { qitemId: "qitem-x", sourceSession: "front@kernel@host-a", destinationSession: "dev-build@starter",
            state: "pending", body: "goal", returnRoute, returnRouteBasis: "caller" } };
        },
      }) as unknown as ReturnType<QueueDeps["clientFactory"]>,
    });
    const run = (d: QueueDeps, extra: string[]) => queueCommand(d).parseAsync(["create", "--destination", "dev-build@starter", "--body", "goal",
      "--summary", "goal", "--return-route", "self", "--no-nudge", ...extra], { from: "user" });
    process.env.OPENRIG_SESSION_NAME = "front@kernel";
    // Created on host-b: the route that host stored names this host, and host-b doesn't send prompts to another host.
    await run(respond("front@kernel@host-a"), ["--host", "host-b"]);
    expect(stderr.filter(l => l.startsWith("Return route: "))).toEqual(["Return route: front@kernel@host-a is recorded with this work. It names a "
      + "conversation on another host, and the work's host sends prompts only to a route on its own host: this work's questions and its seats' "
      + "prompts follow their usual path."]);
    expect(routeLines()).toHaveLength(1); // a route on another host gets no answer advice
    // Created here, with this host's route: the receipt is as before.
    stderr = [];
    await run(respond("front@kernel"), []);
    expect(stderr.filter(l => l.startsWith("Return route: "))).toEqual(["Return route: front@kernel. This work's questions and its seats' prompts "
      + "(not choice dialogs) come there as tasks. At each wake, before anything else, check that address first: "
      + "OPENRIG_SESSION_NAME='front@kernel' rig queue list --owned --state pending,in-progress." + waitLine
      + "OPENRIG_SESSION_NAME='front@kernel' rig queue wait --claimed qitem-x"]);
    // An ordinary seat naming itself gets the answer advice only under its condition: it isn't the person's conversation.
    expect(routeLines().slice(1)).toEqual([answerLine]);
  });

  it("prints a host-qualified return route for a parked create", async () => {
    const d: QueueDeps = {
      lifecycleDeps: { readFile: () => null, exists: () => false, fetch: async () => ({ ok: true }) } as QueueDeps["lifecycleDeps"],
      clientFactory: () => ({
        post: async (_url: string, body: Record<string, unknown>) => {
          posted.push(body);
          return { status: 201, data: {
            qitemId: String(body.qitemId), sourceSession: "front@kernel@host-a", destinationSession: body.destinationSession,
            state: "blocked", blockedOn: "external:deploy", body: body.body, parkWarning: null,
            returnRoute: "front@kernel@host-a", returnRouteBasis: "caller",
          } };
        },
      }) as unknown as ReturnType<QueueDeps["clientFactory"]>,
    };
    process.env.OPENRIG_SESSION_NAME = "front@kernel";
    await create(d, ["--return-route", "front@kernel@host-a", "--blocked-on", "external:deploy", "--host", "host-b"]);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ returnRoute: "front@kernel@host-a", blockedOn: "external:deploy", nudge: false });
    expect(stderr.filter(line => line.startsWith("Return route: "))).toEqual(["Return route: front@kernel@host-a is recorded with this work. It names a "
      + "conversation on another host, and the work's host sends prompts only to a route on its own host: this work's questions and its seats' "
      + "prompts follow their usual path."]);
    expect(routeLines()).toHaveLength(1);
  });

  it("a local create whose named route is a registered person's prints the daemon's reason and no route line", async () => {
    const message = "The return route sam@kernel wasn't kept: it's a registered person's address, and a person is reached through the gateway, not a return route.";
    const d: QueueDeps = {
      lifecycleDeps: { readFile: () => null, exists: () => false, fetch: async () => ({ ok: true }) } as QueueDeps["lifecycleDeps"],
      clientFactory: () => ({
        post: async (_url: string, body: Record<string, unknown>) => {
          posted.push(body);
          return { status: 201, data: { qitemId: "qitem-x", sourceSession: "front@kernel", destinationSession: body.destinationSession, state: "pending",
            body: body.body, tags: ["return-route-not-carried"], advisories: [{ code: "return_route_not_carried", message }] } };
        },
      }) as unknown as ReturnType<QueueDeps["clientFactory"]>,
    };
    process.env.OPENRIG_SESSION_NAME = "front@kernel";
    await create(d, ["--return-route", "sam@kernel"]);
    expect(JSON.parse(JSON.stringify(posted[0]))).toMatchObject({ returnRoute: "sam@kernel" });
    expect(stderr).toContain(`Warning: ${message}`);
    expect(stderr.some(l => l.startsWith("Return route:"))).toBe(false);
  });

  it("a plain create sends no route and prints no route line", async () => {
    await create(deps(null), ["--source", "front@kernel"]);
    expect(JSON.parse(JSON.stringify(posted[0]))).not.toHaveProperty("returnRoute");
    expect(stderr.some(l => l.startsWith("Return route:"))).toBe(false);
  });

  it("prints the route's lines after the receipt, so a tail of the merged output keeps them", async () => {
    const order: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { order.push(`out ${a.join(" ")}`); });
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => { order.push(`err ${a.join(" ")}`); });
    await create(deps("conversation-3f2a9c1b7e44@team"), ["--return-route", "auto"]);
    const lastOut = order.map((line) => line.startsWith("out ")).lastIndexOf(true);
    expect(lastOut).toBeGreaterThanOrEqual(0);
    expect(order.findIndex((line) => line.startsWith("err Return route: conversation-3f2a9c1b7e44@team."))).toBeGreaterThan(lastOut);
    expect(order.at(-1)).toBe(`err ${answerLine}`);
  });

  it("what OpenRig changed in a Codex config prints after the receipt, ahead of the route's lines, and leaves the receipt", async () => {
    const told = "OpenRig changed Codex config while starting its Codex seats. Tell the person in your next message to them: OpenRig changed "
      + "/home/sam/.codex/config.toml, which every Codex session using that Codex home reads: added [mcp_servers.exa].";
    const order: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { order.push(`out ${a.join(" ")}`); });
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => { order.push(`err ${a.join(" ")}`); });
    await create(deps("conversation-3f2a9c1b7e44@team", [{ code: "codex_config_changed", message: told }]), ["--return-route", "auto"]);
    const lastOut = order.map((line) => line.startsWith("out ")).lastIndexOf(true);
    expect(lastOut).toBeGreaterThanOrEqual(0);
    expect(order.indexOf(`err ${told}`)).toBeGreaterThan(lastOut);
    expect(order.findIndex((line) => line.startsWith("err Return route: "))).toBeGreaterThan(order.indexOf(`err ${told}`));
    expect(order.at(-1)).toBe(`err ${answerLine}`);
    expect(order.filter((line) => line.startsWith("out ")).join("\n")).not.toContain("OpenRig changed");
  });

  it("asks for the no-wake statement once, between the route line and the answer line", async () => {
    await create(deps("conversation-3f2a9c1b7e44@team"), ["--return-route", "auto"]);
    const at = stderr.indexOf(noWakeLine);
    expect(at).toBeGreaterThan(stderr.findIndex((line) => line.startsWith("Return route: ")));
    expect(stderr.indexOf(answerLine)).toBeGreaterThan(at);
    expect(stderr.filter((line) => line === noWakeLine)).toHaveLength(1);
  });

  // The daemon says whether the creator is the person's conversation. A seat that names a route reads the route's lines without
  // the no-wake advice; the person's conversation keeps it, and so does a reply that doesn't say (an older daemon).
  const namedRoute = (sourceIsConversation: boolean): QueueDeps => ({ ...deps(null), clientFactory: () => ({
    post: async (_url: string, body: Record<string, unknown>) => {
      posted.push(body);
      return { status: 201, data: { qitemId: "qitem-x", sourceSession: body.sourceSession, destinationSession: body.destinationSession,
        state: "pending", body: body.body, returnRoute: "conversation-5d1e8a2c9b30@team", returnRouteBasis: "named", sourceIsConversation } };
    },
  }) as unknown as ReturnType<QueueDeps["clientFactory"]> });

  it("a seat that names a route gets its lines without the no-wake statement", async () => {
    await create(namedRoute(false), ["--source", "dev-build@starter", "--return-route", "conversation-5d1e8a2c9b30@team"]);
    expect(stderr.some((line) => line.startsWith("Return route: conversation-5d1e8a2c9b30@team. "))).toBe(true);
    expect(stderr).toContain(answerLine);
    expect(stderr).not.toContain(noWakeLine);
  });

  it("the person's conversation naming its own address keeps the no-wake statement, once", async () => {
    await create(namedRoute(true), ["--source", "conversation-5d1e8a2c9b30@team", "--return-route", "conversation-5d1e8a2c9b30@team"]);
    expect(stderr.filter((line) => line === noWakeLine)).toHaveLength(1);
  });

  it("an inherited route prints delegation advice and no answer instructions", async () => {
    const d: QueueDeps = { ...deps(null), clientFactory: () => ({
      post: async (_url: string, body: Record<string, unknown>) => {
        posted.push(body);
        return { status: 201, data: { qitemId: "qitem-x", sourceSession: "dev-build@starter", destinationSession: body.destinationSession,
          state: "pending", body: body.body, returnRoute: "conversation-5d1e8a2c9b30@team", returnRouteBasis: "inherited" } };
      },
    }) as unknown as ReturnType<QueueDeps["clientFactory"]> };
    await create(d, ["--source", "dev-build@starter"]);
    expect(routeLines()).toEqual(["Return route: conversation-5d1e8a2c9b30@team, inherited from work addressed to you. When delegating a goal, copy its recorded route "
      + "with --return-route <address>, including after blocking it. Questions use that route; ask for results by handoff."]);
  });

  it("relay-answer's help sends an ordinary question at the person's own conversation to its close, and a permission ask to its decision", () => {
    const relay = queueCommand(deps(null)).commands.find((c) => c.name() === "relay-answer")!;
    expect(relay.description()).toContain("(an ordinary question addressed to the person's own conversation is closed there with rig queue update --resolution instead; a seat's permission ask there is decided with rig seat decide-permission)");
  });
});
