import { expect, test } from "bun:test";

import {
  type AdmissionCatalogue,
  createNodeService,
  type NodeService,
  type NodeServiceDependencies,
} from "../src/index.js";
import { catalogue, selectedClass } from "./admission-fixtures.js";
import { acquireInput, data } from "./control-fixtures.js";
import { temporaryDatabase } from "./fixtures.js";
import { configure, type ServiceConfig } from "./node-service-fixture.js";

type CatalogueClass = AdmissionCatalogue["classes"][number];
type Backend = NonNullable<ReturnType<NodeServiceDependencies["resolveBackend"]>>;
/** How the node's darwin-native backend stands: not landed, landed for sync kinds only, or importing. */
type DarwinNative = "pending" | "no-git-import" | "git-import";

const toolchain = { bun: ["1.4.3"] };
const terminalVerbs = ["hello", "version", "probe", "exec", "run", "git-in"] as const;
const checkClass: CatalogueClass = { ...selectedClass, id: "check-s", flavours: ["darwin-native"] };
const terminalInput = {
  ...acquireInput,
  kind: "terminal",
  class: "terminal-s",
  preemptible: false,
} as const;

function darwinBackend(linux: Backend, mode: DarwinNative): Backend {
  if (mode === "pending") {
    return {
      flavour: "darwin-native",
      probe: () => Promise.resolve({ available: false, detail: "darwin-native not implemented" }),
    };
  }
  return {
    ...linux,
    flavour: "darwin-native",
    ...(mode === "no-git-import" ? { offersGitImport: (): boolean => false } : {}),
  };
}

async function withNode(
  setup: {
    classes: CatalogueClass[];
    flavours: AdmissionCatalogue["flavours"];
    os: "linux" | "darwin";
    darwinNative: DarwinNative;
  },
  body: (f: ServiceConfig & { service: NodeService }) => Promise<void>,
): Promise<void> {
  using database = temporaryDatabase();
  const f = configure(database.path);
  f.controls.gitImport = (requested): ReturnType<NonNullable<typeof f.controls.gitImport>> =>
    Promise.resolve({ ok: true, head: requested, entries: [] });
  const linux = f.deps.resolveBackend("linux-container", "any");
  if (linux === undefined) throw new Error("No linux-container backend");
  const darwin = darwinBackend(linux, setup.darwinNative);
  const report = f.deps.hostReport();
  const describe = f.deps.describeDataPlane.bind(f.deps);
  const execVerbs = f.deps.execVerbs.bind(f.deps);
  const deps: NodeServiceDependencies = {
    ...f.deps,
    gitIn: "on",
    admission: {
      ...f.deps.admission,
      catalogue: () => ({ ...catalogue(), classes: setup.classes, flavours: setup.flavours }),
    },
    hostReport: () => ({ ...report, os: setup.os }),
    execVerbs: (kind, classId, client) =>
      kind === "terminal" ? terminalVerbs : execVerbs(kind, classId, client),
    describeDataPlane: (flavour, classId) => {
      const plane = describe(flavour, classId);
      return { ...plane, implementedVerbs: [...plane.implementedVerbs, "git-in"] };
    },
    resolveBackend: (flavour) =>
      flavour === "darwin-native" ? darwin : flavour === "linux-container" ? linux : undefined,
  };
  const service = await createNodeService(deps);
  try {
    await body({ ...f, deps, service });
  } finally {
    await service.close();
  }
}

// Kills: admission answering a terminal class that lists darwin-native with a provider failure instead of KindNotOffered once a backend provisions that flavour for the kind, or the offer failing whole (or advertising the class) instead of omitting it.
test("a terminal class on a darwin-native backend that imports is refused and not advertised", async () => {
  const terminal: CatalogueClass = { ...checkClass, id: "terminal-s", kind: "terminal" };
  await withNode(
    {
      classes: [checkClass, terminal],
      flavours: [{ flavour: "darwin-native", ...toolchain }],
      os: "darwin",
      darwinNative: "git-import",
    },
    async ({ service, base, controls }) => {
      for (const input of [terminalInput, { ...terminalInput, flavour: "darwin-native" }]) {
        expect(data(await service.control.acquire(base.auth(input)))).toMatchObject({
          ok: false,
          reason: "KindNotOffered",
        });
      }
      expect(controls.leaseOptions).toEqual([]);
      expect(await service.control.offer(base.auth({}))).toMatchObject({
        ok: true,
        data: { kinds: ["check"], classes: [checkClass] },
      });
      expect(
        data(await service.control.acquire(base.auth({ ...acquireInput, class: checkClass.id }))),
      ).toMatchObject({ ok: true, kind: "check", flavour: "darwin-native" });
    },
  );
});

// Kills: the node service no longer narrowing a class to the flavours its backends provision for the kind, after which admission refuses the whole class with KindNotOffered; or a terminal lease granted on darwin-native.
// This pins where the refuse-whole rule of admission stops: through the node service a terminal class that also lists darwin-native keeps its valid flavour, and darwin-native is answered FlavourUnavailable.
test.each(["pending", "no-git-import"] as const)(
  "a terminal class that also lists darwin-native (%s backend) is served on linux-container only",
  async (darwinNative) => {
    const terminal: CatalogueClass = {
      ...selectedClass,
      id: "terminal-s",
      kind: "terminal",
      flavours: ["linux-container", "darwin-native"],
    };
    await withNode(
      {
        classes: [terminal],
        flavours: [
          { flavour: "linux-container", ...toolchain },
          { flavour: "darwin-native", ...toolchain },
        ],
        os: "linux",
        darwinNative,
      },
      async ({ service, base, controls }) => {
        expect(
          data(
            await service.control.acquire(
              base.auth({ ...terminalInput, flavour: "darwin-native" }),
            ),
          ),
        ).toMatchObject({ ok: false, reason: "FlavourUnavailable" });
        expect(controls.leaseOptions).toEqual([]);
        expect(data(await service.control.offer(base.auth({})))).toMatchObject({
          kinds: ["terminal"],
          flavours: ["linux-container"],
          classes: [{ ...terminal, flavours: ["linux-container"] }],
        });
        expect(data(await service.control.acquire(base.auth(terminalInput)))).toMatchObject({
          ok: true,
          kind: "terminal",
          flavour: "linux-container",
        });
      },
    );
  },
);
