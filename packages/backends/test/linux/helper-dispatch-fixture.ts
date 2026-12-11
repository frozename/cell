import { dispatchCellHelper } from "#linux-backend";

async function echo(argv: readonly string[]): Promise<void> {
  await Bun.write(Bun.stdout, JSON.stringify(argv) + "\n");
}

await dispatchCellHelper(Bun.argv, {
  dependency: (argv) => {
    if (argv[0] === "throw") throw new Error("dispatcher fixture throw");
    return echo(argv);
  },
  workspace: (argv) => {
    if (argv[0] === "reject") return Promise.reject(new Error("dispatcher fixture rejection"));
    return echo(argv);
  },
});
