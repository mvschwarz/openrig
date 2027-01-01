// Urgent text route, unit level (no daemon): the route side file (text-routes.ts), the daemon's reply-code and
// verification records (text-route-store.ts), and the correlation of a reply that carries no replyRef
// (text-route-inbound.ts). These check the urgent text route design (sections 3, 4, 6 and 7),
// not the builder's code: each case says in a comment what failure would look like.
//
// The integration cases (a real daemon with two recording bridges) are in text-route-integration.test.ts.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import type Database from "better-sqlite3";
import {
  addHumanFragment,
  humansDir,
  loadHumanRegistry,
  projectHumans,
  projectionPath,
  validateHumanFragment,
} from "../src/domain/gateway/human-registry.js";
import {
  checkCurrentTextRoute,
  readTextRoutesFile,
  setTextRoute,
  textRouteBindingProblem,
  textRoutesPath,
  validateTextRoutesFile,
} from "../src/domain/gateway/text-routes.js";
import {
  leadingReplyCode,
  replyCodeFor,
  replyCodeTokens,
  stripLeadingReplyCode,
  TextRouteStore,
} from "../src/domain/gateway/text-route-store.js";
import type { HumanFragment } from "../src/domain/gateway/human-registry.js";
import { correlateTextReply, textReplyCandidates } from "../src/domain/gateway/text-route-inbound.js";
import { renderTextRouteMessage } from "../src/domain/gateway/relay-outbound.js";
import type { QueueItem, QueueRepository } from "../src/domain/queue-repository.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

// What a released daemon's person registry accepts, copied here on purpose (not imported): the point is that these
// sets are frozen in older releases. A text route must never add a key to a person's fragment or to a binding, or a
// rollback would refuse the WHOLE registry (design section 2.3, item 4; design choice 1).
const OLDER_READER_FRAGMENT_KEYS = new Set(["entityId", "class", "displayName", "address", "connectorBindings", "prefs", "subscriptions"]);
const OLDER_READER_BINDING_KEYS = new Set(["kind", "connectorRef", "secretsRef", "role", "handle"]);

