/**
 * Runs the same calls on two versions of the kernel's core, and compares what a program, the page and other Workers can see
 * of them. The first version is the measure, so nobody writes down what is right.
 */
import {
  clearListHints,
  copyInto,
  copyOf,
  differences,
  nextDifference,
  type Tables,
} from "../world.ts"
import type { Case } from "./case.ts"
import { Ended } from "./program.ts"
import { withOwnEnd } from "../how-it-ends.ts"
import { comparable, Side, type Version } from "./side.ts"

/** So much is said about one difference. */
const MOST_TOLD = 6
const NOT_BEGUN = -1
class Stopped extends Error {}

/** The first word that differs. */
function firstDifference(a: Int32Array, b: Int32Array): string | undefined {
  const at = nextDifference(a, b, 0, a.length)
  return at === a.length ? undefined : `at word ${at}: ${a[at]} and ${b[at]}`
}
/** Of a program's memory, which is whole pages. */
const wordsOf = ({ program }: Side): Int32Array => new Int32Array(program.bytes.buffer)
function differencesNow(sides: readonly [Side, Side]): string[] {
  const [one, two] = sides
  const inMemory = firstDifference(wordsOf(one), wordsOf(two))
  const inPipes = firstDifference(one.blocks(), two.blocks())
  const [woken, wokenToo] = [one.woken(), two.woken()]
  const [changed, changedToo] = [one.hasChanged(), two.hasChanged()]
  return differences(comparable(one.live), comparable(two.live)).concat(
    inMemory ? [`the program's memory ${inMemory}`] : [],
    inPipes ? [`what is in the pipes ${inPipes}`] : [],
    woken === wokenToo ? [] : [`woken were ${woken} and ${wokenToo}`],
    changed === changedToo ? [] : [`something new for the disk: ${changed} and ${changedToo}`],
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

/** Makes the call up to one of its steps, where its Worker ends. False when it was over before. `relic` is room for the tables. */
async function endAt(side: Side, step: number, relic: Tables): Promise<boolean> {
  const { live } = side
  let left = step
  // A Worker that is ended leaves the tables as they are. One that throws may still tidy up, so they are kept.
  let isLeft = false
  try {
    await side.callStepped(() => {
      if (left-- > 0) return
      if (!isLeft) copyInto(relic, live)
      isLeft = true
      throw new Stopped()
    })
    return false
  } catch (error) {
    if (!(error instanceof Stopped) || !isLeft) throw error
    copyInto(live, relic)
    return true
  }
}
/**
 * Hands over the tables after a stop at each step, as the next Worker finds them once it has the lock. The first ones are
 * those without the call, and the last ones those after all of it. Answers how many steps there are. `look` says whether to
 * go on.
 */
async function stopEverywhere(side: Side, look: (step: number) => boolean): Promise<number> {
  const [putBack, relic] = [side.keep(), copyOf(side.live)]
  await side.mend()
  if (!look(NOT_BEGUN)) return 0
  for (let step = 0; ; step++) {
    putBack()
    const isOver = !(await endAt(side, step, relic))
    await side.mend()
    if (!look(step) || isOver) return step
  }
}
/** What a stop has left, once somebody else has looked after it. */
interface Left {
  readonly tables: Tables
  readonly onTerminals: Int32Array
}
/** The tables go to `room`, if there is some. */
function leftBy(side: Side, room?: Tables): Left {
  const tables = comparable(side.live, room)
  clearListHints(tables)
  return { tables, onTerminals: side.onTerminals() }
}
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
async function compareStops(
  sides: readonly [Side, Side],
  { isInPieces, ends }: Case,
): Promise<Compared> {
  const [one, two] = sides
  const { pid } = two.program.task
  const [name, other] = sides.map(({ version }) => version.name)
  const bad: string[] = []
  const known: Left[] = []
  let room: Tables | undefined
  const steps = await stopEverywhere(one, (step) => {
    bad.push(...brokenAt(one, step))
    const left = leftBy(one, room)
    const isNew = !known.some((state) => isSame(left, state))
    if (isNew) known.push(left)
    room = isNew ? undefined : left.tables
    return bad.length === 0
  })
  if (bad.length > 0) return { text: "", bad }
  const allowed =
    ends === undefined
      ? known
      : known.concat(
          known.map(({ tables, onTerminals }) => ({
            tables: withOwnEnd(tables, pid, ends),
            onTerminals,
          })),
        )
  const others = await stopEverywhere(two, (step) => {
    bad.push(...brokenAt(two, step))
    const left = leftBy(two, room)
    room = left.tables
    if (isInPieces || allowed.some((state) => isSame(left, state))) return bad.length === 0
    const all = allowed.map((state) => differencesAfter(left, state))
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
/**
 * `isShared`: the program has threads, so its memory is of the other kind. Both kinds are stopped at each step, one of them
 * without a disk and the other one with it, because the stops take most of the time.
 */
const WAYS = [
  { isDurable: false, isShared: false, stops: false },
  { isDurable: false, isShared: true, stops: true },
  { isDurable: true, isShared: false, stops: true },
] as const
export async function compareCase(
  tried: Case,
  versions: readonly [Version, Version],
): Promise<Compared> {
  const texts: string[] = []
  const ways = WAYS.filter(({ isShared }) => isShared || !tried.needsThreads)
  for (const { isDurable, isShared, stops } of ways) {
    const make = (version: Version): Side => new Side(version, tried, isDurable, isShared)
    const sides = (): [Side, Side] => [make(versions[0]), make(versions[1])]
    const about = `${isDurable ? "with a disk: " : ""}${isShared ? "with threads: " : ""}`
    const whole = await compareWhole(sides(), tried)
    if (whole.length > 0) return { text: about, bad: whole.map((text) => about + text) }
    if (!stops) continue
    const { text, bad } = await compareStops(sides(), tried)
    if (bad.length > 0) return { text: about, bad: bad.map((one) => about + one) }
    texts.push(about + text)
  }
  if (tried.notInRust) texts.push("not in Rust")
  return { text: texts.join(", "), bad: [] }
}
