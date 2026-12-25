import {
  type AcquireRequest,
  type Flavour,
  FLAVOUR_OS,
  isFlavour,
  isKindPreemptibility,
  isOfferedKind,
  NodeGrantSchema,
  type NodeSandboxRefusal,
  type SandboxClass,
  SandboxClassSchema,
  type Toolchains,
  ToolchainsSchema,
} from "@cell/contract";

import { invalidConfiguration } from "./node-service-error.js";

export type AdmissionPriority = AcquireRequest["priority"];

export type AdmissionCatalogue = {
  enabled: boolean;
  draining: boolean;
  classes: SandboxClass[];
  flavours: ({ flavour: Flavour } & Toolchains)[];
};

export type AdmissionGrant = {
  selectedClass: SandboxClass;
  flavour: Flavour;
  ttlS: number;
  effectivePriority: AdmissionPriority;
  preemptible: boolean;
};

type Selection = Pick<AdmissionGrant, "selectedClass" | "flavour">;
type Eligibility = { reason: NodeSandboxRefusal } | Selection;

export function validateCatalogue(catalogue: AdmissionCatalogue): void {
  if (new Set(catalogue.classes.map(({ id }) => id)).size !== catalogue.classes.length) {
    throw invalidConfiguration("Duplicate admission catalogue class ID");
  }
  if (
    new Set(catalogue.flavours.map(({ flavour }) => flavour)).size !== catalogue.flavours.length
  ) {
    throw invalidConfiguration("Duplicate admission catalogue flavour");
  }
  if (catalogue.classes.some(({ flavours }) => new Set(flavours).size !== flavours.length)) {
    throw invalidConfiguration("Duplicate admission class flavour");
  }
}

function matchingFlavours(
  request: AcquireRequest,
  catalogue: AdmissionCatalogue,
  selectedClass: SandboxClass,
): AdmissionCatalogue["flavours"] {
  return catalogue.flavours.filter(
    ({ flavour }) =>
      isFlavour(flavour) &&
      selectedClass.flavours.includes(flavour) &&
      (request.flavour === undefined || request.flavour === flavour) &&
      (request.requirements.os === undefined || request.requirements.os === FLAVOUR_OS[flavour]),
  );
}

// The contract publishes its kind-to-flavour table only through the schemas that enforce it. The
// node grant is the smallest of them; its node and class fields are placeholders. A string outside
// the contract's flavour set is an invalid catalogue, not a refusal: it is left to fail validation.
export function withinKindFlavours({ kind, flavours }: SandboxClass): boolean {
  return flavours.every(
    (flavour) =>
      !isFlavour(flavour) ||
      NodeGrantSchema.safeParse({ node: "node", kind, class: "class", flavour }).success,
  );
}

export function eligibility(request: AcquireRequest, catalogue: AdmissionCatalogue): Eligibility {
  if (typeof catalogue.enabled !== "boolean" || typeof catalogue.draining !== "boolean") {
    throw new TypeError("Invalid admission catalogue state");
  }
  if (!catalogue.enabled) return { reason: "SandboxDisabled" };
  if (catalogue.draining) return { reason: "Draining" };
  if (
    !isOfferedKind(request.kind) ||
    !catalogue.classes.some(({ kind }) => kind === request.kind)
  ) {
    return { reason: "KindNotOffered" };
  }
  const candidate = catalogue.classes.find(
    ({ id, kind }) => id === request.class && kind === request.kind,
  );
  if (candidate === undefined) return { reason: "ClassUnknown" };
  // ADR 0003: a class listing a flavour its kind may not run on is refused as given, like a class
  // with a reserved policy; this function does not drop the flavour and grant on another. The node
  // service narrows a class to the flavours its backends provision before this runs, so through it
  // the refusal is reached only when a backend provisions the excess flavour for the kind.
  if (candidate.network.runtime !== "none" || !withinKindFlavours(candidate)) {
    return { reason: "KindNotOffered" };
  }
  const selectedClass = SandboxClassSchema.parse(candidate);
  const flavours = matchingFlavours(request, catalogue, selectedClass);
  if (flavours.length === 0) return { reason: "FlavourUnavailable" };
  const item = flavours.find(({ bun }) => {
    const tools = ToolchainsSchema.parse({ bun });
    return request.requirements.bun === undefined || tools.bun.includes(request.requirements.bun);
  });
  return item === undefined
    ? { reason: "ToolchainMissing" }
    : { selectedClass, flavour: item.flavour };
}

export function normalizeGrant(
  selection: Selection,
  request: AcquireRequest,
  effectivePriority: AdmissionPriority,
): AdmissionGrant {
  return {
    ...selection,
    ttlS: Math.min(request.ttlS, selection.selectedClass.maxTtlS),
    effectivePriority,
    preemptible: isKindPreemptibility({ kind: request.kind, preemptible: true }),
  };
}
