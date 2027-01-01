/** Tests that go through a list of orders. */
import { expect, test } from "bun:test"
import type { AnySuite } from "../engine.ts"
import { HANG_MS, type SeedFault } from "../seed-tests.ts"
import type { Search } from "./scripted.ts"

/**
 * No order of the list goes wrong, and together they come to all that the list is made for. With `every` it takes only one of
 * that many. The whole list is for `sim:long` then.
 */
export function testOrders(name: string, search: Search, every = 1): void {
  test(
    `nothing goes wrong in ${every === 1 ? "any order" : `one of ${every} orders`} of ${name}`,
    async () => {
      const { runs, isWhole, failure, missing } = await search.tryAll({ share: [0, every] })
      console.log(`${name}: ${runs} orders`)
      expect(failure?.violation).toBeUndefined()
      expect(isWhole).toBe(true)
      expect(missing).toEqual([])
    },
    HANG_MS,
  )
}
/** Faults that are looked for in a list, most of them because hardly any seed comes to them, and which list finds each. */
type OnlyInOrders<Name extends string> = Readonly<Record<string, Name>>
/** Some order of that list finds it, with the check that is meant for it. */
export function testFaultsInOrders<Name extends string>(
  faults: OnlyInOrders<Name>,
  searches: Readonly<Record<Name, Search>>,
  suites: readonly AnySuite[],
): void {
  for (const [mutant, name] of Object.entries(faults)) {
    const search = searches[name]
    const suite = suites.find((one) => one.name === search.suite)!
    const fault: SeedFault = suite.mutants.find((one) => one.name === mutant)!
    testFaultInOrders(mutant, name, search, fault.caughtBy, fault.expectedCause)
  }
}
/** Some order of this list finds it, with this check. */
export function testFaultInOrders(
  mutant: string,
  name: string,
  search: Search,
  property: string,
  expectedCause?: string,
): void {
  test(
    `${mutant} is found by an order of ${name}`,
    async () => {
      const { runs, failure } = await search.tryAll({ mutant })
      console.log(`${name} finds ${mutant} with order ${runs}`)
      expect(failure?.violation?.property).toBe(property)
      if (expectedCause !== undefined) expect(failure?.violation?.cause).toBe(expectedCause)
    },
    HANG_MS,
  )
}
/** The others, which seeds have to find. */
export const faultsForSeeds = (
  { mutants }: AnySuite,
  others: OnlyInOrders<string>,
): readonly string[] => mutants.map(({ name }) => name).filter((name) => !(name in others))
