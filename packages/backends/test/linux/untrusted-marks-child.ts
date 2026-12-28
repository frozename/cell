import { appendFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { workspaceHelperMain } from "#linux-workspace-helper";

import { useMark, watchMarks } from "./untrusted-marks.js";
import { portableWorkspaceFilesystem } from "./workspace-helper-fixture.js";

// The helper with its engine tables watched. It exits by itself, so each place is written at once.
const directory = dirname(Bun.argv[3] ?? "");
const mark = await Bun.file(join(directory, "mark")).text();
watchMarks([mark], (place) => {
  appendFileSync(join(directory, "places"), `${place}\n`);
});
useMark(mark);
await workspaceHelperMain(portableWorkspaceFilesystem);
