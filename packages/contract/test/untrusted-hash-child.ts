import { keyedHash } from "../src/untrusted/keyed-hash.js";

console.warn(["", "a", "package.json"].map(keyedHash).join(" "));
