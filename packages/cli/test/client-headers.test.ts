import { describe, it, expect, vi, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { DaemonClient, remoteDaemonClient, senderIdentityHeaders, SENDER_IDENTITY_HEADER, OCCUPANT_GENERATION_HEADER } from "../src/client.js";
import { resolveOriginSelfHostId } from "../src/daemon-lifecycle.js";

/** Walk every non-test, non-dist .ts under a package's src/, returning [absPath, contents]. */
function srcFiles(pkg: string): Array<[string, string]> {
  // cwd-INDEPENDENT: derive the path from THIS test file's location, never process.cwd(). The old
  // `path.resolve(process.cwd(), "..", pkg, "src")` vacuously returned [] when vitest ran from the repo
  // root, silently no-op'ing the grep-guards below (clause 1's `.toEqual([])` would false-green). See the
  // P18 guard rework in send.test.ts for the same fix.
  const here = path.dirname(fileURLToPath(import.meta.url)); // .../packages/cli/test
  const root = path.resolve(here, "..", "..", pkg, "src");   // .../packages/<pkg>/src
  const out: Array<[string, string]> = [];
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== "node_modules" && e.name !== "dist" && e.name !== "test") walk(full); }
      else if (e.isFile() && e.name.endsWith(".ts") && !e.name.endsWith(".d.ts")) out.push([full, fs.readFileSync(full, "utf8")]);
    }
  };
  if (fs.existsSync(root)) walk(root);
  return out;
}

function mockFetch(handler: (url: string, init: RequestInit) => Promise<Response>): typeof fetch {
  return handler as unknown as typeof fetch;
}

