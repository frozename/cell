export const execClaims = {
  v: 1,
  aud: "cell:sandbox-exec",
  node: "Node@@α",
  leaseId: "Lease-α",
  client: "Client@@β",
  kind: "check",
  class: "check-m",
  workspaceKey: "workspace",
  verbs: ["hello", "version", "exec", "run"],
  exp: 1000,
};

export const mac = "A".repeat(43);

export function encodeToken(json: string): string {
  const bytes = new TextEncoder().encode(json);
  return tokenFromBytes(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));
}

export function tokenFromBytes(bytes: string): string {
  const payload = btoa(bytes).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  return `${payload}.${mac}`;
}

export const execToken = encodeToken(JSON.stringify(execClaims));
