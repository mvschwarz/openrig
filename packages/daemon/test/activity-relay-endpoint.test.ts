// OPR.0.4.3.28 B1+B3 — the relay resolves the ingest URL + token without the
// operator seeding OPENRIG_URL/OPENRIG_ACTIVITY_HOOK_TOKEN into the shell.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { createHash } from "node:crypto";

const require = createRequire(import.meta.url);
const relay = require("../assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs") as {
  resolveEndpoint: (env: Record<string, string | undefined>) => { baseUrl?: string; token?: string };
  buildOpenRigPayload: (
    providerPayload: Record<string, unknown>,
    env: Record<string, string | undefined>,
    now?: () => Date,
    argv?: string[],
  ) => Record<string, unknown> | null;
};

describe("activity-relay resolveEndpoint (OPR.0.4.3.28 B1+B3)", () => {
  let home: string;
  beforeEach(() => { home = fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-relay-")); });
  afterEach(() => { try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ } });

  it("fast path: env OPENRIG_URL + token are used verbatim", () => {
    const r = relay.resolveEndpoint({ OPENRIG_URL: "http://d:9999", OPENRIG_ACTIVITY_HOOK_TOKEN: "tok" });
    expect(r).toEqual({ baseUrl: "http://d:9999", token: "tok" });
  });

  it("B1: synthesizes the base URL from OPENRIG_HOST + OPENRIG_PORT when URL is absent", () => {
    const r = relay.resolveEndpoint({ OPENRIG_HOST: "10.0.0.5", OPENRIG_PORT: "7433", OPENRIG_ACTIVITY_HOOK_TOKEN: "tok" });
    expect(r.baseUrl).toBe("http://10.0.0.5:7433");
    expect(r.token).toBe("tok");
  });

  it("B1: defaults host to 127.0.0.1 when only PORT is present", () => {
    const r = relay.resolveEndpoint({ OPENRIG_PORT: "7433", OPENRIG_ACTIVITY_HOOK_TOKEN: "tok" });
    expect(r.baseUrl).toBe("http://127.0.0.1:7433");
  });

  it("B3: file-discovery supplies url+token for a reconcile/restored seat (no env vars)", () => {
    fs.writeFileSync(nodePath.join(home, "activity-endpoint.json"), JSON.stringify({ baseUrl: "http://127.0.0.1:7433", token: "filetok" }));
    // Frozen env has only OPENRIG_HOME (inherited), no url/token.
    const r = relay.resolveEndpoint({ OPENRIG_HOME: home });
    expect(r.baseUrl).toBe("http://127.0.0.1:7433");
    expect(r.token).toBe("filetok");
  });

  it("B3: file-discovery fills only the MISSING piece (env token wins, file supplies url)", () => {
    fs.writeFileSync(nodePath.join(home, "activity-endpoint.json"), JSON.stringify({ baseUrl: "http://file:1", token: "filetok" }));
    const r = relay.resolveEndpoint({ OPENRIG_HOME: home, OPENRIG_ACTIVITY_HOOK_TOKEN: "envtok" });
    expect(r.token).toBe("envtok"); // env token not overwritten
    expect(r.baseUrl).toBe("http://file:1");
  });

  it("safe no-op: nothing in env and no discoverable file → undefined url/token", () => {
    const r = relay.resolveEndpoint({ OPENRIG_HOME: home }); // home has no endpoint.json
    expect(r.baseUrl).toBeFalsy();
    expect(r.token).toBeFalsy();
  });
});

describe("activity-relay occupant generation carry (W2a producer)", () => {
  const identity = {
    OPENRIG_SESSION_NAME: "dev-qa@producer-rig",
    OPENRIG_NODE_ID: "node-1",
    OPENRIG_RUNTIME: "codex",
  };

  it("carries the exact launch generation", () => {
    const payload = relay.buildOpenRigPayload(
      { hookEvent: "Stop" },
      { ...identity, OPENRIG_OCCUPANT_GENERATION: "generation-A" },
      () => new Date("2026-08-09T00:00:00.000Z"),
    );
    expect(payload).toMatchObject({ generation: "generation-A" });
  });

  it("tags the post with the route it ran as: the plugin's hook or the managed one", () => {
    const at = () => new Date("2026-08-09T00:00:00.000Z");
    expect(relay.buildOpenRigPayload({ hookEvent: "Stop" }, identity, at, ["node", "activity-relay.cjs", "--from-plugin"]))
      .toMatchObject({ relayRoute: "plugin" });
    expect(relay.buildOpenRigPayload({ hookEvent: "Stop" }, identity, at, ["node", "activity-relay.cjs"]))
      .toMatchObject({ relayRoute: "managed" });
  });

  it("emits explicit null when the launch generation is absent", () => {
    const payload = relay.buildOpenRigPayload(
      { hookEvent: "Stop" },
      identity,
      () => new Date("2026-08-09T00:00:00.000Z"),
    );
    expect(payload).toHaveProperty("generation", null);
  });
});

describe("activity-relay: a sub-agent's SessionStart names its agent", () => {
  const identity = { OPENRIG_SESSION_NAME: "dev-impl@r", OPENRIG_RUNTIME: "claude-code", OPENRIG_OCCUPANT_GENERATION: "gen-1" };
  const at = () => new Date("2026-12-31T18:00:00.000Z");

  it("a SessionStart(compact) inside a sub-agent carries its agent id; the seat's own carries null", () => {
    expect(relay.buildOpenRigPayload({ hook_event_name: "SessionStart", source: "compact", session_id: "s-1", agent_id: "agent-1" }, identity, at))
      .toMatchObject({ hookEvent: "SessionStart", subtype: "compact", hookAgentId: "agent-1" });
    expect(relay.buildOpenRigPayload({ hook_event_name: "SessionStart", source: "compact", session_id: "s-1" }, identity, at))
      .toMatchObject({ hookEvent: "SessionStart", subtype: "compact", hookAgentId: null });
  });
});

describe("activity-relay prompt fingerprint at UserPromptSubmit", () => {
  const identity = { OPENRIG_SESSION_NAME: "dev-impl@r", OPENRIG_RUNTIME: "claude-code", OPENRIG_OCCUPANT_GENERATION: "gen-1" };
  const at = () => new Date("2026-11-11T03:00:00.000Z");

  it("carries the prompt's fingerprint, byte length and Claude's prompt id, never the prompt", () => {
    const payload = relay.buildOpenRigPayload({ hook_event_name: "UserPromptSubmit", prompt: "héllo, world", prompt_id: "p-1", session_id: "s-1" }, identity, at)!;
    expect(payload).toMatchObject({
      hookEvent: "UserPromptSubmit", generation: "gen-1", nativePromptId: "p-1", promptBytes: Buffer.byteLength("héllo, world"),
      promptSha256: createHash("sha256").update("héllo, world").digest("hex"),
    });
    expect(JSON.stringify(payload)).not.toContain("world");
  });

  it("adds nothing for another event, a prompt that isn't a string, or a malformed prompt id", () => {
    expect(relay.buildOpenRigPayload({ hook_event_name: "Stop", prompt: "x" }, identity, at)).not.toHaveProperty("promptSha256");
    expect(relay.buildOpenRigPayload({ hook_event_name: "UserPromptSubmit", prompt: 7 }, identity, at)).not.toHaveProperty("promptSha256");
    expect(relay.buildOpenRigPayload({ hook_event_name: "UserPromptSubmit", prompt: "x", prompt_id: "not ok/../" }, identity, at))
      .not.toHaveProperty("nativePromptId");
  });
});

describe("activity-relay reports a compaction (#3389)", () => {
  const identity = { OPENRIG_SESSION_NAME: "dev-impl@r", OPENRIG_NODE_ID: "node-1", OPENRIG_RUNTIME: "claude-code", OPENRIG_OCCUPANT_GENERATION: "gen-1" };
  const at = () => new Date("2026-11-17T00:00:00.000Z");

  it("a Claude SessionStart hook with source compact reaches the daemon as SessionStart / compact, with the occupant's generation", () => {
    const payload = relay.buildOpenRigPayload({ hook_event_name: "SessionStart", session_id: "s-1", source: "compact", transcript_path: "/t/s-1.jsonl" }, identity, at)!;
    expect(payload).toMatchObject({ hookEvent: "SessionStart", subtype: "compact", generation: "gen-1", runtime: "claude-code", occurredAt: "2026-11-17T00:00:00.000Z" });
  });

  it("the other ways a session starts do not read as a compaction", () => {
    for (const source of ["startup", "resume", "clear"]) {
      const payload = relay.buildOpenRigPayload({ hook_event_name: "SessionStart", session_id: "s-1", source }, identity, at)!;
      expect(payload).toMatchObject({ hookEvent: "SessionStart", subtype: source });
    }
  });
});
