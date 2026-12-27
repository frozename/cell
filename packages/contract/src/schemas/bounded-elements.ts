import { z } from "zod";

function takeElements<T>(
  value: unknown,
  ctx: z.RefinementCtx,
  max: number,
  elementAt: (index: number) => z.ZodType<T>,
): T[] | undefined {
  if (!Array.isArray(value) || value.length > max) {
    ctx.addIssue(`Expected an array of at most ${String(max)} elements`);
    return undefined;
  }
  const taken: T[] = [];
  for (const [index, element] of value.entries()) {
    const parsed = elementAt(index).safeParse(element);
    if (!parsed.success) {
      const [first] = parsed.error.issues;
      ctx.addIssue({
        code: "custom",
        message: first?.message ?? "Invalid element",
        path: [index, ...(first?.path ?? [])],
      });
      return undefined;
    }
    taken.push(parsed.data);
  }
  return taken;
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