describe("the text route side file (text-routes.ts)", () => {
  let home: string;
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), "text-routes-")); });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const slackPrimary = (id: string) => ({ kind: "slack", connectorRef: "primary", secretsRef: `vault://slack/${id}`, role: "primary", handle: `U${id.toUpperCase()}` });
  const relaySecondary = (ref: string, handle?: string) => ({ kind: "relay", connectorRef: ref, secretsRef: `file:${home}/relay-${ref}.env`, role: "secondary", ...(handle ? { handle } : {}) });
  const addPerson = (entityId: string, connectorBindings: unknown[]) => {
    const added = addHumanFragment({ entityId, class: "human", displayName: entityId, address: `${entityId}@external`, connectorBindings, prefs: { deliveryClass: "B" } }, home);
    expect(added.ok, added.ok ? "" : added.error).toBe(true);
  };
  /** Pat: Slack primary (unchanged) plus a relay binding, role secondary, with the alias handle the text bridge posts. */
  const addPat = () => addPerson("pat", [slackPrimary("pat"), relaySecondary("phone-text", "pat-phone")]);
  const fragmentFiles = () => readdirSync(humansDir(home)).filter((f) => f.endsWith(".yaml")).sort();
  const fragmentBytes = () => fragmentFiles().map((f) => readFileSync(join(humansDir(home), f), "utf8"));

  describe("validateTextRoutesFile: a closed, versioned structure with the design's defaults", () => {
    it("fills the defaults: filter urgent-only, content summary, not paused", () => {
      // Failure: a missing filter that defaulted to every-interrupt would text a person for every class-A ask; a missing
      // content that defaulted to full would put whole asks through the carrier in plain text (design choice 6).
      const result = validateTextRoutesFile({ version: 1, routes: { pat: { connectorRef: "phone-text" } } });
      expect(result).toEqual({ ok: true, warnings: [], file: { version: 1, routes: {
        pat: { connectorRef: "phone-text", filter: "urgent-only", content: "summary", paused: false } } } });
    });

    it("reads an empty file as nobody having a text route", () => {
      // Failure: an empty (null) document read as broken would report every person's text route as not ready.
      expect(validateTextRoutesFile(null)).toEqual({ ok: true, warnings: [], file: { version: 1, routes: {} } });
    });

    it.each([
      ["a non-mapping document", ["routes"], /mapping/],
      ["an unknown top-level key", { version: 1, routes: {}, owners: {} }, /unknown key 'owners'/],
      ["a version this reader doesn't know", { version: 2, routes: {} }, /version must be 1/],
      ["no version", { routes: {} }, /version must be 1/],
      ["routes that aren't a mapping", { version: 1, routes: ["pat"] }, /routes must be a mapping/],
      ["an unknown key on a route", { version: 1, routes: { pat: { connectorRef: "phone-text", mode: "alongside" } } }, /routes\.pat: unknown key 'mode'/],
      ["a route with no connectorRef", { version: 1, routes: { pat: { filter: "urgent-only" } } }, /connectorRef/],
      ["a blank connectorRef", { version: 1, routes: { pat: { connectorRef: "  " } } }, /connectorRef/],
      ["an unknown filter", { version: 1, routes: { pat: { connectorRef: "phone-text", filter: "every-ask" } } }, /filter must be urgent-only or every-interrupt/],
      ["an unknown content", { version: 1, routes: { pat: { connectorRef: "phone-text", content: "body" } } }, /content must be summary or full/],
      ["a paused that isn't a boolean", { version: 1, routes: { pat: { connectorRef: "phone-text", paused: "yes" } } }, /paused must be true or false/],
    ])("refuses %s", (_case, raw, error) => {
      // Failure: a typo accepted silently would change what texts a person, or text nobody, with no error to see.
      const result = validateTextRoutesFile(raw);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toMatch(error);
    });

    it("drops, with a warning, a route for someone who isn't a registered person, and keeps the rest", () => {
      // Failure: a stale route refusing the whole file would stop every other person's texts.
      const result = validateTextRoutesFile(
        { version: 1, routes: { pat: { connectorRef: "phone-text" }, gone: { connectorRef: "old-text" } } }, new Set(["pat"]));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(Object.keys(result.file.routes)).toEqual(["pat"]);
      expect(result.warnings).toEqual([expect.stringContaining("'gone'")]);
    });
  });

  describe("reading the file", () => {
    it("reads a missing file as empty", () => {
      // Failure: a home without the file (every home before this feature) read as an error.
      expect(readTextRoutesFile(home)).toEqual({ ok: true, exists: false, warnings: [], file: { version: 1, routes: {} } });
      expect(textRoutesPath(home)).toBe(join(home, "gateway", "text-routes.yaml"));
    });

    it("distinguishes a missing route file from a non-ENOENT denied symlink target", () => {
      const carry = { entityId: "pat", connectorRef: "phone-text" };
      expect(checkCurrentTextRoute(home, carry)).toEqual({ kind: "skip", reason: "route-removed" });
      const denied = join(home, "denied-route"); mkdirSync(denied);
      const target = join(denied, "routes.yaml"); writeFileSync(target, "version: 1\nroutes: {}\n");
      mkdirSync(join(home, "gateway")); symlinkSync(target, textRoutesPath(home)); chmodSync(denied, 0);
      try {
        expect(() => readFileSync(target)).toThrow(/EACCES/);
        expect(readTextRoutesFile(home)).toMatchObject({ ok: false, error: expect.stringContaining("EACCES") });
        expect(checkCurrentTextRoute(home, carry)).toMatchObject({ kind: "unknown", detail: expect.stringContaining("EACCES") });
      } finally { chmodSync(denied, 0o700); }
    });

    it.each([
      ["doesn't parse", "version: 1\nroutes: [unterminated\n"],
      ["has an unknown key", "version: 1\nroutes: {}\nextra: true\n"],
    ])("reports a file that %s as broken, and the person registry still loads", (_case, body) => {
      // Failure: a broken text routes file that disabled the person registry would leave nobody reachable, Slack included
      // (design section 7, requirement 3; text-routes.ts header).
      addPat();
      writeFileSync(textRoutesPath(home), body);
      const read = readTextRoutesFile(home);
      expect(read.ok).toBe(false);
      const people = projectHumans(home);
      expect(people.ok).toBe(true);
      if (people.ok) expect(people.entities.map((e) => e.entityId)).toEqual(["pat"]);
      expect(loadHumanRegistry(home, { readOnly: true }).ok).toBe(true);
      // A write never clobbers a file it can't read: setTextRoute refuses and leaves the bytes for the person to fix.
      expect(setTextRoute("pat", "text-route", "phone-text", home).ok).toBe(false);
      expect(readFileSync(textRoutesPath(home), "utf8")).toBe(body);
    });
  });

  describe("setTextRoute (rig gateway human set <id> text-route…)", () => {
    it("adds a route on the person's secondary relay binding with a handle, with the defaults, written to the side file", () => {
      // Failure: no file, or a route without the defaults, or written anywhere but gateway/text-routes.yaml.
      addPat();
      const set = setTextRoute("pat", "text-route", "phone-text", home);
      expect(set.ok, set.ok ? "" : set.error).toBe(true);
      const onDisk = parseYaml(readFileSync(textRoutesPath(home), "utf8"));
      expect(onDisk).toEqual({ version: 1, routes: { pat: { connectorRef: "phone-text", filter: "urgent-only", content: "summary", paused: false } } });
      // The header names no release number: which release first reads the file isn't known when it's written. Failure:
      // a claim like "read by 0.8.1 and later" that an installed release without urgent texts disproves.
      const header = readFileSync(textRoutesPath(home), "utf8").split("\n").filter((line) => line.startsWith("#")).join("\n");
      expect(header).toContain("Only an OpenRig release with urgent texts reads it");
      expect(header).not.toMatch(/\d+\.\d+\.\d+/);
      expect(readTextRoutesFile(home)).toMatchObject({ ok: true, exists: true, file: { routes: { pat: { connectorRef: "phone-text" } } } });
    });

    it("refuses a primary binding: Slack (or whatever is primary) stays the person's primary channel", () => {
      // Failure: a text route on the primary binding would make the text the ONE transport and replace the person's
      // primary channel (design section 2.3, item 1; requirement 2).
      addPerson("rory", [{ kind: "relay", connectorRef: "rory-relay", secretsRef: `file:${home}/rory.env`, role: "primary", handle: "rory" }]);
      const set = setTextRoute("rory", "text-route", "rory-relay", home);
      expect(set.ok).toBe(false);
      if (!set.ok) expect(set.error).toMatch(/role secondary/);
      expect(readTextRoutesFile(home)).toMatchObject({ ok: true, exists: false });
    });

    it("refuses a connectorRef the person has no relay binding for", () => {
      // Failure: a route naming nothing would read as configured but could never send or verify.
      addPat();
      const set = setTextRoute("pat", "text-route", "other-text", home);
      expect(set.ok).toBe(false);
      if (!set.ok) expect(set.error).toMatch(/no relay binding 'other-text'/);
    });

    it("refuses a binding without a handle: a reply from the phone couldn't be matched to the person", () => {
      // Failure: a handle-less binding is outbound-only, so every reply would be refused as an unregistered sender.
      addPerson("sam", [slackPrimary("sam"), relaySecondary("sam-text")]);
      const set = setTextRoute("sam", "text-route", "sam-text", home);
      expect(set.ok).toBe(false);
      if (!set.ok) expect(set.error).toMatch(/needs a handle/);
    });

    it("refuses someone who isn't a registered person", () => {
      // Failure: a route for an unknown id would be written and silently dropped on every read.
      addPat();
      const set = setTextRoute("nobody", "text-route", "phone-text", home);
      expect(set.ok).toBe(false);
      if (!set.ok) expect(set.error).toMatch(/no registered person 'nobody'/);
    });

    it("changes one choice at a time, keeps the others, and removes the route with none", () => {
      // Failure: changing the filter resetting the content or the pause, or none leaving the route in place (the person
      // must be able to pause and remove the route).
      addPat();
      expect(setTextRoute("pat", "text-route", "phone-text", home).ok).toBe(true);
      const route = () => { const read = readTextRoutesFile(home); return read.ok ? read.file.routes.pat : undefined; };

      expect(setTextRoute("pat", "text-route.filter", "every-interrupt", home).ok).toBe(true);
      expect(route()).toEqual({ connectorRef: "phone-text", filter: "every-interrupt", content: "summary", paused: false });
      expect(setTextRoute("pat", "text-route.content", "full", home).ok).toBe(true);
      expect(route()).toEqual({ connectorRef: "phone-text", filter: "every-interrupt", content: "full", paused: false });
      expect(setTextRoute("pat", "text-route.paused", "true", home).ok).toBe(true);
      expect(route()).toEqual({ connectorRef: "phone-text", filter: "every-interrupt", content: "full", paused: true });
      // Setting the route again on the same binding keeps the person's choices.
      expect(setTextRoute("pat", "text-route", "phone-text", home).ok).toBe(true);
      expect(route()).toEqual({ connectorRef: "phone-text", filter: "every-interrupt", content: "full", paused: true });
      expect(setTextRoute("pat", "text-route.paused", "false", home).ok).toBe(true);
      expect(route()?.paused).toBe(false);

      expect(setTextRoute("pat", "text-route", "none", home).ok).toBe(true);
      expect(route()).toBeUndefined();
    });

    it.each([
      ["text-route.mode", "alongside", /unknown text route field 'mode'/],
      ["text-route.filter", "every-ask", /filter must be urgent-only or every-interrupt/],
      ["text-route.content", "everything", /content must be summary or full/],
      ["text-route.paused", "yes", /paused must be true or false/],
      ["binding.1", "relay:x", /not a text route field/],
    ])("refuses %s %s", (field, value, error) => {
      // Failure: an unknown field or value accepted, or a non-text-route field written into this file.
      addPat();
      expect(setTextRoute("pat", "text-route", "phone-text", home).ok).toBe(true);
      const before = readFileSync(textRoutesPath(home), "utf8");
      const set = setTextRoute("pat", field, value, home);
      expect(set.ok).toBe(false);
      if (!set.ok) expect(set.error).toMatch(error);
      expect(readFileSync(textRoutesPath(home), "utf8")).toBe(before);
    });

    it("refuses a choice on a person who has no route yet", () => {
      // Failure: text-route.filter creating a half-route with no binding.
      addPat();
      const set = setTextRoute("pat", "text-route.filter", "every-interrupt", home);
      expect(set.ok).toBe(false);
      if (!set.ok) expect(set.error).toMatch(/has no text route yet/);
    });
  });

  it("never touches the person's fragment or the projection: an older reader's closed key sets still validate it", () => {
    // Failure: any new key in gateway/humans/<id>.yaml (or in a binding), or a rewritten projection, would make a
    // rolled-back daemon refuse the whole registry (P29's precondition; design choice 1).
    addPat();
    addPerson("sam", [slackPrimary("sam"), relaySecondary("sam-text", "sam-phone")]);
    const before = fragmentBytes();
    const projectionBefore = readFileSync(projectionPath(home), "utf8");

    expect(setTextRoute("pat", "text-route", "phone-text", home).ok).toBe(true);
    expect(setTextRoute("pat", "text-route.filter", "every-interrupt", home).ok).toBe(true);
    expect(setTextRoute("sam", "text-route", "sam-text", home).ok).toBe(true);
    expect(setTextRoute("sam", "text-route.paused", "true", home).ok).toBe(true);
    expect(setTextRoute("sam", "text-route", "none", home).ok).toBe(true);

    expect(fragmentBytes()).toEqual(before);
    expect(readFileSync(projectionPath(home), "utf8")).toBe(projectionBefore);
    for (const body of fragmentBytes()) {
      const raw = parseYaml(body) as Record<string, unknown>;
      expect(Object.keys(raw).filter((k) => !OLDER_READER_FRAGMENT_KEYS.has(k))).toEqual([]);
      for (const binding of raw.connectorBindings as Array<Record<string, unknown>>) {
        expect(Object.keys(binding).filter((k) => !OLDER_READER_BINDING_KEYS.has(k))).toEqual([]);
      }
      expect(validateHumanFragment(raw).ok).toBe(true);
    }
    // The route file is outside the fragment folder, so no registry reader ever parses it as a person.
    expect(fragmentFiles()).toEqual(["pat.yaml", "sam.yaml"]);
    expect(textRoutesPath(home).startsWith(humansDir(home))).toBe(false);
  });

  it("textRouteBindingProblem names what a usable route needs, and nothing for a good binding", () => {
    // Failure: a delivery-time check that passed a primary or handle-less binding.
    const person = { connectorBindings: [
      { kind: "slack" as const, connectorRef: "primary", secretsRef: "vault://x", role: "primary" as const, handle: "UPAT" },
      { kind: "relay" as const, connectorRef: "phone-text", secretsRef: "file:/x/relay.env", role: "secondary" as const, handle: "pat-phone" },
      { kind: "relay" as const, connectorRef: "bare-text", secretsRef: "file:/x/relay.env", role: "secondary" as const },
    ] };
    expect(textRouteBindingProblem({ connectorRef: "phone-text" }, person)).toBeNull();
    expect(textRouteBindingProblem({ connectorRef: "bare-text" }, person)).toMatch(/needs a handle/);
    expect(textRouteBindingProblem({ connectorRef: "primary" }, person)).toMatch(/no relay binding/);
  });
});

