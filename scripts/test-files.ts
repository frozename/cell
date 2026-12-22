import { gitLines } from "./run.js";

// The dedicated Linux workflow owns the real-host suites; portable runners must not discover them.
export async function portableTestFiles(root: string = process.cwd()): Promise<string[]> {
  const files = await gitLines(
    ["ls-files", "--cached", "--others", "--exclude-standard", "--", "*.test.ts"],
    root,
  );
  return files
    .filter((file) => !file.startsWith("packages/backends/test/linux-real/"))
    .filter((file) => !file.startsWith("test/linux-real/"))
    .sort();
}
