/**
 * The lines of child or CLI output, without their LF and one at a time. Column 0 is the start of
 * the text or the character after LF (sandbox-v1 section 4.4): CR, U+2028 and U+2029 are ordinary
 * characters, although a pattern with the `m` flag treats them as line ends. Joining the lines
 * with LF gives the text back.
 */
export function* outputLines(text: string): Generator<string, void> {
  let start = 0;
  for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n", start)) {
    yield text.slice(start, end);
    start = end + 1;
  }
  yield text.slice(start);
}

/** Where the final line starts in a text that ends with LF. */
export function finalLineStart(text: string): number {
  return text.length < 2 ? 0 : text.lastIndexOf("\n", text.length - 2) + 1;
}

/**
 * Where the first unescaped protocol line starts, or the end of the text when it has none. Child
 * output comes before the protocol lines, so a caller that checks them reads only what follows it.
 */
export function protocolStart(text: string): number {
  // "Not preceded by a character other than LF" is column 0; the `m` flag would add other line ends.
  const start = text.search(/(?<![^\n])(?:@@SANDBOX-|sandbox-exec: )/);
  return start === -1 ? text.length : start;
}