describe("reply codes (text-route-store.ts)", () => {
  it("runs A2 … A9, B2 … Z9, AA2 …", () => {
    // Failure: a different sequence would break the code a person already holds after an upgrade.
    expect([0, 1, 7, 8, 183, 184, 185].map(replyCodeFor)).toEqual(["A2", "A3", "A9", "B2", "Z9", "AA2", "AA3"]);
    expect(() => replyCodeFor(-1)).toThrow();
    expect(() => replyCodeFor(1.5)).toThrow();
  });

  it("never uses a look-alike character and never repeats, and every code is read back from a reply that leads with it", () => {
    // Failure: an I, L, O, 0 or 1 (mistyped on a phone), a code issued twice (a reply settling the wrong ask), or a code
    // the reader can't find at the front of "<code> yes" (design section 4, step 3.1).
    const codes = Array.from({ length: 5000 }, (_, seq) => replyCodeFor(seq));
    expect(new Set(codes).size).toBe(codes.length);
    for (const code of codes) {
      expect(code).toMatch(/^[A-HJKMNP-Z]+[2-9]$/);
      expect(code).not.toMatch(/[ILO01]/);
      expect(leadingReplyCode(`${code} yes`)).toBe(code);
      expect(leadingReplyCode(`${code.toLowerCase()}: no`)).toBe(code);
    }
  });

  it.each([
    ["A7 yes", "A7"],
    ["[a7]: no", "A7"],
    ["  a7", "A7"],
    ["A7", "A7"],
    ["a7, after CI", "A7"],
    ["[A7] yes", "A7"],
    ["yes A7", null],
    ["A7B", null],
    ["A7yes", null],
    ["I7 yes", null],
    ["A1 yes", null],
    ["yes", null],
  ])("leadingReplyCode(%j) is %j", (text, code) => {
    // Failure: a code found anywhere but the front ("yes A7") would let quoted or trailing text settle an ask; a code
    // glued to a word ("A7B") would match a product name.
    expect(leadingReplyCode(text)).toBe(code);
  });

  it.each([
    ["A7 yes", "A7", "yes"],
    ["[a7]: no, wait for CI", "A7", "no, wait for CI"],
    ["A7 - ship it", "A7", "ship it"],
    ["A7... yes", "A7", "yes"],
    ["A7 -5 percent", "A7", "-5 percent"],
    ["A7: .5", "A7", ".5"],
    ["A7 -.5", "A7", "-.5"],
    ["A7", "A7", "A7"],
    ["A8 yes", "A7", "A8 yes"],
    ["yes A7", "A7", "yes A7"],
  ])("stripLeadingReplyCode(%j, %j) is %j", (text, code, words) => {
    // Failure: the code kept in the answer on record ("A7 yes" for "yes"), another code or a trailing one removed, a
    // number's sign or decimal point removed with the separator ("-5 percent" recorded as "5 percent"), or a message that
    // is only the code recorded as nothing.
    expect(stripLeadingReplyCode(text, code)).toBe(words);
  });

  it("replyCodeTokens lists every code-shaped token once, upper-cased, in order", () => {
    // Failure: a second code missed would let "A7 yes A8 no" settle A7 (design: more than one code answers nothing).
    expect(replyCodeTokens("A7 yes A8 no")).toEqual(["A7", "A8"]);
    expect(replyCodeTokens("a7 yes, A7 again")).toEqual(["A7"]);
    expect(replyCodeTokens("A7B and yes")).toEqual([]);
    expect(replyCodeTokens("yes")).toEqual([]);
  });
});

