// OPR.0.4.4.11 — hosts-registry reader (the shared P3/P4 interface cell).
//
// PARITY DISCIPLINE (the scope-audit twin pattern, and the exact drift class
// the slice-20 MISSION_BRIEF_HEADERS miss demonstrated): the daemon reader
// deliberately mirrors packages/cli/src/host-registry.ts (arch ruling 3 —
// CLI copy untouched, no unification this slice). These shared fixtures run
// through BOTH validators and must agree verdict-for-verdict; a divergence
// here means one twin drifted.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadHostRegistry,
  validateHostRegistry as daemonValidate,
  resolveHost,
  resolvePlacementHost,
  resolvePullReceiver as daemonResolvePullReceiver,
} from "../src/domain/hosts/hosts-registry-reader.js";
import { loadHostRegistry as cliLoadHostRegistry, validateHostRegistry as cliValidate, resolvePullReceiver as cliResolvePullReceiver, addHostEntry as cliAddHostEntry, updateHostEntry as cliUpdateHostEntry, removeHostEntry as cliRemoveHostEntry, resolveHost as cliResolveHost } from "../../cli/src/host-registry.js";
import { addHostEntry as daemonAddHostEntry, updateHostEntry as daemonUpdateHostEntry, removeHostEntry as daemonRemoveHostEntry } from "../src/domain/hosts/hosts-registry-writer.js";

const SRC = "/fixture/hosts.yaml";

