export function isDeniedFileBasename(path: string): boolean {
  const basename = path.slice(path.lastIndexOf("/") + 1);
  const folded = basename.replaceAll(/[A-Z]/g, (letter) => letter.toLowerCase());
  return (
    /^(?:\.env|id_(?:rsa|dsa|ecdsa|ed25519)|credentials)/.test(folded) ||
    /\.(?:pem|ppk|p12|pfx)$/.test(folded) ||
    /^\.npmrc(?:\.|$)/.test(folded) ||
    [".netrc", ".git-credentials", ".pgpass", ".pypirc", ".dockercfg"].includes(folded)
  );
}

interface BoundedCredentialPattern {
  readonly decisiveBytes: number;
  readonly leftContextBytes: number;
  readonly rightContextBytes: number;
  readonly pattern: RegExp;
}

const tokenCredentialPrefixes = [
  "ll_agt_",
  "ghp_",
  "gho_",
  "ghs_",
  "ghu_",
  "ghr_",
  "github_pat_",
] as const;
const keyCredentialPrefix = "sk-";
const pgpCredentialHeader = "-----BEGIN PGP PRIVATE" + " KEY BLOCK-----";
const ageCredentialPrefix = "AGE-SECRET-" + "KEY-";
const awsCredentialPrefixes = ["AKIA", "ASIA"] as const;

// All patterns are ASCII, so they match identically on UTF-8 text and on latin1 byte values.
const tokenCredentialPattern =
  /(?<![A-Za-z0-9_-])(?:ll_agt_|ghp_|gho_|ghs_|ghu_|ghr_|github_pat_)[A-Za-z0-9_]{20,}/;
const keyCredentialPattern = /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}/;
// `[ ]` keeps the source free of the literal header, which secret scanners report as a key.
const pgpCredentialPattern = /-----BEGIN PGP PRIVATE[ ]KEY BLOCK-----/;
const ageCredentialPattern = /(?<![A-Za-z0-9_-])AGE-SECRET-KEY-[A-Z0-9]+/;
const awsCredentialPattern = /(?<![A-Za-z0-9_-])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9_-])/;
const privateKeyCredentialPattern =
  /-----BEGIN (?! )(?:[A-Z0-9]| (?=[A-Z0-9]))*(?<![A-Z0-9])PRIVATE KEY-----/;

// Open-ended token rules have no longest match, but no trailing context either: their
// minimum-length match cannot be rescinded by later bytes. The private-key rule is
// genuinely open-ended and scans bytes directly instead of having a decisive width.
const boundedCredentialPatterns: readonly BoundedCredentialPattern[] = [
  {
    decisiveBytes: Math.max(...tokenCredentialPrefixes.map(({ length }) => length)) + 20,
    leftContextBytes: 1,
    rightContextBytes: 0,
    pattern: tokenCredentialPattern,
  },
  {
    decisiveBytes: keyCredentialPrefix.length + 20,
    leftContextBytes: 1,
    rightContextBytes: 0,
    pattern: keyCredentialPattern,
  },
  {
    decisiveBytes: pgpCredentialHeader.length,
    leftContextBytes: 0,
    rightContextBytes: 0,
    pattern: pgpCredentialPattern,
  },
  {
    decisiveBytes: ageCredentialPrefix.length + 1,
    leftContextBytes: 1,
    rightContextBytes: 0,
    pattern: ageCredentialPattern,
  },
  {
    decisiveBytes: 4 + 16,
    leftContextBytes: 1,
    rightContextBytes: 1,
    pattern: awsCredentialPattern,
  },
];

const credentialPatterns = [
  ...boundedCredentialPatterns.map(({ pattern }) => pattern),
  privateKeyCredentialPattern,
];

const scanChunkBytes = 16 * 1024;
const scanOverlapBytes = Math.max(
  ...boundedCredentialPatterns.map(({ decisiveBytes, leftContextBytes, rightContextBytes }) =>
    Math.max(leftContextBytes, decisiveBytes + rightContextBytes),
  ),
);

const privateKeyBegin = "-----BEGIN ";
const privateKeyEnd = "PRIVATE KEY-----";
const privateSearchStart = 1;
const privatePrefixMask = (1 << privateKeyBegin.length) - 1;
const privatePrefixComplete = 1 << privateKeyBegin.length;

