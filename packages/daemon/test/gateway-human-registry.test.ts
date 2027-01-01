import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { stringify as stringifyYaml } from "yaml";
import {
  validateHumanFragment,
  addHumanFragment,
  setHumanField,
  parseBindingSpec,
  projectHumans,
  writeProjection,
  loadHumanRegistry,
  humansDir,
  projectionPath,
  participantsPath,
  OPERATOR_HUMAN_DEFAULT_SLOT,
  type HumanFragment,
} from "../src/domain/gateway/human-registry.js";
import { setSharedChannel } from "../src/domain/gateway/participants.js";

// M1 A3 — human fragments + generated registry projection. Schema b2a2594b
// (prefs per-ENTITY, role per-BINDING). Proof-5: two fragments -> projection;
// a fragment edit re-projects; the projection hand-edit refuses.

function fragment(over: Partial<HumanFragment> = {}): Record<string, unknown> {
  const entityId = (over.entityId as string) ?? "mike";
  return {
    entityId,
    class: "human",
    displayName: "Mike",
    address: `${entityId}@external`, // the registered convention; override to test the pin
    connectorBindings: [
      { kind: "slack", connectorRef: "slack-main", secretsRef: "vault://slack/mike", role: "primary" },
    ],
    prefs: { deliveryClass: "B" },
    ...over,
  };
}

describe("A3 human-fragment validation (add-time == load-time)", () => {
  it("accepts a well-formed fragment", () => {
    const r = validateHumanFragment(fragment());
    expect(r.ok).toBe(true);
  });

  it("rejects an unknown class (closed enum)", () => {
    const r = validateHumanFragment(fragment({ class: "agent" as HumanFragment["class"] }));
    expect(r.ok).toBe(false);
  });

  it("rejects an unknown connector kind (closed enum)", () => {
    const r = validateHumanFragment({ ...fragment(), connectorBindings: [{ kind: "telegram", connectorRef: "x", secretsRef: "v", role: "primary" }] });
    expect(r.ok).toBe(false);
  });

  it("accepts a relay connector binding and preserves kind=relay", () => {
    const r = validateHumanFragment({
      ...fragment(),
      connectorBindings: [
        { kind: "relay", connectorRef: "bridge-main", secretsRef: "file:/etc/openrig/relay.env", role: "primary", handle: "mike" },
      ],
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.fragment.connectorBindings[0]).toEqual({
        kind: "relay",
        connectorRef: "bridge-main",
        secretsRef: "file:/etc/openrig/relay.env",
        role: "primary",
        handle: "mike",
      });
    }
  });

  it("parseBindingSpec supports relay file:<absolute-env-file> syntax and rejects relative file: paths", () => {
    const ok = parseBindingSpec("relay:bridge-main:file:/etc/openrig/relay.env:primary:handle=mike");
    expect(ok).toEqual({
      ok: true,
      binding: {
        kind: "relay",
        connectorRef: "bridge-main",
        secretsRef: "file:/etc/openrig/relay.env",
        role: "primary",
        handle: "mike",
      },
    });
    expect(parseBindingSpec("relay:bridge-main:file:relative/relay.env:primary:handle=mike").ok).toBe(false);
    expect(parseBindingSpec("relay:bridge-main:file::primary:handle=mike").ok).toBe(false);
  });

  it("parseBindingSpec preserves Slack relative-file backward-compatibility", () => {
    const parsed = parseBindingSpec("slack:slack-main:file:relative/secrets.env:primary:handle=mike");
    expect(parsed).toEqual({
      ok: true,
      binding: {
        kind: "slack",
        connectorRef: "slack-main",
        secretsRef: "file:relative/secrets.env",
        role: "primary",
        handle: "mike",
      },
    });
  });

  it("accepts a person with no connector binding, as an empty list or left out, and rejects a value that isn't a list", () => {
    expect(validateHumanFragment({ ...fragment(), connectorBindings: [] })).toMatchObject({ ok: true, fragment: { connectorBindings: [] } });
    const { connectorBindings: _none, ...withoutBindings } = fragment();
    expect(validateHumanFragment(withoutBindings)).toMatchObject({ ok: true, fragment: { connectorBindings: [] } });
    expect(validateHumanFragment({ ...fragment(), connectorBindings: "slack" as never }).ok).toBe(false);
  });

  it("rejects an entity with NO primary binding (exactly-one-primary)", () => {
    const r = validateHumanFragment({ ...fragment(), connectorBindings: [{ kind: "slack", connectorRef: "x", secretsRef: "v", role: "secondary" }] });
    expect(r.ok).toBe(false);
  });

  it("rejects an entity with TWO primary bindings (exactly-one-primary)", () => {
    const r = validateHumanFragment({ ...fragment(), connectorBindings: [
      { kind: "slack", connectorRef: "a", secretsRef: "v1", role: "primary" },
      { kind: "slack", connectorRef: "b", secretsRef: "v2", role: "primary" },
    ] });
    expect(r.ok).toBe(false);
  });

  it("accepts multiple bindings with exactly one primary (per-binding routing)", () => {
    const r = validateHumanFragment({ ...fragment(), connectorBindings: [
      { kind: "slack", connectorRef: "a", secretsRef: "v1", role: "primary" },
      { kind: "slack", connectorRef: "b", secretsRef: "v2", role: "secondary" },
    ] });
    expect(r.ok).toBe(true);
  });

  it("rejects a bad deliveryClass (A-D closed set)", () => {
    const r = validateHumanFragment(fragment({ prefs: { deliveryClass: "E" } as HumanFragment["prefs"] }));
    expect(r.ok).toBe(false);
  });

  it("rejects an empty secretsRef (pointer required, never the secret)", () => {
    const r = validateHumanFragment({ ...fragment(), connectorBindings: [{ kind: "slack", connectorRef: "x", secretsRef: "", role: "primary" }] });
    expect(r.ok).toBe(false);
  });

  it("rejects a non-slug entityId", () => {
    expect(validateHumanFragment(fragment({ entityId: "Mike Jones" })).ok).toBe(false);
    expect(validateHumanFragment(fragment({ entityId: "../evil" })).ok).toBe(false);
  });

  it("human-operator@kernel is the fallback HUMAN slot, NOT a fragment", () => {
    expect(OPERATOR_HUMAN_DEFAULT_SLOT).toBe("human-operator@kernel");
  });
});

