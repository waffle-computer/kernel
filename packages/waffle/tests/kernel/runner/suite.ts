/** What a suite is. Each has a file in `../suites/`, and a line in `suites.ts`. */
import type { Guest } from "./guests.ts"
import { Engine, Kernel, PLAYWRIGHT_ENGINES, When } from "./names.ts"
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
  /** For a suite of `When.Change` that CI doesn't run whole: its parts for each engine. An engine that isn't here has none. */
  readonly onChange?: Partial<Record<Engine, readonly string[]>>
  /** Neither in the list of suites nor in `all`. */
  readonly isHidden?: boolean
  /** It is about the new kernel, and uses the programs of the new C library when somebody has them. */
  readonly usesNewLibrary?: boolean
  /** It runs the files that the package gives to Node, or packs them. They are made anew before anything else is built. */
  readonly usesPackage?: boolean
  /**
   * It makes thousands of small Wasm memories, one after the other. From the fifth on Bun collects all garbage before it makes one,
   * and that takes longer than a whole try. `MANY_MEMORIES` keeps it from that.
   */
  readonly makesManyMemories?: boolean
  /** The runner builds this part's site once with the core selected for the run. */
  site?(kernel: Kernel, part: string): Site
  /** The commits this suite compares, in order. All browsers share the builds. */
  compares?(wanted: readonly string[]): readonly string[]
  /** Case names available before a build. A suite may narrow the search to the requested words. */
  caseNames?(wanted: readonly string[]): Iterable<string> | Promise<Iterable<string>>
  /** The C programs that it needs, when only cases with one of these words are wanted. */
  guests?(wanted: readonly string[]): readonly Guest[] | Promise<readonly Guest[]>
  /** Makes more into the folder of the run, once and before all parts. */
  build?(folder: string): Promise<void>
  run(run: TestRun): Promise<void>
}
/** The parts that run in this engine when `asked` stood for the suite: a word for several suites, or nothing for its own name. */
export function partsFor(
  { parts, onChange }: Pick<Suite, "parts" | "onChange">,
  engine: Engine,
  asked: string | undefined,
): readonly string[] {
  return asked === When.Change && onChange ? (onChange[engine] ?? []) : parts
}
export const MINUTE_MS = 60_000
/**
 * Bun has only few places of 4 GiB, in which a Wasm memory needs no look at each address. Without them it looks, and has as many
 * memories as there is room for.
 */
export const MANY_MEMORIES = { BUN_JSC_useWasmFastMemory: "0" } as const
/** Only what hangs takes so long, also on a computer that has too much to do. */
const HANG_MS = 90_000
const KNOWN_HANG_MS = 30_000
/** How long one program may take. Some that are known to fail hang, and nobody should wait long for them. */
export const longestFor = (known: string | undefined): number =>
  known === undefined ? HANG_MS : KNOWN_HANG_MS
export const BROWSERS: readonly Engine[] = PLAYWRIGHT_ENGINES
/** Suites that ask nothing of the browser itself run in Safari too. */
export const PAGES: readonly Engine[] = BROWSERS.concat(Engine.Safari)
export const ONLY_NEW: readonly Kernel[] = [Kernel.New]

/** Leaves out what needs threads where the new kernel has only one, and says so. */
export function withThreads<T extends { readonly needsThreads: boolean }>(
  run: TestRun,
  all: readonly T[],
): readonly T[] {
  const { engine, kernel } = run.plan
  if (engine !== Engine.Bun || kernel !== Kernel.New) return all
  const able = all.filter(({ needsThreads }) => !needsThreads)
  const left = all.length - able.length
  if (left > 0)
    run.note(`${left} not run: they need threads, which the new kernel has only in a page`)
  return able
}

/** `1/4` to `4/4`, for a suite whose cases can be shared out in any way. */
export const shares = (count: number): string[] =>
  Array.from({ length: count }, (_, at) => `${at + 1}/${count}`)

/** The part of a suite that has its cases which fill much memory. The runner has only one such part at a time. */
export const LARGE = "large"
/** Which cases a part has. Its name can have another word behind that, for what else it does. */
const whichOf = (part: string): string => part.split(" ")[0]!
export const isLargePart = (part: string): boolean => whichOf(part) === LARGE
/** So few cases are not worth more than one browser. */
const FEW = 8
/** Every fourth case for one of four parts, so that the slow ones are not all in the same. */
export function shareOf<T>({ plan }: TestRun, all: readonly T[]): T[] {
  const [share, of] = whichOf(plan.part).split("/").map(Number) as [number, number]
  if (all.length <= FEW) return share === 1 ? Array.from(all) : []
  return all.filter((_, at) => at % of === share - 1)
}
/** The same for a suite that also has the part `LARGE`. */
export function partOf<T>(
  run: TestRun,
  all: readonly T[],
  isLarge: (one: T) => boolean | undefined,
): T[] {
  if (isLargePart(run.plan.part)) return all.filter((one) => isLarge(one))
  return shareOf(
    run,
    all.filter((one) => !isLarge(one)),
  )
}
