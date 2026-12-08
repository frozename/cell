export function isDeniedPathComponent(component: string): boolean {
  const folded = component.replaceAll(/[A-Z]/g, (letter) => letter.toLowerCase());
  return (
    folded.startsWith(".env") ||
    folded.endsWith(".pem") ||
    folded.startsWith("id_") ||
    folded === ".npmrc" ||
    folded.startsWith("credentials") ||
    folded === ".netrc"
  );
}

// An atob byte string preserves every byte of binary files without UTF-8 decoding.
export function hasCredentialContent(bytes: string): boolean {
  const prefix = /(?<![A-Za-z0-9_-])(ll_agt_|ghp_|gho_)[A-Za-z0-9_]{20,}/.exec(bytes)?.[1];
  return prefix !== undefined || /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}/.test(bytes);
}
