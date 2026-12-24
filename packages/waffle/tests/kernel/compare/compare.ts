/**
 * Runs the same calls on two versions of the kernel's core, and compares what a program, the page and other Workers can see
 * of them. The first version is the measure, so nobody writes down what is right.
 */
import { copyOf, differences, type Tables } from "../world.ts"
import type { Case } from "./case.ts"
import { Ended } from "./program.ts"
import { comparable, Side, type Version } from "./side.ts"

/** So much is said about one difference. */
const MOST_TOLD = 6
const NOT_BEGUN = -1
class Stopped extends Error {}

/** Where two memories differ first. */
function firstDifference<T extends Int32Array | Uint8Array>(a: T, b: T): string | undefined {
  const at = a.findIndex((value, i) => value !== b[i])
  if (at < 0 && a.length !== b.length) return `in length: ${a.length} and ${b.length}`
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
/**
 * Makes the call on the second side, and looks whether that version answered it itself. Otherwise the first version would be
 * compared with itself, and nobody would know. A call that has to wait has not been answered, so nothing is said about it.
 */
async function callAndCheck(
  side: Side,
  { notInRust }: Case,
): Promise<{ answer: string; bad: string[] }> {
  const { name, answered } = side.version
  const before = answered?.()
  const answer = String(await side.call())
  if (!answered || answer === Ended.WAITS) return { answer, bad: [] }
  const isOwn = answered() !== before
  if (isOwn === !notInRust) return { answer, bad: [] }
  const what = isOwn
    ? "answers this now, so take `notInRust` away"
    : "left the call to the other one"
  return { answer, bad: [`${name} ${what}`] }
}
/** The call as it is, on both. */
async function compareWhole(sides: readonly [Side, Side], tried: Case): Promise<string[]> {
  const before = differencesNow(sides)
  if (before.length > 0) return ["the preparations differ already"].concat(before)
  const expected = String(await sides[0].call())
  const { answer, bad } = await callAndCheck(sides[1], tried)
  const isSame = answer === expected
  return bad.concat(
    isSame ? [] : [`the answers are ${expected} and ${answer}`],
    differencesNow(sides),
  )
}

/** Makes the call up to one of its steps, where its Worker ends. False when it was over before. */
async function endAt(side: Side, step: number): Promise<boolean> {
  const { live } = side
  let left = step
  // A Worker that is ended leaves the tables as they are. One that throws may still tidy up, so they are kept.
  let relic: Tables | undefined
  try {
    await side.callStepped(() => {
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
  const putBack = side.keep()
  await side.mend()
  if (!look(NOT_BEGUN)) return 0
  for (let step = 0; ; step++) {
    putBack()
    const isOver = !(await endAt(side, step))
    await side.mend()
    if (!look(step) || isOver) return step
  }
}
/** What a stop has left, once somebody else has looked after it. */
interface Left {
  readonly tables: Tables
  readonly onTerminals: Uint8Array
}
const leftBy = (side: Side): Left => ({
  tables: comparable(side.live),
  onTerminals: side.onTerminals(),
})
function differencesAfter(a: Left, b: Left): string[] {
  const inTerminals = firstDifference(a.onTerminals, b.onTerminals)
  return differences(a.tables, b.tables, true).concat(
    inTerminals ? [`what is in the terminals ${inTerminals}`] : [],
  )
}
const isSame = (a: Left, b: Left): boolean => differencesAfter(a, b).length === 0
function brokenAt(side: Side, step: number): string[] {
  return side.broken().map((text) => `${side.version.name} stopped at step ${step}: ${text}`)
}

/**
 * Both are stopped at each of their steps. Whatever the second one leaves must be something that the first one can leave
 * too: the tables before the call, those after it, or one of a few between when the call is several changes.
 */
async function compareStops(sides: readonly [Side, Side], { isInPieces }: Case): Promise<Compared> {
  const [one, two] = sides
  const [name, other] = sides.map(({ version }) => version.name)
  const bad: string[] = []
  const known: Left[] = []
  const steps = await stopEverywhere(one, (step) => {
    bad.push(...brokenAt(one, step))
    const left = leftBy(one)
    if (!known.some((state) => isSame(left, state))) known.push(left)
    return bad.length === 0
  })
  if (bad.length > 0) return { text: "", bad }
  const others = await stopEverywhere(two, (step) => {
    bad.push(...brokenAt(two, step))
    const left = leftBy(two)
    if (isInPieces || known.some((state) => isSame(left, state))) return bad.length === 0
    const all = known.map((state) => differencesAfter(left, state))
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
  const ways = WAYS.filter(({ isShared }) => isShared || !tried.needsThreads)
  for (const { isDurable, isShared } of ways) {
    const make = (version: Version): Side => new Side(version, tried, isDurable, isShared)
    const sides = (): [Side, Side] => [make(versions[0]), make(versions[1])]
    const about = `${isDurable ? "with a disk: " : ""}${isShared ? "with threads: " : ""}`
    const whole = await compareWhole(sides(), tried)
    if (whole.length > 0) return { text: about, bad: whole.map((text) => about + text) }
    if (isShared && !tried.needsThreads) continue
    const { text, bad } = await compareStops(sides(), tried)
    if (bad.length > 0) return { text: about, bad: bad.map((one) => about + one) }
    texts.push(about + text)
  }
  if (tried.notInRust) texts.push("not in Rust")
  return { text: texts.join(", "), bad: [] }
}
