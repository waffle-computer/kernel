/**
 * Runs a case on one core and tells what somebody can see of it, for the written answers in `answers/`: in lines for a reader, and
 * every word of it for `digests.ts`. Its Worker is also stopped at each step. Then everything is as before the call or as after it,
 * or as the written answer says.
 */
import { differences, type Tables } from "../compared-tables.ts"
import { G, MAX_WORKERS, P, ProcState, W, WORKER_BASE } from "../../../kernel/tables/layout.ts"
import { Head } from "../../../kernel/tables/store.ts"
import { ModuleRows } from "../core.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import type { Case } from "./case.ts"
import {
  beginning,
  type Both,
  callMade,
  isChanged,
  type Moment,
  Name,
  type OfWay,
  stateLeft,
  statesOf,
  type Unlike,
  unlikeIn,
} from "./digests.ts"
import { digestOfText, shortened } from "./look/bytes.ts"
import type { Before } from "./look/files.ts"
import { changesOf, type Look } from "./look/look.ts"
import { callIn } from "./look/results.ts"
import { see, type System, TO_SAVE } from "./look/see.ts"
import type { Answer, Program } from "./program.ts"
import { type Left, NOW, Side, THEN, type Version, type Way, WAYS, waysOf } from "./side.ts"
import { finder, stopEverywhere } from "./stops.ts"

/** What a case has shown, and which rules it broke. */
export interface Told {
  /** For a reader, who can't be told each word. */
  readonly lines: readonly string[]
  /** Everything else, for each way in which it runs. */
  readonly ways: readonly OfWay[]
  /** The world of every way before any preparation, also when this case doesn't run in all of them. */
  readonly beginnings: readonly Moment[]
  readonly bad: readonly string[]
  /** For the log. */
  readonly text: string
}
/** A case that makes the same call again and again has one line for it. More different ones than this have one digest together. */
const MOST_CALLS = 24
/** The users of `../world.ts`. */
export const USER_NAMES = ["root", "owner", "group", "stranger"] as const
const INDENT = "  "

const WORKERS = Array.from({ length: MAX_WORKERS }, (_, worker) => `Worker ${worker}`)
/** Who sleeps at which word. `base` is where the store begins. */
const bellsOf = (base: number): readonly (readonly [string, number])[] =>
  [
    ["the page for its terminals", G.ScreenWake],
    ["the disk Worker", base + Head.DISK_WAKE],
    ["the page for who has left", G.OverWake],
    ["the page for its servers", ModuleRows.NETWORK_BASE + ModuleRows.Network.Listeners],
  ].concat(
    Array.from({ length: ModuleRows.MAX_INOTIFY }, (_, i) => [
      "the page for changes of files",
      ModuleRows.INOTIFY_BASE + i * ModuleRows.Inotify.WORDS + ModuleRows.Inotify.PageWake,
    ]),
    WORKERS.map((name, worker) => [name, WORKER_BASE + worker * W.WORDS + W.Wake]),
  ) as [string, number][]

