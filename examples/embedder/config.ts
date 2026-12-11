import { isAbsolute, normalize } from "node:path";

export type Config = { nodeRoot: string; image: string };

export class SetupError extends Error {}

export function parseConfig(args: readonly string[]): Config | undefined {
  const [nodeRoot, image] = args;
  if (args.length !== 2 || nodeRoot === undefined || image === undefined) return undefined;
  if (!isAbsolute(nodeRoot) || nodeRoot === "/" || normalize(nodeRoot) !== nodeRoot)
    return undefined;
  if (!/^[A-Za-z0-9][A-Za-z0-9./:_-]*@sha256:[0-9a-f]{64}$/u.test(image)) return undefined;
  return { nodeRoot, image };
}
