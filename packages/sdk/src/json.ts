import {
  decodeJsonString,
  JsonReader,
  type JsonReaderOptions,
  KeyedSet,
  unknownName,
} from "@cell/contract/untrusted";

/** The property names of every reply: those of the reply schemas and of the envelope around them. */
export const replyNames: readonly string[] = [
  ...["error", "result", "data", "message", "code"],
  ...["applied", "arch", "at", "base", "bun", "bytes", "cacheKey", "class", "classes", "client"],
  ...["contract", "cpuCount", "cpuPct", "cpuQuotaPct", "cpuS", "createdAt", "detail", "diskGiB"],
  ...["draining", "enabled", "entry", "execToken", "expiresAt", "export", "files", "flavour"],
  ...["flavours", "format", "freeDiskGiB", "freeInodesPct", "guard", "head", "hit", "host"],
  ...["hostKeyFingerprint", "id", "idleTtlS", "inodes", "kind", "kinds", "leaseId", "limits"],
  ...["link", "load1", "maxTtlS", "memGiB", "mode", "mtime", "need", "network", "node", "ok"],
  ...["onAc", "op", "os", "outputMaxBytes", "path", "paths", "peakRssKiB", "pids", "planId"],
  ...["pool", "port", "preemptible", "prepare", "probes", "protocol", "rc", "reason", "refused"],
  ...["released", "remove", "removed", "retryAfterMs", "root", "runtime", "secs", "sha256"],
  ...["signalled", "size", "slots", "ssh", "state", "swapPct", "swapTrend", "tag", "thermal"],
  ...["timedOut", "timeoutS", "toolchains", "total", "totalBytes", "totalFiles", "type", "used"],
  ...["usedGiB", "user", "value", "verbs", "workload", "workspaceKey"],
];

/** Far deeper than any reply, and small enough to keep the reader's work bounded. */
const maxDepth = 64;
/** How many names `decodeWireJson` keeps beside those of the replies. */
const maxOtherNames = 512;
const maxOtherNameLength = 256;

/** The text as UTF-8. A lone surrogate, which UTF-8 cannot hold, is written as its escape. */
function jsonBytes(text: string): Buffer {
  if (!/[\ud800-\udfff]/u.test(text)) return Buffer.from(text);
  return Buffer.from(
    // An escape is taken as a whole, so that a surrogate after a backslash stays invalid.
    text.replaceAll(/\\[\s\S]|[\ud800-\udfff]/gu, (found) =>
      found.length === 1 ? `\\u${found.charCodeAt(0).toString(16)}` : found,
    ),
  );
}

interface Reading {
  /** An array of what the text holds. */
  readonly values: unknown;
  /** Whether no object repeats a name. */
  readonly unique: boolean;
}

/**
 * Reads the whole text. It is put inside an array, so that the reader leaves a name that the
 * outermost object repeats to the caller, as it does for a nested one.
 */
function read(text: string, options: Pick<JsonReaderOptions, "names" | "depth">): Reading {
  const json = jsonBytes(`[${text}]`);
  const reader = new JsonReader(json, {
    mode: "build",
    ...options,
    depth: options.depth + 1,
    values: Number.MAX_SAFE_INTEGER,
    toText: (_json, start, end): string => json.toString("utf8", start, end),
  });
  let finding = reader.step(Number.MAX_SAFE_INTEGER);
  while (finding === undefined) finding = reader.step(Number.MAX_SAFE_INTEGER);
  if (finding === "refused") throw new TypeError("Invalid JSON");
  return { values: reader.value, unique: finding === "unique" };
}

function onlyValue({ values }: Reading): unknown {
  if (!Array.isArray(values) || values.length !== 1) throw new TypeError("Invalid JSON");
  return values[0] as unknown;
}

/** Reads a text in which no object may repeat a name. */
function readUnique(text: string, names: readonly string[]): unknown {
  const reading = read(text, { names, depth: maxDepth });
  const value = onlyValue(reading);
  if (!reading.unique) throw new TypeError("Duplicate JSON key");
  return value;
}