export class Scene {
  readonly side: Side
  private readonly before: Before
  private readonly slept: readonly number[]
  /** By the row and the number of a process. One that comes later is told by its number. */
  private readonly names = new Map<string, string>()
  /** Who had a row before the call, for those that are gone when they are woken. */
  private readonly whoWas = new Map<number, string>()
  constructor(version: Version, tried: Case, { isDurable, isShared }: Way) {
    this.side = new Side(version, tried, isDurable, isShared)
    const { world, task, children } = this.side.program
    const { tasks, kernel } = world
    const name = ({ slot }: Task, text: string): void => {
      const key = [slot, kernel.proc(slot, P.Pid)].join()
      if (!this.names.has(key)) this.names.set(key, text)
    }
    tasks.forEach((user, i) => name(user, USER_NAMES[i]!))
    children.forEach((child, i) => name(child, `child ${i + 1}`))
    name(task, "the caller")
    for (let slot = 0; slot < world.at.processes; slot++) {
      const who = this.whoIs(slot)
      if (who) this.whoWas.set(slot, `${who} (gone)`)
    }
    this.slept = this.bells()
    const [nextFile, nextInMemory] = [Head.NEXT_FILE, Head.NEXT_MEMORY_FILE].map(
      (word) => world.store[word]!,
    ) as [number, number]
    this.before = { prepared: THEN, called: NOW, nextFile, nextInMemory }
  }
  /** Words that count how often somebody was woken who is no process. */
  private bells(): readonly number[] {
    const { words, at } = this.side.program.world
    return bellsOf(at.base).map(([, word]) => words[word]!)
  }
  private nameOf(slot: number, pid: number): string | undefined {
    return this.names.get([slot, pid].join())
  }
  look(): System {
    return see(this.side.program.world, this.before, (slot, pid) => this.nameOf(slot, pid))
  }
  changesSince(look: Look): string[] {
    return changesOf(look, this.look().look)
  }
  /** Who may go on, by their names. */
  woken(slots: readonly number[]): string[] {
    const names = slots.map((slot) => this.whoIs(slot) ?? this.whoWas.get(slot))
    const free = names.filter((name) => name === undefined).length
    const rows = `${free} ${free === 1 ? "row" : "rows"} that nobody has`
    const now = this.bells()
    const bells = bellsOf(this.side.program.world.at.base)
      .filter((_, i) => now[i] !== this.slept[i])
      .map(([name]) => name)
    const others = bells.filter((name) => !WORKERS.includes(name))
    const workers = bells.filter((name) => WORKERS.includes(name))
    return names
      .filter((name) => name !== undefined)
      .concat(free === 0 ? [] : rows, others)
      .concat(workers.length === MAX_WORKERS ? "every Worker" : workers)
  }
  private whoIs(slot: number): string | undefined {
    const { kernel } = this.side.program.world
    if (kernel.proc(slot, P.State) === ProcState.Free) return undefined
    const row = kernel.homeOf(slot)
    const pid = kernel.proc(row, P.Pid)
    return `${this.nameOf(row, pid) ?? `process ${pid}`}${row === slot ? "" : "'s thread"}`
  }
}
type Plain = string | number | boolean | undefined
/** What a case has answered. */
function answerIn(answer: unknown): string {
  if (Array.isArray(answer)) return answer.join()
  return typeof answer === "object" ? JSON.stringify(answer) : `${answer as Plain}`
}
/** Calls that follow each other and do the same get one line. */
function shorten(calls: readonly string[]): string[] {
  const lines: string[] = []
  let count = 0
  calls.forEach((call, i) => {
    count++
    if (call === calls[i + 1]) return
    lines.push(count === 1 ? call : `${call} (${count} times)`)
    count = 0
  })
  if (lines.length <= MOST_CALLS) return lines
  const others = lines.slice(MOST_CALLS)
  const more = `and ${others.length} calls more #${digestOfText(others.join("\n"))}`
  return lines.slice(0, MOST_CALLS).concat(more)
}

/** What each call of a program answers and writes, and what the case makes of that. `after` hears of each call when it is over. */
export async function callsIn(
  program: Program,
  call: () => unknown,
  files: Parameters<typeof callIn>[4],
  after: (name: string, answer: Answer) => void = () => {},
): Promise<string[]> {
  const calls: string[] = []
  const answers: unknown[] = []
  program.around = (name, make) => {
    const memory = program.bytes.slice()
    const answer = make()
    answers.push(answer)
    after(name, answer)
    calls.push(callIn(name, answer, program, memory, files))
    return answer
  }
  const answer = await call()
  // Most cases are one call, which has said it already.
  const isSaid = answers.length === 1 && answer === answers[0]
  return shorten(calls).concat(
    isSaid || answer === undefined ? [] : `answers ${shortened(answerIn(answer))}`,
  )
}
interface Whole {
  readonly lines: readonly string[]
  readonly bad: readonly string[]
  readonly before: Both
  readonly after: Both
  /** What is in the one and not in the other. */
  readonly unlike: readonly Unlike[]
}
/** The call as it is. */
async function whole(scene: Scene): Promise<Whole> {
  const { side } = scene
  const [first, before] = [scene.look(), statesOf(side.seen(), side)]
  const made: string[] = []
  const hears = (name: string, answer: Answer): void => {
    made.push(callMade(name, answer, side.program))
  }
  let notItself: readonly string[] = []
  const call = async (): Promise<unknown> => {
    const { answer, bad } = await side.callItself()
    notItself = bad
    made.push(`all in all ${answerIn(answer)}`)
    return answer
  }
  const calls = await callsIn(side.program, call, first.files, hears)
  const seen = side.seen()
  const bad = notItself.concat(side.broken())
  // Nobody can tell what is in tables that break a rule.
  if (bad.length > 0) return { lines: calls, bad, before, after: before, unlike: [] }
  const after = statesOf(seen, side, made)
  const unlike = unlikeIn(before.now, after.now)
  const woken = scene.woken(seen.woken)
  const lines = calls.concat(
    woken.length === 0 ? [] : `wakes ${woken.join(" and ")}`,
    scene.changesSince(first.look),
  )
  // The disk Worker finds out by a number of its own. It is told when it doesn't say the same as the list.
  const isListed = lines.some((line) => line.startsWith(TO_SAVE))
  if (seen.hasChanged !== isListed)
    lines.push(`${isListed ? "does not tell" : "tells"} the disk that something has changed`)
  if (lines.length === 0) lines.push(isChanged(unlike) ? UNTOLD : NOTHING)
  return { lines, bad, before, after, unlike }
}
/** Said too, or nobody could tell it from an answer that got lost. */
const NOTHING = "changes nothing"
const UNTOLD = "changes something else, which no line tells"

