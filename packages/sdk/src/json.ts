/** Decode JSON while rejecting duplicate object keys at every depth. */
export function decodeWireJson(text: string): unknown {
  const value: unknown = JSON.parse(text);
  let offset = 0;
  function whitespace(): void {
    while (/\s/.test(text[offset] ?? "") && offset < text.length) offset++;
  }
  function string(): string {
    const start = offset++;
    while (offset < text.length) {
      const char = text[offset++];
      if (char === "\\") offset++;
      else if (char === '"') return JSON.parse(text.slice(start, offset)) as string;
    }
    throw new TypeError("Invalid JSON string");
  }
  function readObject(): void {
    const keys = new Set<string>();
    offset++;
    whitespace();
    while (text[offset] !== "}") {
      const key = string();
      if (keys.has(key)) throw new TypeError("Duplicate JSON key");
      keys.add(key);
      whitespace();
      offset++;
      readValue();
      whitespace();
      if (text[offset] !== ",") break;
      offset++;
      whitespace();
    }
    offset++;
  }
  function readArray(): void {
    offset++;
    whitespace();
    while (text[offset] !== "]") {
      readValue();
      whitespace();
      if (text[offset] !== ",") break;
      offset++;
    }
    offset++;
  }
  function readValue(): void {
    whitespace();
    if (text[offset] === "{") readObject();
    else if (text[offset] === "[") readArray();
    else if (text[offset] === '"') string();
    else while (offset < text.length && !/[\s,}\]]/.test(text[offset] ?? "")) offset++;
    whitespace();
  }
  readValue();
  return value;
}
