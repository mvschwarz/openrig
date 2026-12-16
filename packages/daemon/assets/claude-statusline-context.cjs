#!/usr/bin/env node
// Generated from packages/daemon/asset-sources. Do not edit.
"use strict";
// OpenRig Claude Status Line Context Collector
// Reads Claude status line JSON from stdin, extracts context window data,
// and writes atomically to a sidecar file.
//
// Usage: node claude-statusline-context.js <context-output-path-or-dir> [provider-usage-dir]
Object.defineProperty(exports, "__esModule", { value: true });
const fs = require("fs");
const path = require("path");
const { randomUUID } = require("node:crypto");
const outputTarget = process.argv[2];
const providerUsageTarget = process.argv[3];
if (!outputTarget) {
    process.exit(0); // No output path — silently exit
}
function logFailure(message, error) {
    const suffix = error && error.message ? `: ${error.message}` : "";
    console.error(`[openrig][collector] ${message}${suffix}`);
}
let input = "";
process.stdin.setEncoding("utf-8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
    try {
        const raw = JSON.parse(input);
        const contextWindow = raw.context_window;
        if (!contextWindow) {
            logFailure("missing context_window in Claude status line payload");
            process.exit(0);
        }
        const sample = {
            context_window: {
                context_window_size: contextWindow.context_window_size ?? null,
                used_percentage: contextWindow.used_percentage ?? null,
                remaining_percentage: contextWindow.remaining_percentage ?? null,
                total_input_tokens: contextWindow.total_input_tokens ?? null,
                total_output_tokens: contextWindow.total_output_tokens ?? null,
                current_usage: contextWindow.current_usage ?? null,
            },
            // What `used_percentage` is measured against depends on the Claude Code version, so the daemon needs it.
            claude_version: typeof raw.version === "string" ? raw.version : null,
            // Capture the session environment, never the daemon's environment. This reads no
            // settings files and guesses no runtime default.
            configured_budget_tokens: configuredBudgetTokens(contextWindow.context_window_size),
            session_id: raw.session_id ?? null,
            // Managed samples belong to the seat; Claude's session_name is a conversation title.
            session_name: process.env.OPENRIG_SESSION_NAME || (raw.session_name ?? null),
            occupant_generation: process.env.OPENRIG_OCCUPANT_GENERATION || process.env.RIGGED_OCCUPANT_GENERATION || null,
            transcript_path: raw.transcript_path ?? null,
            // Claude's own client-side cost estimate for this session (cumulative; not an invoice).
            cost: raw.cost && typeof raw.cost.total_cost_usd === "number" ? { total_cost_usd: raw.cost.total_cost_usd } : null,
            sampled_at: new Date().toISOString(),
        };
        const outputPath = resolveOutputPath(outputTarget, raw);
        if (!outputPath) {
            logFailure("could not resolve output path from Claude status line payload");
            process.exit(0);
        }
        if (process.argv[4] === "--throttle" && process.argv[5] === raw.session_name && raw.session_id) {
            const interval = Number(process.argv[6]);
            if (Number.isInteger(interval) && interval >= 1 && interval <= 120 && withinInterval(outputPath, sample, interval))
                return;
        }
        writeJsonAtomic(outputPath, sample);
        if (providerUsageTarget) {
            const providerUsagePath = resolveOutputPath(providerUsageTarget, raw);
            if (!providerUsagePath) {
                logFailure("could not resolve provider_usage output path from Claude status line payload");
                process.exit(0);
            }
            const rateLimits = normalizeRateLimits(raw.rate_limits);
            const providerUsage = {
                seatSession: process.env.OPENRIG_SESSION_NAME || raw.session_name || raw.session_id,
                asOf: new Date().toISOString(),
                ...(rateLimits ? { accountKind: "subscription", rateLimits } : {}),
            };
            writeJsonAtomic(providerUsagePath, providerUsage);
        }
    }
    catch (error) {
        logFailure("failed to collect Claude context status line", error);
        process.exit(0);
    }
});
// Native launches compare the last committed reading directly. A skipped update leaves its timestamp intact.
function withinInterval(outputPath, sample, seconds) {
    let previous;
    try {
        previous = JSON.parse(fs.readFileSync(outputPath, "utf8"));
    }
    catch {
        return false;
    }
    const before = previous?.context_window?.used_percentage;
    const after = sample.context_window.used_percentage;
    const age = Date.now() - Date.parse(previous?.sampled_at);
    return previous?.session_id === sample.session_id && previous.occupant_generation === sample.occupant_generation
        && Number.isFinite(before) && Number.isFinite(after) && before >= 0 && after <= 100
        && Math.floor(after) >= Math.floor(before) && age >= 0 && age < seconds * 1000;
}
function configuredBudgetTokens(windowSize) {
    const value = process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW || "";
    // Plain token counts in the documented range work across versions. Suffixes,
    // invalid values and native defaults have version-dependent interpretations.
    if (!/^[0-9]+$/.test(value))
        return null;
    const tokens = Number(value);
    if (!Number.isSafeInteger(tokens) || tokens < 100000 || tokens > 1000000
        || !Number.isSafeInteger(windowSize) || windowSize <= 0)
        return null;
    return Math.min(tokens, windowSize);
}
function resolveOutputPath(target, raw) {
    if (target.endsWith(".json")) {
        return target;
    }
    const sessionKey = process.env.OPENRIG_SESSION_NAME || raw.session_name || raw.session_id;
    if (!sessionKey) {
        return null;
    }
    const safe = String(sessionKey).replace(/[^a-zA-Z0-9@._-]/g, "_");
    return path.join(target, safe + ".json");
}
function normalizeRateLimits(value) {
    if (!value || typeof value !== "object" || Array.isArray(value))
        return null;
    const result = {};
    for (const key of ["five_hour", "seven_day"]) {
        const window = value[key];
        if (!window || typeof window !== "object" || Array.isArray(window))
            continue;
        const resetsAt = typeof window.resets_at === "number"
            ? unixSecondsToIso(window.resets_at)
            : window.resets_at;
        if (typeof window.used_percentage !== "number" || !Number.isFinite(window.used_percentage)
            || typeof resetsAt !== "string")
            continue;
        result[key] = { usedPercent: window.used_percentage, resetsAt };
    }
    return result.five_hour || result.seven_day ? result : null;
}
function unixSecondsToIso(value) {
    if (!Number.isFinite(value))
        return null;
    const date = new Date(value * 1000);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
}
function writeJsonAtomic(outputPath, value) {
    const tmpPath = outputPath + ".tmp-" + randomUUID();
    const dir = path.dirname(outputPath);
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
    try {
        fs.writeFileSync(tmpPath, JSON.stringify(value), "utf-8");
        fs.renameSync(tmpPath, outputPath);
    }
    catch (error) {
        try {
            fs.unlinkSync(tmpPath);
        }
        catch {
            // Keep the original write or rename error.
        }
        throw error;
    }
}
