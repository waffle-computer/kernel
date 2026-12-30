/** What `write-answers.ts` makes of the written answers, and what it has to say about that. Nothing in the files changes without it. */
import { type Answers, BEGINNING, type Digests, notAsWritten, type Written } from "./answers.ts"
import { CASES } from "./cases.ts"
import { linesOfBeginnings, linesOfWays, notAsBegun, notAsDigested } from "./digests.ts"
import type { Told } from "./written.ts"

/** What a run has found out about a case. */
export interface Tried extends Written {
  readonly name: string
  readonly ways: Told["ways"]
  readonly beginnings: Told["beginnings"]
  readonly bad: readonly string[]
}
export interface Files {
  readonly answers: Answers
  readonly digests: Digests
}
/** What is new under a name, for whoever reads the diff. */
export interface News {
  readonly name: string
  readonly lines: readonly string[]
}
export interface Renewed {
  /** Undefined when nothing may be written. */
  readonly files: Files | undefined
  /** What is unlike in the world with which all cases begin. */
  readonly world: readonly string[]
  /** Cases that show something else. */
  readonly shown: readonly News[]
  /** Those that show the same and do something else. */
  readonly silent: readonly News[]
  /** Names that no case has any more. */
  readonly gone: readonly string[]
}

const isRight = ({ bad }: Tried): boolean => bad.length === 0
/** One that begins with another world than the first of them is wrong, because the file has one for all. */
export function inOneWorld(tried: readonly Tried[]): readonly Tried[] {
  const first = tried.find(isRight)
  if (!first) return tried
  const world = linesOfBeginnings(first.beginnings)
  return tried.map((one) =>
    isRight(one) ? { ...one, bad: notAsBegun(world, one.beginnings) } : one,
  )
}
/** Only a run of all cases may change the world with which they begin, because the digests of all are against that. */
export function renew(before: Files, tried: readonly Tried[], isOfAll: boolean): Renewed {
  const right = tried.filter(isRight)
  const [first] = right
  const world = first ? notAsBegun(before.digests.get(BEGINNING), first.beginnings) : []
  if (world.length > 0 && !isOfAll)
    return { files: undefined, world, shown: [], silent: [], gone: [] }
  const shown = right.flatMap(({ name, lines, linux }) => {
    const [was, all] = [before.answers.get(name), lines.concat(linux)]
    const others = was ? notAsWritten(was.lines.concat(was.linux), all) : all
    return newsOf(name, others)
  })
  const isShown = new Set(shown.map(({ name }) => name))
  const silent = right
    .filter(({ name }) => !isShown.has(name))
    .flatMap(({ name, ways }) => newsOf(name, notAsDigested(before.digests.get(name), ways)))
  const names = Array.from(before.answers.keys()).concat(Array.from(before.digests.keys()))
  const gone = Array.from(new Set(names)).filter((name) => !stays(name))
  return { files: filesOf(before, right), world, shown, silent, gone }
}
const newsOf = (name: string, lines: readonly string[]): News[] =>
  lines.length === 0 ? [] : [{ name, lines }]
const stays = (name: string): boolean => CASES.has(name) || name === BEGINNING
function filesOf({ answers, digests }: Files, right: readonly Tried[]): Files {
  const all = new Map(Array.from(answers).filter(([name]) => stays(name)))
  const words = new Map(Array.from(digests).filter(([name]) => stays(name)))
  const [first] = right
  if (first) words.set(BEGINNING, linesOfBeginnings(first.beginnings))
  for (const { name, lines, linux, ways } of right) {
    all.set(name, { lines, linux })
    words.set(name, linesOfWays(ways))
  }
  return { answers: all, digests: words }
}
