"use strict";

// Hook text that enters an agent's context has a size limit set by the harness. Claude Code replaces an
// additionalContext longer than 10,000 characters with a file path and a 2,000-character preview, and doesn't ask
// Claude to read the file. Codex's handler default is 2,500 tokens. When the text is longer than its limit, the caller
// keeps what fits and the complete text is saved, unchanged, to a file the agent can read. These are facts about what
// the hook wrote; a successful write says nothing about what the model received.

const fs = require("node:fs");
const crypto = require("node:crypto");

// Claude Code caps each hook output field at 10,000 characters, and its documentation doesn't say how it counts them.
// The bound takes the strictest reading: the hook's whole output line, in UTF-8 bytes, stays within the cap. The field,
// as it appears JSON-escaped in that line, gets what is left after room for the rest of the line. Its characters, UTF-16
// units and plain UTF-8 bytes are each no more than that.
const CLAUDE_CONTEXT_CAP = 10_000;
const CLAUDE_FIELD_BYTES = CLAUDE_CONTEXT_CAP - 200;
const SAVE_ERROR_MAX = 200;

// A field's size in the hook's JSON line: escaped, in UTF-8 bytes, without its quotes.
const fieldBytes = (text) => Buffer.byteLength(JSON.stringify(text)) - 2;

// Save the complete text beside the caller's own state: a new file each time (exclusive create), readable only by its owner.
function saveFullText(base, text) {
  const fullPath = `${base}.${crypto.randomUUID()}.context.txt`;
  try {
    fs.writeFileSync(fullPath, text, { flag: "wx", mode: 0o600 });
    return { fullPath, saveError: null };
  } catch (error) {
    const reason = String(error?.message ?? error).replace(/\s+/g, " ").trim();
    return { fullPath: null, saveError: reason.length > SAVE_ERROR_MAX ? `${reason.slice(0, SAVE_ERROR_MAX - 1)}…` : reason };
  }
}

// The longest beginning of `text`, in whole characters, whose field size is within `budget`.
function leadingWithin(text, budget) {
  let used = 0;
  let end = 0;
  for (const character of text) {
    used += fieldBytes(character);
    if (used > budget) break;
    end += character.length;
  }
  return text.slice(0, end);
}

// Claude: text within the bound is returned unchanged. Longer text is saved, and the output is the caller's notice first
// (given where the complete text is, or why it couldn't be saved), then the beginning of the text, then one line saying
// how much more there is. The whole output, notice included, stays within the bound.
function boundForClaude(text, { base, notice, limit = CLAUDE_FIELD_BYTES }) {
  const originalFieldBytes = fieldBytes(text);
  if (originalFieldBytes <= limit) {
    return {
      text,
      output: {
        status: "full", limitFieldBytes: limit, originalChars: text.length, originalFieldBytes,
        outputChars: text.length, outputFieldBytes: originalFieldBytes, omittedChars: 0,
      },
    };
  }
  const { fullPath, saveError } = saveFullText(base, text);
  const location = fullPath
    ? `The complete text is saved at: ${fullPath}`
    : `The complete text could not be saved (${saveError}), so the rest is not available this time.`;
  const lead = notice({ originalChars: text.length, location, saved: Boolean(fullPath) });
  const tail = (omitted) => `\n[${omitted} more characters ${fullPath ? "are in the saved file" : "were left out"}.]`;
  // Size the last line for the largest count it can carry, so the real count never runs past the bound.
  const prefix = leadingWithin(text, limit - fieldBytes(`${lead}\n\n`) - fieldBytes(tail(text.length)));
  const omittedChars = text.length - prefix.length;
  // A notice too long to leave room for any text is itself cut to the bound.
  const out = leadingWithin(`${lead}\n\n${prefix}${tail(omittedChars)}`, limit);
  return {
    text: out,
    output: {
      status: "shortened", limitFieldBytes: limit, originalChars: text.length, originalFieldBytes,
      outputChars: out.length, outputFieldBytes: fieldBytes(out), prefixChars: prefix.length, omittedChars, fullPath,
      ...(fullPath ? {} : { saveError }),
    },
  };
}

module.exports = { CLAUDE_CONTEXT_CAP, CLAUDE_FIELD_BYTES, boundForClaude, fieldBytes, saveFullText };
