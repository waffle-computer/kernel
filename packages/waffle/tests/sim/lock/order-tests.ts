/** Tests that go through a list of orders. */
import { expect, test } from "bun:test"
import type { AnySuite } from "../engine.ts"
import { HANG_MS } from "../seed-tests.ts"
import type { Search } from "./scripted.ts"

/** No order of the list goes wrong, and together they come to all that the list is made for. */
export function testOrders(name: string, search: Search): void {
  test(
    `nothing goes wrong in any order of ${name}`,
    async () => {
      const { runs, isWhole, failure, missing } = await search.tryAll()
      console.log(`${name}: ${runs} orders`)
      expect(failure?.violation).toBeUndefined()
      expect(isWhole).toBe(true)
      expect(missing).toEqual([])
    },
    HANG_MS,
  )
}
/** Some order of the list finds each of these planted faults, with the check that is meant for it. */
function testFaultsIn(
  name: string,
  search: Search,
  suite: AnySuite,
  faults: readonly string[],
): void {
  test.each(faults)(
    `an order of ${name} finds %s`,
    async (mutant) => {
      const { runs, failure } = await search.tryAll({ mutant })
      console.log(`${name} finds ${mutant} with order ${runs}`)
      const { caughtBy } = suite.mutants.find((fault) => fault.name === mutant)!
      expect(failure?.violation?.property).toBe(caughtBy)
    },
    HANG_MS,
  )
}
/** Faults that hardly any seed comes to, and which list finds each. */
export type OnlyInOrders = Readonly<Record<string, string>>
export function testFaultsInOrders(
  faults: OnlyInOrders,
  searches: Readonly<Record<string, Search>>,
  suites: readonly AnySuite[],
): void {
  for (const [name, search] of Object.entries(searches)) {
    const own = Object.keys(faults).filter((fault) => faults[fault] === name)
    const suite = suites.find((one) => one.name === search.suite)!
    if (own.length > 0) testFaultsIn(name, search, suite, own)
  }
}
/** The others, which seeds have to find. */
export const faultsForSeeds = ({ mutants }: AnySuite, others: OnlyInOrders): readonly string[] =>
  mutants.map(({ name }) => name).filter((name) => !(name in others))
