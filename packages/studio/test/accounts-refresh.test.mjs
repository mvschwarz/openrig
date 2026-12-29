// A change to an account made somewhere else shows on an open Accounts page without a reload (Claude
// signed out, /api/signin said so, the card said "Signed in" until a reload). The place has no DOM harness (accounts-signout.test.mjs), so
// this pins the page's source: it reads again on coming back into view and every 30 s in view, never under a running step or an open form.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { ACCOUNTS_REFRESH_MS } from "../web/places/accounts/index.mjs";

const page = fs.readFileSync(new URL("../web/places/accounts/index.mjs", import.meta.url), "utf8");

test("reads again every 30 s while in view and when the page comes back into view; stops with the page", () => {
  assert.equal(ACCOUNTS_REFRESH_MS, 30_000);
  assert.match(page, /const slow = setInterval\(again, ACCOUNTS_REFRESH_MS\);/);
  assert.match(page, /document\.addEventListener\("visibilitychange", onView\)/);
  assert.match(page, /clearInterval\(slow\); if \(typeof document !== "undefined"\) document\.removeEventListener\("visibilitychange", onView\);/, "both end when the page is left");
});

test("never redraws under the person: not while a step runs, a Sign out waits for its confirm, a confirm is open, or a form is open", () => {
  assert.match(page, /const settled = \(\) => !st\.busy\.size && !Object\.keys\(st\.signingOut\)\.length && !st\.asking && !st\.keyOpen && !st\.addOpen;/);
  assert.match(page, /const again = \(\) => \{ if \(!signal\.aborted && st\.data && inView\(\) && settled\(\)\) load\(\); \};/);
});

test("the sign-in answer draws as soon as it arrives, never held by slower reads, and never put back by an older read", () => {
  assert.match(page, /const signinRead = ctx\.api\("\/api\/signin", fresh\);/);
  assert.match(page, /if \(signal\.aborted \|\| !st\.data \|\| seq < st\.shown \|\| seq < st\.signinSeq\) return;\n\s+st\.signinSeq = seq; st\.data = \{ \.\.\.st\.data, signin \}; paint\(\);/);
  assert.match(page, /const signin = st\.signinSeq > seq \? st\.data\.signin : signinAll;/, "a full read older than a drawn sign-in answer keeps the newer one");
});