function isUpperDigit(byte: number): boolean {
  return (byte >= 65 && byte <= 90) || (byte >= 48 && byte <= 57);
}

function bitIndex(bit: number): number {
  return 31 - Math.clz32(bit);
}

function advancePrivatePrefix(state: number, byte: number): number {
  if (state === privateSearchStart && byte !== privateKeyBegin.charCodeAt(0)) {
    return privateSearchStart;
  }
  let next = privateSearchStart;
  let bits = state & privatePrefixMask;
  while (bits !== 0) {
    const bit = bits & -bits;
    bits ^= bit;
    const index = bitIndex(bit);
    if (byte !== privateKeyBegin.charCodeAt(index)) {
      continue;
    }
    next |= index === privateKeyBegin.length - 1 ? privatePrefixComplete : bit << 1;
  }
  return next;
}

function hasLiteralAt(bytes: Uint8Array, position: number, literal: string): boolean {
  if (position + literal.length > bytes.length) {
    return false;
  }
  for (let index = 0; index < literal.length; index += 1) {
    if (bytes[position + index] !== literal.charCodeAt(index)) {
      return false;
    }
  }
  return true;
}

interface PrivateLabelScan {
  readonly hit: boolean;
  readonly resume: number;
}

function scanPrivateLabel(bytes: Uint8Array, start: number): PrivateLabelScan {
  if (hasLiteralAt(bytes, start, privateKeyEnd)) {
    return { hit: true, resume: start };
  }
  if (!isUpperDigit(bytes[start] ?? 0)) {
    return { hit: false, resume: start };
  }
  let cursor = start;
  while (cursor < bytes.length) {
    const byte = bytes[cursor] ?? 0;
    if (isUpperDigit(byte)) {
      cursor += 1;
      continue;
    }
    if (byte !== 32) {
      return { hit: false, resume: cursor };
    }
    const next = cursor + 1;
    if (!isUpperDigit(bytes[next] ?? 0)) {
      return { hit: false, resume: cursor };
    }
    if (hasLiteralAt(bytes, next, privateKeyEnd)) {
      return { hit: true, resume: next };
    }
    cursor += 1;
  }
  return { hit: false, resume: bytes.length };
}

function hasPrivateKeyBytes(bytes: Uint8Array): boolean {
  let state = privateSearchStart;
  let position = 0;
  while (position < bytes.length) {
    state = advancePrivatePrefix(state, bytes[position] ?? 0);
    if ((state & privatePrefixComplete) === 0) {
      position += 1;
      continue;
    }
    const scan = scanPrivateLabel(bytes, position + 1);
    if (scan.hit) {
      return true;
    }
    state = privateSearchStart;
    position = Math.max(position + 1, scan.resume);
  }
  return false;
}

function isAsciiLetter(byte: number): boolean {
  return (byte >= 65 && byte <= 90) || (byte >= 97 && byte <= 122);
}

function isAsciiDigit(byte: number): boolean {
  return byte >= 48 && byte <= 57;
}

function isUnderscoreCredentialByte(byte: number): boolean {
  return isAsciiLetter(byte) || isAsciiDigit(byte) || byte === 95;
}

function isHyphenCredentialByte(byte: number): boolean {
  return isUnderscoreCredentialByte(byte) || byte === 45;
}

function hasLeftBoundary(bytes: Uint8Array, position: number, windowStart: number): boolean {
  if (position === 0) {
    return true;
  }
  return position - 1 >= windowStart && !isHyphenCredentialByte(bytes[position - 1] ?? 0);
}

function hasLiteralInWindow(
  bytes: Uint8Array,
  position: number,
  literal: string,
  windowEnd: number,
): boolean {
  if (position + literal.length > windowEnd) {
    return false;
  }
  for (let index = 0; index < literal.length; index += 1) {
    if (bytes[position + index] !== literal.charCodeAt(index)) {
      return false;
    }
  }
  return true;
}

function hasRepeatedInWindow(
  bytes: Uint8Array,
  position: number,
  count: number,
  windowEnd: number,
  allowed: (byte: number) => boolean,
): boolean {
  if (position + count > windowEnd) {
    return false;
  }
  for (let index = 0; index < count; index += 1) {
    if (!allowed(bytes[position + index] ?? 0)) {
      return false;
    }
  }
  return true;
}