describe("A3 proof-5 — fragments -> generated projection; re-project; hand-edit refuses", () => {
  let home: string;
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), "a3-humans-")); });
  afterEach(() => { rmSync(home, { recursive: true, force: true }); });

  it("nobody registered (no fragments, no projection): still refused, saying so and naming rig gateway human add", () => {
    const loaded = loadHumanRegistry(home);
    expect(loaded).toEqual({
      ok: false,
      error: "no human configured yet — register one: rig gateway human add <entityId> --display-name … --delivery-class B [--default] (a connector --binding is optional)",
      noHumans: true,
    });
    expect(existsSync(projectionPath(home))).toBe(false); // a load never creates the projection
  });

  // existsSync says false for a path it can't reach (its folder has no search permission), as for one that isn't there,
  // so a registry that can't be read must not read as nobody registered, whether it's projected or loaded. Skipped for
  // uid 0, which ignores file modes.
  const cantRead = (path: string) => ({ ok: false, error: `can't read the person registry at ${path} (EACCES), so whether anyone is `
    + "registered isn't known: give the daemon's user access to it and the folders above it" });
  /** `read`, with the gateway folder unsearchable for the call, then put back. */
  const unsearchable = <T>(read: () => T): T => {
    chmodSync(join(home, "gateway"), 0o600);
    try { return read(); } finally { chmodSync(join(home, "gateway"), 0o755); }
  };
  it.skipIf(process.getuid?.() === 0)("a registry that can't be read isn't nobody registered: the error names the path, its code and the fix", () => {
    expect(addHumanFragment(fragment({ entityId: "mike" }), home).ok).toBe(true);
    expect(unsearchable(() => projectHumans(home))).toEqual(cantRead(humansDir(home)));
    expect(unsearchable(() => loadHumanRegistry(home))).toEqual(cantRead(humansDir(home)));
    expect(loadHumanRegistry(home)).toMatchObject({ ok: true, entities: [{ entityId: "mike" }] });
  });

  // A writer that checks against the registry first passes on what's wrong with it, and never calls a registry it can't
  // read invalid.
  it.skipIf(process.getuid?.() === 0)("adding a person, or a shared channel, against a registry it can't read says so, not that it's invalid", () => {
    expect(addHumanFragment(fragment({ entityId: "mike" }), home).ok).toBe(true);
    const [person, channel] = unsearchable(() => [
      addHumanFragment(fragment({ entityId: "sam", displayName: "Sam" }), home),
      setSharedChannel("ops-room", { displayName: "Ops Room",
        channel: { connector: "slack", connectorRef: "slack-main", secretsRef: "vault://slack/bot", channelId: "COPSROOM" } }, {}, home),
    ]);
    expect(person).toEqual({ ok: false, error: `cannot validate handle uniqueness against the existing registry: ${cantRead(humansDir(home)).error}` });
    expect(channel).toEqual({ ok: false, error: `can't check participants against the person registry: ${cantRead(humansDir(home)).error}` });
    expect(existsSync(join(humansDir(home), "sam.yaml"))).toBe(false);
    expect(existsSync(participantsPath(home))).toBe(false);
  });

  it("fragments present but the projection missing keeps the projection repair message", () => {
    expect(addHumanFragment(fragment({ entityId: "mike" }), home).ok).toBe(true);
    rmSync(projectionPath(home));
    expect(loadHumanRegistry(home)).toEqual({ ok: false, error: `registry projection missing at ${projectionPath(home)} — re-project from the fragments` });
  });

  it("two fragments (founder + one) -> projection lists BOTH, sorted, DO-NOT-EDIT header", () => {
    expect(addHumanFragment(fragment({ entityId: "mike", address: "mike@external" }), home).ok).toBe(true);
    expect(addHumanFragment(fragment({ entityId: "founder", displayName: "Founder", address: "founder@external" }), home).ok).toBe(true);

    // both fragment files exist
    expect(existsSync(join(humansDir(home), "mike.yaml"))).toBe(true);
    expect(existsSync(join(humansDir(home), "founder.yaml"))).toBe(true);

    const proj = readFileSync(projectionPath(home), "utf8");
    expect(proj).toContain("GENERATED FILE — DO NOT EDIT");

    const loaded = loadHumanRegistry(home);
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.entities.map((e) => e.entityId)).toEqual(["founder", "mike"]); // sorted
    }
  });

  it("a fragment EDIT re-projects (projection tracks the fragment = truth)", () => {
    addHumanFragment(fragment({ entityId: "mike", prefs: { deliveryClass: "B" } }), home);
    const before = readFileSync(projectionPath(home), "utf8");
    // edit the fragment via the EXPLICIT replace path (deliveryClass B -> D) + re-project
    expect(addHumanFragment(fragment({ entityId: "mike", prefs: { deliveryClass: "D" } }), home, { replace: true }).ok).toBe(true);
    const after = readFileSync(projectionPath(home), "utf8");
    expect(after).not.toBe(before);
    expect(after).toContain("deliveryClass: D");
    expect(loadHumanRegistry(home).ok).toBe(true);
  });

  it("a HAND-EDIT of the projection is REFUSED at load (fragment is truth)", () => {
    addHumanFragment(fragment({ entityId: "mike" }), home);
    expect(loadHumanRegistry(home).ok).toBe(true); // clean
    // hand-edit the generated projection
    const p = projectionPath(home);
    writeFileSync(p, readFileSync(p, "utf8") + "\n# sneaky hand edit\n");
    const loaded = loadHumanRegistry(home);
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) expect(loaded.error).toMatch(/HAND-EDITED|DRIFT/i);
  });

  it("a canonically serialized legacy semantic hand-edit is REFUSED at load", () => {
    const original = fragment({ entityId: "founder", displayName: "Founder", address: "founder@external" });
    addHumanFragment(original, home);
    const path = projectionPath(home);
    const legacy = readFileSync(path, "utf8").replace(
      /# Projection format: v2 content-addressed\n# projection-body-sha256: [a-f0-9]{64}\n/,
      "",
    );
    const originalBody = stringifyYaml({ entities: [original] });
    expect(legacy.endsWith(originalBody)).toBe(true);
    const handEdited = legacy.slice(0, -originalBody.length) + stringifyYaml({
      entities: [fragment({ entityId: "founder", displayName: "Hand Edited Founder", address: "founder@external" })],
    });
    writeFileSync(path, handEdited);

    const loaded = loadHumanRegistry(home);
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) expect(loaded.error).toMatch(/HAND-EDITED|DRIFT/i);
    expect(readFileSync(path, "utf8")).toBe(handEdited);
  });

  it("passive reads validate a compatible legacy projection without rewriting it", () => {
    addHumanFragment(fragment({ entityId: "mike" }), home);
    const path = projectionPath(home);
    const legacy = readFileSync(path, "utf8").replace(
      /# Projection format: v2 content-addressed\n# projection-body-sha256: [a-f0-9]{64}\n/, "",
    );
    writeFileSync(path, legacy);
    expect(loadHumanRegistry(home, { readOnly: true }).ok).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(legacy);
  });

  it("accepts a canonical legacy projection once and rewrites it to the content-addressed format", () => {
    addHumanFragment(fragment({ entityId: "mike" }), home);
    const path = projectionPath(home);
    const legacy = readFileSync(path, "utf8").replace(
      /# Projection format: v2 content-addressed\n# projection-body-sha256: [a-f0-9]{64}\n/,
      "",
    );
    writeFileSync(path, legacy);

    expect(loadHumanRegistry(home).ok).toBe(true);
    expect(readFileSync(path, "utf8")).toMatch(/Projection format: v2 content-addressed/);
  });

  it("an INVALID fragment on disk fails projection LOUD (load-time == add-time)", () => {
    addHumanFragment(fragment({ entityId: "mike" }), home);
    // plant a structurally-invalid fragment beside the valid one
    writeFileSync(join(humansDir(home), "bad.yaml"), "entityId: bad\nclass: human\n"); // missing bindings/prefs
    const proj = projectHumans(home);
    expect(proj.ok).toBe(false);
  });

  it("a filename != <entityId>.yaml is refused (collision-free key)", () => {
    addHumanFragment(fragment({ entityId: "mike" }), home); // creates humansDir + mike.yaml
    // a valid-content fragment under the WRONG filename (entityId "mike" in wrongname.yaml)
    writeFileSync(join(humansDir(home), "wrongname.yaml"), stringifyYaml(fragment({ entityId: "mike" })));
    const proj = projectHumans(home);
    expect(proj.ok).toBe(false);
  });

  // pt2 r1 MUST — no silent clobber (managed-config data-safety; mirror addHostEntry).
  it("addHumanFragment REFUSES an existing entityId (no silent overwrite)", () => {
    expect(addHumanFragment(fragment({ entityId: "founder", displayName: "Founder" }), home).ok).toBe(true);
    const dup = addHumanFragment(fragment({ entityId: "founder", displayName: "Impostor" }), home);
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.error).toMatch(/exists|already/i);
    // the on-disk fragment is UNCHANGED (no clobber)
    const loaded = loadHumanRegistry(home);
    expect(loaded.ok && loaded.entities[0]!.displayName).toBe("Founder");
  });

  it("addHumanFragment { replace: true } is the EXPLICIT update path", () => {
    addHumanFragment(fragment({ entityId: "founder", displayName: "Founder" }), home);
    const r = addHumanFragment(fragment({ entityId: "founder", displayName: "Founder Renamed" }), home, { replace: true });
    expect(r.ok).toBe(true);
    const loaded = loadHumanRegistry(home);
    expect(loaded.ok && loaded.entities[0]!.displayName).toBe("Founder Renamed");
  });

  it("setHumanField updates binding.<n> to a relay file binding and enforces connectorRef+handle uniqueness", () => {
    expect(addHumanFragment(fragment({ entityId: "mike", address: "mike@external" }), home).ok).toBe(true);
    expect(addHumanFragment(fragment({ entityId: "founder", displayName: "Founder", address: "founder@external" }), home).ok).toBe(true);

    const setMike = setHumanField(
      "mike",
      "binding.0",
      "relay:bridge-1:file:/etc/openrig/relay1.env:primary:handle=shared-alias",
      home,
    );
    expect(setMike.ok).toBe(true);

    const conflictSameRelay = setHumanField(
      "founder",
      "binding.0",
      "relay:bridge-1:file:/etc/openrig/relay1.env:primary:handle=shared-alias",
      home,
    );
    expect(conflictSameRelay.ok).toBe(false);

    const okOtherRelay = setHumanField(
      "founder",
      "binding.0",
      "relay:bridge-2:file:/etc/openrig/relay2.env:primary:handle=shared-alias",
      home,
    );
    expect(okOtherRelay.ok).toBe(true);
  });
});

