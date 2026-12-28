import { z } from "zod";

import { lineText } from "./text.js";

/** The longest name Linux filesystems store, in bytes. */
const maxComponentBytes = 255;
/** Linux PATH_MAX without its terminating NUL, in bytes: the longest path or link target. */
const maxPathBytes = 4095;

const encoder = new TextEncoder();

function fits(value: string, maxBytes: number): boolean {
  // A UTF-16 unit takes one to three UTF-8 bytes, so only a length in between needs encoding.
  return (
    value.length <= maxBytes &&
    (value.length * 3 <= maxBytes || encoder.encode(value).length <= maxBytes)
  );
}

export function isPathText(value: string): boolean {
  return !value.includes("\0") && !/[\uD800-\uDFFF]/u.test(value);
}

export function isPosixText(value: string): boolean {
  return !value.includes("\\") && isPathText(value);
}

export function isComponent(component: string): boolean {
  return component !== "" && component !== "." && component !== "..";
}

export function isSourceComponent(component: string): boolean {
  const folded = component.toLowerCase();
  return folded !== ".git" && folded !== "node_modules";
}

export function unmanagedSourcePath(value: string): boolean {
  return value.split("/").every(isSourceComponent);
}

function isRelativePath(value: string): boolean {
  return isPosixText(value) && value.split("/").every(isComponent);
}

/**
 * A path a node reports about an entry that exists. A process in the workspace can nest names past
 * the path limit, and the reply must still be able to name them. Only the length of the reply
 * line limits it.
 */
export const observedPath = lineText.refine(isRelativePath, "Expected a workspace-relative path");

// The length checks abort, so nothing that depends on the text runs on an oversized value.
export const workspacePath = z
  .string()
  .refine((value) => fits(value, maxPathBytes), { error: "Path too long", abort: true })
  .refine((value) => value.split("/").every((component) => fits(component, maxComponentBytes)), {
    error: "Path component too long",
    abort: true,
  })
  .refine(isRelativePath, "Expected a workspace-relative path");

/** Text of at most the length of a path. The check aborts, so no later one runs on longer text. */
function pathSizedText(error: string): z.ZodString {
  return z.string().refine((value) => fits(value, maxPathBytes), { error, abort: true });
}

export const linkTarget = pathSizedText("Symlink target too long");

export const sandboxRoot = pathSizedText("Path too long").refine(
  (value) => value.startsWith("/") && isPathText(value),
  "Expected an absolute sandbox path",
);

export const globPattern = pathSizedText("Glob pattern too long").refine(
  (value) => value.split("/").every((part) => part === "**" || !part.includes("**")),
  "Double star must occupy an entire glob component",
);
