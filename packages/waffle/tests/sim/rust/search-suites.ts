/** The searches with a page and a disk Worker that have the kernel's core. */
import { fixedSearch, leftOutSearch } from "../disk/search/fixed.ts"
import { lateSearches } from "../disk/search/late.ts"
import { searchSuite, type SearchOptions } from "../disk/search/suite.ts"
import { turnSearches } from "../disk/search/turns.ts"
import type { Suite } from "../engine.ts"
import { coreOfPage } from "./build.ts"
import { RUST_CHANGES } from "./planted.ts"
import { SUFFIX } from "./suffix.ts"

const inRust = <Input>(options: SearchOptions<Input>): Suite<Input> =>
  searchSuite({ ...options, name: options.name + SUFFIX }, () => coreOfPage(RUST_CHANGES))

export const fixedInRust = inRust(fixedSearch)
export const leftOutInRust = inRust(leftOutSearch)
export const lateInRust = [
  inRust(lateSearches[0]),
  inRust(lateSearches[1]),
  inRust(lateSearches[2]),
  inRust(lateSearches[3]),
  inRust(lateSearches[4]),
] as const
export const turnsInRust = [
  inRust(turnSearches[0]),
  inRust(turnSearches[1]),
  inRust(turnSearches[2]),
] as const
const fixed: readonly Suite[] = [fixedInRust, leftOutInRust]
export const searchesInRust = fixed.concat(lateInRust, turnsInRust)
