// Bounded like the kernel's own symlink limit: a chain this long, or a loop, is refused.
const MAX_LINK_HOPS = 40;

/** One name on the way to a symlink, in a tree that holds only those names. */
interface PathNode {
  readonly parent: PathNode | undefined;
  readonly children: Map<string, PathNode>;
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
  return { parent, children: new Map(), link: undefined, resolved: undefined };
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

/** Move by one component, through the link it names if any; undefined when it must be refused. */
function advance(
  at: Position,
  component: string,
  depth: number,
  isProtected: IsProtected,
): Reached | undefined {
  if (component === "" || component === ".") return { at, hops: 0 };
  if (component === "..") {
    const parent = ascend(at);
    return parent === undefined ? undefined : { at: parent, hops: 0 };
  }
  if (isProtected(component)) return undefined;
  const next = descend(at, component);
  if (next.below > 0 || next.node.link === undefined) return { at: next, hops: 0 };
  const target = resolve(next.node, next.node.link, depth + 1, isProtected);
  return target === undefined ? undefined : { at: target.at, hops: target.hops + 1 };
}

/**
 * Resolve `link`, read at `node` after crossing `depth` links; undefined when it leaves the root,
 * crosses a protected component or more than MAX_LINK_HOPS links in all.
 */
function resolve(
  node: PathNode,
  link: string,
  depth: number,
  isProtected: IsProtected,
): Reached | undefined {
  if (node.resolved !== undefined) return node.resolved;
  if (link === "" || link.startsWith("/") || depth > MAX_LINK_HOPS) return undefined;
  let at = ascend({ node, below: 0 });
  let hops = 0;
  for (const component of link.split("/")) {
    const reached = at === undefined ? undefined : advance(at, component, depth, isProtected);
    if (reached === undefined) return undefined;
    at = reached.at;
    hops += reached.hops;
    if (hops > MAX_LINK_HOPS) return undefined;
  }
  node.resolved = at === undefined ? undefined : { at, hops };
  return node.resolved;
}

/**
 * The path of the first link that must be refused, resolving each against the tree's own
 * symlinks. The helper never resolves a link on disk, so this walk uses only the reported rows:
 * a chain such as `d -> .` and `e -> d/..` is followed through `d` exactly as the kernel would.
 * Each target is walked once, so the work is linear in the total length of the paths and targets.
 */
export function refusedLink(
  links: ReadonlyMap<string, string>,
  isProtected: IsProtected,
): string | undefined {
  const root = pathNode(undefined);
  const nodes = [...links].map(([path, link]) => {
    const node = insert(root, path);
    node.link = link;
    return { path, link, node };
  });
  return nodes.find(({ node, link }) => resolve(node, link, 0, isProtected) === undefined)?.path;
}
