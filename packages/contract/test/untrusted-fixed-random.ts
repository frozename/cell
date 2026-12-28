// Imported before the hash, so that its secret is known to the test.
crypto.getRandomValues = <T extends ArrayBufferView | null>(array: T): T => {
  if (array instanceof Uint32Array) array.set([0x01234567, 0x89abcdef]);
  return array;
};
