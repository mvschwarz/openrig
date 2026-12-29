export { parseLiteralLaunchWords, powershellQuote, renderWindowsLaunch, renderWindowsLaunchArgv } from "./adapters/windows-launch.js";
export { parseWindowsCommandLine } from "./adapters/windows-argv.js";
export { operatorShellWord } from "./adapters/shell-quote.js";
export { resolveWindowsProviderCommand } from "./domain/windows-provider-command.js";
export { readPlatformEnv } from "./domain/platform-env.js";
export { bindNativeSessionName, NativeSessionBindingError, resolveNativeSessionName, NATIVE_LOGICAL_SESSION_OPTION } from "./domain/terminal/native-session-name.js";
export { isPsmuxSessionAbsence } from "./adapters/tmux-diagnostics.js";
export { execWindowsJobFile } from "./domain/windows-job-exec.js";
export { spawnWindowsJobProcess } from "./domain/windows-job-process.js";

export { resolveWindowsCommand } from "./domain/windows-command.js";
export { windowsPowerShell } from "./domain/windows-executables.js";
export { ADD_TYPE_TEMP } from "./domain/windows-add-type-temp.js";
export { readWindowsProcessStartToken } from "./domain/windows-process-table.js";
