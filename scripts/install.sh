#!/bin/sh
# Opt-in wrapper over the manual install commands. Also accepts a download piped
# to sh; define the complete program before starting any child commands.

install_failed() {
  install_exit=$1
  shift
  printf '\nFAILED %s (exit %s). See the command output above.\n' "$*" "$install_exit" >&2
  exit "$install_exit"
}

install_step() {
  install_label=$1
  shift
  printf '\n[%s] %s\n' "$install_label" "$*"
  # Keep native output and the actual status; a formatting pipe would lose it.
  if "$@"; then
    return 0
  else
    install_failed "$?" "[$install_label] $*"
  fi
}

# Keep npm output live and its exit status intact; add advice only for its own EACCES code.
# Inline because this wrapper also runs as a single downloaded script.
install_npm() {
  printf '\n[2/4] npm install -g @openrig/cli\n'
  if node -e '
    const { spawn } = require("node:child_process");
    const { constants } = require("node:os");
    const child = spawn(process.argv[1], process.argv.slice(2), { stdio: ["inherit", "inherit", "pipe"] });
    let tail = "", denied = false;
    const inspect = (text) => {
      const lines = tail + text;
      if (/(?:^|[\r\n])npm (?:error|ERR!) code EACCES\r?\n/.test(lines)) denied = true;
      tail = lines.slice(-128);
    };
    child.stderr.on("data", (bytes) => { process.stderr.write(bytes); inspect(bytes.toString()); });
    child.on("error", (error) => { console.error(error.message); process.exitCode = 127; });
    child.on("close", (code, signal) => {
      inspect("\n");
      const status = code !== null && code >= 0 ? code : signal ? 128 + (constants.signals[signal] ?? 0) : 127;
      if (status !== 0 && denied) {
        console.error("\nnpm reported a permission error (EACCES). Check the failed path in its output above.");
        console.error("Only if the failed path is inside npm\u0027s global prefix (shown by npm prefix -g), use the documented user-owned Node/npm route (including nvm), then retry:");
        console.error("https://github.com/mvschwarz/openrig/blob/main/docs/reference/getting-started.md#before-you-start");
        console.error("For a cache path or another location, follow npm\u0027s error for that path; changing Node/npm may not fix it.");
      }
      process.exitCode = status;
    });
  ' npm install -g @openrig/cli; then :; else
    install_failed "$?" '[2/4] npm install -g @openrig/cli'
  fi
}

# Check the incoming PATH, not the prefix added for this installer's children.
install_path_hint() {
  install_visible=$(PATH="$install_incoming_path" command -v rig 2>/dev/null) || install_visible=
  if [ "$install_visible" = "$install_rig" ] ||
    { [ -n "$install_visible" ] && node -e '
      try {
        const fs = require("node:fs");
        process.exit(fs.realpathSync(process.argv[1]) === fs.realpathSync(process.argv[2]) ? 0 : 1);
      } catch { process.exit(1); }
    ' "$install_visible" "$install_rig" 2>/dev/null; }; then
    printf '\nPATH check: installed rig is available at %s\n' "$install_visible"
    return 0
  fi
  printf '\nPATH needs attention: installed CLI is %s\n' "$install_rig"
  if [ -n "$install_visible" ]; then
    printf 'The incoming PATH finds a different rig: %s\n' "$install_visible"
  else
    printf '%s\n' 'rig was not found on the PATH inherited by this installer.'
  fi
  printf '%s\n' 'This installer cannot change your current shell PATH. No shell profile was edited.'
  case "${SHELL##*/}" in
    fish)
      printf '%s\n' 'For fish, run this now (npm must use the same global prefix):' \
        '  fish_add_path --prepend --move (npm prefix -g)/bin' ;;
    *)
      case "${SHELL##*/}" in
        sh|bash|zsh|dash|ksh) printf 'For %s, run this now and add the same line to its startup file if needed:\n' "${SHELL##*/}" ;;
        *) printf '%s\n' 'Shell not identified as sh/bash/zsh. For a POSIX-style shell, run:' ;;
      esac
      # Single-quote the literal directory, including apostrophes, without an external tool.
      printf "  export PATH='"
      install_rest=$install_prefix/bin
      while :; do
        case "$install_rest" in
          *\'*) printf '%s' "${install_rest%%\'*}" "'\\''"; install_rest=${install_rest#*\'} ;;
          *) printf '%s' "$install_rest"; break ;;
        esac
      done
      printf '%s\n' "':\"\$PATH\""
      ;;
  esac
  printf '%s\n' 'Then check in your own shell: command -v rig' \
    'SHELL and the incoming PATH may differ from your interactive shell; verify there before continuing.'
}

# Step 4 is the one failure after which OpenRig itself is installed: say so, and that setup is
# not complete, keeping setup's own status. Its output above names what is left; this summary
# names nothing it cannot see (a failed provider check is not proof of a missing sign-in).
install_setup_incomplete() {
  install_exit=$1
  printf '\nINSTALLED, SETUP NOT COMPLETE (exit %s).\n' "$install_exit" >&2
  printf 'The OpenRig CLI is installed: %s\n' "$install_rig" >&2
  printf 'Node/SQLite compatibility check: %s.\n' "$install_abi" >&2
  printf '%s\n' 'rig setup did not finish ready. Its output above lists what is left under' \
    '"Some steps need attention", with a Fix where setup gives one, or shows the error that stopped it.' \
    "Fix those, then run rig setup${install_provider_args} again; the CLI does not need reinstalling." >&2
  install_path_hint
  exit "$install_exit"
}