describe("A3 pt2 — hardening (r1 pooled notes)", () => {
  it("rejects UNKNOWN top-level keys (a typo must not silently degrade)", () => {
    expect(validateHumanFragment({ ...fragment(), bogus: 1 }).ok).toBe(false);
  });
  it("rejects an unknown key inside prefs (awya: typo)", () => {
    expect(validateHumanFragment(fragment({ prefs: { deliveryClass: "B", awya: true } as unknown as HumanFragment["prefs"] })).ok).toBe(false);
  });
  it("prefs.permissionAlertDelayMinutes (#5234) is a whole number of minutes, 1 or more, with no upper limit, and absent by default", () => {
    const withDelay = (permissionAlertDelayMinutes: unknown) =>
      validateHumanFragment(fragment({ prefs: { deliveryClass: "B", permissionAlertDelayMinutes } as unknown as HumanFragment["prefs"] }));
    for (const ok of [1, 10, 60, 90, 1440]) {
      const r = withDelay(ok);
      expect(r.ok, String(ok)).toBe(true);
      if (r.ok) expect(r.fragment.prefs).toEqual({ deliveryClass: "B", permissionAlertDelayMinutes: ok });
    }
    for (const bad of [0, 2.5, -1, "10", null, true]) {
      const r = withDelay(bad);
      expect(r.ok, String(bad)).toBe(false);
      if (!r.ok) expect(r.error).toContain("permissionAlertDelayMinutes must be a whole number of minutes, 1 or more");
    }
    const plain = validateHumanFragment(fragment());
    expect(plain.ok && plain.fragment.prefs).toEqual({ deliveryClass: "B" });
  });
  it("rejects an unknown key inside a connectorBinding", () => {
    expect(validateHumanFragment({ ...fragment(), connectorBindings: [{ kind: "slack", connectorRef: "x", secretsRef: "v", role: "primary", bogus: 1 }] }).ok).toBe(false);
  });
  it("pins address to <entityId>@external (mike@externalx is NOT a registered ref)", () => {
    expect(validateHumanFragment(fragment({ entityId: "mike", address: "mike@externalx" })).ok).toBe(false);
    expect(validateHumanFragment(fragment({ entityId: "mike", address: "mike@external" })).ok).toBe(true);
    expect(validateHumanFragment(fragment({ entityId: "mike", address: "other@external" })).ok).toBe(false); // must match entityId
  });
});

// (the `rig gateway human add` VERB integration tests moved to cli/test/
// gateway-human-registry-verb.test.ts — the verb lives in the cli package and
// lazy-imports this module via the @openrig/daemon/gateway-human-registry subpath.)
