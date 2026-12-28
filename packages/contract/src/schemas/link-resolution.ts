import type { Steps } from "./steps.js";

import { KeyedMap } from "../untrusted/index.js";
import { textCost } from "./bounded-elements.js";
import { isComponent, isPosixText, isSourceComponent } from "./path-text.js";

/** What moving from one symlink to the next costs. */
const linkCost = 128;

/** One name on the way to a symlink, in a tree that holds only those names. */
interface PathNode {
  readonly parent: PathNode | undefined;
  readonly children: KeyedMap<string, PathNode>;
  /** The target of the symlink at this path, if there is one. */
  target: string | undefined;
  /** Where the symlink leads, once its target has been walked. */
  resolved: Position | undefined;
  /** Whether its target's walk has started: crossing it again before it resolves is a cycle. */
  entered: boolean;
}

/**
 * A place in the workspace: `below` names under `node`. Names the tree does not hold are only
 * counted, since no symlink can be at or under them. Moving by one component, saving a position
 * and restoring it therefore take constant time, however long the path is.
 */
interface Position {
  readonly node: PathNode;
  readonly below: number;
}

interface Frame {
  readonly link: PathNode;
  readonly components: ArrayIterator<string>;
}

function pathNode(parent: PathNode | undefined): PathNode {
  return {
    parent,
    children: new KeyedMap(),
    target: undefined,
    resolved: undefined,
    entered: false,
  };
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

function step(at: Position, component: string): Position | undefined {
  if (component === ".") return at;
  if (component === "..") return ascend(at);
  return component === "" || !isSourceComponent(component) ? undefined : descend(at, component);
}

/** Walks `components` from `at` up to the next symlink; undefined when a component is refused. */
function walk(
  components: ArrayIterator<string>,
  from: Position,
): { readonly at: Position; readonly link: PathNode | undefined } | undefined {
  let at = from;
  for (const component of components) {
    const next = step(at, component);
    if (next === undefined) return undefined;
    at = next;
    if (isComponent(component) && at.below === 0 && at.node.target !== undefined)
      return { at, link: at.node };
  }
  return { at, link: undefined };
}

function frame(link: PathNode, target: string): Frame {
  link.entered = true;
  return { link, components: target.split("/").values() };
}

function* resolves(link: PathNode, target: string): Steps<boolean> {
  // Use an explicit stack so a valid chain is not limited by the JavaScript call stack.
  const stack = [frame(link, target)];
  let at: Position | undefined = ascend({ node: link, below: 0 });
  yield textCost(target.length);
  for (let top = stack.at(-1); top !== undefined; top = stack.at(-1)) {
    yield linkCost;
    const reached = at === undefined ? undefined : walk(top.components, at);
    if (reached === undefined) return false;
    at = reached.at;
    const next = reached.link;
    if (next === undefined) {
      top.link.resolved = at;
      stack.pop();
    } else if (next.resolved !== undefined) {
      at = next.resolved;
    } else if (next.entered || next.target === undefined) {
      return false;
    } else {
      stack.push(frame(next, next.target));
      yield textCost(next.target.length);
      at = ascend(at);
    }
  }
  return true;
}

/** Whether `target`, read at `path`, stays inside the workspace when no other symlink exists. */
export function confinedLink(path: string, target: string): boolean {
  if (!isPosixText(target)) return false;
  const root = pathNode(undefined);
  const depth = path.split("/").length - 1;
  return walk(target.split("/").values(), { node: root, below: depth }) !== undefined;
}

/**
 * Whether every symlink resolves inside the workspace through the others, without a cycle. Each
 * target is walked once, so the work is linear in the total length of the paths and targets.
 */
export function* confinedLinkSteps(links: ReadonlyMap<string, string>): Steps<boolean> {
  const root = pathNode(undefined);
  const nodes: { readonly link: PathNode; readonly target: string }[] = [];
  for (const [path, target] of links) {
    if (!isPosixText(target)) return false;
    const link = insert(root, path);
    link.target = target;
    nodes.push({ link, target });
    yield linkCost + textCost(path.length);
  }
  for (const { link, target } of nodes) {
    if (link.resolved === undefined && !(yield* resolves(link, target))) return false;
    yield linkCost;
  }
  return true;
}