describe("DaemonClient header merge", () => {
  it("post() merges options.headers into the request", async () => {
    let capturedHeaders: Record<string, string> = {};
    const client = new DaemonClient("http://localhost:7433", {
      fetchImpl: mockFetch(async (_url, init) => {
        capturedHeaders = Object.fromEntries(
          Object.entries(init.headers as Record<string, string>),
        );
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    });

    await client.post("/test", { data: 1 }, {
      headers: { Authorization: "Bearer my-token" },
    });

    expect(capturedHeaders["Authorization"]).toBe("Bearer my-token");
    expect(capturedHeaders["Content-Type"]).toBe("application/json");
  });

  it("get() merges options.headers into the request", async () => {
    let capturedHeaders: Record<string, string> = {};
    const client = new DaemonClient("http://localhost:7433", {
      fetchImpl: mockFetch(async (_url, init) => {
        capturedHeaders = Object.fromEntries(
          Object.entries((init.headers ?? {}) as Record<string, string>),
        );
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    });

    await client.get("/test", { headers: { Authorization: "Bearer token-2" } });

    expect(capturedHeaders["Authorization"]).toBe("Bearer token-2");
  });

  it("post() without options.headers works normally", async () => {
    const client = new DaemonClient("http://localhost:7433", {
      fetchImpl: mockFetch(async () => {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    });

    const res = await client.post("/test", { data: 1 });
    expect(res.status).toBe(200);
  });
});

// ── P18 sender-provenance: the seat identity is derived from the env ONCE at the transport chokepoint ──
describe("DaemonClient sender-identity header (P18)", () => {
  const savedSession = process.env.OPENRIG_SESSION_NAME;
  const savedRigged = process.env.RIGGED_SESSION_NAME;
  afterEach(() => {
    if (savedSession === undefined) delete process.env.OPENRIG_SESSION_NAME; else process.env.OPENRIG_SESSION_NAME = savedSession;
    if (savedRigged === undefined) delete process.env.RIGGED_SESSION_NAME; else process.env.RIGGED_SESSION_NAME = savedRigged;
  });

  const captureHeaders = () => {
    const box: { headers: Record<string, string> } = { headers: {} };
    const client = new DaemonClient("http://localhost:7433", {
      fetchImpl: mockFetch(async (_url, init) => {
        box.headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>));
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
      }),
    });
    return { client, box };
  };

  it("derives the identity header from OPENRIG_SESSION_NAME", () => {
    process.env.OPENRIG_SESSION_NAME = "driver@rig";
    expect(senderIdentityHeaders()).toEqual({ [SENDER_IDENTITY_HEADER]: "driver@rig" });
  });

  it("carries an authenticated caller's seat instead of the process env when the client is built for that caller", () => {
    process.env.OPENRIG_SESSION_NAME = "env-seat@rig";
    expect(senderIdentityHeaders(undefined, "alice@team")).toEqual({ [SENDER_IDENTITY_HEADER]: "alice@team" });
    expect(senderIdentityHeaders("mock-vm-self", "alice@team")).toEqual({ [SENDER_IDENTITY_HEADER]: "alice@team@mock-vm-self" });
  });

  it("emits NO header when the seat env is absent (the daemon refuses; the CLI never fabricates)", () => {
    delete process.env.OPENRIG_SESSION_NAME;
    delete process.env.RIGGED_SESSION_NAME;
    expect(senderIdentityHeaders()).toEqual({});
  });

  it("stamps the seat identity on EVERY request at the ONE transport chokepoint", async () => {
    process.env.OPENRIG_SESSION_NAME = "alice@rig";
    const { client, box } = captureHeaders();
    await client.post("/inbox/drop", { destinationSession: "bob@rig", body: "x" });
    expect(box.headers[SENDER_IDENTITY_HEADER]).toBe("alice@rig");
  });

  it("the transport identity is AUTHORITATIVE — a caller cannot override it via options.headers", async () => {
    process.env.OPENRIG_SESSION_NAME = "alice@rig";
    const { client, box } = captureHeaders();
    await client.post("/inbox/drop", { body: "x" }, { headers: { [SENDER_IDENTITY_HEADER]: "mallory@rig" } });
    expect(box.headers[SENDER_IDENTITY_HEADER]).toBe("alice@rig"); // the seat env wins, not the caller's claim
  });
});

describe("slice 16: a seat's request carries its own occupant generation", () => {
  const saved = { session: process.env.OPENRIG_SESSION_NAME, generation: process.env.OPENRIG_OCCUPANT_GENERATION };
  afterEach(() => {
    if (saved.session === undefined) delete process.env.OPENRIG_SESSION_NAME; else process.env.OPENRIG_SESSION_NAME = saved.session;
    if (saved.generation === undefined) delete process.env.OPENRIG_OCCUPANT_GENERATION; else process.env.OPENRIG_OCCUPANT_GENERATION = saved.generation;
  });

  it("so a runtime switch can tell the seat's two processes apart", () => {
    process.env.OPENRIG_SESSION_NAME = "dev-impl@rig";
    process.env.OPENRIG_OCCUPANT_GENERATION = "0b9d8c7e-1111-4222-8333-444455556666";
    expect(senderIdentityHeaders()).toEqual({ [SENDER_IDENTITY_HEADER]: "dev-impl@rig", [OCCUPANT_GENERATION_HEADER]: "0b9d8c7e-1111-4222-8333-444455556666" });
  });

  it("no generation without one in the seat env, and none for a client acting for another caller", () => {
    process.env.OPENRIG_SESSION_NAME = "dev-impl@rig";
    delete process.env.OPENRIG_OCCUPANT_GENERATION;
    expect(senderIdentityHeaders()).toEqual({ [SENDER_IDENTITY_HEADER]: "dev-impl@rig" });
    process.env.OPENRIG_OCCUPANT_GENERATION = "0b9d8c7e-1111-4222-8333-444455556666";
    expect(senderIdentityHeaders(undefined, "alice@team")).toEqual({ [SENDER_IDENTITY_HEADER]: "alice@team" });
  });

  it("a malformed generation isn't sent", () => {
    process.env.OPENRIG_SESSION_NAME = "dev-impl@rig";
    process.env.OPENRIG_OCCUPANT_GENERATION = "not a generation\nX-Injected: 1";
    expect(senderIdentityHeaders()).toEqual({ [SENDER_IDENTITY_HEADER]: "dev-impl@rig" });
  });
});

// ── A4 — HTTP-path origin-triple carry: a REMOTE-targeting client stamps the ORIGIN triple so the
//    remote daemon's wrapPaneEnvelope renders the ORIGIN host, not the destination's. Identity stays
//    DERIVED (env session + THIS host's selfHostId), never caller-supplied. These lock the composition
//    mechanism; they would fail against the pre-A4 stamp (which ignored the arg and emitted 2-part). ──
describe("A4 — origin-triple carry (senderIdentityHeaders + remoteDaemonClient)", () => {
  const savedSession = process.env.OPENRIG_SESSION_NAME;
  const savedRigged = process.env.RIGGED_SESSION_NAME;
  afterEach(() => {
    if (savedSession === undefined) delete process.env.OPENRIG_SESSION_NAME; else process.env.OPENRIG_SESSION_NAME = savedSession;
    if (savedRigged === undefined) delete process.env.RIGGED_SESSION_NAME; else process.env.RIGGED_SESSION_NAME = savedRigged;
  });

  it("2-part session + originSelfHostId ⇒ composes the ORIGIN triple member@rig@selfHostId", () => {
    process.env.OPENRIG_SESSION_NAME = "driver@my-rig";
    expect(senderIdentityHeaders("mock-vm-self")).toEqual({ [SENDER_IDENTITY_HEADER]: "driver@my-rig@mock-vm-self" });
  });

  it("pin 6 — an already-3-part origin is preserved VERBATIM, never re-stamped with this host", () => {
    process.env.OPENRIG_SESSION_NAME = "driver@my-rig@origin-host";
    expect(senderIdentityHeaders("relay-host")).toEqual({ [SENDER_IDENTITY_HEADER]: "driver@my-rig@origin-host" });
  });

  it("pin 4 — no originSelfHostId (LOCAL client) ⇒ 2-part, byte-identical to today", () => {
    process.env.OPENRIG_SESSION_NAME = "driver@my-rig";
    expect(senderIdentityHeaders()).toEqual({ [SENDER_IDENTITY_HEADER]: "driver@my-rig" });
  });

  it("pin 5 — absent selfHostId (fetchSelfHostId fail-open ⇒ empty) ⇒ 2-part, no new failure mode", () => {
    process.env.OPENRIG_SESSION_NAME = "driver@my-rig";
    expect(senderIdentityHeaders("")).toEqual({ [SENDER_IDENTITY_HEADER]: "driver@my-rig" });
  });

  it("no session ⇒ NO header regardless of originSelfHostId (the daemon refuses; CLI never fabricates)", () => {
    delete process.env.OPENRIG_SESSION_NAME;
    delete process.env.RIGGED_SESSION_NAME;
    expect(senderIdentityHeaders("mock-vm-self")).toEqual({});
  });

  it("pin 5 (fail-open, whole resolution) — resolveOriginSelfHostId SWALLOWS a throwing local probe ⇒ undefined; a remote op NEVER depends on local daemon health", async () => {
    const savedUrl = process.env.OPENRIG_URL; const savedRurl = process.env.RIGGED_URL;
    delete process.env.OPENRIG_URL; delete process.env.RIGGED_URL; // force the getDaemonStatus branch
    try {
      // deps whose probe throws — getDaemonStatus is OUTSIDE fetchSelfHostId's own catch, so only a
      // whole-body try/catch keeps this fail-open (the regression the full gate caught).
      const deps = { fetch: async () => { throw new Error("local probe exploded"); }, exists: () => { throw new Error("boom"); } } as never;
      await expect(resolveOriginSelfHostId(deps)).resolves.toBeUndefined();
    } finally {
      if (savedUrl === undefined) delete process.env.OPENRIG_URL; else process.env.OPENRIG_URL = savedUrl;
      if (savedRurl === undefined) delete process.env.RIGGED_URL; else process.env.RIGGED_URL = savedRurl;
    }
  });

  it("remoteDaemonClient ⇒ the constructed client stamps the TRIPLE on the wire (via the injected factory)", async () => {
    process.env.OPENRIG_SESSION_NAME = "driver@my-rig";
    const box: { headers: Record<string, string> } = { headers: {} };
    const factory = (url: string) => new DaemonClient(url, {
      fetchImpl: (async (_u: string, init: RequestInit) => {
        box.headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>));
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
      }) as unknown as typeof fetch,
    });
    const client = remoteDaemonClient(factory, "http://vps-b:7433", "mock-vm-self");
    expect(client.originSelfHostId).toBe("mock-vm-self");
    await client.post("/api/transport/broadcast", { text: "hi" });
    expect(box.headers[SENDER_IDENTITY_HEADER]).toBe("driver@my-rig@mock-vm-self"); // ORIGIN triple on the wire
  });

  it("a LOCAL client (not built via remoteDaemonClient) stamps 2-part on the wire — the scope stays narrow", async () => {
    process.env.OPENRIG_SESSION_NAME = "driver@my-rig";
    const box: { headers: Record<string, string> } = { headers: {} };
    const client = new DaemonClient("http://localhost:7433", {
      fetchImpl: (async (_u: string, init: RequestInit) => {
        box.headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>));
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
      }) as unknown as typeof fetch,
    });
    expect(client.originSelfHostId).toBeUndefined();
    await client.post("/api/transport/send", { text: "hi" });
    expect(box.headers[SENDER_IDENTITY_HEADER]).toBe("driver@my-rig"); // unchanged — no triple on the local path
  });

  // The MCP host router builds a registered remote host's client from its URL, before it knows the caller; binding it then
  // must stamp THAT caller, not the server process's env seat.
  it("remoteDaemonClient binds a client to the calling seat it is given, over the process env seat", async () => {
    process.env.OPENRIG_SESSION_NAME = "env-seat@v-rig";
    const box: { headers: Record<string, string> } = { headers: {} };
    const client = new DaemonClient("http://vps-b:7433", {
      fetchImpl: (async (_u: string, init: RequestInit) => {
        box.headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>));
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
      }) as unknown as typeof fetch,
    });
    remoteDaemonClient(() => client, "http://vps-b:7433", "mock-vm-self", "caller@v-rig");
    await client.post("/api/queue/create", {});
    expect(box.headers[SENDER_IDENTITY_HEADER]).toBe("caller@v-rig@mock-vm-self");
  });

  // ── A4 GREP-GUARD — the two structural laws, asserted as EFFECTS (canonicity, not comments). ──
  describe("grep-guard (structural properties, not conventions)", () => {
    it("clause 1 — NO remote client is constructed directly: zero clientFactory(<registry host>.url) in src (all 5 route through remoteDaemonClient)", () => {
      // Non-empty operand: a `.toEqual([])` over an empty walk would vacuously pass (absence ≠ proof).
      expect(srcFiles("cli").length, "src walk returned no files — cwd/path resolution is broken").toBeGreaterThan(0);
      const hits: string[] = [];
      for (const [file, body] of srcFiles("cli")) {
        body.split("\n").forEach((line, i) => {
          // a registry host url passed straight to clientFactory — the remote-targeting pattern the fix routes.
          if (/clientFactory\(\s*(host|httpHost)\.url\s*\)/.test(line)) hits.push(`${path.basename(file)}:${i + 1}`);
        });
      }
      expect(hits, `direct remote constructions must route through remoteDaemonClient; found: ${hits.join(", ")}`).toEqual([]);
    });

    it("clause 2 — pin 3 structurally true: `.originSelfHostId =` is ASSIGNED in EXACTLY ONE place (remoteDaemonClient, client.ts)", () => {
      const hits: string[] = [];
      for (const [file, body] of srcFiles("cli")) {
        body.split("\n").forEach((line, i) => {
          const t = line.trim();
          if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) return; // skip comments
          // an ASSIGNMENT to the field (`x.originSelfHostId = …`), not the declaration (`originSelfHostId?: string`).
          if (/\.originSelfHostId\s*=\s*[^=]/.test(line)) hits.push(`${path.basename(file)}:${i + 1}`);
        });
      }
      expect(hits.length, `originSelfHostId must be assigned in exactly ONE place; found: ${hits.join(", ")}`).toBe(1);
      expect(hits[0]).toMatch(/^client\.ts:/);
    });
  });
});
