import type { MutantSet } from "./types.js";

import { fix209 } from "./fix-209.js";
import { fix210 } from "./fix-210.js";
import { fix211 } from "./fix-211.js";
import { fix212 } from "./fix-212.js";

export const MUTANT_SETS: readonly MutantSet[] = [fix209, fix210, fix212, fix211];
