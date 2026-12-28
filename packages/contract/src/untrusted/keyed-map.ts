import { keyedHash } from "./keyed-hash.js";

const initialPlaces = 8;
const noPlaces = new Int32Array(0);

/** How an entry is found: by the hash of its key, and by comparing keys whose hashes are equal. */
export interface KeyRules {
  readonly hash: (key: string) => number;
  readonly equal: (left: string, right: string) => boolean;
}

const processRules: KeyRules = { hash: keyedHash, equal: (left, right) => left === right };

interface Cell<K, V> {
  readonly key: K;
  value: V;
}

/** Where the cells went when the removed ones were dropped. An iterator follows it to go on. */
interface Layout {
  moved?: { readonly places: Int32Array; readonly next: Layout };
}

/**
 * A Map for keys that come from outside: a lookup takes bounded work whatever the keys are. Like a
 * Map it keeps the order of insertion, also while it is changed during iteration. Adding or
 * removing an entry may pack the table, which takes work in proportion to its size but only after
 * as many changes.
 */
export class KeyedMap<K extends string, V> implements ReadonlyMap<K, V> {
  readonly #rules: KeyRules;
  #cells: (Cell<K, V> | undefined)[] = [];
  #size = 0;
  /** No entry is before this index, so that taking the first one again and again stays cheap. */
  #first = 0;
  // The first entry makes room for itself, because a text can hold very many empty maps.
  #hashes = noPlaces;
  // Places are counted from 1 in both, so that 0 ends a chain.
  #heads = noPlaces;
  #next = noPlaces;
  #layout: Layout = {};

  /** `rules` is for this package only. */
  constructor(entries: Iterable<readonly [K, V]> = [], rules: KeyRules = processRules) {
    this.#rules = rules;
    for (const [key, value] of entries) this.set(key, value);
  }

  get size(): number {
    return this.#size;
  }

  get(key: K): V | undefined {
    return this.#cell(this.#find(key, this.#rules.hash(key)))?.value;
  }

  has(key: K): boolean {
    return this.#find(key, this.#rules.hash(key)) !== 0;
  }

  set(key: K, value: V): this {
    const hash = this.#rules.hash(key);
    const held = this.#cell(this.#find(key, hash));
    if (held !== undefined) {
      held.value = value;
      return this;
    }
    if (this.#cells.length === this.#next.length) this.#rebuild();
    this.#hashes[this.#cells.length] = hash;
    this.#cells.push({ key, value });
    this.#link(this.#cells.length);
    this.#size++;
    return this;
  }

  delete(key: K): boolean {
    const hash = this.#rules.hash(key);
    const place = this.#find(key, hash);
    if (place === 0) return false;
    this.#unlink(place, hash);
    this.#cells[place - 1] = undefined;
    this.#size--;
    const used = this.#cells.length;
    while (this.#first < used && this.#cells[this.#first] === undefined) this.#first++;
    if (used > initialPlaces && used > 2 * this.#size) this.#rebuild();
    return true;
  }

  forEach(callback: (value: V, key: K, map: ReadonlyMap<K, V>) => void): void {
    for (const [key, value] of this) callback(value, key, this);
  }

  *keys(): Generator<K, undefined> {
    for (const { key } of this.#live()) yield key;
  }

  *values(): Generator<V, undefined> {
    for (const { value } of this.#live()) yield value;
  }

  *entries(): Generator<[K, V], undefined> {
    for (const { key, value } of this.#live()) yield [key, value];
  }

  [Symbol.iterator](): Generator<[K, V], undefined> {
    return this.entries();
  }

  *#live(): Generator<Cell<K, V>, undefined> {
    let layout = this.#layout;
    for (let index = this.#first; ; index++) {
      for (; layout.moved !== undefined; layout = layout.moved.next)
        index = layout.moved.places[index] ?? 0;
      if (index >= this.#cells.length) return;
      const cell = this.#cells[index];
      if (cell !== undefined) yield cell;
    }
  }

  #cell(place: number): Cell<K, V> | undefined {
    return place === 0 ? undefined : this.#cells[place - 1];
  }

  /** The place of the key, or 0. */
  #find(key: string, hash: number): number {
    let place = this.#heads[hash & (this.#heads.length - 1)] ?? 0;
    while (place !== 0) {
      const cell = this.#hashes[place - 1] === hash ? this.#cells[place - 1] : undefined;
      if (cell !== undefined && this.#rules.equal(cell.key, key)) return place;
      place = this.#next[place - 1] ?? 0;
    }
    return 0;
  }

  #link(place: number): void {
    const head = (this.#hashes[place - 1] ?? 0) & (this.#heads.length - 1);
    this.#next[place - 1] = this.#heads[head] ?? 0;
    this.#heads[head] = place;
  }

  /** Takes the place out of its chain, so that a chain holds only entries that are in the table. */
  #unlink(place: number, hash: number): void {
    const next = this.#next[place - 1] ?? 0;
    const head = hash & (this.#heads.length - 1);
    let before = this.#heads[head] ?? 0;
    if (before === place) {
      this.#heads[head] = next;
      return;
    }
    while (this.#next[before - 1] !== place) before = this.#next[before - 1] ?? 0;
    this.#next[before - 1] = next;
  }

  /** Drops the removed cells and leaves room for as many entries as there are. */
  #rebuild(): void {
    let room = initialPlaces;
    while (room < 2 * this.#size) room *= 2;
    const cells: Cell<K, V>[] = [];
    const hashes = new Int32Array(room);
    const places = new Int32Array(this.#cells.length + 1);
    for (const [index, cell] of this.#cells.entries()) {
      places[index] = cells.length;
      if (cell === undefined) continue;
      hashes[cells.length] = this.#hashes[index] ?? 0;
      cells.push(cell);
    }
    places[this.#cells.length] = cells.length;
    this.#layout.moved = { places, next: {} };
    this.#layout = this.#layout.moved.next;
    this.#cells = cells;
    this.#first = 0;
    this.#hashes = hashes;
    this.#heads = new Int32Array(room);
    this.#next = new Int32Array(room);
    for (let place = 1; place <= cells.length; place++) this.#link(place);
  }
}

/** A Set for texts that come from outside, with the same bounds and order as KeyedMap. */
export class KeyedSet<K extends string> implements ReadonlySet<K> {
  readonly #map: KeyedMap<K, K>;

  /** `rules` is for the tests of this package. */
  constructor(keys: Iterable<K> = [], rules: KeyRules = processRules) {
    this.#map = new KeyedMap<K, K>([], rules);
    for (const key of keys) this.add(key);
  }

  get size(): number {
    return this.#map.size;
  }

  has(key: K): boolean {
    return this.#map.has(key);
  }

  add(key: K): this {
    this.#map.set(key, key);
    return this;
  }

  delete(key: K): boolean {
    return this.#map.delete(key);
  }

  forEach(callback: (value: K, key: K, set: ReadonlySet<K>) => void): void {
    for (const key of this) callback(key, key, this);
  }

  keys(): Generator<K, undefined> {
    return this.#map.keys();
  }

  values(): Generator<K, undefined> {
    return this.#map.keys();
  }

  entries(): Generator<[K, K], undefined> {
    return this.#map.entries();
  }

  [Symbol.iterator](): Generator<K, undefined> {
    return this.keys();
  }
}