function matchTokenAt(
  bytes: Uint8Array,
  position: number,
  windowStart: number,
  windowEnd: number,
): boolean {
  if (!hasLeftBoundary(bytes, position, windowStart)) {
    return false;
  }
  for (const prefix of tokenCredentialPrefixes) {
    if (
      hasLiteralInWindow(bytes, position, prefix, windowEnd) &&
      hasRepeatedInWindow(
        bytes,
        position + prefix.length,
        20,
        windowEnd,
        isUnderscoreCredentialByte,
      )
    ) {
      return true;
    }
  }
  return false;
}

function matchKeyAt(
  bytes: Uint8Array,
  position: number,
  windowStart: number,
  windowEnd: number,
): boolean {
  return (
    hasLeftBoundary(bytes, position, windowStart) &&
    hasLiteralInWindow(bytes, position, keyCredentialPrefix, windowEnd) &&
    hasRepeatedInWindow(
      bytes,
      position + keyCredentialPrefix.length,
      20,
      windowEnd,
      isHyphenCredentialByte,
    )
  );
}

function matchAgeAt(
  bytes: Uint8Array,
  position: number,
  windowStart: number,
  windowEnd: number,
): boolean {
  return (
    hasLeftBoundary(bytes, position, windowStart) &&
    hasLiteralInWindow(bytes, position, ageCredentialPrefix, windowEnd) &&
    hasRepeatedInWindow(bytes, position + ageCredentialPrefix.length, 1, windowEnd, isUpperDigit)
  );
}

function matchAwsAt(
  bytes: Uint8Array,
  position: number,
  windowStart: number,
  windowEnd: number,
): boolean {
  if (!hasLeftBoundary(bytes, position, windowStart)) {
    return false;
  }
  for (const prefix of awsCredentialPrefixes) {
    if (
      hasLiteralInWindow(bytes, position, prefix, windowEnd) &&
      hasRepeatedInWindow(bytes, position + prefix.length, 16, windowEnd, isUpperDigit)
    ) {
      const end = position + prefix.length + 16;
      if (end === bytes.length) {
        return true;
      }
      return end < windowEnd && !isHyphenCredentialByte(bytes[end] ?? 0);
    }
  }
  return false;
}

function boundedMatchAt(
  bytes: Uint8Array,
  position: number,
  windowStart: number,
  windowEnd: number,
): boolean {
  switch (bytes[position] ?? 0) {
    case 65:
      return (
        matchAgeAt(bytes, position, windowStart, windowEnd) ||
        matchAwsAt(bytes, position, windowStart, windowEnd)
      );
    case 45:
      return hasLiteralInWindow(bytes, position, pgpCredentialHeader, windowEnd);
    case 103:
    case 108:
      return matchTokenAt(bytes, position, windowStart, windowEnd);
    case 115:
      return matchKeyAt(bytes, position, windowStart, windowEnd);
    default:
      return false;
  }
}

// Even bounded latin1 windows are not decoded to strings: short-lived strings accumulate
// faster than the runtime reclaims them, recreating the memory spike this scanner avoids.
function hasNoBoundedCredentialBytes(bytes: Uint8Array): boolean {
  for (let coreStart = 0; coreStart < bytes.length; coreStart += scanChunkBytes) {
    const coreEnd = Math.min(coreStart + scanChunkBytes, bytes.length);
    const windowStart = Math.max(0, coreStart - scanOverlapBytes);
    const windowEnd = Math.min(bytes.length, coreEnd + scanOverlapBytes);
    for (let position = coreStart; position < coreEnd; position += 1) {
      if (boundedMatchAt(bytes, position, windowStart, windowEnd)) {
        return false;
      }
    }
  }
  return true;
}

function hasNoCredentialBytes(bytes: Uint8Array): boolean {
  return hasNoBoundedCredentialBytes(bytes) && !hasPrivateKeyBytes(bytes);
}

export function hasNoCredentialContent(value: string | Uint8Array): boolean {
  if (typeof value !== "string") {
    return hasNoCredentialBytes(value);
  }
  return !credentialPatterns.some((pattern) => pattern.test(value));
}
