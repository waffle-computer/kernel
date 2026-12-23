/**
 * Runs the same calls on two versions of the kernel's core, and compares what a program, the page and other Workers can see
 * of them. The first version is the measure, so nobody writes down what is right.
 */
import { copyOf, differences, restore, type Tables } from "../world.ts"
import type { Case } from "./case.ts"
import { comparable, Side, type Version } from "./side.ts"

/** So much is said about one difference. */
const MOST_TOLD = 6
const NOT_BEGUN = -1
class Stopped extends Error {}

/** Where two memories differ first. */
function firstDifference<T extends Int32Array | Uint8Array>(a: T, b: T): string | undefined {
  const at = a.findIndex((value, i) => value !== b[i])
  return at < 0 ? undefined : `at ${at}: ${a[at]} and ${b[at]}`
}
function differencesNow(sides: readonly [Side, Side]): string[] {
  const [one, two] = sides
  const inMemory = firstDifference(one.program.bytes, two.program.bytes)
  const inPipes = firstDifference(one.blocks(), two.blocks())
  const [woken, wokenToo] = [one.woken(), two.woken()]
  return differences(comparable(one.live), comparable(two.live)).concat(
    inMemory ? [`the program's memory ${inMemory}`] : [],
    inPipes ? [`what is in the pipes ${inPipes}`] : [],
    woken === wokenToo ? [] : [`woken were ${woken} and ${wokenToo}`],
    sides.flatMap((side) => side.broken().map((text) => `${side.version.name}: ${text}`)),
  )
}
/** The call as it is, on both. */
function compareWhole(sides: readonly [Side, Side]): string[] {
  const before = differencesNow(sides)
  if (before.length > 0) return ["the preparations differ already"].concat(before)
  const [answer, other] = sides.map((side) => String(side.call()))
  const isSame = answer === other
  return (isSame ? [] : [`the answers are ${answer} and ${other}`]).concat(differencesNow(sides))
}

/** Makes the call up to one of its steps, where its Worker ends. False when it was over before. */
function endAt(side: Side, step: number): boolean {
  const { live } = side
  let left = step
  // A Worker that is ended leaves the tables as they are. One that throws may still tidy up, so they are kept.
  let relic: Tables | undefined
  try {
    side.callStepped(() => {
      if (left-- > 0) return
      relic ??= copyOf(live)
      throw new Stopped()
    })
    return false
  } catch (error) {
    if (!(error instanceof Stopped) || !relic) throw error
    live.kernel.set(relic.kernel)
    live.store.set(relic.store)
    return true
  }
}
/**
 * Hands over the tables after a stop at each step, as the next Worker finds them once it has the lock. The first ones are
 * those without the call, and the last ones those after all of it. Answers how many steps there are. `look` says whether to
 * go on.
 */
async function stopEverywhere(side: Side, look: (step: number) => boolean): Promise<number> {
  const before = copyOf(side.live)
  await side.mend()
  if (!look(NOT_BEGUN)) return 0
  for (let step = 0; ; step++) {
    restore(side.live, before)
    const isOver = !endAt(side, step)
    await side.mend()
    if (!look(step) || isOver) return step
  }
}
const isSame = (a: Tables, b: Tables): boolean => differences(a, b, true).length === 0
function brokenAt(side: Side, step: number): string[] {
  return side.broken().map((text) => `${side.version.name} stopped at step ${step}: ${text}`)
}

/**
 * Both are stopped at each of their steps. Whatever the second one leaves must be something that the first one can leave
 * too: the tables before the call, those after it, or one of a few between when the call is several changes.
 */
async function compareStops(sides: readonly [Side, Side]): Promise<Compared> {
  const [one, two] = sides
  const [name, other] = sides.map(({ version }) => version.name)
  const bad: string[] = []
  const known: Tables[] = []
  const steps = await stopEverywhere(one, (step) => {
    bad.push(...brokenAt(one, step))
    const left = comparable(one.live)
    if (!known.some((state) => isSame(left, state))) known.push(left)
    return bad.length === 0
  })
  if (bad.length > 0) return { text: "", bad }
  const others = await stopEverywhere(two, (step) => {
    bad.push(...brokenAt(two, step))
    const left = comparable(two.live)
    if (known.some((state) => isSame(left, state))) return bad.length === 0
    const all = known.map((state) => differences(left, state, true))
    const nearest = all.reduce((least, some) => (some.length < least.length ? some : least))
    bad.push(`${other} stopped at step ${step} leaves what ${name} never does`)
    bad.push(...nearest.slice(0, MOST_TOLD))
    return false
  })
  if (others === 0 && known.length > 1) bad.push(`${other} cannot be stopped`)
  return { text: `${steps} and ${others} steps, ${known.length} states`, bad }
}

/** What was compared, and what is not the same. */
export interface Compared {
  readonly text: string
  readonly bad: readonly string[]
}
/** `isShared`: the program has threads, so its memory is of the other kind. */
const WAYS = [
  { isDurable: false, isShared: false },
  { isDurable: false, isShared: true },
  { isDurable: true, isShared: false },
] as const
export async function compareCase(
  tried: Case,
  versions: readonly [Version, Version],
): Promise<Compared> {
  const texts: string[] = []
  for (const { isDurable, isShared } of WAYS) {
    const make = (version: Version): Side => new Side(version, tried, isDurable, isShared)
    const sides = (): [Side, Side] => [make(versions[0]), make(versions[1])]
    const about = `${isDurable ? "with a disk: " : ""}${isShared ? "with threads: " : ""}`
    const whole = compareWhole(sides())
    if (whole.length > 0) return { text: about, bad: whole.map((text) => about + text) }
    if (isShared) continue
    const { text, bad } = await compareStops(sides())
    if (bad.length > 0) return { text: about, bad: bad.map((one) => about + one) }
    texts.push(about + text)
  }
  return { text: texts.join(", "), bad: [] }
}
