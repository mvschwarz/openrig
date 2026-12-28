// A response body read with a byte cap enforced while it arrives, before anything is decoded or parsed: an answer over the
// cap is cancelled as soon as it passes it, so its size costs at most the cap plus one chunk. Used for the routing report
// (#5017), whose size depends on database content and on whichever daemon answers.

/** The body was over its cap: it was cancelled, not read whole. */
export class ResponseTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super(`the answer was larger than ${maxBytes} bytes`);
    this.name = "ResponseTooLargeError";
  }
}

/** The body as UTF-8 text, or ResponseTooLargeError once more than `maxBytes` bytes have arrived (or a Content-Length
 *  over the cap is declared, in which case no byte is read). A response without a body reads as "". */
export async function readBoundedText(response: Pick<Response, "headers" | "body">, maxBytes: number): Promise<string> {
  const declared = Number(response.headers?.get("content-length") ?? NaN);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new ResponseTooLargeError(maxBytes);
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let total = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new ResponseTooLargeError(maxBytes);
    }
    // Streaming decode keeps a multibyte character split across chunks intact.
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

/** readBoundedText, then JSON.parse: the parse only ever sees at most `maxBytes` bytes. */
export async function readBoundedJson(response: Pick<Response, "headers" | "body">, maxBytes: number): Promise<unknown> {
  return JSON.parse(await readBoundedText(response, maxBytes)) as unknown;
}