describe("the daemon's text route records (TextRouteStore over the migrated schema)", () => {
  let db: Database.Database;
  let clock: number;
  let store: TextRouteStore;
  beforeEach(() => {
    db = createAllMigrationsTestDb();
    clock = Date.parse("2026-12-17T10:00:00.000Z");
    store = new TextRouteStore(db, () => new Date(clock));
  });
  afterEach(() => db.close());

  const ask = (entityId: string, deliveryId: string, extra: Partial<{ connectorRef: string; qitemId: string; replyRef: string | null; purpose: "ask" | "verify" }> = {}) => {
    const qitemId = extra.qitemId ?? `q-${deliveryId}`;
    return store.allocateReplyCode({ entityId, connectorRef: extra.connectorRef ?? "phone-text", deliveryId, purpose: extra.purpose ?? "ask",
      notificationKey: `${qitemId}:1`, qitemId, replyRef: extra.replyRef === undefined ? `ref-${deliveryId}` : extra.replyRef });
  };

  it("allocates the person's next code, idempotently by deliveryId, per person, and never reuses one across deliveries", () => {
    // Failure: a replayed decision taking a new code (the person holds the old one), or two deliveries sharing a code,
    // or one person's sequence advancing another's (design requirement 8; P30).
    const first = store.allocateReplyCode({ entityId: "pat", connectorRef: "phone-text", deliveryId: "text-verify:pat", purpose: "verify",
      notificationKey: null, qitemId: null, replyRef: null });
    expect(first).toMatchObject({ entityId: "pat", code: "A2", purpose: "verify", qitemId: null, replyRef: null, createdAt: "2026-12-17T10:00:00.000Z" });
    const second = ask("pat", "d-1");
    expect(second).toMatchObject({ code: "A3", purpose: "ask", qitemId: "q-d-1", replyRef: "ref-d-1", notificationKey: "q-d-1:1" });
    // The same delivery again (a replay, or a restart before the send) gets its own code back and consumes nothing.
    clock += 60_000;
    expect(ask("pat", "d-1")).toEqual(second);
    expect(ask("pat", "d-2").code).toBe("A4");
    // Another person's sequence is their own.
    expect(ask("sam", "s-1").code).toBe("A2");
    // Many deliveries, all distinct codes.
    const codes = Array.from({ length: 30 }, (_, n) => ask("pat", `bulk-${n}`).code);
    expect(new Set([...codes, "A2", "A3", "A4"]).size).toBe(codes.length + 3);
    const stored = db.prepare("SELECT code FROM text_reply_codes WHERE entity_id = 'pat'").all() as Array<{ code: string }>;
    expect(new Set(stored.map((r) => r.code)).size).toBe(stored.length);
  });

  it("finds a code case-insensitively, only for its own person, and by deliveryId", () => {
    // Failure: a lower-case reply missed, or one person's code resolving for another (P12).
    ask("pat", "d-1"); // A2
    ask("sam", "s-1"); // A2
    ask("sam", "s-2"); // A3
    expect(store.findByCode("pat", "a2")).toMatchObject({ entityId: "pat", deliveryId: "d-1" });
    expect(store.findByCode("pat", "A3")).toBeNull();
    expect(store.findByCode("sam", "a3")).toMatchObject({ entityId: "sam", deliveryId: "s-2" });
    expect(store.findByCode("pat", "Z9")).toBeNull();
    expect(store.findByDeliveryId("s-2")).toMatchObject({ entityId: "sam", code: "A3" });
    expect(store.findByDeliveryId("missing")).toBeNull();
  });

  it("lists the person's asks texted on a route, newest first, without the verify text", () => {
    // Failure: a verify code offered as a candidate ask, or another route's asks mixed in.
    store.allocateReplyCode({ entityId: "pat", connectorRef: "phone-text", deliveryId: "v", purpose: "verify", notificationKey: null, qitemId: null, replyRef: null });
    ask("pat", "d-1");
    ask("pat", "d-2");
    ask("pat", "o-1", { connectorRef: "other-text" });
    expect(store.askCodes("pat", "phone-text").map((r) => r.deliveryId)).toEqual(["d-2", "d-1"]);
  });

  it("records verification in order: join, then the test text, then the reply; a second join changes nothing", () => {
    // Failure: a verified route without a join (anyone replying could verify it), a second join moving joinedAt (a new
    // test text and code each time the phrase is re-sent; P32), or a later join un-verifying a verified route.
    expect(store.verification("pat", "phone-text")).toEqual({ joinedAt: null, testDeliveryId: null, verifiedAt: null });
    store.recordVerified("pat", "phone-text");
    expect(store.verification("pat", "phone-text").verifiedAt).toBeNull();

    expect(store.recordJoined("pat", "phone-text")).toEqual({ changed: true });
    const joinedAt = store.verification("pat", "phone-text").joinedAt;
    expect(joinedAt).toBe("2026-12-17T10:00:00.000Z");
    clock += 60_000;
    expect(store.recordJoined("pat", "phone-text")).toEqual({ changed: false });
    expect(store.verification("pat", "phone-text").joinedAt).toBe(joinedAt);

    store.recordTestDelivery("pat", "phone-text", "text-verify:1");
    clock += 60_000;
    store.recordVerified("pat", "phone-text");
    const verified = store.verification("pat", "phone-text");
    expect(verified).toEqual({ joinedAt, testDeliveryId: "text-verify:1", verifiedAt: "2026-12-17T10:02:00.000Z" });

    clock += 60_000;
    store.recordVerified("pat", "phone-text");
    store.recordJoined("pat", "phone-text");
    store.recordTestDelivery("pat", "phone-text", "text-verify:2");
    expect(store.verification("pat", "phone-text")).toEqual(verified);
    // Per route: another connector of the same person isn't verified by this one.
    expect(store.verification("pat", "other-text").verifiedAt).toBeNull();
  });
});

