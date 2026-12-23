import type { MutantSet } from "./types.js";

import { fix209 } from "./fix-209.js";
import { fix210 } from "./fix-210.js";

export const MUTANT_SETS: readonly MutantSet[] = [fix209, fix210];
