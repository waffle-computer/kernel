import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { suites } from "./suites.ts"

// The simulator's tests are not named `.test.ts`: they need its packages, which `bun run test` does
// not install.

// The command line and the processes of a campaign know a suite only from this list.
test("every suite is registered", () => {
  expect(suites.map(({ name }) => name)).toEqual([
    "diskfs",
    "diskfs-host",
    "opfs-workspaces",
    "opfs-runtime",
  ])
})

test("every suite has a file of tests with its name", () => {
  const names = suites.map(({ name }) => name)
  const untested = names.filter((name) => !existsSync(join(import.meta.dir, `${name}.sim.ts`)))
  expect(untested).toEqual([])
})
