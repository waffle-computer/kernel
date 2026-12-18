import { expect, test } from "bun:test"

test("a child Bun process inherits the marker count", () => {
  const child = Bun.spawnSync([
    process.execPath,
    "-e",
    "process.stdout.write(String(process.env.BUN_JSC_numberOfGCMarkers))",
  ])
  expect(child.stdout.toString()).toBe("1")
})
