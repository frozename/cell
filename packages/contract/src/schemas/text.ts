import { z } from "zod";

export const cliPrefixes = [
  "llamactl sandbox: ",
  "sandbox-exec: ",
  "testhost-run: ",
  "testhost-exec: ",
] as const;

export function hasCliPrefix(value: string): boolean {
  return cliPrefixes.some((prefix) => value.startsWith(prefix));
}

function isMarkerSafeAscii(value: string): boolean {
  return !/[^ -~]/u.test(value) && !value.includes("@@");
}

/** The longest JSON header or structured reply line, in bytes without its LF. */
const maxLineBytes = 16_777_216;

/** Text of at most `max` characters. The check aborts, so no later one runs on a longer value. */
export function boundedText(max: number): z.ZodString {
  return z.string().max(max, { abort: true });
}

/** Text whose only limit is the line that carries it. */
export const lineText = boundedText(maxLineBytes);

export const Identifier = boundedText(128).min(1).refine(isMarkerSafeAscii);
export const OpaqueCursor = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const DisplayText = boundedText(256).refine(isMarkerSafeAscii);