/** What has changed so far in a state, as somebody sees it. */
interface Known {
  readonly left: Left
  readonly lines: readonly string[]
}
const isSame = (a: Left, b: Left): boolean =>
  a.onTerminals.join() === b.onTerminals.join() &&
  differences(a.tables, b.tables, true).length === 0
/** Two states that are not the same have to be told apart. */
function linesOf(state: Known, known: readonly Known[]): readonly string[] {
  const text = state.lines.join("\n")
  const isTwin = known.some(({ lines }) => lines.join("\n") === text)
  return isTwin ? state.lines.concat(OTHERWISE) : state.lines
}
const OTHERWISE = "something else, which no line tells"

interface Stopped {
  /** What the states between the one before and the one after have changed so far. */
  readonly between: readonly (readonly string[])[]
  readonly moments: readonly Moment[]
  readonly steps: number
  readonly bad: readonly string[]
}
/** A stop at each step, and then somebody else looks after it. `whole` is how it goes without a stop. */
async function stopped(scene: Scene, { isInPieces }: Case, whole: Whole): Promise<Stopped> {
  const { side } = scene
  const begin = side.keep()
  await side.mend()
  const { look } = scene.look()
  const looks = (left: Left): Known => ({ left, lines: scene.changesSince(look) })
  const known: Known[] = [looks(side.left())]
  side.putBack(begin)
  await side.callStepped(() => {})
  await side.mend()
  known.push(looks(side.left()))
  side.putBack(begin)
  const find = finder<Known>((one, two) => isSame(one.left, two.left))
  const between: (readonly string[])[] = []
  const bad: string[] = []
  let room: Tables | undefined
  const steps = await stopEverywhere(side, (step) => {
    bad.push(...side.brokenByStop().map((text) => `stopped at step ${step}: ${text}`))
    if (bad.length > 0) return false
    if (isInPieces) return true
    const left = side.left(room)
    room = left.tables
    if (find({ left, lines: [] }, known)) return true
    const state = looks(left)
    between.push(linesOf(state, known))
    known.push(state)
    room = undefined
    return true
  })
  return {
    between,
    moments: momentsOf(known, whole),
    steps,
    bad: steps === 0 ? bad.concat(unstoppable(known)) : bad,
  }
}
/** What was there before and what the call has left should stay as it is, and all else is no longer as at first. */
function momentsOf(known: readonly Known[], { before, after }: Whole): Moment[] {
  const [first, last, ...between] = known.map(({ left }) => left)
  const begin = stateLeft(first!)
  const end = stateLeft(last!)
  const ends: Moment[] = [
    { name: Name.STOPPED_BEFORE, unlike: unlikeIn(before.left, begin) },
    { name: Name.STOPPED_AFTER, unlike: unlikeIn(after.left, end) },
  ]
  return ends.concat(
    between.map((left, i) => ({
      name: `${Name.STOPPED_BETWEEN} ${i + 1}`,
      unlike: unlikeIn(begin, stateLeft(left, end)),
    })),
  )
}
/** Somebody who changes something does that in steps. */
const unstoppable = ([before, after]: readonly Known[]): string[] =>
  isSame(before!.left, after!.left) ? [] : ["it changes something and cannot be stopped"]
