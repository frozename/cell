import * as contract from "@cell/contract";
import { expect, test } from "bun:test";

const scanChunkBytes = 16 * 1024;

function ascii(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let index = 0; index < text.length; index += 1) {
    bytes[index] = text.charCodeAt(index);
  }
  return bytes;
}

function latin1(bytes: Uint8Array): string {
  let text = "";
  for (let offset = 0; offset < bytes.length; offset += 1024) {
    text += String.fromCharCode(...bytes.subarray(offset, offset + 1024));
  }
  return text;
}

function privateKeyMarker(label: string): string {
  const prefix = label === "" ? "" : `${label} `;
  return "-----BEGIN " + prefix + "PRIVATE" + " KEY-----";
}

const crossingCredentials = [
  ["token", "github_pat_" + "A".repeat(20)],
  ["secret-key", "sk-" + "a_0-".repeat(5)],
  ["pgp-armor", "-----BEGIN PGP PRIVATE" + " KEY BLOCK-----"],
  ["private-key", privateKeyMarker("RSA")],
  ["age-key", "AGE-SECRET-" + "KEY-" + "A1"],
  ["aws-key", "AKIA" + "A".repeat(16)],
] as const;

// Kills: scanning chunks independently and missing a credential whose bytes cross a scan-chunk boundary.
test.each(crossingCredentials)(
  "byte scanning rejects %s across a chunk boundary",
  (_name, marker) => {
    for (let overlap = 1; overlap < marker.length; overlap += 1) {
      const bytes = new Uint8Array(scanChunkBytes + marker.length);
      bytes.set(ascii(marker), scanChunkBytes - overlap);
      expect(contract.hasNoCredentialContent(bytes)).toBe(false);
    }
  },
);

// Kills: treating an internal chunk edge as the start of input and losing a credential's left boundary.
test("byte scanning preserves credential left boundaries across chunks", () => {
  const marker = "github_pat_" + "A".repeat(20);
  const start = scanChunkBytes - 3;
  for (const left of ["x", "1", "_", "-"]) {
    const bytes = new Uint8Array(scanChunkBytes + marker.length);
    bytes[start - 1] = left.charCodeAt(0);
    bytes.set(ascii(marker), start);
    expect(contract.hasNoCredentialContent(bytes)).toBe(true);
  }
  const control = new Uint8Array(scanChunkBytes + marker.length);
  control.set(ascii(marker), start);
  expect(contract.hasNoCredentialContent(control)).toBe(false);
});

// Kills: treating an internal chunk edge as the end of input and losing the AWS key's right boundary.
test("byte scanning preserves the AWS right boundary across chunks", () => {
  const marker = "AKIA" + "A".repeat(16);
  const start = scanChunkBytes - 10;
  for (const right of ["x", "1", "_", "-"]) {
    const bytes = new Uint8Array(scanChunkBytes + marker.length + 1);
    bytes.set(ascii(marker), start);
    bytes[start + marker.length] = right.charCodeAt(0);
    expect(contract.hasNoCredentialContent(bytes)).toBe(true);
  }
  const control = new Uint8Array(scanChunkBytes + marker.length + 1);
  control.set(ascii(marker), start);
  expect(contract.hasNoCredentialContent(control)).toBe(false);
});

// Kills: rejecting the private-key rule when its unbounded label spans more than the bounded regex overlap.
test("byte scanning follows an unbounded private-key label across many chunks", () => {
  const label = "A".repeat(scanChunkBytes * 2 + 17);
  const marker = privateKeyMarker(label);
  const bytes = new Uint8Array(scanChunkBytes + marker.length);
  bytes.set(ascii(marker), scanChunkBytes - 5);
  expect(contract.hasNoCredentialContent(bytes)).toBe(false);
});

// Kills: approximating the private-key label grammar while streaming rather than preserving the contract regex exactly.
test("byte scanning preserves private-key label edge cases", () => {
  for (const label of ["", "RSA", "A B", "A  B", "A\nB", "A_9", "A "]) {
    const text = privateKeyMarker(label);
    expect(contract.hasNoCredentialContent(ascii(text))).toBe(
      contract.hasNoCredentialContent(text),
    );
  }
});

function boundedEdgeInputs(): readonly string[] {
  const boundaries = ["", "x", "1", "_", "-", " "];
  const pairs = boundaries.flatMap((left) => boundaries.map((right) => [left, right] as const));
  const tokenPrefixes = ["ll_agt_", "ghp_", "gho_", "ghs_", "ghu_", "ghr_", "github_pat_"];
  const sizes = [19, 20, 21];
  const tokenInputs = tokenPrefixes.flatMap((prefix) =>
    sizes.flatMap((size) => pairs.map(([left, right]) => left + prefix + "A".repeat(size) + right)),
  );
  const keyInputs = sizes.flatMap((size) =>
    pairs.map(([left, right]) => left + "sk-" + "a".repeat(size) + right),
  );
  const ageInputs = ["", "A", "1", "a", "_", "-", "A1"].flatMap((body) =>
    boundaries.map((left) => left + "AGE-SECRET-" + "KEY-" + body),
  );
  const awsInputs = ["AKIA", "ASIA", "BKIA"].flatMap((prefix) =>
    [15, 16, 17].flatMap((size) =>
      pairs.map(([left, right]) => left + prefix + "A".repeat(size) + right),
    ),
  );
  return [
    ...tokenInputs,
    ...keyInputs,
    ...ageInputs,
    ...awsInputs,
    "-----BEGIN PGP PRIVATE" + " KEY BLOCK-----",
    "x-----BEGIN PGP PRIVATE" + " KEY BLOCK-----y",
  ];
}

