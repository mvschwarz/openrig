import type { Migration } from "../migrate.js";

/** Only new built-in kernels opt into conditional grouping. Existing rigs, including kernels with an explicit
 *  seat_slice, retain their settings. This is provenance, not another public RigSpec value. */
export const builtinKernelSeatSliceSchema: Migration = {
  name: "241_builtin_kernel_seat_slice.sql",
  sql: "ALTER TABLE rigs ADD COLUMN builtin_kernel_seat_slice INTEGER NOT NULL DEFAULT 0 CHECK (builtin_kernel_seat_slice IN (0, 1));",
};
