// Generated from packages/daemon/asset-sources. Do not edit.
"use strict";
// Command families used for rig lifecycle, substrate inspection, remote operations and upgrades.
// These are tool allowances, not containment: node/npm/python/ssh can themselves run arbitrary code.
const KERNEL_CLAUDE_ALLOW = [
    "Skill", "Read", "Edit", "Write", "Glob", "Grep", "WebFetch",
    ...["rig", "tmux", "node", "npm", "git", "ssh", "scp", "rsync", "curl",
        "uname", "ps", "pgrep", "lsof", "df", "du", "ls", "cat", "head", "tail", "rg", "grep",
        "find", "stat", "date", "sleep", "mkdir", "cp", "mv", "chmod", "tar", "shasum",
        "cd", "pwd", "echo", "printf", "wc", "sort", "python", "python3"]
        .map(command => `Bash(${command}:*)`),
    "Bash(command -v:*)",
    // Read-only provider login checks, so the operator can check a chosen team's provider without a prompt.
    "Bash(claude auth status:*)", "Bash(codex login status:*)",
    "Read(~/**)",
];
// Team defaults are command allowances, not containment. A project's test runner can run code.
// Native deny/ask rules remain in force. The session hook owns generated lifecycle
// asks so that a help invocation is not caught by an unconditional ask prefix.
// Team agents run most rig commands without a prompt. The commands that start, stop or remove teams or
// agents ask, and so do seven kept for a person: import (its --instantiate mode launches nodes, and a
// prefix can't tell its modes apart), seat set-permissions, seat decide-permission (it answers a seat's
// permission prompt, its own included) and policy apply under both spellings (an
// explicit permission choice stays with a person), setup (its --policy option records one, and a prefix
// can't tell that from ordinary setup), and compact (it replaces a peer's working context). Other rig
// commands (archive, attach, config set, seat set-model and the like) fall under the Bash(rig:*) allowance.
const TEAM_CLAUDE_ALLOW = [
    "Skill", "Read(./**)", "Glob", "Grep", "Bash(rig:*)",
    ...["pwd", "ls", "cat", "head", "tail", "rg", "grep", "find"].map(command => `Bash(${command}:*)`),
    ...["npm test", "npm run test", "pnpm test", "pnpm run test", "yarn test", "yarn run test",
        "bun test", "bun run test", "node --test", "npx vitest", "npx jest", "pytest", "python -m pytest",
        "python3 -m pytest", "python -m unittest", "python3 -m unittest", "go test", "cargo test", "make test"].map(command => `Bash(${command}:*)`),
];
const TEAM_CLAUDE_ASK = [
    "up", "down", "start", "launch", "restore", "fork", "bootstrap", "create", "add", "remove",
    "grow", "shrink", "expand", "destroy", "handover", "env down",
    "daemon start", "daemon stop", "bundle install", "seat launch", "seat stop", "seat handover", "seat restart",
    "import", "seat set-permissions", "seat decide-permission", "policy apply", "policy permissions apply", "setup", "compact",
].map(command => `Bash(rig ${command}:*)`);
// The one seat that keeps a no-prompt path: the host's receiving agent (agents.operator_session) settles the
// permission requests a person answered, so seat decide-permission doesn't ask there. claude-team-permissions.cjs
// reads the setting through the seat's own rig, and only when a command names decide-permission.
const RECEIVING_AGENT_NO_ASK = ["Bash(rig seat decide-permission:*)"];
// The read-only forms of asked lifecycle commands: with its `read` flag the command shows a plan or a state, and starts,
// stops, removes or replaces nothing and records no permission choice (each from the command's own help and source), so
// it runs like --help. Every other form still asks. `destroy --state` destroys state, so it isn't one. `flags` are that
// command's options that take no value. The argument walk skips values of all other options, including a value that
// looks like the read flag (`--reason --plan`), and accepts joined values (`--reason=why --plan`).
const LIFECYCLE_READ_FLAGS = {
    "up": { read: "--plan", flags: ["--non-interruptive", "--no-non-interruptive", "--yes", "--existing", "--json"] },
    "launch": { read: "--plan", flags: ["--json"] },
    "bootstrap": { read: "--plan", flags: ["--yes", "--skip-version-check", "--force", "--json"] },
    "bundle install": { read: "--plan", flags: ["--non-interruptive", "--no-non-interruptive", "--yes", "--skip-version-check", "--force", "--json"] },
    "handover": { read: "--dry-run", flags: ["--recover", "--json"] },
    "seat handover": { read: "--dry-run", flags: ["--recover", "--json"] },
    "seat launch": { read: "--plan", flags: ["--fresh", "--stop", "--recap", "--json"] },
    "seat restart": { read: "--plan", flags: ["--keep-conversation", "--verify", "--restart-anyway", "--all-rigs", "--detach", "--json"] },
    "setup": { read: "--dry-run", flags: ["--json", "--full", "--no-herdr", "--ghostty", "--no-ghostty"] },
    "compact": { read: "--state", flags: ["--json", "--skip-map", "--cancel", "--rearm"] },
};
module.exports = { KERNEL_CLAUDE_ALLOW, TEAM_CLAUDE_ALLOW, TEAM_CLAUDE_ASK, RECEIVING_AGENT_NO_ASK, LIFECYCLE_READ_FLAGS };
