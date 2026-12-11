import { runCellHelperIfRequested } from "@cell/backends/helper-entry";

const dispatched = await runCellHelperIfRequested();
if (Object.is(dispatched, false)) await Bun.write(Bun.stdout, "HOST-MAIN\n");
