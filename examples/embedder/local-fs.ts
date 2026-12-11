import { isAbsolute, relative, resolve, sep } from "node:path";

// Lexical confinement assumes callers own the tree or check for symlinks before each operation.
export function confinedIO<T, Args extends unknown[]>(
  root: string,
  path: string,
  operation: (path: string, ...args: Args) => T,
  ...args: Args
): T {
  const fromRoot = relative(root, path);
  if (
    !isAbsolute(root) ||
    path !== resolve(root, fromRoot) ||
    fromRoot === ".." ||
    fromRoot.startsWith(`..${sep}`) ||
    isAbsolute(fromRoot)
  ) {
    throw new Error("Path is outside the demo filesystem root or not normalized");
  }
  return operation(path, ...args);
}
