/** One kind of command, and how often it is asked for beside the others. */
export type Weighted<Run> = readonly [weight: number, run: Run]

/**
 * `kinds` for one run. The number at a place of `mix` says how many times as often as usual that
 * kind is asked for, and 0 leaves it out. When a few kinds follow each other all the time, they get
 * into states that an even mix hardly ever reaches.
 */
export function mixed<Run>(
  kinds: readonly Weighted<Run>[],
  mix: readonly number[],
): readonly Weighted<Run>[] {
  const chosen = kinds
    .map(([weight, run], place): Weighted<Run> => [weight * (mix[place] ?? 1), run])
    .filter(([weight]) => weight > 0)
  return chosen.length > 0 ? chosen : kinds
}

export function pickWeighted<Run>(
  kinds: readonly Weighted<Run>[],
  choose: (below: number) => number,
): Run {
  let rest = choose(kinds.reduce((sum, [weight]) => sum + weight, 0))
  for (const [weight, run] of kinds) {
    if (rest < weight) return run
    rest -= weight
  }
  throw new Error("The weights do not add up")
}
