import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";

// Windows TEMP may use an 8.3 alias. These fixtures send their paths as
// remote operands, which must use the full directory name.
export const sftpTempRoot = realpathSync.native(tmpdir());
