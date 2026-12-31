/**
 * Runs the same calls on two versions of the kernel's core, and compares what a program, the page and other Workers can see
 * of them. The first version is the measure, so nobody writes down what is right.
 */
import { differences, nextDifference, type Tables } from "../compared-tables.ts"
import { Left as FirstLeft, P } from "../../../kernel/tables/layout.ts"
import { Head, LoadField } from "../../../kernel/tables/store.ts"
import { processRow } from "../audit/processes.ts"
import { WORKER } from "../world.ts"
import type { Case } from "./case.ts"
import { withOwnEnd } from "../how-it-ends.ts"
import { type Left, type Seen, Side, type Version, waysOf } from "./side.ts"
import { finder, stopEverywhere } from "./stops.ts"

/** So much is said about one difference. */
const MOST_TOLD = 6

/** The first word that differs. */
function firstDifference(a: Int32Array, b: Int32Array): string | undefined {
  const at = nextDifference(a, b, 0, a.length)
  return at === a.length ? undefined : `at word ${at}: ${a[at]} and ${b[at]}`
}
/** What was asked of the disk, for a case that says that the versions ask for different things. */
function clearQuestions({ store, at }: Tables): void {
  store[Head.SYNC_WANT] = store[Head.SYNC_DONE]!
  for (let row = Head.LOADS; row < at.undo; row += LoadField.WORDS)
    store.fill(0, row, row + LoadField.ERRNO)
}
function differencesNow(sides: readonly [Side, Side], { waitsForSave }: Case): string[] {
  const [one, two] = sides.map((side) => side.seen()) as [Seen, Seen]
  if (waitsForSave) for (const { tables } of [one, two]) clearQuestions(tables)
  const inMemory = firstDifference(one.memory, two.memory)
  const inPipes = firstDifference(one.blocks, two.blocks)
  const [woken, wokenToo] = [one, two].map((seen) => seen.woken.join() || "nobody")
  const [changed, changedToo] = [one.hasChanged, two.hasChanged]
  return differences(one.tables, two.tables).concat(
    inMemory ? [`the program's memory ${inMemory}`] : [],
    inPipes ? [`what is in the pipes ${inPipes}`] : [],
    woken === wokenToo ? [] : [`woken were ${woken} and ${wokenToo}`],
    changed === changedToo ? [] : [`something new for the disk: ${changed} and ${changedToo}`],
  )
}
const brokenNow = (sides: readonly [Side, Side]): string[] =>
  sides.flatMap((side) => side.broken().map((text) => `${side.version.name}: ${text}`))
/** The call as it is, on both. */
async function compareWhole(sides: readonly [Side, Side], tried: Case): Promise<string[]> {
  const before = differencesNow(sides, tried).concat(brokenNow(sides))
  if (before.length > 0) return ["the preparations differ already"].concat(before)
  const expected = String(await sides[0].call())
  const { answer: told, bad } = await sides[1].callItself()
  const answer = String(told)
  const isSame = answer === expected
  const unequal = (isSame ? [] : [`the answers are ${expected} and ${answer}`]).concat(
    differencesNow(sides, tried),
  )
  if (tried.unlikeTypeScript === undefined) return bad.concat(unequal, brokenNow(sides))
  const isNeeded = unequal.length > 0
  return bad.concat(
    isNeeded ? [] : ["both cores do the same, so `unlikeTypeScript` can go"],
    brokenNow(sides),
  )
}

/** While Rust ends a process, its row says that all threads have left. In TypeScript it says that it is with this Worker. */
function asInTypeScript({ kernel, at }: Tables): void {
  for (let slot = 0; slot < at.processes; slot++) {
    const row = processRow(slot)
    if (kernel[row + P.FirstLeft] !== FirstLeft.AllThreads) continue
    kernel[row + P.FirstLeft] = FirstLeft.Nobody
    kernel[row + P.Worker] = WORKER
  }
}
/** The tables go to `room`, if there is some. */
function leftBy(side: Side, { waitsForSave, isDiskWokenByRust }: Case, room?: Tables): Left {
  const left = side.left(room)
  if (waitsForSave) clearQuestions(left.tables)
  asInTypeScript(left.tables)
  if (isDiskWokenByRust) left.tables.store[Head.DISK_IDLE] = 0
  asInTypeScript(left.tables)
  return left
}
function differencesAfter(a: Left, b: Left): string[] {
  const inTerminals = firstDifference(a.onTerminals, b.onTerminals)
  return differences(a.tables, b.tables, true).concat(
    inTerminals ? [`what is in the terminals ${inTerminals}`] : [],
  )
}
const isSame = (a: Left, b: Left): boolean => differencesAfter(a, b).length === 0
function brokenAt(side: Side, step: number): string[] {
  return side.brokenByStop().map((text) => `${side.version.name} stopped at step ${step}: ${text}`)
}

/**
 * Both are stopped at each of their steps. Whatever the second one leaves must be something that the first one can leave
 * too: the tables before the call, those after it, or one of a few between when the call is several changes.
 */
async function compareStops(sides: readonly [Side, Side], tried: Case): Promise<Compared> {
  const { isInPieces, ends } = tried
  const [one, two] = sides
  const { pid } = two.program.task
  const [name, other] = sides.map(({ version }) => version.name)
  const bad: string[] = []
  const known: Left[] = []
  const find = finder(isSame)
  let room: Tables | undefined
  const steps = await stopEverywhere(one, (step) => {
    bad.push(...brokenAt(one, step))
    const left = leftBy(one, tried, room)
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
    const left = leftBy(two, tried, room)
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
export async function compareCase(
  tried: Case,
  versions: readonly [Version, Version],
): Promise<Compared> {
  const texts: string[] = []
  // Each is stopped at each step.
  for (const { name, isDurable, isShared } of waysOf(tried)) {
    const make = (version: Version): Side => new Side(version, tried, isDurable, isShared)
    const sides = (): [Side, Side] => [make(versions[0]), make(versions[1])]
    const about = name === "" ? "" : `${name}: `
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