const SHARED_FIXTURES: Array<{ label: string; parsed: unknown; ok: boolean }> = [
  {
    label: "valid: one ssh + one http (bearer_env)",
    parsed: { hosts: [
      { id: "vm-a", transport: "ssh", target: "vm-a.local", user: "admin" },
      { id: "vps-b", transport: "http", url: "http://vps-b:7433", bearer_env: "VPS_B_TOKEN" },
    ] },
    ok: true,
  },
  { label: "valid: http with bearer_file", parsed: { hosts: [{ id: "h", transport: "http", url: "http://h:7433", bearer_file: "/tmp/tok" }] }, ok: true },
  { label: "valid: http with headers_file (extra request headers for that host)", parsed: { hosts: [{ id: "h", transport: "http", url: "https://h.example", bearer_file: "/tmp/tok", headers_file: "/tmp/h.headers" }] }, ok: true },
  { label: "invalid: http with an empty headers_file", parsed: { hosts: [{ id: "x", transport: "http", url: "http://x", headers_file: " " }] }, ok: false },
  // What a home sends a machine over its channel carries that machine's door pass, from the reverse entry's headers file.
  { label: "valid: reverse with headers_file (a sign-in door's pass for what the home sends it)", parsed: { hosts: [{ id: "m", transport: "reverse", bearer_env: "T", headers_file: "/tmp/m.headers" }] }, ok: true },
  { label: "invalid: reverse with an empty headers_file", parsed: { hosts: [{ id: "m", transport: "reverse", bearer_env: "T", headers_file: " " }] }, ok: false },
  // the seats on that machine whose input this relay doesn't send.
  { label: "valid: http with typing_off", parsed: { hosts: [{ id: "h", transport: "http", url: "http://h", typing_off: ["lead-desk@team", "infra-admin@team"] }] }, ok: true },
  { label: "valid: reverse with typing_off", parsed: { hosts: [{ id: "m", transport: "reverse", bearer_env: "T", typing_off: ["lead-desk@team"] }] }, ok: true },
  { label: "invalid: typing_off that isn't a list", parsed: { hosts: [{ id: "h", transport: "http", url: "http://h", typing_off: "lead-desk@team" }] }, ok: false },
  { label: "invalid: typing_off with an empty seat name", parsed: { hosts: [{ id: "h", transport: "http", url: "http://h", typing_off: ["lead-desk@team", " "] }] }, ok: false },
  { label: "valid: empty hosts array", parsed: { hosts: [] }, ok: true },
  { label: "invalid: not an object", parsed: "nope", ok: false },
  { label: "invalid: hosts not an array", parsed: { hosts: {} }, ok: false },
  { label: "invalid: duplicate id", parsed: { hosts: [{ id: "x", transport: "ssh", target: "a" }, { id: "x", transport: "ssh", target: "b" }] }, ok: false },
  { label: "invalid: unknown transport", parsed: { hosts: [{ id: "x", transport: "carrier-pigeon", target: "a" }] }, ok: false },
  { label: "invalid: ssh missing target", parsed: { hosts: [{ id: "x", transport: "ssh" }] }, ok: false },
  { label: "invalid: http missing url", parsed: { hosts: [{ id: "x", transport: "http", bearer_env: "T" }] }, ok: false },
  { label: "valid: http with NO bearer (anonymous/tokenless daemon)", parsed: { hosts: [{ id: "x", transport: "http", url: "http://x" }] }, ok: true },
  { label: "invalid: http with BOTH bearers (never both)", parsed: { hosts: [{ id: "x", transport: "http", url: "http://x", bearer_env: "T", bearer_file: "/f" }] }, ok: false },
  { label: "invalid: empty id", parsed: { hosts: [{ id: "  ", transport: "ssh", target: "a" }] }, ok: false },
  // OPR.0.4.6.MH1 FR-7 — reserved host ids rejected in BOTH twins.
  { label: "invalid: reserved id 'kernel' (human-seat collision)", parsed: { hosts: [{ id: "kernel", transport: "ssh", target: "a" }] }, ok: false },
  { label: "invalid: reserved id 'host' (human-seat collision)", parsed: { hosts: [{ id: "host", transport: "ssh", target: "a" }] }, ok: false },
  { label: "invalid: reserved id 'local' (LOCAL_HOST_ID shadow)", parsed: { hosts: [{ id: "local", transport: "http", url: "http://x", bearer_env: "T" }] }, ok: false },
  // M1 A1 — the A2 virtual-domain tokens are reserved in BOTH twins (a host 'external'
  // would collide with the <local>@external classifier). Sourced from VIRTUAL_DOMAIN_TOKENS.
  { label: "invalid: reserved id 'external' (M1 A1 virtual-domain token collision)", parsed: { hosts: [{ id: "external", transport: "ssh", target: "a" }] }, ok: false },
  // OPR.0.4.6.MH1 rev1-r2 B1 — path-bearing ids rejected in BOTH twins
  // (ids name credential files; the pair token path embeds the id).
  { label: "invalid: path-traversal id '../escape'", parsed: { hosts: [{ id: "../escape", transport: "ssh", target: "a" }] }, ok: false },
  { label: "invalid: slash-bearing id 'a/b'", parsed: { hosts: [{ id: "a/b", transport: "ssh", target: "a" }] }, ok: false },
  { label: "invalid: dot-leading id '.hidden'", parsed: { hosts: [{ id: ".hidden", transport: "ssh", target: "a" }] }, ok: false },
  { label: "valid: hostname-shaped id keeps working", parsed: { hosts: [{ id: "vm-a.local", transport: "ssh", target: "a" }] }, ok: true },
  // Slice 14 — the optional join key. A schema edit that lands on only ONE twin passes nothing:
  // these fixtures are what force the CLI validator and the daemon reader to agree about it.
  { label: "valid: ssh entry carrying the hostId join key", parsed: { hosts: [{ id: "vm-a", transport: "ssh", target: "a", hostId: "host-84c37990" }] }, ok: true },
  { label: "valid: http entry carrying the hostId join key", parsed: { hosts: [{ id: "vps-b", transport: "http", url: "http://vps-b:7433", hostId: "host-deadbeef" }] }, ok: true },
  { label: "valid: entry with NO hostId (every entry that exists today)", parsed: { hosts: [{ id: "legacy", transport: "http", url: "http://legacy:7433" }] }, ok: true },
  { label: "valid: hostname-shaped hostId", parsed: { hosts: [{ id: "vm-a", transport: "ssh", target: "a", hostId: "mock-vm-self.local" }] }, ok: true },
  { label: "invalid: empty hostId", parsed: { hosts: [{ id: "vm-a", transport: "ssh", target: "a", hostId: "  " }] }, ok: false },
  { label: "invalid: non-string hostId", parsed: { hosts: [{ id: "vm-a", transport: "ssh", target: "a", hostId: 42 }] }, ok: false },
  { label: "invalid: path-bearing hostId 'a/b'", parsed: { hosts: [{ id: "vm-a", transport: "ssh", target: "a", hostId: "a/b" }] }, ok: false },
  { label: "invalid: dot-leading hostId '.hidden'", parsed: { hosts: [{ id: "vm-a", transport: "ssh", target: "a", hostId: ".hidden" }] }, ok: false },
  // A join key names a real machine's OWN identity, so it can never be one of the tokens that are
  // not machines. The first cut applied only the format regex to hostId and accepted `local`.
  { label: "invalid: reserved hostId 'local'", parsed: { hosts: [{ id: "vm-a", transport: "ssh", target: "a", hostId: "local" }] }, ok: false },
  { label: "invalid: reserved hostId 'kernel'", parsed: { hosts: [{ id: "vm-a", transport: "ssh", target: "a", hostId: "kernel" }] }, ok: false },
  { label: "invalid: reserved hostId 'host'", parsed: { hosts: [{ id: "vm-a", transport: "ssh", target: "a", hostId: "host" }] }, ok: false },
  { label: "invalid: reserved hostId 'external'", parsed: { hosts: [{ id: "vm-a", transport: "http", url: "http://x", hostId: "external" }] }, ok: false },
  // The ssh target and the optional user are argv elements, not shell words, so whitespace
  // never splits a destination, and a target that begins with `-` is handled by the `--` the
  // callers pass before it rather than by a registry refusal. The registry refuses neither;
  // these fixtures pin that in both twins, next to the ordinary shapes that must keep working.
  { label: "valid: ssh target with whitespace (argv keeps it whole)", parsed: { hosts: [{ id: "x", transport: "ssh", target: "two words" }] }, ok: true },
  { label: "valid: ssh user with a space in the login name (OpenSSH accepts it)", parsed: { hosts: [{ id: "x", transport: "ssh", target: "vm-a", user: "Jane Doe" }] }, ok: true },
  { label: "valid: option-shaped target passes validation; `--` handles it at the call site", parsed: { hosts: [{ id: "x", transport: "ssh", target: "-oProxyCommand=touch /tmp/nothing" }] }, ok: true },
  { label: "valid: ssh target as user@host", parsed: { hosts: [{ id: "x", transport: "ssh", target: "admin@vm-a.local" }] }, ok: true },
  { label: "valid: ssh target as an IPv6 literal", parsed: { hosts: [{ id: "x", transport: "ssh", target: "admin@[::1]" }] }, ok: true },
  { label: "valid: ssh host alias with a user", parsed: { hosts: [{ id: "x", transport: "ssh", target: "box", user: "admin" }] }, ok: true },
  // #3269 queue delivery by pull: the address-less pull receiver, queue_delivery on transport entries,
  // and the ssh-only queue_pull / queue_pull_as opt-in.
  { label: "valid: pull receiver (no transport, no address)", parsed: { hosts: [{ id: "laptop", hostId: "host-1234abcd", queue_delivery: "pull", notes: "home" }] }, ok: true },
  { label: "valid: pull receivers mixed with transport entries", parsed: { hosts: [{ id: "laptop", queue_delivery: "pull" }, { id: "vm-a", transport: "ssh", target: "a" }, { id: "phone", queue_delivery: "pull" }] }, ok: true },
  { label: "valid: queue_delivery pull on an http entry", parsed: { hosts: [{ id: "vps", transport: "http", url: "http://vps:7433", queue_delivery: "pull" }] }, ok: true },
  { label: "valid: ssh entry with queue_delivery, queue_pull and queue_pull_as", parsed: { hosts: [{ id: "s", transport: "ssh", target: "s", queue_delivery: "pull", queue_pull: true, queue_pull_as: "laptop" }] }, ok: true },
  { label: "valid: queue_pull false is dropped", parsed: { hosts: [{ id: "s", transport: "ssh", target: "s", queue_pull: false }] }, ok: true },
  { label: "invalid: pull receiver with a target", parsed: { hosts: [{ id: "laptop", queue_delivery: "pull", target: "laptop.local" }] }, ok: false },
  { label: "invalid: pull receiver with a url", parsed: { hosts: [{ id: "laptop", queue_delivery: "pull", url: "http://laptop" }] }, ok: false },
  { label: "invalid: pull receiver with bearer_file", parsed: { hosts: [{ id: "laptop", queue_delivery: "pull", bearer_file: "/t" }] }, ok: false },
  { label: "invalid: pull receiver with queue_pull", parsed: { hosts: [{ id: "laptop", queue_delivery: "pull", queue_pull: true }] }, ok: false },
  { label: "valid: queue_pull and queue_pull_as on an http entry", parsed: { hosts: [{ id: "h", transport: "http", url: "http://h", queue_pull: true, queue_pull_as: "me" }] }, ok: true },
  { label: "invalid: queue_pull_as without queue_pull", parsed: { hosts: [{ id: "s", transport: "ssh", target: "s", queue_pull_as: "me" }] }, ok: false },
  { label: "invalid: non-boolean queue_pull", parsed: { hosts: [{ id: "s", transport: "ssh", target: "s", queue_pull: "yes" }] }, ok: false },
  { label: "invalid: reserved queue_pull_as", parsed: { hosts: [{ id: "s", transport: "ssh", target: "s", queue_pull: true, queue_pull_as: "local" }] }, ok: false },
  { label: "invalid: path-bearing queue_pull_as", parsed: { hosts: [{ id: "s", transport: "ssh", target: "s", queue_pull: true, queue_pull_as: "../x" }] }, ok: false },
  { label: "invalid: queue_delivery other than pull", parsed: { hosts: [{ id: "h", transport: "http", url: "http://h", queue_delivery: "push" }] }, ok: false },
  { label: "invalid: no transport and no queue_delivery", parsed: { hosts: [{ id: "x", target: "x" }] }, ok: false },
  { label: "invalid: id shared by a transport entry and a pull receiver", parsed: { hosts: [{ id: "laptop", transport: "ssh", target: "a" }, { id: "laptop", queue_delivery: "pull" }] }, ok: false },
  { label: "invalid: reserved pull receiver id", parsed: { hosts: [{ id: "host", queue_delivery: "pull" }] }, ok: false },
  // #5755: an ssh entry may name the installation its commands use on that machine. The settings are data: absolute paths
  // and an http or https URL. Shell characters are kept as they are (the executor quotes each value); control characters,
  // relative paths, other schemes, credentials and the settings on any other kind of entry are refused.
  { label: "valid: ssh entry naming a remote home, CLI and daemon URL", parsed: { hosts: [{ id: "b2", transport: "ssh", target: "b", remote_home: "/srv/openrig-2/state", remote_cli: "/srv/openrig-2/bin/rig", remote_url: "http://127.0.0.1:7533" }] }, ok: true },
  { label: "valid: ssh entry with only a remote https URL", parsed: { hosts: [{ id: "b2", transport: "ssh", target: "b", remote_url: "https://b.example" }] }, ok: true },
  { label: "valid: remote paths with spaces, quotes and $() stay data", parsed: { hosts: [{ id: "b2", transport: "ssh", target: "b", remote_home: "/srv/it's here/$(id)", remote_cli: "/srv/a b/`rig`" }] }, ok: true },
  { label: "invalid: relative remote_home", parsed: { hosts: [{ id: "b2", transport: "ssh", target: "b", remote_home: "srv/openrig-2" }] }, ok: false },
  { label: "invalid: empty remote_cli", parsed: { hosts: [{ id: "b2", transport: "ssh", target: "b", remote_cli: "" }] }, ok: false },
  { label: "invalid: non-string remote_home", parsed: { hosts: [{ id: "b2", transport: "ssh", target: "b", remote_home: 42 }] }, ok: false },
  { label: "invalid: remote_cli with a newline", parsed: { hosts: [{ id: "b2", transport: "ssh", target: "b", remote_cli: "/srv/rig\n/bin/sh" }] }, ok: false },
  { label: "invalid: remote_url with another scheme", parsed: { hosts: [{ id: "b2", transport: "ssh", target: "b", remote_url: "file:///srv/openrig.sock" }] }, ok: false },
  { label: "invalid: remote_url with credentials", parsed: { hosts: [{ id: "b2", transport: "ssh", target: "b", remote_url: "http://ops:secret@127.0.0.1:7533" }] }, ok: false },
  { label: "invalid: remote_url with a space", parsed: { hosts: [{ id: "b2", transport: "ssh", target: "b", remote_url: "http://127.0.0.1:7533/ x" }] }, ok: false },
  { label: "invalid: remote_url that isn't a URL", parsed: { hosts: [{ id: "b2", transport: "ssh", target: "b", remote_url: "127.0.0.1:7533" }] }, ok: false },
  // The remote CLI keeps only the origin of a daemon address it reaches (a base path is dropped, and an http address
  // without a port is reached on 7433), so an address it can't keep as written is refused rather than changed.
  { label: "invalid: remote_url with a base path", parsed: { hosts: [{ id: "b2", transport: "ssh", target: "b", remote_url: "https://b.example/open%20rig/base" }] }, ok: false },
  { label: "invalid: remote_url with a query", parsed: { hosts: [{ id: "b2", transport: "ssh", target: "b", remote_url: "http://127.0.0.1:7533/base?x=1" }] }, ok: false },
  { label: "invalid: remote_url with an empty query", parsed: { hosts: [{ id: "b2", transport: "ssh", target: "b", remote_url: "http://127.0.0.1:7533/base?" }] }, ok: false },
  { label: "invalid: remote_url with a fragment", parsed: { hosts: [{ id: "b2", transport: "ssh", target: "b", remote_url: "http://127.0.0.1:7533/base#section" }] }, ok: false },
  { label: "invalid: remote_url with an empty fragment", parsed: { hosts: [{ id: "b2", transport: "ssh", target: "b", remote_url: "http://127.0.0.1:7533#" }] }, ok: false },
  { label: "invalid: remote_home on an http entry", parsed: { hosts: [{ id: "h", transport: "http", url: "http://h", remote_home: "/srv/x" }] }, ok: false },
  { label: "invalid: remote_cli on a reverse entry", parsed: { hosts: [{ id: "m", transport: "reverse", bearer_env: "T", remote_cli: "/srv/rig" }] }, ok: false },
  { label: "invalid: remote_url on a pull receiver", parsed: { hosts: [{ id: "laptop", queue_delivery: "pull", remote_url: "http://laptop:7433" }] }, ok: false },
];

