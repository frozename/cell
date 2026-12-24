import type { MutantSet } from "./types.js";

import { fix209 } from "./fix-209.js";
import { fix210 } from "./fix-210.js";
import { fix211 } from "./fix-211.js";
import { fix212 } from "./fix-212.js";
import { fix244Backend } from "./fix-244-backend.js";
import { fix244Boundary } from "./fix-244-boundary.js";
import { fix244Cgroup } from "./fix-244-cgroup.js";
import { fix244Container } from "./fix-244-container.js";
import { fix244Dependencies } from "./fix-244-dependencies.js";
import { fix244Executions } from "./fix-244-executions.js";
import { fix247 } from "./fix-247.js";
import { fix248 } from "./fix-248.js";

export const MUTANT_SETS: readonly MutantSet[] = [
  fix209,
  fix210,
  fix212,
  fix211,
  fix244Cgroup,
  fix244Boundary,
  fix244Executions,
  fix244Container,
  fix244Backend,
  fix244Dependencies,
  fix247,
  fix248,
];
