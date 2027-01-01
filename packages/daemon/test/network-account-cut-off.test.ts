// An account call whose deadline ends while the account's answer is still being read: the account may have acted, so the outcome is
// unknown, as when it couldn't be reached at all, never an answer with no body.
import { afterEach, expect, it } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { migrate } from "../src/db/migrate.js";
import { NetworkBindingError, NetworkBindingStore } from "../src/domain/network/network-bindings.js";
import { NetworkInstallationStore, type AccountFetch } from "../src/domain/network/network-installations.js";

const homes: string[] = [];
afterEach(() => { for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true }); });

it("an enroll whose answer is cut off mid-body by the deadline says whether the account took the code is unknown", async () => {
  const db = new Database(":memory:"); migrate(db, ALL_MIGRATIONS);
  const home = mkdtempSync(join(tmpdir(), "account-cut-off-")); homes.push(home);
  // The account answers its headers at once; its body never finishes until the call is closed.
  const fetch = (async (_url: string, init?: { signal?: AbortSignal }) => ({
    status: 200, headers: { get: () => null },
    json: () => new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("This operation was aborted")), { once: true })),
  })) as unknown as AccountFetch;
  const store = new NetworkInstallationStore(db, home, { fetch, selfHostId: () => "host-self", now: () => new Date(), timeoutMs: 50 });
  const err = await store.enroll(new NetworkBindingStore(db, home), { code: "ec1.good", site: "https://account.example" }).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(NetworkBindingError);
  expect(err).toMatchObject({ code: "account_unavailable" });
  expect((err as Error).message).toContain("Whether the account took the code is unknown");
  db.close();
});
