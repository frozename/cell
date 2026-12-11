import type {
  IsolationBackend,
  IsolationChild,
  IsolationExit,
  IsolationUnit,
  WorkspaceTreeUsage,
} from "@cell/executor";

function exit(rc: number): IsolationExit {
  return { rc, cpuS: 0, peakRssKiB: 0 };
}

function emptyStream(): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start: (controller): void => {
      controller.close();
    },
  });
}

function fakeUnit(): IsolationUnit {
  const killed = Promise.withResolvers<IsolationExit>();
  const statuses = new Map([
    ["/bin/true", 0],
    ["/bin/false", 1],
    ["/bin/sh\0-c\0exit 2", 2],
  ]);
  return {
    workspaceApplier: {
      inspect: () => Promise.resolve([]),
      removeEntries: () => Promise.resolve(),
      installEntries: () => Promise.resolve(),
    },
    async spawn({ argv, stdin }): Promise<IsolationChild> {
      await new Response(stdin).arrayBuffer();
      const command = argv.join("\0");
      const exited =
        command === "sleep\0" + "30"
          ? killed.promise
          : Promise.resolve(exit(statuses.get(command) ?? 127));
      return { stdout: emptyStream(), stderr: emptyStream(), exited };
    },
    kill: (): Promise<void> => {
      killed.resolve(exit(137));
      return Promise.resolve();
    },
    cleanup: () => Promise.resolve(),
  };
}

export function fakeBackend(): { backend: IsolationBackend; workspaces: Set<string> } {
  const workspaces = new Set<string>();
  return {
    workspaces,
    backend: {
      flavour: "linux-container",
      probe: () => Promise.resolve({ available: true, detail: "ready" }),
      createWorkspace(id): Promise<string> {
        if (workspaces.has(id)) return Promise.reject(new Error("Workspace already exists"));
        workspaces.add(id);
        return Promise.resolve("/workspace/" + id);
      },
      createLease: () => Promise.resolve(fakeUnit()),
      hasUnfinishedWorkspacePublish: () => Promise.resolve(false),
      measureWorkspaceTree: (id): Promise<WorkspaceTreeUsage | undefined> =>
        Promise.resolve(workspaces.has(id) ? { bytes: 4096, inodes: 2 } : undefined),
      removeWorkspaceTree(id): Promise<void> {
        workspaces.delete(id);
        return Promise.resolve();
      },
    },
  };
}
