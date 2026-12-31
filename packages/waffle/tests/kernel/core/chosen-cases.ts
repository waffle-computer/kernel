export interface Chosen<Case> {
  readonly runs: readonly (readonly [name: string, one: Case])[]
  /** They have one of the words too, but this build can't run them. */
  readonly leftOut: readonly string[]
}

/** `2/6` is the second of six shares: every sixth case, so that the slow ones are not all in the same. */
const SHARE = /^(\d+)\/(\d+)$/
function inShare<T>(all: readonly T[], share: number, of: number): readonly T[] {
  if (share < 1 || share > of) throw new Error(`there is no share ${share} of ${of}`)
  return all.filter((_, at) => at % of === share - 1)
}

/**
 * The cases whose name has one of `words`, a share of them, or all. A script that runs none would pass and prove nothing, so this throws when
 * no case is left, and also when that is so for one word: the case that it meant may have got another name.
 */
export function casesFor<Case>(
  cases: Readonly<Record<string, Case>>,
  words: readonly string[],
  isLeftOut: (name: string) => boolean = () => false,
): Chosen<Case> {
  const [share, of] =
    SHARE.exec(words[0] ?? "")
      ?.slice(1)
      .map(Number) ?? []
  if (share !== undefined && of !== undefined)
    return casesFor(
      Object.fromEntries(inShare(Object.entries(cases), share, of)),
      words.slice(1),
      isLeftOut,
    )
  const all = Object.entries(cases)
  const canRun = all.filter(([name]) => !isLeftOut(name))
  if (canRun.length === 0) throw new Error(`none of the ${all.length} cases runs on this build`)
  const unmet = words.filter((word) => !canRun.some(([name]) => name.includes(word)))
  if (unmet.length > 0) throw new Error(`no case that runs on this build has: ${unmet.join(", ")}`)
  const isAsked = (name: string): boolean =>
    words.length === 0 || words.some((word) => name.includes(word))
  return {
    runs: canRun.filter(([name]) => isAsked(name)),
    leftOut: all.map(([name]) => name).filter((name) => isLeftOut(name) && isAsked(name)),
  }
}