describe("hosts-registry reader — CLI/daemon validator parity (shared fixtures)", () => {
  for (const f of SHARED_FIXTURES) {
    it(`agrees with the CLI validator: ${f.label}`, () => {
      const d = daemonValidate(f.parsed, SRC);
      const c = cliValidate(f.parsed, SRC);
      expect(d.ok).toBe(f.ok);
      expect(c.ok).toBe(f.ok); // both twins, same verdict
      if (d.ok && c.ok) {
        expect(d.registry).toEqual(c.registry); // and the same normalized shape
      }
      if (!d.ok && !c.ok) {
        expect(d.error).toBe(c.error); // and the same refusal text
      }
    });
  }

  it("resolvePullReceiver agrees across twins (#3269)", () => {
    const parsed = { hosts: [
      { id: "vm-a", hostId: "host-aaaa", transport: "ssh", target: "a" },
      { id: "vps", hostId: "host-vvvv", transport: "http", url: "http://vps", queue_delivery: "pull" },
      { id: "laptop", hostId: "host-llll", queue_delivery: "pull" },
      { id: "phone", hostId: "host-aaaa", queue_delivery: "pull" },
    ] };
    const d = daemonValidate(parsed, SRC);
    const c = cliValidate(parsed, SRC);
    if (!d.ok || !c.ok) throw new Error("fixture must validate");
    for (const token of ["vm-a", "vps", "host-vvvv", "laptop", "host-llll", "phone", "host-aaaa", "nope"]) {
      expect(daemonResolvePullReceiver(d.registry, token), token).toEqual(cliResolvePullReceiver(c.registry, token));
    }
    expect(daemonResolvePullReceiver(d.registry, "host-llll")?.id).toBe("laptop");
    expect(daemonResolvePullReceiver(d.registry, "host-aaaa")).toBeNull();
  });
});

