import fs from "node:fs";

// Prose read as data: a flag's inline text, or the same text read from a file or stdin. Text that reaches OpenRig through a
// file or stdin is never parsed by a shell, so backticks, `$(...)` and quotes in an agent's prose stay text instead of
// running as commands. This is the helper `rig queue update --note-file` shipped with (#3903, #3908), named for any prose
// flag; `resolveQueueNote` is its `--note` form.

export interface ProseFlags {
  /** The inline form, as a person types it: `--note`, or `the message text` for a positional argument. */
  inline: string;
  /** The file form: `--note-file`. */
  file: string;
  /** What the text is, for "the <noun> source is ambiguous": `note`, `message`, `reason`. */
  noun: string;
  /** What didn't happen because the input couldn't be read. */
  consequence?: string;
}

export type ProseInputError = Error & { fact: string; consequence: string; action: string; code?: string };

const DEFAULT_CONSEQUENCE = "The command did not run; the daemon was not contacted.";

function proseError(message: string, consequence: string, action: string): ProseInputError {
  return Object.assign(new Error(message), { fact: message, consequence, action });
}

/** Reads all of stdin as UTF-8 text; an interactive terminal reads as empty (a data listener on it would never end). */
export async function readStdinText(): Promise<string> {
  if (process.stdin.isTTY) return "";
  return new Promise<string>((resolve, reject) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => { data += chunk; });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", reject);
  });
}

/**
 * The text of one prose input: the inline value, the file's contents (`<path>`), or stdin (`-`), byte for byte.
 * `undefined` when neither was given. Both, an empty path, a missing or non-regular file, or an unreadable file or stdin
 * throws a ProseInputError before anything is sent.
 */
export async function resolveProseInput(
  source: { inline?: string; file?: string },
  flags: ProseFlags,
  stdinReader: () => Promise<string> = readStdinText,
): Promise<string | undefined> {
  const consequence = flags.consequence ?? DEFAULT_CONSEQUENCE;
  const { inline, file, noun } = flags;
  const hasInline = source.inline !== undefined;
  const hasFile = source.file !== undefined;
  if (hasInline && hasFile) {
    throw Object.assign(new Error(`${inline} and ${file} are mutually exclusive.`), {
      fact: `Both ${inline} and ${file} were passed; the ${noun} source is ambiguous.`,
      consequence,
      action: `Pass at most one of ${inline} or ${file}.`,
    }) as ProseInputError;
  }
  if (!hasInline && !hasFile) return undefined;
  if (hasInline) return source.inline;

  const filePath = source.file!;
  if (filePath === "") {
    throw proseError(`${file} path is empty.`, consequence, `Pass a path to a readable file, or use ${file} - to read from stdin.`);
  }
  if (filePath === "-") {
    try {
      return await stdinReader();
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw proseError(`${file} - could not be read from stdin: ${detail}`, consequence,
        `Pipe readable UTF-8 text to stdin, or pass a file path with ${file} <path>.`);
    }
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw proseError(`${file} path does not exist: ${filePath}`, consequence, `Check the path or use ${file} - to read from stdin.`);
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw proseError(`${file} could not be read: ${filePath} (${detail})`, consequence,
      `Check file permissions and path, or use ${file} - to read from stdin.`);
  }
  if (!stat.isFile()) {
    throw proseError(`${file} path is not a regular file: ${filePath}`, consequence,
      `Pass a path to a readable file (not a directory, symlink-to-directory, or block device). Use ${file} - to read from stdin.`);
  }
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw proseError(`${file} could not be read: ${filePath} (${detail})`, consequence,
      `Check file permissions and readability, or use ${file} - to read from stdin.`);
  }
}

/** Prints a refused prose input as the queue commands do (fact, consequence, action) and sets a failing exit code. Under
 *  `--json` it is the shared CLI error object on stdout instead, `{ ok: false, error: { code, message, ... } }`, so a JSON
 *  reader gets a parseable refusal. */
export function reportProseInputError(err: unknown, json = false): void {
  const e = err as Partial<ProseInputError> & Error;
  if (json) {
    console.log(JSON.stringify({ ok: false, error: { code: e.code ?? "prose_input_refused", message: e.fact ?? e.message,
      consequence: e.consequence ?? "", action: e.action ?? "" } }));
  } else {
    process.stderr.write(`Error: ${e.fact ?? e.message}\n${e.consequence ?? ""}\n${e.action ?? ""}\n`);
  }
  process.exitCode = 1;
}

/** A message's text from `--text-file <path|->`, for a command whose message is otherwise an argument. `undefined` after a
 *  refusal, which is already reported. */
export async function readMessageFile(file: string, given: string | undefined, stdinReader: () => Promise<string> = readStdinText,
  json = false): Promise<string | undefined> {
  if (given !== undefined) {
    reportProseInputError(Object.assign(new Error("--text-file and a message argument are mutually exclusive."), {
      fact: "Both a message argument and --text-file were given; the message source is ambiguous.",
      consequence: MESSAGE_NOT_SENT,
      action: "Pass the message as an argument or with --text-file, not both.",
    }), json);
    return undefined;
  }
  try {
    return await resolveProseInput({ file }, { inline: "the message argument", file: "--text-file", noun: "message", consequence: MESSAGE_NOT_SENT }, stdinReader);
  } catch (err) {
    reportProseInputError(err, json);
    return undefined;
  }
}

const MESSAGE_NOT_SENT = "Nothing was sent; the daemon was not contacted.";
export const TEXT_FILE_HELP = "Read the message text from a file path (use - for stdin) instead of the text argument. The file's text is never parsed by a shell";
