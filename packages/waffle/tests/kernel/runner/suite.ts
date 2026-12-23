/** What a suite is. Each has a file in `../suites/`, and a line in `suites.ts`. */
import type { Guest } from "./guests.ts"
import { type Engine, Kernel, PLAYWRIGHT_ENGINES, type When } from "./names.ts"
import type { Site } from "./sites.ts"
import type { TestRun } from "./test-run.ts"

export interface Suite {
  /** One line for the list. */
  readonly about: string
  readonly engines: readonly Engine[]
  readonly kernels: readonly Kernel[]
  /** They run side by side, each with a browser of its own. */
  readonly parts: readonly string[]
  /** How long one part may take before it is ended. */
  readonly limitMs: number
  readonly when: When
  /** Neither in the list of suites nor in `all`. */
  readonly isHidden?: boolean
  /** The page that it opens, if it runs in browsers. */
  site(kernel: Kernel): Site
  /** The C programs that it needs, when only cases with one of these words are wanted. */
  guests?(wanted: readonly string[]): readonly Guest[] | Promise<readonly Guest[]>
  run(run: TestRun): Promise<void>
}
export const MINUTE_MS = 60_000
export const BROWSERS: readonly Engine[] = PLAYWRIGHT_ENGINES
export const ONLY_NEW: readonly Kernel[] = [Kernel.New]

/** `1/4` to `4/4`, for a suite whose cases can be shared out in any way. */
export const shares = (count: number): string[] =>
  Array.from({ length: count }, (_, at) => `${at + 1}/${count}`)

/** So few cases are not worth more than one browser. */
const FEW = 8
/** Every fourth case for one of four parts, so that the slow ones are not all in the same. */
export function shareOf<T>({ plan }: TestRun, all: readonly T[]): T[] {
  const [share, of] = plan.part.split("/").map(Number) as [number, number]
  if (all.length <= FEW) return share === 1 ? Array.from(all) : []
  return all.filter((_, at) => at % of === share - 1)
}