install_main() {
  install_dry_run=false
  install_providers=
  install_usage='Usage: sh install.sh [--dry-run] [--providers <list>] (claude, codex, or both)'
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --dry-run) install_dry_run=true; shift ;;
      --providers)
        case "${2-}" in
          ''|--*) printf '%s\n' "$install_usage" >&2; return 2 ;;
        esac
        install_providers=$2
        shift 2 ;;
      --help|-h)
        printf '%s\n' "$install_usage" 'For a piped preview: ... | sh -s -- --dry-run --providers claude'
        return 0 ;;
      *) printf '%s\n' "$install_usage" >&2; return 2 ;;
    esac
  done
  # Let setup interpret its existing provider list; do not add a second provider parser.
  install_provider_args=
  if [ -n "$install_providers" ]; then
    set -- --providers "$install_providers"
    install_provider_args=$(
      printf " --providers '"
      install_rest=$install_providers
      while :; do
        case "$install_rest" in
          *\'*) printf '%s' "${install_rest%%\'*}" "'\\''"; install_rest=${install_rest#*\'} ;;
          *) printf '%s' "$install_rest"; break ;;
        esac
      done
      printf "'"
    )
    install_provider_plan="Selected providers: $install_providers; setup skips providers not selected."
  else
    set --
    install_provider_plan='Checks both Claude Code and Codex; may install missing tools.'
  fi

  printf '%s\n' \
    'OpenRig install plan (macOS or Linux):' \
    '  [1/4] Check node and npm on PATH; print their versions.' \
    '  [2/4] npm install -g @openrig/cli' \
    '        Installs the published CLI and dependencies into your npm global prefix.' \
    '        npm prefix -g locates that installation; its bin/rig is used below.' \
    '        Run node "$(npm root -g)/@openrig/cli/scripts/check-abi.mjs" if present.' \
    '        Check Node/SQLite explicitly even if npm skipped postinstall; report if unavailable.' \
    "  [3/4] rig setup --dry-run${install_provider_args}" \
    "        Show the installed version's setup plan without applying it." \
    "  [4/4] rig setup${install_provider_args}" \
    "        $install_provider_plan" \
    '        Checks tmux and writes its defaults. rig setup installs herdr by default;' \
    '        an unavailable herdr install is a warning. Existing cmux settings stay unchanged.' \
    '        On macOS, an installing agent offers Ghostty; rig setup --ghostty attempts it after acceptance.' \
    'This broader setup is optional for the manual selected-provider path.' \
    'The wrapper does not log in, choose a permission policy, launch a team or open a kernel conversation.' \
    'Node advice: Node.js 22 (22.14.0 or newer) or 24 with npm; use 22 on Apple silicon.' \
    'Distribution packages can be older; check node --version.' \
    'Use the official Node installer, or the Linux route (NodeSource or nvm):' \
    'https://github.com/mvschwarz/openrig/blob/main/docs/reference/getting-started.md' \
    'The installed package checker owns compatibility checks: below 22.14.0 and odd majors' \
    'are rejected; later even majors warn as untested. No automatic Node or permission repair.'

  if [ "$install_dry_run" = true ]; then
    printf '\n%s\n' 'Dry run: no commands executed or changes made.'
    return 0
  fi
  for install_tool in node npm; do
    if ! command -v "$install_tool" >/dev/null 2>&1; then
      printf 'Missing prerequisite: %s. Install Node.js 22 (22.14.0 or newer) or 24 with npm, then retry.\nDistribution packages can be older; check node --version.\nUse the official Node installer, or the Linux route (NodeSource or nvm):\nhttps://github.com/mvschwarz/openrig/blob/main/docs/reference/getting-started.md\n' "$install_tool" >&2
      install_failed 127 '[1/4] prerequisite check'
    fi
  done
  install_step 1/4 node --version
  install_step 1/4 npm --version
  install_npm
  if install_prefix=$(npm prefix -g); then :; else
    install_failed "$?" '[2/4] npm prefix -g'
  fi
  install_rig="$install_prefix/bin/rig"
  if [ ! -x "$install_rig" ]; then
    printf 'Installed rig is not executable: %s\n' "$install_rig" >&2
    install_failed 127 '[2/4] locate installed rig'
  fi
  install_incoming_path=$PATH
  PATH="$install_prefix/bin:$PATH"
  export PATH
  if install_modules=$(npm root -g); then :; else
    install_failed "$?" '[2/4] npm root -g'
  fi
  install_checker="$install_modules/@openrig/cli/scripts/check-abi.mjs"
  if [ -f "$install_checker" ]; then
    install_step 2/4 node "$install_checker"
    printf '\n%s\n' 'Node/SQLite compatibility check passed.'
    install_abi=passed
  else
    printf '\nNode/SQLite compatibility check SKIPPED: installed checker not found at %s\n' "$install_checker" >&2
    install_abi='SKIPPED (not checked; see above)'
  fi
  install_step 3/4 "$install_rig" setup --dry-run "$@"
  printf '\n[%s] %s\n' 4/4 "$install_rig setup${install_provider_args}"
  # Keep native output and the actual status, as install_step does.
  if "$install_rig" setup "$@"; then :; else
    install_setup_incomplete "$?"
  fi
  install_path_hint
  printf '\n%s\n' 'Follow the next steps printed by rig setup: start the daemon, open the OpenRig view, then tell the operator what you want to build.'
}

# Setup prints policy guidance, not an input prompt. EOF keeps children from
# consuming the rest of a streamed script; no implicit answer is supplied.
install_main "$@" </dev/null