// #5755: the daemon address shapes an ssh entry's remote_url takes. The remote CLI probes the address as written but sends its
// API requests to an http address's host and port (7433 when it names none, and :80 reads as none) or to an https address's
// origin, so only an address it reaches unchanged is accepted: an http origin with a port other than 80, or an https origin
// with or without a port, and at most one root slash after it. Anything else is refused, never stored to be changed later.
describe("hosts-registry readers: the remote_url shapes both twins accept (#5755)", () => {
  const ACCEPTED = [
    "http://127.0.0.1:7533", "http://127.0.0.1:7533/", "http://b.example:8080", "http://[::1]:7533", "http://b.example:65535",
    "https://b.example", "https://b.example/", "https://b.example:443", "https://b.example:8443", "https://b.example:8443/",
  ];
  const REFUSED = [
    // An http address the CLI would reach on 7433, or on no port at all.
    "http://b.example", "http://b.example/", "http://b.example:80", "http://b.example:0", "https://b.example:0",
    // A path the CLI would drop, a doubled slash, a query, a fragment.
    "http://b.example:7533/base", "http://b.example:7533/base/", "https://b.example/open%20rig/base", "https://b.example//", "https://b.example/.",
    "http://b.example:7533/?", "https://b.example#", "https://b.example/?x=1",
    // A backslash, which the URL reader turns into a slash: after the port it would give the probe a doubled slash.
    "http://127.0.0.1:7533\\", "https://b.example\\", "https://b.example:8443\\", "http://b.example:7533\\base",
    // Credentials, spaces and addresses that aren't one.
    "https://ops:secret@b.example", "https://ops@b.example", "http://b.example:7533 ", "http://:7533", "b.example:7533", "ftp://b.example:21", "http://b.example:99999",
  ];
  const entry = (remote_url: string) => ({ hosts: [{ id: "b2", transport: "ssh", target: "b", remote_url }] });

  it.each(ACCEPTED)("both readers accept %s, as written", (url) => {
    const d = daemonValidate(entry(url), SRC);
    const c = cliValidate(entry(url), SRC);
    expect(d.ok && d.registry.hosts[0]).toMatchObject({ remote_url: url });
    expect(c.ok && c.registry.hosts[0]).toMatchObject({ remote_url: url });
  });

  it.each(REFUSED)("both readers refuse %s with the same words", (url) => {
    const d = daemonValidate(entry(url), SRC);
    const c = cliValidate(entry(url), SRC);
    expect(d.ok).toBe(false);
    expect(c.ok).toBe(false);
    if (!d.ok && !c.ok) {
      expect(d.error).toBe(c.error);
      expect(c.error).toBe(`host registry at ${SRC}: hosts[0].remote_url: optional, but if present must be the origin of that machine's daemon, as rig reaches it unchanged: http://<host>:<port> with a port other than 80, or https://<host> with an optional port, and at most one slash after it (no path, query, fragment, credentials or spaces)`);
    }
  });
});

