import { spyOn } from "bun:test";
import * as fsp from "node:fs/promises";

/**
 * Runs `during` as each env file under `execEnv` is written, and finishes the write only once
 * whatever `during` returns has settled.
 */
export function duringEnvWrite(
  execEnv: string,
  during: () => unknown,
): { mockRestore: () => void } {
  const real = fsp.writeFile;
  const writeAs = async (file: string, data: string, options: object): Promise<void> => {
    if (file.startsWith(`${execEnv}/`)) await during();
    await real(file, data, options);
  };
  return spyOn(fsp, "writeFile").mockImplementation(writeAs as typeof fsp.writeFile);
}
