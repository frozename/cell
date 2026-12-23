/**
 * One source mutation. `find` must occur exactly once in `file`, so a mutant that no longer
 * matches the tree is reported as stale instead of silently mutating something else.
 */
export interface Mutant {
  readonly id: string;
  /** Repository-relative path of the production file to mutate. */
  readonly file: string;
  readonly find: string;
  readonly replace: string;
  /** What the mutation does to the guarantee, in a few words. */
  readonly change: string;
  /** Repository-relative test files that should fail with the mutation applied. */
  readonly tests: readonly string[];
  /**
   * Set when only a real rootless Podman run can kill the mutant: the
   * packages/backends/test/linux-real files to run, from packages/backends, on a prepared host.
   */
  readonly linux?: readonly string[];
  /**
   * Set when no test can kill the mutant because it does not change behaviour: why. The runner
   * reports it as equivalent and does not run it; the record lists each one with its reason.
   */
  readonly equivalent?: string;
}

export interface MutantSet {
  /** The pull request whose fix code the set mutates, for example "#209". */
  readonly fix: string;
  readonly commit: string;
  readonly mutants: readonly Mutant[];
}