interface ToldOnce {
  readonly lines: readonly string[]
  /** What can be left behind by a Worker that ends in the call. */
  readonly between: readonly string[]
  readonly moments: readonly Moment[]
  readonly bad: readonly string[]
  readonly text: string
}
async function runWay(version: Version, tried: Case, way: Way): Promise<ToldOnce> {
  const began = beginsWith(version, way)
  const scene = new Scene(version, tried, way)
  // First, because the call or whoever looks after it may take away what is wrong.
  const unfit = scene.side.broken().map((text) => `the preparation: ${text}`)
  if (unfit.length > 0) return { lines: [], between: [], moments: [], bad: unfit, text: "" }
  const all = await whole(scene)
  const { lines, bad, before, unlike } = all
  if (bad.length > 0) return { lines, between: [], moments: [], bad, text: "" }
  const later = await stopped(new Scene(version, tried, way), tried, all)
  const moments: Moment[] = [
    { name: Name.BEFORE, unlike: unlikeIn(began.state.now, before.now) },
    { name: Name.AFTER, unlike },
  ]
  return {
    lines,
    between: inOrder(later.between),
    moments: moments.concat(later.moments),
    bad: later.bad,
    text: `${later.steps} steps`,
  }
}
interface Beginning {
  readonly state: Both
  readonly moment: Moment
}
/** It is the same for all cases, and to make a world takes a while. */
const beginnings = new WeakMap<Version, Map<string, Beginning>>()
function beginsWith(version: Version, { name, isDurable, isShared }: Way): Beginning {
  const known = beginnings.get(version) ?? new Map<string, Beginning>()
  beginnings.set(version, known)
  const found = known.get(name)
  if (found) return found
  const side = new Side(version, { call: () => undefined }, isDurable, isShared)
  const state = statesOf(side.seen(), side)
  const made: Beginning = { state, moment: beginning(name, state) }
  known.set(name, made)
  return made
}
/** Each state between has mostly what the one before had and something more, so only that is told. */
function inOrder(states: readonly (readonly string[])[]): string[] {
  const told = states.map((state, i) => {
    const before = states[i - 1] ?? []
    const isMore = i > 0 && before.every((line) => state.includes(line))
    const more = isMore ? state.filter((line) => !before.includes(line)) : state
    return `${isMore ? "or also" : "may stop with"}: ${more.join("; ")}`
  })
  return told.filter((line, i) => line !== told[i - 1])
}
/** What another way has in place of these lines, and what it has beside them. */
function instead(name: string, plain: readonly string[], others: readonly string[]): string[] {
  const gone = plain.filter((line) => !others.includes(line)).map((line) => `- ${line}`)
  const more = others.filter((line) => !plain.includes(line)).map((line) => `+ ${line}`)
  if (gone.length + more.length === 0) return []
  return [`${name}:`].concat(gone.concat(more).map((line) => INDENT + line))
}
export async function tell(tried: Case, version: Version): Promise<Told> {
  const ways = waysOf(tried)
  const found: ToldOnce[] = []
  const nothing = { lines: [], ways: [], beginnings: [] }
  for (const way of ways) {
    const told = await runWay(version, tried, way)
    if (told.bad.length > 0)
      return { ...nothing, ...wrongIn(found.length === 0 ? "" : way.name, told) }
    found.push(told)
  }
  const [first, ...others] = found.map(({ lines, between }) => lines.concat(between))
  const more = others.flatMap((lines, i) => instead(ways[i + 1]!.name, first!, lines))
  return {
    lines: first!.concat(more),
    ways: found.map(({ moments }, i) => ({
      way: ways[i]!.name,
      moments,
      isInPieces: tried.isInPieces ?? false,
    })),
    beginnings: WAYS.map((way) => beginsWith(version, way).moment),
    bad: [],
    text: found.map(({ text }, i) => `${i === 0 ? "" : ways[i]!.name} ${text}`.trim()).join(", "),
  }
}
const wrongIn = (way: string, { bad, text }: ToldOnce): Pick<Told, "bad" | "text"> => ({
  bad: way === "" ? bad : bad.map((one) => `${way}: ${one}`),
  text,
})
