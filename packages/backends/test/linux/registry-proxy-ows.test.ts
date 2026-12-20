import { expect, test } from "bun:test";

import { registryProxyPlan } from "#linux-backend";

const origins = new Set(["http://registry.example"]);

function forwardedLines(headers: readonly string[]): string[] | undefined {
  const head = ["GET http://registry.example/v2/ HTTP/1.1", ...headers].join("\r\n");
  const plan = registryProxyPlan(head, origins);
  if (plan.status !== 200 || plan.request === undefined) return undefined;
  return plan.request.split("\r\n").slice(2, -3);
}

// Kills: trimming interior whitespace, or collapsing runs of spaces and tabs inside a value.
test("header values keep interior spaces and tabs", () => {
  expect(forwardedLines(["X-Inner:  a \t b  c\t\td  "])).toEqual(["x-inner: a \t b  c\t\td"]);
});

// Kills: trimming only spaces or only tabs, or only one side of the value.
test("header values lose any mix of leading and trailing spaces and tabs", () => {
  expect(forwardedLines(["X-Lead:\t \t lead", "X-Trail: trail \t \t", "X-Both:\t v \t"])).toEqual([
    "x-lead: lead",
    "x-trail: trail",
    "x-both: v",
  ]);
});

// Kills: rejecting or mangling empty and whitespace-only values.
test("empty and whitespace-only header values are forwarded as empty", () => {
  expect(forwardedLines(["X-Empty:", "X-Blank: \t \t", "X-After: 1"])).toEqual([
    "x-empty: ",
    "x-blank: ",
    "x-after: 1",
  ]);
});

// Kills: trimming non-OWS whitespace such as no-break space or ideographic space.
test("non-OWS Unicode whitespace at the edges of a value is preserved", () => {
  expect(forwardedLines(["X-Uni:\u00a0 v\u3000"])).toEqual(["x-uni: \u00a0 v\u3000"]);
});

// Kills: treating form feed or vertical tab as trimmable whitespace instead of rejecting them.
test("form feed and vertical tab in a value are rejected", () => {
  for (const control of ["\f", "\v"]) {
    const head = "GET http://registry.example/ HTTP/1.1\r\nX-A: " + control + "v";
    expect(registryProxyPlan(head, origins)).toEqual({ status: 400 });
  }
});