function stringEnd(text: string, start: number, delimiter: RegExp): number {
  delimiter.lastIndex = start + 1;
  for (let match = delimiter.exec(text); match !== null; match = delimiter.exec(text)) {
    if (match[0] === '"') return delimiter.lastIndex;
    delimiter.lastIndex++;
  }
  throw new TypeError("Invalid JSON string");
}

/** Whether the string that ends here in a valid text is the name of a member. */
function endsName(text: string, end: number): boolean {
  let next = end;
  while (/\s/.test(text[next] ?? "")) next++;
  return text[next] === ":";
}

function decodedName(token: string): string {
  const json = jsonBytes(token);
  const name = decodeJsonString(json, 0, json.length, (_json, start, end) =>
    json.toString("utf8", start, end),
  );
  if (name === undefined) throw new TypeError("Invalid JSON string");
  return name;
}

interface Member {
  readonly name: string;
  /** How many arrays and objects are open. */
  readonly depth: number;
  /** The object that has the member, for the caller to keep names in. */
  readonly object: { names?: KeyedSet<string> };
}

/** The members of a valid text in order. */
function* members(text: string): Generator<Member, undefined> {
  const token = /["{}[\]]/g;
  const delimiter = /["\\]/g;
  const open: Member["object"][] = [];
  for (let match = token.exec(text); match !== null; match = token.exec(text)) {
    if (match[0] === "{" || match[0] === "[") open.push({});
    else if (match[0] !== '"') open.pop();
    else {
      token.lastIndex = stringEnd(text, match.index, delimiter);
      const object = open.at(-1);
      if (object === undefined || !endsName(text, token.lastIndex)) continue;
      const name = decodedName(text.slice(match.index, token.lastIndex));
      yield { name, depth: open.length, object };
    }
  }
}

/** Decode a reply. A name that no reply has becomes a fixed one, which every schema refuses. */
export function decodeReplyJson(text: string): unknown {
  return readUnique(text, replyNames);
}

const replyNameSet: ReadonlySet<string> = new Set(replyNames);

/** The names that no reply has, unless there are too many to keep. */
function otherNames(text: string): readonly string[] {
  const names = new KeyedSet<string>();
  for (const { name } of members(text)) {
    if (replyNameSet.has(name) || name.length > maxOtherNameLength) continue;
    if (name === "__proto__" || name === unknownName) continue;
    names.add(name);
    if (names.size > maxOtherNames) return [];
  }
  return [...names];
}

/**
 * Decode JSON while rejecting duplicate object keys at every depth, and nesting deeper than 64.
 * A text may have up to 512 names that no reply of a node has. Past that, and for a name longer
 * than 256 units or `__proto__`, one fixed name that every contract schema refuses stands in.
 */
export function decodeWireJson(text: string): unknown {
  const value = decodeReplyJson(text);
  const others = otherNames(text);
  return others.length === 0 ? value : readUnique(text, [...replyNames, ...others]);
}

/** Decode only the given members of the outermost object, none of which it may repeat. */
export function decodeDiscoveryJson(text: string, versionKeys: ReadonlySet<string>): unknown {
  const names = [...versionKeys];
  const reading = read(text, { names, depth: maxDepth });
  const value = onlyValue(reading);
  if (!reading.unique) {
    const seen = new KeyedSet<string>();
    for (const { name, depth } of members(text)) {
      if (depth !== 1 || !versionKeys.has(name)) continue;
      if (seen.has(name)) throw new TypeError("Duplicate JSON key");
      seen.add(name);
    }
  }
  return value;
}

/** Decode a file of the user's own, keeping every name, while rejecting duplicate keys. */
export function decodeLocalJson(text: string): unknown {
  const value: unknown = JSON.parse(text);
  // The reader is for a small depth, which such a file need not have.
  for (const { name, object } of members(text)) {
    object.names ??= new KeyedSet();
    if (object.names.has(name)) throw new TypeError("Duplicate JSON key");
    object.names.add(name);
  }
  return value;
}
