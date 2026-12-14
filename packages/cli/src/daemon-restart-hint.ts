export const DAEMON_RESTART_HINT = process.platform === "win32"
  ? 'in PowerShell: `rig daemon stop; if ($?) { rig daemon start }`'
  : '`rig daemon stop && rig daemon start`';
