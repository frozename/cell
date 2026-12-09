import { SyncLeaseInvalid, SyncReject } from "@cell/executor";

export class WorkspaceInput {
  private readonly reader = Bun.stdin.stream().getReader();
  private pending: Uint8Array = new Uint8Array(0);
  private cancelled = false;

  check(): void {
    if (this.cancelled) throw new SyncLeaseInvalid();
  }

  async beginPublication(): Promise<void> {
    await this.fill();
    if (this.pending.length !== 1 || this.pending[0] !== 1) throw new SyncReject();
    void this.reader.read().then(
      () => {
        this.cancelled = true;
      },
      () => {
        this.cancelled = true;
      },
    );
  }

  async readHeader(): Promise<string> {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let value = "";
    for (;;) {
      await this.fill();
      const end = this.pending.indexOf(10);
      if (end >= 0) {
        value += decoder.decode(this.pending.subarray(0, end));
        this.pending = this.pending.subarray(end + 1);
        return value;
      }
      value += decoder.decode(this.pending, { stream: true });
      this.pending = this.pending.subarray(this.pending.length);
    }
  }

  async *bytes(size: number): AsyncGenerator<Uint8Array> {
    let left = size;
    while (left > 0) {
      await this.fill();
      const length = Math.min(this.pending.length, left);
      const value = this.pending.subarray(0, length);
      this.pending = this.pending.subarray(length);
      left -= length;
      yield value;
    }
  }

  private async fill(): Promise<void> {
    if (this.pending.length > 0) return;
    const item = await this.reader.read();
    if (item.done) throw new SyncLeaseInvalid();
    this.pending = item.value;
  }
}