describe("hosts-registry writer twins — update/remove byte parity (issue #2128)", () => {
  let dirA: string; // CLI twin
  let dirB: string; // daemon twin

  beforeEach(() => {
    dirA = mkdtempSync(join(tmpdir(), "mw-parity-cli-"));
    dirB = mkdtempSync(join(tmpdir(), "mw-parity-daemon-"));
  });
  afterEach(() => {
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  });

  const SEED: Array<Record<string, unknown>> = [
    { id: "vm-a", transport: "ssh", target: "vm-a.local", user: "admin", notes: "old" },
    { id: "h1", transport: "http", url: "http://h1:7433", bearer_env: "H1_TOKEN" },
  ];

  function seedBoth(pathA: string, pathB: string) {
    for (const entry of SEED) {
      expect(cliAddHostEntry(entry, pathA).ok).toBe(true);
      expect(daemonAddHostEntry(entry, pathB).ok).toBe(true);
    }
  }

  it("same edit/remove sequence in → identical yaml bytes out", () => {
    const pathA = join(dirA, "hosts.yaml");
    const pathB = join(dirB, "hosts.yaml");
    seedBoth(pathA, pathB);

    expect(cliUpdateHostEntry("vm-a", { target: "vm-b.local", user: "bob", notes: "moved" }, pathA).ok).toBe(true);
    expect(daemonUpdateHostEntry("vm-a", { target: "vm-b.local", user: "bob", notes: "moved" }, pathB).ok).toBe(true);
    expect(readFileSync(pathB, "utf8")).toBe(readFileSync(pathA, "utf8"));

    expect(cliUpdateHostEntry("h1", { url: "http://h2:7433" }, pathA).ok).toBe(true);
    expect(daemonUpdateHostEntry("h1", { url: "http://h2:7433" }, pathB).ok).toBe(true);
    expect(readFileSync(pathB, "utf8")).toBe(readFileSync(pathA, "utf8"));

    // A headers file is set and cleared the same way by both writers.
    expect(cliUpdateHostEntry("h1", { headers_file: "/secrets/h1.headers" }, pathA).ok).toBe(true);
    expect(daemonUpdateHostEntry("h1", { headers_file: "/secrets/h1.headers" }, pathB).ok).toBe(true);
    expect(readFileSync(pathA, "utf8")).toContain("headers_file: /secrets/h1.headers");
    expect(readFileSync(pathB, "utf8")).toBe(readFileSync(pathA, "utf8"));
    expect(cliUpdateHostEntry("h1", { headers_file: "" }, pathA).ok).toBe(true);
    expect(daemonUpdateHostEntry("h1", { headers_file: "" }, pathB).ok).toBe(true);
    expect(readFileSync(pathA, "utf8")).not.toContain("headers_file");
    expect(readFileSync(pathB, "utf8")).toBe(readFileSync(pathA, "utf8"));

    // A reverse entry's headers file is set and cleared the same way by both writers; its address fields stay refused.
    writeFileSync(pathA, readFileSync(pathA, "utf8") + "  - id: mini\n    transport: reverse\n    bearer_env: MINI_T\n");
    writeFileSync(pathB, readFileSync(pathA, "utf8"));
    expect(cliUpdateHostEntry("mini", { headers_file: "/secrets/mini.headers" }, pathA).ok).toBe(true);
    expect(daemonUpdateHostEntry("mini", { headers_file: "/secrets/mini.headers" }, pathB).ok).toBe(true);
    expect(readFileSync(pathA, "utf8")).toContain("headers_file: /secrets/mini.headers");
    expect(readFileSync(pathB, "utf8")).toBe(readFileSync(pathA, "utf8"));
    expect(cliUpdateHostEntry("mini", { url: "http://mini" }, pathA).ok).toBe(false);
    expect(daemonUpdateHostEntry("mini", { url: "http://mini" }, pathB).ok).toBe(false);
    expect(cliUpdateHostEntry("mini", { headers_file: "" }, pathA).ok).toBe(true);
    expect(daemonUpdateHostEntry("mini", { headers_file: "" }, pathB).ok).toBe(true);
    expect(readFileSync(pathB, "utf8")).toBe(readFileSync(pathA, "utf8"));

    expect(cliRemoveHostEntry("vm-a", pathA).ok).toBe(true);
    expect(daemonRemoveHostEntry("vm-a", pathB).ok).toBe(true);
    expect(readFileSync(pathB, "utf8")).toBe(readFileSync(pathA, "utf8"));
  });

  it("typing_off is set, kept through an unrelated edit, and cleared the same way by both writers, on http and reverse entries", () => {
    const pathA = join(dirA, "hosts.yaml");
    const pathB = join(dirB, "hosts.yaml");
    seedBoth(pathA, pathB);
    const seats = (path: string, id: string) => {
      const loaded = cliLoadHostRegistry(path);
      if (!loaded.ok) throw new Error(loaded.error);
      return [...loaded.registry.hosts, ...(loaded.registry.reverseHosts ?? [])].find((h) => h.id === id)?.typing_off;
    };
    for (const [update, path] of [[cliUpdateHostEntry, pathA], [daemonUpdateHostEntry, pathB]] as const) {
      expect(update("h1", { typing_off: ["lead-desk@team", " infra-admin@team "] }, path).ok).toBe(true);
      expect(update("h1", { notes: "an unrelated edit" }, path).ok).toBe(true);
      expect(update("h1", { url: "http://h3:7433" }, path).ok).toBe(true);
    }
    expect(seats(pathA, "h1")).toEqual(["lead-desk@team", "infra-admin@team"]);
    expect(readFileSync(pathB, "utf8")).toBe(readFileSync(pathA, "utf8"));

    writeFileSync(pathA, readFileSync(pathA, "utf8") + "  - id: laptop\n    transport: reverse\n    bearer_env: LAPTOP_T\n    typing_off: [lead-desk@team]\n");
    writeFileSync(pathB, readFileSync(pathA, "utf8"));
    expect(cliUpdateHostEntry("laptop", { notes: "dials in" }, pathA).ok).toBe(true);
    expect(daemonUpdateHostEntry("laptop", { notes: "dials in" }, pathB).ok).toBe(true);
    expect(seats(pathA, "laptop")).toEqual(["lead-desk@team"]);
    expect(readFileSync(pathB, "utf8")).toBe(readFileSync(pathA, "utf8"));

    const refusedA = cliUpdateHostEntry("h1", { typing_off: "lead-desk@team" }, pathA);
    const refusedB = daemonUpdateHostEntry("h1", { typing_off: "lead-desk@team" }, pathB);
    expect(refusedA.ok).toBe(false);
    expect(refusedB.ok).toBe(false);
    const text = (r: object, dir: string) => ((r as { error?: string }).error ?? "").split(dir).join("<dir>");
    expect(text(refusedB, dirB)).toBe(text(refusedA, dirA));
    expect(text(refusedA, dirA)).toContain("typing_off: must be a list");

    for (const [update, path] of [[cliUpdateHostEntry, pathA], [daemonUpdateHostEntry, pathB]] as const) {
      expect(update("h1", { typing_off: "" }, path).ok).toBe(true);
      expect(update("laptop", { typing_off: "" }, path).ok).toBe(true);
    }
    expect(readFileSync(pathA, "utf8")).not.toContain("typing_off");
    expect(readFileSync(pathB, "utf8")).toBe(readFileSync(pathA, "utf8"));
  });

  it("#5755: remote installation settings are set, kept through an unrelated edit, refused when invalid and cleared the same way by both writers", () => {
    const pathA = join(dirA, "hosts.yaml");
    const pathB = join(dirB, "hosts.yaml");
    seedBoth(pathA, pathB);
    const installation = { remote_home: "/srv/openrig-2/state", remote_cli: "/srv/openrig-2/bin/rig", remote_url: "http://127.0.0.1:7533" };
    for (const [update, path] of [[cliUpdateHostEntry, pathA], [daemonUpdateHostEntry, pathB]] as const) {
      expect(update("vm-a", installation, path).ok).toBe(true);
      expect(update("vm-a", { notes: "an unrelated edit" }, path).ok).toBe(true);
    }
    const loaded = cliLoadHostRegistry(pathA);
    expect(loaded.ok && loaded.registry.hosts.find((h) => h.id === "vm-a")).toMatchObject(installation);
    expect(readFileSync(pathB, "utf8")).toBe(readFileSync(pathA, "utf8"));

    const refusedA = cliUpdateHostEntry("vm-a", { remote_home: "relative/home" }, pathA);
    const refusedB = daemonUpdateHostEntry("vm-a", { remote_home: "relative/home" }, pathB);
    expect(refusedA.ok).toBe(false);
    expect(refusedB.ok).toBe(false);
    const text = (r: object, dir: string) => ((r as { error?: string }).error ?? "").split(dir).join("<dir>");
    expect(text(refusedB, dirB)).toBe(text(refusedA, dirA));
    expect(text(refusedA, dirA)).toContain("remote_home: optional, but if present must be an absolute path on that machine");
    // An address rig would not reach as written (a base path, a query, http on port 80 or with no port) is refused by both
    // writers before anything is written.
    const before = readFileSync(pathA, "utf8");
    for (const url of ["http://127.0.0.1:7533/base?x=1", "https://b.example/open/base", "http://b.example:80", "http://b.example"]) {
      const refusedUrlA = cliUpdateHostEntry("vm-a", { remote_url: url }, pathA);
      const refusedUrlB = daemonUpdateHostEntry("vm-a", { remote_url: url }, pathB);
      expect(refusedUrlA.ok, url).toBe(false);
      expect(refusedUrlB.ok, url).toBe(false);
      expect(text(refusedUrlB, dirB), url).toBe(text(refusedUrlA, dirA));
      expect(text(refusedUrlA, dirA), url).toContain("remote_url: optional, but if present must be the origin of that machine's daemon, as rig reaches it unchanged");
      expect(readFileSync(pathA, "utf8"), url).toBe(before);
      expect(readFileSync(pathB, "utf8"), url).toBe(before);
    }
    // One root slash is accepted and kept as written; the executor leaves it out of the command.
    for (const [update, path] of [[cliUpdateHostEntry, pathA], [daemonUpdateHostEntry, pathB]] as const) {
      expect(update("vm-a", { remote_url: "https://b.example:8443/" }, path).ok).toBe(true);
    }
    expect(readFileSync(pathB, "utf8")).toBe(readFileSync(pathA, "utf8"));
    expect(readFileSync(pathA, "utf8")).toContain("remote_url: https://b.example:8443/");
    for (const [update, path] of [[cliUpdateHostEntry, pathA], [daemonUpdateHostEntry, pathB]] as const) {
      expect(update("vm-a", { remote_url: installation.remote_url }, path).ok).toBe(true);
    }
    const onHttpA = cliUpdateHostEntry("h1", { remote_cli: "/srv/rig" }, pathA);
    const onHttpB = daemonUpdateHostEntry("h1", { remote_cli: "/srv/rig" }, pathB);
    expect(onHttpA.ok).toBe(false);
    expect(text(onHttpB, dirB)).toBe(text(onHttpA, dirA));
    expect(readFileSync(pathB, "utf8")).toBe(readFileSync(pathA, "utf8"));

    for (const [update, path] of [[cliUpdateHostEntry, pathA], [daemonUpdateHostEntry, pathB]] as const) {
      expect(update("vm-a", { remote_home: "", remote_cli: "", remote_url: "" }, path).ok).toBe(true);
    }
    expect(readFileSync(pathA, "utf8")).not.toContain("remote_");
    expect(readFileSync(pathB, "utf8")).toBe(readFileSync(pathA, "utf8"));
  });

  it("#3269: pull receivers and queue fields through add/edit/remove → identical yaml bytes out, receivers kept", () => {
    const pathA = join(dirA, "hosts.yaml");
    const pathB = join(dirB, "hosts.yaml");
    seedBoth(pathA, pathB);

    const steps: Array<[string, (p: string) => { ok: boolean }, (p: string) => { ok: boolean }]> = [
      ["add pull receiver", (p) => cliAddHostEntry({ id: "laptop", hostId: "host-1234abcd", queue_delivery: "pull" }, p), (p) => daemonAddHostEntry({ id: "laptop", hostId: "host-1234abcd", queue_delivery: "pull" }, p)],
      ["unrelated add", (p) => cliAddHostEntry({ id: "vm-c", transport: "ssh", target: "c" }, p), (p) => daemonAddHostEntry({ id: "vm-c", transport: "ssh", target: "c" }, p)],
      ["ssh queue_pull", (p) => cliUpdateHostEntry("vm-a", { queue_pull: true, queue_pull_as: "me" }, p), (p) => daemonUpdateHostEntry("vm-a", { queue_pull: true, queue_pull_as: "me" }, p)],
      ["http queue_delivery", (p) => cliUpdateHostEntry("h1", { queue_delivery: "pull" }, p), (p) => daemonUpdateHostEntry("h1", { queue_delivery: "pull" }, p)],
      ["receiver notes", (p) => cliUpdateHostEntry("laptop", { notes: "home" }, p), (p) => daemonUpdateHostEntry("laptop", { notes: "home" }, p)],
      ["receiver hostId", (p) => cliUpdateHostEntry("laptop", { hostId: "host-laptop" }, p), (p) => daemonUpdateHostEntry("laptop", { hostId: "host-laptop" }, p)],
      ["clear receiver hostId", (p) => cliUpdateHostEntry("laptop", { hostId: "" }, p), (p) => daemonUpdateHostEntry("laptop", { hostId: "" }, p)],
      ["unrelated remove", (p) => cliRemoveHostEntry("vm-c", p), (p) => daemonRemoveHostEntry("vm-c", p)],
    ];
    for (const [label, cli, daemon] of steps) {
      expect(cli(pathA).ok, label).toBe(true);
      expect(daemon(pathB).ok, label).toBe(true);
      expect(readFileSync(pathB, "utf8"), label).toBe(readFileSync(pathA, "utf8"));
      const loaded = loadHostRegistry(pathB);
      expect(loaded.ok && loaded.registry.pullReceivers?.map((r) => r.id), label).toEqual(["laptop"]);
    }

    expect(cliRemoveHostEntry("laptop", pathA).ok).toBe(true);
    expect(daemonRemoveHostEntry("laptop", pathB).ok).toBe(true);
    expect(readFileSync(pathB, "utf8")).toBe(readFileSync(pathA, "utf8"));
    const loaded = loadHostRegistry(pathB);
    expect(loaded.ok && loaded.registry.pullReceivers).toEqual([]);
  });

  it("identical refusal verdicts: unknown id / fixed id / fixed transport / unknown field / no changes — same error text", () => {
    const pathA = join(dirA, "hosts.yaml");
    const pathB = join(dirB, "hosts.yaml");
    seedBoth(pathA, pathB);

    const PAIRS: Array<[string, () => { ok: boolean; error?: string }, () => { ok: boolean; error?: string }]> = [
      ["unknown id", () => cliUpdateHostEntry("nope", { target: "x" }, pathA), () => daemonUpdateHostEntry("nope", { target: "x" }, pathB)],
      ["fixed id", () => cliUpdateHostEntry("vm-a", { id: "other" }, pathA), () => daemonUpdateHostEntry("vm-a", { id: "other" }, pathB)],
      ["fixed transport", () => cliUpdateHostEntry("vm-a", { transport: "http" }, pathA), () => daemonUpdateHostEntry("vm-a", { transport: "http" }, pathB)],
      ["unknown field", () => cliUpdateHostEntry("vm-a", { targets: "x" }, pathA), () => daemonUpdateHostEntry("vm-a", { targets: "x" }, pathB)],
      ["no changes", () => cliUpdateHostEntry("vm-a", {}, pathA), () => daemonUpdateHostEntry("vm-a", {}, pathB)],
      ["remove unknown", () => cliRemoveHostEntry("nope", pathA), () => daemonRemoveHostEntry("nope", pathB)],
      // #3269: queue_pull is for ssh and http entries, and queue_pull_as needs it.
      ["add pull receiver", () => cliAddHostEntry({ id: "vm-a", queue_delivery: "pull" }, pathA), () => daemonAddHostEntry({ id: "vm-a", queue_delivery: "pull" }, pathB)],
      ["queue_pull_as alone on http", () => cliUpdateHostEntry("h1", { queue_pull_as: "me" }, pathA), () => daemonUpdateHostEntry("h1", { queue_pull_as: "me" }, pathB)],
      ["queue_pull_as alone", () => cliUpdateHostEntry("vm-a", { queue_pull_as: "me" }, pathA), () => daemonUpdateHostEntry("vm-a", { queue_pull_as: "me" }, pathB)],
    ];
    for (const [label, cli, daemon] of PAIRS) {
      const a = cli();
      const b = daemon();
      expect(a.ok, label).toBe(false);
      expect(b.ok, label).toBe(false);
      expect((b as { error: string }).error.replaceAll(pathB, "<path>"), label)
        .toBe((a as { error: string }).error.replaceAll(pathA, "<path>"));
    }
    // nothing was written by any refusal
    expect(readFileSync(pathB, "utf8")).toBe(readFileSync(pathA, "utf8"));
    // #3269: an http entry may pull too (over its url, with its bearer), and both write the same.
    expect(cliUpdateHostEntry("h1", { queue_pull: true }, pathA).ok).toBe(true);
    expect(daemonUpdateHostEntry("h1", { queue_pull: true }, pathB).ok).toBe(true);
    expect(readFileSync(pathB, "utf8")).toBe(readFileSync(pathA, "utf8"));

    // #3269: the same refusals on a pull receiver.
    expect(cliAddHostEntry({ id: "laptop", queue_delivery: "pull" }, pathA).ok).toBe(true);
    expect(daemonAddHostEntry({ id: "laptop", queue_delivery: "pull" }, pathB).ok).toBe(true);
    const RECEIVER_PAIRS: Array<[string, () => { ok: boolean; error?: string }, () => { ok: boolean; error?: string }]> = [
      ["reserved receiver hostId", () => cliUpdateHostEntry("laptop", { hostId: "local" }, pathA), () => daemonUpdateHostEntry("laptop", { hostId: "local" }, pathB)],
      ["clear queue_delivery", () => cliUpdateHostEntry("laptop", { queue_delivery: "" }, pathA), () => daemonUpdateHostEntry("laptop", { queue_delivery: "" }, pathB)],
      ["fixed transport", () => cliUpdateHostEntry("laptop", { transport: "ssh" }, pathA), () => daemonUpdateHostEntry("laptop", { transport: "ssh" }, pathB)],
    ];
    for (const [label, cli, daemon] of RECEIVER_PAIRS) {
      const a = cli();
      const b = daemon();
      expect(a.ok, label).toBe(false);
      expect(b.ok, label).toBe(false);
      expect((b as { error: string }).error.replaceAll(pathB, "<path>"), label)
        .toBe((a as { error: string }).error.replaceAll(pathA, "<path>"));
    }
    expect(readFileSync(pathB, "utf8")).toBe(readFileSync(pathA, "utf8"));
  });
});

