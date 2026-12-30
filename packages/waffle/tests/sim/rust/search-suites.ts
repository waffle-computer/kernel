/** The searches use the same file histories and power cuts with a Rust page and disk Worker. */
import { fixedSuite, leftOutSuite } from "../disk/search/fixed.ts"
import { lateSuites } from "../disk/search/late.ts"
import { LAST_WORD_LOST } from "../disk/search/mutants.ts"
import { searchSuite, type SearchOptions } from "../disk/search/suite.ts"
import { turnSuites } from "../disk/search/turns.ts"
import { kernelFile } from "../disk/sources.ts"
import type { Suite } from "../engine.ts"
import { coreOfPage } from "./build.ts"
import { RUST_CHANGES } from "./planted.ts"
import { SUFFIX } from "./suffix.ts"

const losesLastWord = {
  ...LAST_WORD_LOST,
  file: kernelFile("core", "disk", "pages.ts"),
  find: "      const count = this.readable(expected)\n",
  replace: `      const count = this.readable(expected)
      for (let i = 1; i <= count; i++) this.incomingWords[i * PAGE_WORDS - 1] = 0
`,
}

function inRust<Input>({ options }: { readonly options: SearchOptions<Input> }): Suite<Input> {
  const name = options.name + SUFFIX
  const mutants =
    options.mutants?.map((fault) => (fault === LAST_WORD_LOST ? losesLastWord : fault)) ?? []
  return searchSuite({ ...options, name, mutants }, () => coreOfPage(RUST_CHANGES))
}

export const fixedInRust = inRust(fixedSuite)
export const leftOutInRust = inRust(leftOutSuite)
export const lateInRust = [
  inRust(lateSuites[0]),
  inRust(lateSuites[1]),
  inRust(lateSuites[2]),
  inRust(lateSuites[3]),
  inRust(lateSuites[4]),
] as const
export const turnsInRust = [
  inRust(turnSuites[0]),
  inRust(turnSuites[1]),
  inRust(turnSuites[2]),
] as const
const fixed: readonly Suite[] = [fixedInRust, leftOutInRust]
export const searchesInRust = fixed.concat(lateInRust, turnsInRust)
