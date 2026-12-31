import { expect, test } from "bun:test"
import { join } from "node:path"
import { parseShare } from "./outcome.ts"

test("a share is two whole numbers, and the first one is below the second", () => {
  expect(parseShare("0/1")).toEqual([0, 1])
  expect(parseShare("3/12")).toEqual([3, 12])
  for (const text of ["0.5/1", "1/1", "0/0", "-1/2", "0/1.5", "0", "0/", "/1", "0/1/2", "a/b", ""])
    expect(() => parseShare(text)).toThrow("Not a part like 0/4")
})
test("the search of orders fails for a share that no order can be in", () => {
  const run = Bun.spawnSync([
    process.execPath,
    join(import.meta.dir, "try-orders.ts"),
    "--part",
    "0.5/1",
    "last-win-in-rust",
  ])
  expect(run.stderr.toString()).toContain("Not a part like 0/4: 0.5/1")
  expect(run.exitCode).not.toBe(0)
})