describe("hosts-registry reader — daemon behaviors", () => {
  it("missing file returns the canonical what/why/fix error, never a throw", () => {
    const res = loadHostRegistry("/nonexistent/hosts.yaml");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("host registry not found at /nonexistent/hosts.yaml");
  });

  it("loads + validates a real file from disk", () => {
    const dir = mkdtempSync(join(tmpdir(), "hosts-reg-"));
    const p = join(dir, "hosts.yaml");
    writeFileSync(p, "hosts:\n  - id: vps-1\n    transport: http\n    url: http://vps-1:7433\n    bearer_env: VPS1_TOKEN\n");
    const res = loadHostRegistry(p);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.registry.hosts[0]).toMatchObject({ id: "vps-1", transport: "http" });
    rmSync(dir, { recursive: true, force: true });
  });

  it("unknown host id names the id and lists known ids (the FR-4 per-entry message)", () => {
    const reg = { hosts: [{ id: "a", transport: "ssh" as const, target: "a.local" }] };
    const res = resolveHost(reg, "nope");
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain("unknown host id 'nope'");
      expect(res.error).toContain("Known host ids: a");
    }
  });

  it("both twins refuse a directory-only id (directory:<machine id>) the same way, saying it has no route here, never that it's gone", () => {
    // An alias equal to the machine id still resolves to its own entry; only the prefixed id is refused.
    const reg = { hosts: [{ id: "host-b", transport: "ssh" as const, target: "b.local" }] };
    const daemon = resolveHost(reg, "directory:host-b");
    const cli = cliResolveHost(reg, "directory:host-b");
    expect(daemon).toEqual(cli);
    expect(daemon).toEqual({ ok: false, error: "'directory:host-b' is listed in the network's directory, but this machine has no route to it yet. Pair or link it here to act on it." });
    expect(resolveHost(reg, "host-b")).toMatchObject({ ok: true, host: { id: "host-b" } });
    expect(cliResolveHost(reg, "host-b")).toMatchObject({ ok: true, host: { id: "host-b" } });
  });

  it("placement resolution rejects ssh-transport hosts with the remote-up fix message (mirrors runRemoteHttpOp's shipped rejection, surfaced at validation time)", () => {
    const reg = {
      hosts: [
        { id: "ssh-host", transport: "ssh" as const, target: "x.local" },
        { id: "http-host", transport: "http" as const, url: "http://y:7433", bearer_env: "T" },
      ],
    };
    const sshRes = resolvePlacementHost(reg, "ssh-host");
    expect(sshRes.ok).toBe(false);
    if (!sshRes.ok) expect(sshRes.error).toContain("cannot carry remote rig-up");
    expect(resolvePlacementHost(reg, "http-host").ok).toBe(true);
  });
});

