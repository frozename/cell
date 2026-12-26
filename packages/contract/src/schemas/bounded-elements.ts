import { z } from "zod";

import { runSteps, type Steps } from "./steps.js";

/** What validating one element costs at least, beside the text it holds. */
const elementCost = 1024;

interface FirstIssue {
  readonly message: string;
  readonly path: PropertyKey[];
}
type Elements<T> =
  { readonly ok: true; readonly items: T[] } | { readonly ok: false; readonly issue: FirstIssue };

/**
 * Validates the elements in order and ends at the first invalid one. The length is checked before
 * any element is read. `textLength` is the text an element holds, which its cost grows with.
 */
export function* elementSteps<T>(
  value: unknown,
  max: number,
  elementAt: (index: number) => z.ZodType<T>,
  textLength: (item: T) => number,
): Steps<Elements<T>> {
  if (!Array.isArray(value) || value.length > max)
    return {
      ok: false,
      issue: { message: `Expected an array of at most ${String(max)} elements`, path: [] },
    };
  const items: T[] = [];
  for (const [index, element] of value.entries()) {
    const parsed = elementAt(index).safeParse(element);
    if (!parsed.success) {
      const [first] = parsed.error.issues;
      const message = first?.message ?? "Invalid element";
      return { ok: false, issue: { message, path: [index, ...(first?.path ?? [])] } };
    }
    items.push(parsed.data);
    yield elementCost + textCost(textLength(parsed.data));
  }
  return { ok: true, items };
}

/** The cost of checking the grammar of a text of this length. */
export function textCost(length: number): number {
  return length * 8;
}

function takeElements<T>(
  value: unknown,
  ctx: z.RefinementCtx,
  max: number,
  elementAt: (index: number) => z.ZodType<T>,
): T[] | undefined {
  const taken = runSteps(elementSteps(value, max, elementAt, () => 0));
  if (taken.ok) return taken.items;
  ctx.addIssue({ code: "custom", ...taken.issue });
  return undefined;
}

/**
 * An array whose length is checked before any element is read and whose validation ends at the
 * first invalid element, so refusing it costs one issue however long it is.
 */
export function boundedArray<T>(max: number, element: z.ZodType<T>): z.ZodType<T[]> {
  return z
    .unknown()
    .transform((value, ctx) => takeElements(value, ctx, max, () => element) ?? z.NEVER);
}

/** A `boundedArray` with at least one element, whose first element has its own schema. */
export function boundedTuple<T>(
  max: number,
  first: z.ZodType<T>,
  rest: z.ZodType<T>,
): z.ZodType<[T, ...T[]]> {
  return z.unknown().transform((value, ctx) => {
    const taken = takeElements(value, ctx, max, (index) => (index === 0 ? first : rest));
    if (taken === undefined) return z.NEVER;
    const [head, ...tail] = taken;
    if (head === undefined) {
      ctx.addIssue("Expected at least one element");
      return z.NEVER;
    }
    return [head, ...tail];
  });
}
