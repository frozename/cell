/** The longest path Linux can open, in bytes; a longer one names no file. */
const maxPathLength = 4096;

function isLiteralComponent(part: string): boolean {
  const folded = part.replaceAll(/[A-Z]/gu, (letter) => letter.toLowerCase());
  return (
    part !== "" && part !== "." && part !== ".." && folded !== "node_modules" && folded !== ".git"
  );
}

export function isConfinedPatchPath(path: string): boolean {
  return (
    path.length <= maxPathLength &&
    !path.includes("\\") &&
    !path.includes("\0") &&
    path.split("/").every(isLiteralComponent)
  );
}
