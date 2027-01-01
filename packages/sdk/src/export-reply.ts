import { EXPORT_MAX_BYTES, type ExportPlanFile, ExportReadResponseSchema } from "@cell/contract";
import { type ExportTarMember, readExportTar } from "@cell/contract/untrusted";

import { DeferError } from "./client-api.js";
import { structured } from "./client-ssh-reply.js";
import { maxLineBytes } from "./client-stream.js";

type Chunks = AsyncIterator<Uint8Array>;

function joined(parts: readonly Uint8Array[], length: number): Uint8Array {
  const result = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

/** The bytes up to and including the first LF, and what came after it in the same chunk. */
async function firstLine(chunks: Chunks): Promise<{ line: Uint8Array; rest?: Uint8Array }> {
  const parts: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const next = await chunks.next();
    if (next.done === true) return { line: joined(parts, length) };
    const end = next.value.indexOf(10);
    const part = end === -1 ? next.value : next.value.subarray(0, end + 1);
    length += part.length;
    if (length > maxLineBytes + 1) throw new DeferError("transport");
    parts.push(part);
    if (end !== -1) return { line: joined(parts, length), rest: next.value.subarray(end + 1) };
  }
}

async function exactBody(chunks: Chunks, first: Uint8Array, bytes: number): Promise<Uint8Array> {
  const body = new Uint8Array(bytes);
  let filled = 0;
  for (let chunk: Uint8Array | undefined = first; chunk !== undefined;) {
    if (filled + chunk.length > bytes) throw new DeferError("transport");
    body.set(chunk, filled);
    filled += chunk.length;
    const next = await chunks.next();
    chunk = next.done === true ? undefined : next.value;
  }
  if (filled !== bytes) throw new DeferError("transport");
  return body;
}

/**
 * Reads `export-read` stdout as it arrives: at most one structured line, then exactly the bytes
 * that line names, into one buffer of that size. It stops at the first byte past the body or the
 * cap. A reply without a line comes back whole with no body, so the caller can classify a refusal.
 */
export async function readExportReply(
  source: AsyncIterable<Uint8Array>,
  maxBytes = EXPORT_MAX_BYTES,
): Promise<{ stdout: Uint8Array; body: Uint8Array }> {
  const chunks = source[Symbol.asyncIterator]();
  try {
    const { line, rest } = await firstLine(chunks);
    if (rest === undefined) return { stdout: line, body: new Uint8Array() };
    // The real rc and stderr come later: this only sizes the body, and framed() checks the line
    // again with them. A malformed line is transport even beside a refusal, as section 4.5 says.
    const reply = { rc: 0, stdout: line, stderr: new Uint8Array(), sent: true };
    const { bytes } = structured(reply, ExportReadResponseSchema);
    if (bytes > maxBytes) throw new DeferError("transport");
    return { stdout: line, body: await exactBody(chunks, rest, bytes) };
  } finally {
    await chunks.return?.();
  }
}

/** A source that yields these bytes as its only chunk. */
export async function* oneChunk(bytes: Uint8Array): AsyncGenerator<Uint8Array> {
  yield await Promise.resolve(bytes);
}

/**
 * Section 10.3: the client checks each member against the plan. The tar reader accepts any safe
 * path, so only this check confines the members: they must be exactly the selection, in its
 * order, each with the size and digest the plan reported for it.
 */
export async function exportMembers(
  body: Uint8Array,
  selection: readonly string[],
  plan: ReadonlyMap<string, ExportPlanFile>,
): Promise<ExportTarMember[]> {
  let members: ExportTarMember[];
  try {
    // No outcome rests on maxFiles, since the length check below refuses the same bodies; it
    // stops the reader hashing more members of a hostile body than the selection could hold.
    members = await readExportTar(oneChunk(body), { maxFiles: selection.length });
  } catch {
    throw new DeferError("transport");
  }
  const matches =
    members.length === selection.length &&
    members.every((member, index) => {
      const planned = plan.get(member.path);
      return (
        member.path === selection[index] &&
        planned?.size === member.size &&
        planned.sha256 === member.sha256
      );
    });
  if (!matches) throw new DeferError("transport");
  return members;
}
