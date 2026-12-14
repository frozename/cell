// Pure policy checks for the repository's own CI files, kept free of I/O so the
// check-ci meta-tests can exercise them on seeded text.

const USE_LINE = /^[ \t]*-[ \t]+uses:[ \t]+(\S+)/gm;
const PINNED_USE = /^[^@\s]+@[0-9a-f]{40}$/;

/** Every workflow `uses:` token that is not pinned to a full 40-hex commit SHA. */
export function unpinnedUses(workflowText: string): string[] {
  const unpinned: string[] = [];
  for (const match of workflowText.matchAll(USE_LINE)) {
    const token = match[1];
    if (token !== undefined && !PINNED_USE.test(token)) {
      unpinned.push(token);
    }
  }
  return unpinned;
}

// The three places a Bun version may be pinned: a setup-bun step, the
// sandbox image's FROM line and the workflow's `bun --version` assertions.
const BUN_PIN_PATTERNS: readonly RegExp[] = [
  /bun-version:[ \t]*([0-9]+\.[0-9]+\.[0-9]+)/g,
  /FROM[ \t]+oven\/bun:([0-9]+\.[0-9]+\.[0-9]+)@sha256:[0-9a-f]{64}/g,
  /bun --version\)" = "([0-9]+\.[0-9]+\.[0-9]+)"/g,
];

/** Every Bun version named at a supported pin site in the text. */
export function bunPinsIn(text: string): string[] {
  const pins: string[] = [];
  for (const pattern of BUN_PIN_PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      if (match[1] !== undefined) {
        pins.push(match[1]);
      }
    }
  }
  return pins;
}

/** `label: version` for every pin site whose version differs from the packageManager pin. */
export function bunPinMismatches(
  texts: Readonly<Record<string, string>>,
  pinned: string,
): string[] {
  const mismatches: string[] = [];
  for (const [label, text] of Object.entries(texts)) {
    for (const version of bunPinsIn(text)) {
      if (version !== pinned) {
        mismatches.push(`${label}: ${version}`);
      }
    }
  }
  return mismatches;
}

// The capture ends before `&&`, a line-continuation backslash or a newline.
const APT_INSTALL = /apt-get[ \t]+install([^&\\\n]*)/g;

/** Every `apt-get install` package token without an `=version`, ignoring flags. */
export function unversionedAptPackages(containerfileText: string): string[] {
  const unversioned: string[] = [];
  for (const line of containerfileText.split("\n")) {
    // A `#` opens a comment in a Containerfile RUN line too, so scanning per
    // line and dropping the comment keeps prose from flagging as packages.
    const code = line.split("#", 1)[0] ?? "";
    for (const match of code.matchAll(APT_INSTALL)) {
      unversioned.push(...unversionedTokens(match[1] ?? ""));
    }
  }
  return unversioned;
}

/** Tokens that name a package: not empty, not a `-flag`, not already `pkg=version`. */
function unversionedTokens(installArgs: string): string[] {
  return installArgs
    .split(/[ \t]+/)
    .filter((token) => token !== "" && !token.startsWith("-") && !token.includes("="));
}
