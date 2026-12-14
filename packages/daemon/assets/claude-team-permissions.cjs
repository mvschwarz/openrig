// Generated from packages/daemon/asset-sources. Do not edit.
"use strict";
// Session-only Claude PreToolUse helper. The launcher selects the kernel or team
// policy; this file never reads or writes a person's permission settings.
// This is command convenience, not containment (test runners can execute code).
const { basename, isAbsolute } = require("node:path");
const { spawnSync } = require("node:child_process");
function scanQuotes(text, keepDouble = false, initial = "", arithmetic = 0) {
    let out = "", state = initial, start = 0, arithmeticStart = 0, wordStarted = Boolean(initial);
    const spans = [];
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (state === "'") {
            if (c === "'") {
                state = "";
                spans.push([start, i]);
                out += "'";
            }
            continue;
        }
        if (state === '"') {
            if (c === "\\") {
                if (keepDouble)
                    out += c + (text[i + 1] || "");
                i++;
                continue;
            }
            if (c === '"') {
                state = "";
                spans.push([start, i]);
                out += '"';
                continue;
            }
            if (keepDouble)
                out += c;
            continue;
        }
        if (c === "\\") {
            out += c + (text[i + 1] || "");
            i++;
            wordStarted = true;
            continue;
        }
        if (c === "'" || c === '"') {
            state = c;
            start = i;
            out += c;
            wordStarted = true;
            continue;
        }
        if (arithmetic) {
            if (c === "(")
                arithmetic++;
            if (c === ")" && --arithmetic === 0)
                spans.push([arithmeticStart, i]);
            out += c;
            continue;
        }
        if (c === "#" && !wordStarted) {
            const end = text.indexOf("\n", i);
            spans.push([i, end === -1 ? text.length : end]);
            i = end === -1 ? text.length : end - 1;
            continue;
        }
        if (c === "(" && text[i + 1] === "(") {
            arithmetic = 2;
            arithmeticStart = i;
            out += "((";
            i++;
            continue;
        }
        wordStarted = !/[\s;&|()<>]/.test(c);
        out += c;
    }
    if (state)
        spans.push([start, text.length]);
    if (arithmetic)
        spans.push([arithmeticStart, text.length]);
    return { text: out, spans, state, arithmetic };
}
// Split heredoc bodies off the command text. Quoted delimiters ('EOF', "EOF") make a literal body that never runs;
// an unquoted delimiter's body still expands substitutions, so it is returned for substitution checks only.
// Only operators outside quotes, comments and arithmetic can start a heredoc.
// A missing closing delimiter leaves the remaining text in place for conservative ask detection.
function splitHeredocs(cmd) {
    const lines = cmd.split("\n");
    const main = [];
    const expanding = [];
    // Quote state carries across lines: a double-quoted commit message can span several lines, and a `<<` after its
    // closing quote is still an operator. Heredoc bodies are skipped, so they never change the state.
    let carry = "", arithmetic = 0;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        main.push(line);
        const scanned = scanQuotes(line, false, carry, arithmetic);
        const { spans } = scanned;
        carry = scanned.state;
        arithmetic = scanned.arithmetic;
        const found = [...line.matchAll(/(?<!<)<<(-?)(?!<)\s*(?:'([^']+)'|"([^"]+)"|\\?([A-Za-z_][A-Za-z0-9_]*))/g)]
            .filter(m => !spans.some(([a, b]) => m.index >= a && m.index <= b));
        let j = i;
        for (const m of found) {
            const delim = m[2] || m[3] || m[4];
            const quoted = Boolean(m[2] || m[3] || m[0].includes("\\"));
            const end = lines.findIndex((l, k) => k > j && (m[1] ? l.replace(/^\t+/, "") : l) === delim);
            if (end === -1)
                continue;
            const body = lines.slice(j + 1, end).join("\n");
            if (!quoted)
                expanding.push(body);
            j = end;
        }
        i = j;
    }
    return { main: main.join("\n"), expanding };
}
// Bodies of $( ... ) (balanced) and `...`; the text must already have single-quoted strings removed.
function substitutions(text) {
    const out = [];
    const t = text.replace(/\\[`$]/g, "");
    for (let i = 0; i < t.length; i++) {
        if (t[i] === "$" && t[i + 1] === "(") {
            let depth = 1, k = i + 2;
            for (; k < t.length && depth; k++) {
                if (t[k] === "(")
                    depth++;
                else if (t[k] === ")")
                    depth--;
            }
            out.push(t.slice(i + 2, depth ? k : k - 1));
            i = k - 1;
        }
        else if (t[i] === "`") {
            const k = t.indexOf("`", i + 1);
            if (k === -1) {
                out.push(t.slice(i + 1));
                break;
            }
            out.push(t.slice(i + 1, k));
            i = k;
        }
    }
    return out;
}
function words(command, comments = true) {
    const commands = [];
    let tokens = [], word = "", started = false, literal = true, quote = "", simple = true, rawWord = "";
    const flush = () => {
        if (started)
            tokens.push({ value: word, literal, assignment: /^[A-Za-z_][A-Za-z0-9_]*=/.test(rawWord) });
        word = "";
        rawWord = "";
        started = false;
        literal = true;
    };
    const boundary = () => { flush(); if (tokens.length)
        commands.push(tokens); tokens = []; };
    for (let i = 0; i < command.length; i++) {
        const c = command[i];
        if (quote || !/\s/.test(c))
            rawWord += c;
        if (quote === "'") {
            if (c === "'")
                quote = "";
            else
                word += c;
        }
        else if (c === "\\" && quote !== "'") {
            const next = command[++i];
            if (next === undefined) {
                simple = false;
                literal = false;
                break;
            }
            if (next !== "\n")
                word += quote === '"' && !'$`"\\'.includes(next) ? "\\" + next : next;
            started = true;
        }
        else if (quote === '"') {
            if (c === '"')
                quote = "";
            else {
                word += c;
                if (c === "$" || c === "`") {
                    literal = false;
                    simple = false;
                }
            }
        }
        else if (c === "'" || c === '"') {
            quote = c;
            started = true;
        }
        else if (comments && c === "#" && !started) {
            while (i + 1 < command.length && command[i + 1] !== "\n")
                i++;
        }
        else if (";&|\n()<>".includes(c)) {
            boundary();
            simple = false;
        }
        else if (/\s/.test(c))
            flush();
        else {
            started = true;
            word += c;
            if ("$`*?[]{}~".includes(c)) {
                literal = false;
                simple = false;
            }
        }
    }
    if (quote) {
        literal = false;
        simple = false;
    }
    boundary();
    return { commands, simple: simple && commands.length === 1 };
}
function normalize(tokens, forAllow = false) {
    const result = [...tokens];
    while (result.length) {
        const first = result[0];
        if (first.assignment) {
            // These can change the executable or inject startup code. Ask detection
            // still looks through them; an allowance leaves them to native checks.
            if (forAllow && /^(?:PATH|LD_[A-Za-z0-9_]*|DYLD_[A-Za-z0-9_]*|NODE_OPTIONS|BASH_ENV|ENV)=/.test(first.value))
                return [];
            result.shift();
        }
        else if (first.literal && ["env", "command", "exec"].includes(basename(first.value))) {
            if (forAllow && first.value.includes("/") && !isAbsolute(first.value))
                return [];
            // command -v/-V inspects an executable rather than wrapping its execution.
            if (basename(first.value) === "command" && ["-v", "-V"].includes(result[1]?.value))
                break;
            result.shift();
            if (result[0]?.value === "--")
                result.shift();
            // Other wrapper options (including sudo) stay with native checks.
        }
        else
            break;
    }
    if (!result[0]?.literal)
        return [];
    const executable = result[0].value;
    if (forAllow && executable.includes("/") && !isAbsolute(executable))
        return [];
    result[0] = { value: basename(executable), literal: true };
    if (/\/(?:node_modules\/\.bin)\/(vitest|jest)$/.test(executable)) {
        result.unshift({ value: "npx", literal: true });
    }
    if (result[0].value === "rig") {
        // Host selection does not change the lifecycle being requested.
        while (result[1]?.literal && /^--host(?:=|$)/.test(result[1].value)) {
            if (result[1].value === "--host") {
                if (!result[2] || (forAllow && !result[2].literal))
                    return [];
                result.splice(1, 2);
            }
            else
                result.splice(1, 1);
        }
    }
    return result;
}
function prefixEnd(tokens, prefix) {
    let i = 0;
    for (const part of prefix) {
        // Commander accepts separators before a subcommand, including at root.
        // A separator AFTER the lifecycle prefix still terminates help options.
        while (prefix[0] === "rig" && i > 0 && tokens[i]?.literal && tokens[i].value === "--")
            i++;
        if (!tokens[i]?.literal || tokens[i].value !== part)
            return undefined;
        i++;
    }
    return i;
}
function prefixes(rules) {
    return rules.flatMap(rule => {
        const match = /^Bash\((.+):\*\)$/.exec(rule);
        return match ? [match[1].split(" ")] : [];
    });
}
function helpOnly(tokens, prefixLength) {
    // A separator before a subcommand also makes its remaining words operands.
    // For example, the CLI dispatches `rig -- down --help` on a rig named --help.
    if (tokens.slice(1, prefixLength).some(t => t.value === "--"))
        return false;
    const args = tokens.slice(prefixLength);
    // A help-looking option value or text after -- is not a help invocation.
    // Commander also accepts help before positional arguments.
    const help = args.findIndex(t => ["--help", "-h"].includes(t.value));
    return help !== -1 && args.every(t => t.literal)
        && args.slice(0, help).every(t => !t.value.startsWith("-"));
}
// A lifecycle command's read-only form (LIFECYCLE_READ_FLAGS): its read flag among literal arguments, before any `--`,
// with no `--` before the subcommand, and not where an option before it could take it as a value. It only shows a plan
// or a state, so, like help, it doesn't ask.
function readOnly(tokens, prefix, prefixLength) {
    const form = require("./claude-permission-policies.cjs").LIFECYCLE_READ_FLAGS[prefix.slice(1).join(" ")];
    if (!form || tokens.slice(1, prefixLength).some(t => t.value === "--"))
        return false;
    const args = tokens.slice(prefixLength);
    if (!args.every(t => t.literal))
        return false;
    const end = args.findIndex(t => t.value === "--");
    const scan = end === -1 ? args : args.slice(0, end);
    for (let i = 0; i < scan.length; i++) {
        const value = scan[i].value;
        if (value === form.read)
            return true;
        // A joined value is already consumed. A declared boolean consumes nothing;
        // other options take the next word, even when that word looks like a flag.
        // A lone `-` is an operand, as commander reads it (an option is longer than one character).
        if (value.length > 1 && value.startsWith("-") && !value.includes("=") && !form.flags.includes(value))
            i++;
    }
    return false;
}
function decide(command, policy, depth = 0) {
    if (depth > 4)
        return undefined;
    const { main, expanding } = splitHeredocs(command);
    // Substitutions in double quotes and unquoted heredocs still execute. Literal
    // multiline strings and quoted heredocs are data, not lifecycle invocations.
    for (const source of [scanQuotes(main, true).text, ...expanding]) {
        for (const inner of substitutions(source)) {
            if (decide(inner, policy, depth + 1) === "ask")
                return "ask";
        }
    }
    const parsed = words(main.trim());
    const asks = prefixes(policy.ask);
    const askExecutables = new Set(asks.map(prefix => prefix[0]));
    // Retain comment text for asks too: a # inside backticks or ${...} must not
    // hide a later command. Keep the comment-aware scan as well, so quotes in a
    // real comment cannot swallow the following line. Allow parsing is unchanged.
    for (const command of [...parsed.commands, ...words(main.trim(), false).commands]) {
        // ponytail: ask conservatively at every word position rather than owning a
        // second shell grammar for wrappers/control flow. Unquoted prose may ask;
        // quoted messages remain single words, and literal heredoc bodies are gone.
        for (let i = 0; i < command.length; i++) {
            if (!command[i].literal || !askExecutables.has(basename(command[i].value)))
                continue;
            const tokens = normalize(command.slice(i));
            for (const prefix of asks) {
                const end = prefixEnd(tokens, prefix);
                if (end !== undefined && !helpOnly(tokens, end) && !readOnly(tokens, prefix, end))
                    return "ask";
            }
        }
    }
    const tokens = normalize(parsed.commands[0] || [], true);
    if (!parsed.simple || tokens.some(t => !t.literal))
        return undefined;
    return prefixes(policy.allow).some(prefix => prefixEnd(tokens, prefix) !== undefined) ? "allow" : undefined;
}
// Whether this seat is the host's receiving agent (agents.operator_session), read through the seat's own rig so the
// setting resolves as that seat's commands see it. A seat with no session name, or a setting that can't be read,
// isn't the receiving agent, so the ask stays.
function isReceivingAgent(env = process.env, run = spawnSync) {
    const self = (env.OPENRIG_SESSION_NAME || env.RIGGED_SESSION_NAME || "").trim();
    if (!self)
        return false;
    try {
        const { readPlatformEnv, resolveWindowsCommand } = require("./windows-runtime.cjs");
        const [file, ...prefix] = process.platform === "win32"
            ? resolveWindowsCommand(["rig"], readPlatformEnv(env, "PATH") ?? "", readPlatformEnv(env, "PATHEXT"), process.cwd()) : ["rig"];
        const result = run(file, [...prefix, "config", "get", "agents.operator_session", "--json"], { env, encoding: "utf8", timeout: 3000 });
        if (result.status !== 0)
            return false;
        const value = JSON.parse(result.stdout).value;
        return typeof value === "string" && value.trim() === self;
    }
    catch {
        return false;
    }
}
// The team policy for one command. On the receiving agent, seat decide-permission keeps its no-prompt path, since
// that seat settles the permission requests a person answered; every other team seat asks. The setting is read only
// when the command names decide-permission.
function teamPolicy(command, env = process.env, receivingAgent = isReceivingAgent) {
    const { TEAM_CLAUDE_ALLOW, TEAM_CLAUDE_ASK, RECEIVING_AGENT_NO_ASK } = require("./claude-permission-policies.cjs");
    const exempt = command.includes("decide-permission") && receivingAgent(env);
    return { allow: TEAM_CLAUDE_ALLOW, ask: exempt ? TEAM_CLAUDE_ASK.filter(rule => !RECEIVING_AGENT_NO_ASK.includes(rule)) : TEAM_CLAUDE_ASK };
}
module.exports = { decide, teamPolicy, isReceivingAgent };
if (require.main === module) {
    let raw = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", chunk => { raw += chunk; });
    process.stdin.on("end", () => {
        try {
            const input = JSON.parse(raw);
            if (input.tool_name !== "Bash" || typeof input.tool_input?.command !== "string")
                return;
            const kind = process.argv[2];
            let policy;
            if (kind === "kernel") {
                // Each invocation reads the installed lists; native inline allowances remain as launched.
                const { KERNEL_CLAUDE_ALLOW } = require("./claude-permission-policies.cjs");
                policy = { allow: KERNEL_CLAUDE_ALLOW, ask: [] };
            }
            else if (kind === "team") {
                policy = teamPolicy(input.tool_input.command);
            }
            else {
                // Existing running sessions still carry their encoded launch policy.
                policy = JSON.parse(Buffer.from(kind, "base64").toString("utf8"));
            }
            const decision = decide(input.tool_input.command, policy);
            if (decision)
                process.stdout.write(JSON.stringify({ hookSpecificOutput: {
                        hookEventName: "PreToolUse", permissionDecision: decision,
                        permissionDecisionReason: decision === "ask"
                            ? "This rig lifecycle command needs confirmation. Use --help or -h to read its help."
                            : "This command matches the OpenRig session launch allowance.",
                    } }));
        }
        catch { /* No decision: retain Claude's own permission handling. */ }
    });
}
