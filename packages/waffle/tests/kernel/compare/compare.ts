/**
 * Runs the same calls on two versions of the kernel's core, and compares what a program, the page and other Workers can see
 * of them. The first version is the measure, so nobody writes down what is right.
 */
import { clearListHints, differences, nextDifference, type Tables } from "../compared-tables.ts"
import type { Case } from "./case.ts"
import { Ended } from "./program.ts"
import { withOwnEnd } from "../how-it-ends.ts"
import { Side, type Version } from "./side.ts"
import { finder, stopEverywhere } from "./stops.ts"

/** So much is said about one difference. */
const MOST_TOLD = 6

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
  return differences(one.tables(), two.tables()).concat(
    inMemory ? [`the program's memory ${inMemory}`] : [],
    inPipes ? [`what is in the pipes ${inPipes}`] : [],
    woken === wokenToo ? [] : [`woken were ${woken} and ${wokenToo}`],
    changed === changedToo ? [] : [`something new for the disk: ${changed} and ${changedToo}`],
  )
}
const brokenNow = (sides: readonly [Side, Side]): string[] =>
  sides.flatMap((side) => side.broken().map((text) => `${side.version.name}: ${text}`))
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
  const before = differencesNow(sides).concat(brokenNow(sides))
  if (before.length > 0) return ["the preparations differ already"].concat(before)
  const expected = String(await sides[0].call())
  const { answer, bad } = await callAndCheck(sides[1], tried)
  const isSame = answer === expected
  const unequal = (isSame ? [] : [`the answers are ${expected} and ${answer}`]).concat(
    differencesNow(sides),
  )
  if (tried.unlikeTypeScript === undefined) return bad.concat(unequal, brokenNow(sides))
  const isNeeded = unequal.length > 0
  return bad.concat(
    isNeeded ? [] : ["both cores do the same, so `unlikeTypeScript` can go"],
    brokenNow(sides),
  )
}

/** What a stop has left, once somebody else has looked after it. */
interface Left {
  readonly tables: Tables
  readonly onTerminals: Int32Array
}
/** The tables go to `room`, if there is some. */
function leftBy(side: Side, room?: Tables): Left {
  const tables = side.tables(room)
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
  const find = finder(isSame)
  let room: Tables | undefined
  const steps = await stopEverywhere(one, (step) => {
    bad.push(...brokenAt(one, step))
    const left = leftBy(one, room)
    const isNew = find(left, known) === undefined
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
  const findAllowed = finder(isSame)
  const others = await stopEverywhere(two, (step) => {
    bad.push(...brokenAt(two, step))
    const left = leftBy(two, room)
    room = left.tables
    if (isInPieces || findAllowed(left, allowed)) return bad.length === 0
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
/** `isShared`: the program has threads, so its memory is of the other kind. Each is stopped at each step. */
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
    // What a stop leaves differs then too. The written answers have what Rust leaves.
    if (tried.unlikeTypeScript !== undefined) continue
    const { text, bad } = await compareStops(sides(), tried)
    if (bad.length > 0) return { text: about, bad: bad.map((one) => about + one) }
    texts.push(about + text)
  }
  if (tried.notInRust) texts.push("not in Rust")
  if (tried.unlikeTypeScript !== undefined) texts.push(`differs: ${tried.unlikeTypeScript}`)
  return { text: texts.join(", "), bad: [] }
}
