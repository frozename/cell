import { ExportTarError, type ExportTarRefusal } from "@cell/contract/untrusted";

const encoder = new TextEncoder();

export const encode = (text: string): Uint8Array => encoder.encode(text);

export function concat(...parts: readonly Uint8Array[]): Uint8Array {
  const result = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

export async function collect(source: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of source) chunks.push(chunk);
  return concat(...chunks);
}

export async function* chunked(bytes: Uint8Array, step: number): AsyncGenerator<Uint8Array> {
  for (let offset = 0; offset < bytes.length; offset += step)
    yield await Promise.resolve(bytes.slice(offset, offset + step));
}

export async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Rewrites the header checksum so only the field a test changes is wrong. */
export function sealed(block: Uint8Array): Uint8Array {
  const result = block.slice();
  result.fill(32, 148, 156);
  const sum = result.reduce((total, byte) => total + byte, 0);
  result.set(encode(`${sum.toString(8).padStart(7, "0")}\0`), 148);
  return result;
}

type Header = { name: string; prefix?: string; type?: string; mode?: number; size: number };

/** A ustar header laid out as the contract writer lays one out, with a valid checksum. */
export function header({ name, prefix = "", type = "0", mode = 0o644, size }: Header): Uint8Array {
  const block = new Uint8Array(512);
  const octal = (offset: number, width: number, value: number): void => {
    block.set(encode(`${value.toString(8).padStart(width - 1, "0")}\0`), offset);
  };
  block.set(encode(name), 0);
  octal(100, 8, mode);
  octal(108, 8, 0);
  octal(116, 8, 0);
  octal(124, 12, size);
  octal(136, 12, 0);
  block.set(encode(type), 156);
  block.set(encode("ustar\0"), 257);
  block.set(encode("00"), 263);
  block.set(encode(prefix), 345);
  return sealed(block);
}

export function padded(bytes: Uint8Array): Uint8Array {
  return concat(bytes, new Uint8Array((512 - (bytes.length % 512)) % 512));
}

/** A PAX extended header and its padded records. */
export function pax(records: string): Uint8Array {
  const body = encode(records);
  return concat(header({ name: "PaxHeader", type: "x", mode: 0, size: body.length }), padded(body));
}

export const trailer = new Uint8Array(1024);

/** The refusal reason, or "accepted" when the read resolves. */
export async function outcome(read: Promise<unknown>): Promise<ExportTarRefusal | "accepted"> {
  try {
    await read;
    return "accepted";
  } catch (error) {
    if (error instanceof ExportTarError) return error.reason;
    throw error;
  }
}
