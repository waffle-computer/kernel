import { expect, test } from "bun:test"
import { rewriteAccesses } from "../threads/rewrite.ts"

test.each([
  "a?.b.c[i]",
  "a?.[i].b",
  "a?.b?.[i]?.c",
  "({ [i]: x } = a)",
  "({ 5: x } = a)",
  "for (const { [i]: x } of all);",
  "[a[i]] = all",
  "for (a[i] of all);",
  "a[i] ||= 1",
  "delete a?.[i]",
  "(a?.[i])(x)",
])("a program with %s is not built", (text) => {
  expect(() => rewriteAccesses(text)).toThrow("Cannot rewrite")
})

test.each([
  ["a[i]?.b(c[i])", "$get((a), (i))?.b($get((c), (i)))"],
  ["a?.b[i]", "$maybe((a), () => (i), ($base) => $base.b)"],
  ["a[i]?.[k]", "$maybe(($get((a), (i))), () => (k))"],
  ["a[i]?.()", "a[i]?.()"],
  ["a.b(c)?.[i]", "$maybe((a.b(c)), () => (i))"],
  ["({ a, b = c[i] } = d)", "({ a, b = $get((c), (i)) } = d)"],
  ["a['b']", "a['b']"],
])("%s becomes %s", (text, rewritten) => {
  expect(rewriteAccesses(text)).toBe(rewritten)
})
