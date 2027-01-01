/** The user's home folder: a set, non-empty HOME; on Windows, USERPROFILE when HOME is missing or empty; else the OS
 *  account's home. "" only when the OS reports no home at all. */
export declare function userHome(env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform): string;
/** OPENRIG_HOME (legacy RIGGED_HOME) when it holds a path, else .openrig in the user's home. */
export declare function openrigHome(env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform): string;
