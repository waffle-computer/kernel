/** Some suites and planted faults only run in the long search, which stops at the first one that can't be built. */
import { expect, test } from "bun:test"
import { type Mutant, prepareSubject, type Suite } from "../engine.ts"
import { rootSuite } from "../disk/search/roots.ts"
import type { SearchMutant } from "../disk/search/suite.ts"
import { HANG_MS } from "../seed-tests.ts"
import { beyondInRust, diskSuitesInRust } from "./disk-suites.ts"

const suites = diskSuitesInRust.concat(beyondInRust, rootSuite)

test.each(suites.map((suite) => [suite.name, suite] as const))(
  "%s can be built",
  async (_, suite: Suite) => {
    expect((await prepareSubject(suite)).suite.name).toBe(suite.name)
  },
  HANG_MS,
)

/** How often the text that a fault replaces is in its file. */
async function placesOf({ file, find }: Mutant): Promise<number> {
  return (await Bun.file(file).text()).split(find).length - 1
}
test("every planted fault still has its one place in the code", async () => {
  const faults = suites
    .flatMap(({ mutants }) => mutants as readonly SearchMutant[])
    .flatMap((fault) => (fault.also ? [fault, fault.also] : [fault]))
  const places = await Promise.all(faults.map(placesOf))
  const lost = faults.filter((_, i) => places[i] !== 1).map(({ name }) => name)
  expect(lost).toEqual([])
})