// Kills: byte scanning approximating a credential alphabet, length, or boundary instead of the contract regex.
test("byte scanning is equivalent to whole-string scanning at bounded-rule edges", () => {
  for (const input of boundedEdgeInputs()) {
    expect(contract.hasNoCredentialContent(ascii(input))).toBe(
      contract.hasNoCredentialContent(input),
    );
  }
});

function randomSource(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

const generatedAlphabet = [
  0, 9, 10, 13, 32, 45, 48, 49, 57, 65, 66, 69, 71, 73, 75, 80, 82, 83, 84, 86, 89, 90, 95, 97, 122,
  255,
];

function generatedFragments(): readonly string[] {
  const token = "A".repeat(20);
  return [
    "github_pat_" + token,
    "github_pat_" + token.slice(1),
    "sk-" + "a_0-".repeat(5),
    "-----BEGIN PGP PRIVATE" + " KEY BLOCK-----",
    privateKeyMarker("RSA"),
    privateKeyMarker(""),
    privateKeyMarker("A  B"),
    "AGE-SECRET-" + "KEY-Z0",
    "AKIA" + "A".repeat(16),
    "ASIA" + "A".repeat(16),
    "-----BEGIN ",
    "PRIVATE" + " KEY-----",
  ];
}

function generatedInput(index: number): Uint8Array {
  const random = randomSource(index + 1);
  const fragments = generatedFragments();
  const length = index < 8 ? index : 193 + ((index * 389) % (scanChunkBytes * 2 + 257 - 193));
  const bytes = new Uint8Array(length);
  for (let offset = 0; offset < bytes.length; offset += 1) {
    bytes[offset] = generatedAlphabet[Math.floor(random() * generatedAlphabet.length)] ?? 0;
  }
  const fragment = ascii(fragments[index % fragments.length] ?? "");
  if (fragment.length <= bytes.length) {
    const span = bytes.length - fragment.length + 1;
    const boundary = scanChunkBytes - (index % Math.max(1, Math.min(fragment.length, 19)));
    const position =
      index % 3 === 0 && boundary >= 0 && boundary < span ? boundary : Math.floor(random() * span);
    bytes.set(fragment, position);
  }
  return bytes;
}

// Kills: chunked byte scanning disagreeing with the established whole-string credential oracle on generated data.
test("byte scanning is equivalent to whole-string scanning over generated inputs", () => {
  for (let index = 0; index < 240; index += 1) {
    const bytes = generatedInput(index);
    expect(contract.hasNoCredentialContent(bytes)).toBe(
      contract.hasNoCredentialContent(latin1(bytes)),
    );
  }
});

const scanStepBytes = 16 * scanChunkBytes;

/** Scans in steps, recording what each one examined. */
async function paced(bytes: Uint8Array): Promise<{ clean: boolean; steps: number[] }> {
  const steps: number[] = [];
  const clean = await contract.hasNoCredentialContentPaced(bytes, (examined) => {
    steps.push(examined);
    return steps.length % 2 === 0 ? Promise.resolve() : undefined;
  });
  return { clean, steps };
}

// Kills: a scan in steps that loses its state between two steps, so a marker or a private-key
// label that crosses a step boundary, or one byte beside it, is judged differently.
test("a scan in steps agrees with the whole scan across step boundaries", async () => {
  const label = privateKeyMarker("A".repeat(scanStepBytes + 17) + " B2");
  const markers = [...crossingCredentials.map(([, marker]) => marker), privateKeyMarker("A B C")];
  for (const marker of markers) {
    for (let overlap = 0; overlap <= marker.length; overlap += 1) {
      const bytes = new Uint8Array(scanStepBytes + marker.length);
      bytes.set(ascii(marker), scanStepBytes - overlap);
      expect((await paced(bytes)).clean).toBe(false);
      bytes[scanStepBytes] = 1;
      expect((await paced(bytes)).clean).toBe(contract.hasNoCredentialContent(bytes));
    }
  }
  for (const text of [label, label.replace(" B2", "  B2"), label.replace("KEY-----", "KEY----")]) {
    const bytes = new Uint8Array(scanStepBytes * 3);
    bytes.set(ascii(text), scanStepBytes - 5);
    expect((await paced(bytes)).clean).toBe(text !== label);
    expect(contract.hasNoCredentialContent(bytes)).toBe(text !== label);
  }
});

// Kills: a step whose size grows with the content, including inside one long private-key label.
test("every scan step examines a bounded number of bytes", async () => {
  const size = scanStepBytes * 4 + 5;
  const dashes = new Uint8Array(size).fill(45);
  const label = new Uint8Array(size).fill(65);
  label.set(ascii("-----BEGIN "), 3);
  for (const bytes of [dashes, label]) {
    const { clean, steps } = await paced(bytes);
    expect(clean).toBe(true);
    expect(Math.max(...steps)).toBeLessThanOrEqual(scanStepBytes + 16);
    // The bounded rules and the private-key rule each cover all of the content.
    expect(steps.reduce((total, step) => total + step, 0)).toBe(2 * size);
  }
});

// Kills: a scan that goes on, or reports a result, after its caller ended it between two steps.
test("a rejected pause ends the scan with that error", async () => {
  let steps = 0;
  const ended = await contract
    .hasNoCredentialContentPaced(new Uint8Array(scanStepBytes * 4), () => {
      steps += 1;
      return steps === 2 ? Promise.reject(new Error("ended")) : undefined;
    })
    .then(String, String);
  expect(ended).toBe("Error: ended");
  expect(steps).toBe(2);
});
