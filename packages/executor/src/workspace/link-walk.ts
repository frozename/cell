import { KeyedMap } from "@cell/contract/untrusted";

import type { WorkPacer } from "./work-pacer.js";

// Bounded like the kernel's own symlink limit: a chain this long, or a loop, is refused.
const MAX_LINK_HOPS = 40;

/** One name on the way to a symlink, in a tree that holds only those names. */
interface PathNode {
  readonly parent: PathNode | undefined;
  readonly children: KeyedMap<string, PathNode>;
  /** The target of the symlink at this path, if there is one. */
  link: string | undefined;
  /** Where the symlink leads and how many links that crosses, once it has been resolved. */
  resolved: Reached | undefined;
}

/**
 * A place in the workspace: `below` names under `node`. Names the tree does not hold are only
 * counted, since no symlink can be at or under them, so each move takes constant time.
 */
interface Position {
  readonly node: PathNode;
  readonly below: number;
}

/** Where a walk stands and how many links it has crossed. */
interface Reached {
  readonly at: Position;
  readonly hops: number;
}

type IsProtected = (component: string) => boolean;

function pathNode(parent: PathNode | undefined): PathNode {
  return { parent, children: new KeyedMap(), link: undefined, resolved: undefined };
}

function insert(root: PathNode, path: string): PathNode {
  let node = root;
  for (const component of path.split("/")) {
    let child = node.children.get(component);
    if (child === undefined) {
      child = pathNode(node);
      node.children.set(component, child);
    }
    node = child;
  }
  return node;
}

function ascend({ node, below }: Position): Position | undefined {
  if (below > 0) return { node, below: below - 1 };
  return node.parent === undefined ? undefined : { node: node.parent, below: 0 };
}

function descend({ node, below }: Position, component: string): Position {
  const child = below === 0 ? node.children.get(component) : undefined;
  return child === undefined ? { node, below: below + 1 } : { node: child, below: 0 };
}

const isName = (component: string): boolean =>
  component !== "" && component !== "." && component !== "..";

/** Move by one component without following a link; undefined when it must be refused. */
function move(at: Position, component: string, isProtected: IsProtected): Position | undefined {
  if (component === "..") return ascend(at);
  if (!isName(component)) return at;
  return isProtected(component) ? undefined : descend(at, component);
}

const isRelative = (link: string): boolean => link !== "" && !link.startsWith("/");

/** The target of the symlink a step led to, which the walk follows before its next step. */
function linkAt({ node, below }: Position, component: string): string | undefined {
  return isName(component) && below === 0 ? node.link : undefined;
}

/** Yields the length of each path or target before the work it stands for is done. */
type Steps<T> = Generator<number, T, undefined>;

function* walk(
  node: PathNode,
  link: string,
  depth: number,
  isProtected: IsProtected,
): Steps<Reached | undefined> {
  yield link.length;
  let at = ascend({ node, below: 0 });
  let hops = 0;
  for (const component of link.split("/")) {
    at = at === undefined ? undefined : move(at, component, isProtected);
    if (at === undefined) return undefined;
    const crossed = linkAt(at, component);
    if (crossed === undefined) continue;
    const target = yield* resolve(at.node, crossed, depth + 1, isProtected);
    if (target === undefined) return undefined;
    at = target.at;
    hops += target.hops + 1;
    if (hops > MAX_LINK_HOPS) return undefined;
  }
  return at === undefined ? undefined : { at, hops };
}

/**
 * Resolve `link`, read at `node` after crossing `depth` links; undefined when it leaves the root,
 * crosses a protected component or more than MAX_LINK_HOPS links in all.
 */
function* resolve(
  node: PathNode,
  link: string,
  depth: number,
  isProtected: IsProtected,
): Steps<Reached | undefined> {
  if (node.resolved === undefined && isRelative(link) && depth <= MAX_LINK_HOPS)
    node.resolved = yield* walk(node, link, depth, isProtected);
  return node.resolved;
}

function* refusedLinkSteps(
  links: ReadonlyMap<string, string>,
  isProtected: IsProtected,
): Steps<string | undefined> {
  const root = pathNode(undefined);
  const nodes: { readonly path: string; readonly link: string; readonly node: PathNode }[] = [];
  for (const [path, link] of links) {
    yield path.length;
    const node = insert(root, path);
    node.link = link;
    nodes.push({ path, link, node });
  }
  for (const { path, link, node } of nodes)
    if ((yield* resolve(node, link, 0, isProtected)) === undefined) return path;
  return undefined;
}

/** What walking a path or a target costs for each character of it. */
const COST_PER_CHARACTER = 16;

/**
 * The path of the first link that must be refused, resolving each against the tree's own
 * symlinks. The helper never resolves a link on disk, so this walk uses only the reported rows:
 * a chain such as `d -> .` and `e -> d/..` is followed through `d` exactly as the kernel would.
 * Each target is walked once, so the work is linear in the total length of the paths and targets,
 * and the event loop is yielded between them.
 */
export async function refusedLink(
  links: ReadonlyMap<string, string>,
  isProtected: IsProtected,
  pacer: WorkPacer,
): Promise<string | undefined> {
  const steps = refusedLinkSteps(links, isProtected);
  let step = steps.next();
  while (step.done !== true) {
    await pacer.spend(COST_PER_CHARACTER * step.value);
    step = steps.next();
  }
  return step.value;
}