describe("correlating a reply that carries no replyRef (correlateTextReply)", () => {
  let db: Database.Database;
  let store: TextRouteStore;
  const rows = new Map<string, Partial<QueueItem>>();
  const repo = { getById: (id: string) => (rows.get(id) as QueueItem | undefined) ?? null } as unknown as Pick<QueueRepository, "getById">;
  beforeEach(() => {
    db = createAllMigrationsTestDb();
    store = new TextRouteStore(db);
    rows.clear();
  });
  afterEach(() => db.close());

  const entities = [{ entityId: "pat", address: "pat@external" }, { entityId: "sam", address: "sam@external" }] as unknown as HumanFragment[];
  const openAsk = (qitemId: string, asker: string, state = "pending") =>
    rows.set(qitemId, { qitemId, sourceSession: asker, destinationSession: "pat@external", summary: `Ask ${qitemId}`, state: state as QueueItem["state"] });
  const texted = (entityId: string, qitemId: string, replyRef: string | null = `ref-${qitemId}`, connectorRef = "phone-text") =>
    store.allocateReplyCode({ entityId, connectorRef, deliveryId: `text:${qitemId}:${entityId}:${connectorRef}`, purpose: "ask",
      notificationKey: `${qitemId}:1`, qitemId, replyRef }).code;
  const correlate = (text: string, inReplyTo?: { deliveryId: string }) =>
    correlateTextReply({ db, repo, entityId: "pat", connectorRef: "phone-text", text, entities, ...(inReplyTo ? { inReplyTo } : {}) });

  it("is exact when the message leads with one of the person's codes on this route, with that text's frozen replyRef", () => {
    // Failure: no exact match, or a match carrying another delivery's replyRef (it would answer the wrong version).
    openAsk("q1", "asker@test-rig");
    const code = texted("pat", "q1");
    expect(correlate(`${code.toLowerCase()} yes`)).toMatchObject({ kind: "exact", replyRef: "ref-q1", record: { qitemId: "q1", code } });
  });

  it("is exact by inReplyTo even without a code, but only for this person's own delivery on this route", () => {
    // Failure: an inline reply to someone else's text resolving as this person's answer to it.
    openAsk("q1", "asker@test-rig");
    texted("pat", "q1");
    texted("sam", "q9");
    expect(correlate("yes", { deliveryId: "text:q1:pat:phone-text" })).toMatchObject({ kind: "exact", record: { qitemId: "q1" } });
    expect(correlate("yes", { deliveryId: "text:q9:sam:phone-text" })).toMatchObject({ kind: "uncorrelated" });
  });

  it("is uncorrelated with no code, listing the open asks texted to the person on this route", () => {
    // Failure: a guess at the newest question (design: never), or a closed ask offered as a candidate.
    openAsk("q1", "one@test-rig");
    openAsk("q2", "two@test-rig", "done");
    openAsk("q3", "three@test-rig", "blocked");
    const c1 = texted("pat", "q1");
    texted("pat", "q2");
    const c3 = texted("pat", "q3");
    const result = correlate("yes");
    expect(result.kind).toBe("uncorrelated");
    if (result.kind !== "uncorrelated") return;
    expect(result.candidates.map((c) => [c.code, c.qitemId, c.asker])).toEqual([[c3, "q3", "three@test-rig"], [c1, "q1", "one@test-rig"]]);
    expect(textReplyCandidates(store, repo, "pat", "phone-text", entities)).toEqual(result.candidates);
  });

  it("names a parked ask's owner as its asker, not the seat that created the work", () => {
    // Failure: the words go to whoever created the row (lead) when the builder parked its question on pat and the text
    // named the builder as asking (queue-access's agent side: a row not addressed to the person is its owner's).
    rows.set("q1", { qitemId: "q1", sourceSession: "lead@test-rig", destinationSession: "builder@test-rig", blockedOn: "pat@external",
      summary: "Cut the release?", state: "blocked" });
    const code = texted("pat", "q1");
    const result = correlate("yes");
    expect(result).toMatchObject({ kind: "uncorrelated", candidates: [{ code, qitemId: "q1", asker: "builder@test-rig" }] });
  });

  it("is uncorrelated for an unknown code, another person's code, or a code sent on another route (P12)", () => {
    // Failure: another person's code settling their ask from this person's phone, or a code on another route matching.
    openAsk("q1", "asker@test-rig");
    texted("pat", "q1"); // pat: A2
    for (const n of [1, 2, 3, 4, 5]) texted("sam", `s${n}`); // sam: A2 … A6
    texted("pat", "q-other", "ref-other", "other-text"); // pat on another route: A3
    expect(correlate("Z9 yes")).toMatchObject({ kind: "uncorrelated", why: expect.stringContaining("Z9") });
    expect(correlate("A6 yes")).toMatchObject({ kind: "uncorrelated", why: expect.stringContaining("A6") });
    expect(correlate("A3 yes")).toMatchObject({ kind: "uncorrelated" });
  });

  it("is uncorrelated when the message names more than one of the person's codes (P11)", () => {
    // Failure: the leading code settling its ask while the message also answers another.
    openAsk("q1", "asker@test-rig");
    openAsk("q2", "asker@test-rig");
    const a = texted("pat", "q1");
    const b = texted("pat", "q2");
    const result = correlate(`${a} yes ${b} no`);
    expect(result).toMatchObject({ kind: "uncorrelated" });
    if (result.kind === "uncorrelated") expect(result.why).toContain(`${a}, ${b}`);
  });

  it("is stale-exact for a code whose text went out with no open question to answer", () => {
    // Failure: a code with no frozen replyRef treated as exact (it would have nothing to bind the answer to).
    openAsk("q1", "asker@test-rig");
    const code = texted("pat", "q1", null);
    expect(correlate(`${code} yes`)).toMatchObject({ kind: "stale-exact", record: { qitemId: "q1" } });
  });

  it("verifies the route on a reply to the test text's code, only after a join", () => {
    // Failure: a reply to the verify code answering an ask, or verifying without a join.
    const code = store.allocateReplyCode({ entityId: "pat", connectorRef: "phone-text", deliveryId: "text-verify:pat", purpose: "verify",
      notificationKey: null, qitemId: null, replyRef: null }).code;
    store.recordJoined("pat", "phone-text");
    expect(correlate(`${code} OK`)).toEqual({ kind: "verified", words: null });
    expect(store.verification("pat", "phone-text").verifiedAt).not.toBeNull();
    for (const plain of [code, `[${code}]`, `${code.toLowerCase()} ok!`, `${code} yes`]) expect(correlate(plain)).toEqual({ kind: "verified", words: null });
  });

  it("keeps what a reply to the test text says beyond OK, as words that answer nothing", () => {
    // Failure: "A2 ok, don't text after 9pm" verifying the route with the rest of what the person said dropped.
    const code = store.allocateReplyCode({ entityId: "pat", connectorRef: "phone-text", deliveryId: "text-verify:pat", purpose: "verify",
      notificationKey: null, qitemId: null, replyRef: null }).code;
    store.recordJoined("pat", "phone-text");
    openAsk("q1", "asker@test-rig");
    texted("pat", "q1");
    const said = `${code} ok, don't text after 9pm`;
    expect(correlate(said)).toMatchObject({ kind: "verified", words: said, candidates: [{ qitemId: "q1" }] });
    expect(store.verification("pat", "phone-text").verifiedAt).not.toBeNull();
    // Named by inReplyTo with no code, all of it is what they said.
    expect(correlate("sounds good, but not after 9pm", { deliveryId: "text-verify:pat" })).toMatchObject({ kind: "verified", words: "sounds good, but not after 9pm" });
  });
});

describe("the text a phone shows (renderTextRouteMessage)", () => {
  const ask = { qitemId: "qitem-1", summary: "Ship the fix?", body: "Ship the fix? WHOLE-ASK-DETAIL-7.", sourceSession: "orch@test-rig" } as unknown as Parameters<typeof renderTextRouteMessage>[0];

  it("says the full ask is in Slack only when Slack is the person's primary channel, and nothing of where it is when the text holds it", () => {
    // Failure: "The full ask is in Slack." to a person whose primary channel is another relay, or on a text that is the full ask.
    expect(renderTextRouteMessage(ask, "A7", "summary", "slack").body.endsWith("\nReply A7 and your answer. The full ask is in Slack.")).toBe(true);
    const elsewhere = renderTextRouteMessage(ask, "A7", "summary", "relay").body;
    expect(elsewhere.endsWith("\nReply A7 and your answer. The full ask went to your main channel.")).toBe(true);
    expect(elsewhere).not.toContain("Slack");
    const full = renderTextRouteMessage(ask, "A7", "full", "slack").body;
    expect(full).toContain("WHOLE-ASK-DETAIL-7");
    expect(full.endsWith("\n\nReply A7 and your answer.")).toBe(true);
  });
});
