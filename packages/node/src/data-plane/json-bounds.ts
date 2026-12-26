import { MAX_ARGV_ENTRIES, MAX_ENV_ENTRIES, MAX_MANIFEST_ENTRIES } from "@cell/contract";

// Far above what a verb without an array or map argument can use, so ordinary malformed arguments
// still fail at the argument stage.
const baseValues = 1024;
// A manifest entry is one object with six members, whatever its type.
const manifestEntryValues = 7;
const commandValues = MAX_ARGV_ENTRIES + MAX_ENV_ENTRIES;
const argumentValues: ReadonlyMap<string, number> = new Map([
  ["sync-plan", MAX_MANIFEST_ENTRIES * manifestEntryValues],
  ["exec", commandValues],
  ["run", commandValues],
  ["attach", commandValues],
]);

/** JSON values a header for this command may hold: every valid request for it holds fewer. */
export function maxHeaderValues(command: string): number {
  return baseValues + (argumentValues.get(command) ?? 0);
}

const quote = 34;
const comma = 44;
const backslash = 92;
const openArray = 91;
const closeArray = 93;
const openObject = 123;
const closeObject = 125;

function closingQuote(json: Uint8Array, start: number): number {
  let index = start;
  while (index < json.length && json[index] !== quote) index += json[index] === backslash ? 2 : 1;
  return index;
}

/**
 * Bounds what JSON.parse could build from these bytes without building any of it. Each value past
 * the first follows a comma or an opening bracket, so counting those outside strings never counts
 * fewer values than the text holds. Grammar is left to JSON.parse.
 */
export function withinJsonBounds(json: Uint8Array, maxValues: number, maxDepth: number): boolean {
  let values = 1;
  let depth = 0;
  for (let index = 0; index < json.length; index++) {
    switch (json[index] ?? 0) {
      case quote:
        index = closingQuote(json, index + 1);
        break;
      case openArray:
      case openObject:
        depth++;
        values++;
        break;
      case closeArray:
      case closeObject:
        depth--;
        break;
      case comma:
        values++;
        break;
      default:
        continue;
    }
    if (values > maxValues || depth > maxDepth) return false;
  }
  return true;
}
