/**
 * The applier install that is running, if any. An ended lease stops waiting for its install
 * without ending it, and the install still reads its archive's entries until then.
 */
export class RunningInstall {
  private running: Promise<undefined> | undefined;

  async watch(install: Promise<void>): Promise<void> {
    const end = Promise.withResolvers<undefined>();
    this.running = end.promise;
    try {
      await install;
    } finally {
      this.running = undefined;
      end.resolve(undefined);
    }
  }

  /** The end of the running install, or undefined while none runs. Never rejects. */
  end(): Promise<undefined> | undefined {
    return this.running;
  }
}
