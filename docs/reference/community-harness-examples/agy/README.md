# Optional MCP input for the agy runner

These are copy-and-adapt examples, not an installed OpenRig integration. See
[the presets reference](../../community-harness-presets.md#an-example-agy) for
setup, native auth checks and the existing limits.

Add `--mcp-config /absolute/path/to/selected.json` to the runner command in your
copy of `agy.yaml` to import one explicitly selected Claude-style map. Without
the flag the runner keeps its existing empty ACP MCP list. It does not discover
other settings files, change agy's native configuration, or add a proxy or policy
layer. Exclude unwanted servers from the selected map; `disabled: true` also
leaves a server out.

```json
{
  "mcpServers": {
    "local": {
      "command": "/absolute/path/to/server",
      "args": ["--stdio"],
      "env": {"WORKSPACE": "${WORKSPACE:-/example/workspace}"}
    },
    "docs": {
      "type": "http",
      "url": "https://docs.example/mcp",
      "headers": {"X-Example": "example"}
    }
  }
}
```

The root must contain only `mcpServers`. Stdio accepts `command`, `args` and
`env`; an absolute command is used as is, any other command with `/` or `\`
resolves beside the selected file, and the rest are bare names, resolved on the
runner's PATH to an absolute executable. Remote entries accept
`type: http` or `type: sse`, an HTTP(S) `url`, `headers`, and an optional
`headersHelper`. The runner expands `${VAR}` and `${VAR:-fallback}` only in
`command`, `args`, `env` values, `url`, and `headers` values, using its own
environment variables except `OPENRIG_ACTIVITY_HOOK_TOKEN`, which is treated as
unset so the runner's reporting credential cannot enter the map. `headersHelper` is passed unchanged to the shell, which
uses the limited helper environment described below. The fallback applies when
the variable is unset or empty; plain `${VAR}` preserves a defined empty string. Missing variables
without a fallback leave that entry out. Empty PATH segments are ignored, and
stdio commands must resolve to executable regular files. On Windows a bare command
is looked up with the extension rules of OpenRig's own `findWindowsExecutable`:
quoted PATH folders are unquoted, and a name without a known extension takes each PATHEXT extension,
folder by folder, never bare (`npx` to `npx.cmd`). An absolute path, or a command
with `/` or `\`, is used as written. An absent type
means stdio. These fields plus `disabled` are the supported input contract.

The runner validates the whole selection after the ACP handshake, before any
helper runs. It sends HTTP or SSE only when the agent advertises that transport
as `true`. ACP v1 requires stdio support; that requirement is not a native agy
connector check. Unknown fields, including tool allow/deny restrictions that
core ACP v1 cannot represent, leave the entire server out with its name and
reason. Invalid entries or failed helpers leave their valid neighbors intact.
An unreadable or incoherent file, or a non-v1 handshake, reports that no import
was applied and uses the existing empty list.

## Commands, helpers and credentials

**Choosing the file authorizes its server commands and header helpers to run.**
Review it as executable input. Header helpers run in the runner's boundary,
before the `--agy` child receives the resulting declarations; a wall launcher
around agy does not constrain the helper. This is not a sandbox for untrusted
commands.

`headersHelper` is a shell command run beside the selected file. Its stdout must
be a JSON object of string header values; dynamic headers replace static values
case-insensitively. The helper gets `CLAUDE_CODE_MCP_SERVER_NAME` and
`CLAUDE_CODE_MCP_SERVER_URL`, plus a limited set of execution hints: PATH, HOME,
USER, LOGNAME, LANG, LC_*, TMPDIR, TMP, TEMP, XDG_CONFIG_HOME, XDG_DATA_HOME and
XDG_CACHE_HOME. It does not inherit arbitrary parent variables, OpenRig grants,
provider keys or shell/Node startup options. Use the operator's chosen credential
source inside the helper when needed. The command itself still has the runner's
filesystem access.

All helpers share a ten-second preparation budget measured from runner startup,
leaving time in OpenRig's twenty-second launch wait for session setup and its
record. Each helper gets only the remaining time. Completed entries survive;
over-budget helper entries are named and omitted, and static entries still work.
Each helper has a one-MiB stdout limit. Stderr is discarded.
On POSIX the runner creates a separate process group and kills only that helper
group after success, failure, timeout or overflow, including children retaining
stdout after the shell exits. A descendant that deliberately creates a different
session/group is outside this cleanup; hard-killing the runner cannot promise
cleanup either. On Windows, helper entries are named and omitted because this
dependency-free example cannot provide that process-group cleanup. Static remote
entries and stdio selection do not need a helper.

Credential values travel in the ACP session request, not a generated file,
launch record, command argument or new child environment variable. Selecting a
map suppresses raw agy stderr, non-protocol stdout and session-failure diagnostics
that could reflect that input. The native agent still receives the values and
owns its protocol output, persistence and tool behavior; this runner does not
establish a credential boundary inside agy. Helpers run once at startup, not on
connector reconnects.

## Fresh sessions, resume and evidence

Both `session/new` and the existing `session/resume` request receive the selected
list. Resume never uses `session/load` and never falls back to a new conversation
when reopening fails. The runner reports selected names, each name left out and
why, then names sent after the session request succeeds. “Sent” does not mean
connected, authenticated, callable, or approved by a tool policy.

The retained `community-harness-agy-example.test.ts` suite uses synthetic ACP
agents and credentials. It checks request contents, omissions, helper ordering,
environment, bounded cleanup, redaction and existing resume/permission behavior.
Those results do not prove real agy connector access. In a separate native
agy 1.5.25 check, HTTP/SSE capabilities were not advertised; those transports were
therefore omitted and the session could open with the remaining declarations.
That session-allocation check used no model prompt or real connector credential.
Native authenticated connector calls, reconnect behavior and installed parity
remain separate checks for whoever adopts the example.