// The reply hint for a message from another machine (reply-route-hint.ts) treats a registry it couldn't load as
// known-empty only when the file is absent. Both twins mark exactly that case, and nothing else.
describe("hosts-registry loaders — the missing-file marker means ENOENT only (both twins)", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "hosts-missing-")); });
  afterEach(() => { chmodSync(dir, 0o700); rmSync(dir, { recursive: true, force: true }); });

  const both = (p: string) => [loadHostRegistry(p), cliLoadHostRegistry(p)];

  it("an absent file is marked missing, with the same error as before", () => {
    for (const res of both(join(dir, "hosts.yaml"))) {
      expect(res).toMatchObject({ ok: false, missing: true });
      if (!res.ok) expect(res.error).toContain(`host registry not found at ${join(dir, "hosts.yaml")}`);
    }
  });

  it("an unreadable directory, a dangling link, a parse error or an invalid entry is not marked missing", () => {
    const locked = join(dir, "locked");
    mkdirSync(locked);
    writeFileSync(join(locked, "hosts.yaml"), "hosts: []\n");
    chmodSync(locked, 0o000);
    const dangling = join(dir, "dangling.yaml");
    symlinkSync(join(dir, "nowhere.yaml"), dangling);
    const unparseable = join(dir, "bad.yaml");
    writeFileSync(unparseable, "hosts: [\n");
    const invalid = join(dir, "invalid.yaml");
    writeFileSync(invalid, "hosts: {}\n");
    try {
      const paths = [dangling, unparseable, invalid];
      // Permission bits don't stop root, so the locked directory is only a case for an ordinary user.
      if (process.getuid?.() !== 0) paths.push(join(locked, "hosts.yaml"));
      for (const p of paths) {
        for (const res of both(p)) {
          expect(res.ok).toBe(false);
          expect(res).not.toHaveProperty("missing");
        }
      }
    } finally { chmodSync(locked, 0o700); }
  });
});
