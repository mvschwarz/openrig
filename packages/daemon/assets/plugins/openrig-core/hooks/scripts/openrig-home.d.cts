/** The user's home folder: HOME (USERPROFILE on Windows) when it holds a path, else the OS account's home. "" only when
 *  the OS reports no home at all. An empty HOME counts as unset. */
export declare function userHome(env?: NodeJS.ProcessEnv): string;
/** OPENRIG_HOME (legacy RIGGED_HOME) when it holds a path, else .openrig in the user's home. */
export declare function openrigHome(env?: NodeJS.ProcessEnv): string;
