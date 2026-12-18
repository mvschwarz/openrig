# Experimental Windows Terminal starter workflow

The supported Windows route is WSL2. This native experiment covers the
`starter` team's managed Claude Code builder and Codex reviewer in a small
local Git checkout. Use Windows Terminal, an x64 Windows host with a local
NTFS volume, Node.js 22.14+ or 24 with npm, Git for Windows, PowerShell,
psmux 3.4, and both signed-in harnesses. Put the psmux directory containing
`tmux.exe` on PATH and check `tmux -V` before you start. Record the
Windows build and all tool versions when reporting a reproduction.

`rig doctor` checks whether Git runs on the current Windows shell's PATH.
An already running daemon can have a different PATH; check its launch
environment separately if Git-aware operations fail there.

## Build and install

From a clean source checkout, in PowerShell:

```powershell
npm.cmd ci
npm.cmd run build:package
npm.cmd pack ./packages/cli --ignore-scripts --pack-destination .
Get-FileHash ./openrig-cli-*.tgz -Algorithm SHA256
```

The build uses Git Bash from Git for Windows. The installed CLI and daemon
run on native Node. Install a specific tarball under a fresh prefix:

```powershell
$prefix = Join-Path $env:LOCALAPPDATA 'OpenRig-native-starter'
npm.cmd install --prefix "$prefix" "<absolute-path-to-tarball>"
$rig = Join-Path $prefix 'node_modules/@openrig/cli/dist/bin-wrapper.js'
node $rig --version
```

### Optional native installer

To install the built tarball and run setup in one command, use
`scripts/install-windows.mjs` from the source checkout. Preview the steps first:

```powershell
node .\scripts\install-windows.mjs --dry-run --package "<absolute-path-to-tarball>"
```

Omit `--dry-run` to install into npm's global prefix and run
`rig setup --dry-run`, then `rig setup`. Setup can install dependencies and
write configuration. Set `npm_config_prefix` to a fresh directory before
running the command if you need a separate CLI installation. Use a dedicated
account or VM to isolate harness configuration as well. The installer does
not sign in to either harness or start a daemon or team.

Run the printed command in your calling PowerShell session to select the
installed CLI for the next steps. It prepends the npm prefix to `$env:Path`; if
that prefix contains `;`, which PATH cannot hold, it defines `$rig` instead and
you run `node $rig <command>`. If setup did not complete, address the reported
problem and run `rig setup` again, or, after a printed `$rig` assignment, run
that assignment and then `node $rig setup`.

## Run the starter team

Use a fresh local OpenRig home, unique port, and dedicated psmux data directory.
Use a dedicated Windows account or VM if your existing Claude Code or Codex
configuration must stay isolated. Harness login and permission choices belong
to the operator. Check that the configured reviewer model is available for
your account before launching.

The commands below use `$prefix` and `$rig` from the manual tarball install. If
you used the installer instead, set `$prefix` to a fresh directory for runtime
files, for example `Join-Path $env:LOCALAPPDATA 'OpenRig-native-starter'`, and
run the selected CLI as `rig` in place of `node $rig` (keep `node $rig` if the
installer printed a `$rig` command).

```powershell
$env:OPENRIG_HOME = Join-Path $prefix 'runtime'
$env:OPENRIG_DB = Join-Path $env:OPENRIG_HOME 'openrig.sqlite'
$env:OPENRIG_HOST = '127.0.0.1'
$env:OPENRIG_BIND_HOST = '127.0.0.1'
$env:OPENRIG_PORT = '17483'
$env:OPENRIG_TMUX_SERVER = 'isolated'
$env:PSMUX_DATA_DIR = Join-Path $env:OPENRIG_HOME 'psmux'
node $rig setup --dry-run
node $rig daemon start --no-kernel
node $rig up starter --cwd '<absolute-path-to-local-git-repo>' --plan
node $rig up starter --cwd '<absolute-path-to-local-git-repo>'
node $rig send dev-build@starter 'Make one small local change and run its check. Queue an independent review of the exact commit for dev-review@starter. Keep all Git changes local.'
node $rig queue list --destination dev-build@starter
node $rig queue list --destination dev-review@starter
```

Record the builder commit, reviewer queue receipt, and the result of the
check. To inspect the panes, use `rig capture` with an exact seat address or
`rig attach` in Windows Terminal. For broader lifecycle and setup instructions,
see [getting started](getting-started.md).

## Oh My Pi RPC runner seats

A member with `runtime: omp` also starts in a psmux PowerShell pane. The
runner looks up `omp` on the daemon's PATH, then the pane's, and starts only
an `omp.exe` or `omp.com` it finds there, so an npm `.cmd` or `.ps1` shim on
its own is not enough. OMP keeps its settings, logs and sessions in the
seat's folder: the runner points both `HOME` and `USERPROFILE` there.
Resuming a seat continues its recorded session file.

## Oh My Pi terminal UI seats

A member with `runtime: omp-tui` runs OMP's own terminal UI in a psmux
PowerShell pane. The daemon resolves `omp` on its launch PATH, and an npm
`omp.cmd` shim starts its Node entry. OMP gets the same arguments and the same
allowlisted environment as on Linux and macOS, plus the Windows system
locations (`SystemRoot`, `WINDIR`, `ComSpec`, `PATHEXT`, `TEMP`, `TMP`). Its
`HOME` and `USERPROFILE` both point at the seat's folder, and the paired `rig`
comes first on its PATH. A resume reopens the seat's recorded session file.

## Pi RPC runner seats

A member with `runtime: pi` starts in a psmux PowerShell pane too, through the
same seat launch environment as on Linux and macOS, so the runner gets the
seat's OpenRig identity and the `rig` command. The runner looks up `pi` on the
daemon's PATH, then the pane's. npm installs Pi as `pi.cmd`; the runner reads
the package entry that launcher names and starts it with Node, never the batch
file itself. Pi keeps its agent folder and sessions in the seat's folder, as
on other platforms, and keeps your own home through `USERPROFILE`, as `HOME`
does elsewhere. Resuming a seat continues its recorded session file.

A community harness that declares `protocol: pi-rpc` starts the same way, and the
runner resolves its `command` as it does `pi`.

The native path uses one command and npm shim resolver shared by the daemon
and the standalone hook. Launch and observation share Windows environment
and process identity handling. The psmux adapter binds logical session names
to physical sessions and qualifies pane targets by session to keep local
queue delivery and pane inspection directed at the intended seat.
