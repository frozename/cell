import "./untrusted-fixed-random.js";
import { keyedHash } from "../src/untrusted/keyed-hash.js";

console.warn(keyedHash("package.json"));
