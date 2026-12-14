import type { Migration } from "../migrate.js";

/** #4903: an app credential's stored grant, `{ jobs, runs? }`: `human-answer`, `run-read` (with the rigs whose runs it
 *  reads), or both. A credential with no row here is one from before grants were stored, or one issued for
 *  `human-answer` alone: it does exactly what it did. Its own table, keyed by the credential, so it doesn't depend on
 *  when `core_app_credentials` was created. */
export const coreAppRunReadGrantSchema: Migration = {
  name: "230_core_app_run_read_grant.sql",
  sql: `
CREATE TABLE core_app_credential_grants (
  credential_id TEXT PRIMARY KEY,
  grants_json TEXT NOT NULL
);
`,
};
