/**
 * Runs a case on one core and tells what somebody can see of it, for the written answers in `answers/`. Its Worker is also stopped
 * at each step. Then everything is as before the call or as after it, or as the written answer says.
 */
import { clearListHints, differences, type Tables } from "../compared-tables.ts"
import type { Case } from "./case.ts"
import { shortened } from "./look/bytes.ts"
import { onlyInTables } from "./look/fields.ts"
import type { Before } from "./look/files.ts"
import { changesOf } from "./look/look.ts"
import { callIn } from "./look/results.ts"
import { see, type System, TO_SAVE } from "./look/see.ts"
import { comparable, NOW, Side, THEN, type Version } from "./side.ts"
import {
  G,
  Head,
  MAX_WORKERS,
  ModuleRows,
  P,
  ProcState,
  type Task,
  W,
  WORKER_BASE,
} from "../core.ts"
import type { Program } from "./program.ts"
import { finder, stopEverywhere } from "./stops.ts"

/** What a case has shown, and which rules it broke. */
export interface Told {
  readonly lines: readonly string[]
  readonly bad: readonly string[]
  /** For the log. */
  readonly text: string
}
/** A case that makes the same call again and again has one line for it. More different ones than this are only counted. */
const MOST_CALLS = 24
/** The users of `../world.ts`. */
export const USER_NAMES = ["root", "owner", "group", "stranger"] as const
const INDENT = "  "

/** One way in which a case runs, and what it is called in the answers. */
interface Way {
  readonly name: string
  readonly isDurable: boolean
  readonly isShared: boolean
}
const PLAIN: Way = { name: "", isDurable: false, isShared: false }
const BESIDE: readonly Way[] = [
  { name: "with threads", isDurable: false, isShared: true },
  { name: "with a disk", isDurable: true, isShared: false },
]
export const WAYS: readonly Way[] = [PLAIN].concat(BESIDE)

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
  /** Who may go on, by their names. */
  woken(): string[] {
    const slots = this.side.wokenSlots()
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
  return lines.slice(0, MOST_CALLS).concat(`and ${lines.length - MOST_CALLS} calls more`)
}

/** What each call of a program answers and writes, and what the case makes of that. */
export async function callsIn(
  program: Program,
  call: () => unknown,
  files: Parameters<typeof callIn>[4],
): Promise<string[]> {
  const calls: string[] = []
  const answers: unknown[] = []
  program.around = (name, make) => {
    const memory = program.bytes.slice()
    const answer = make()
    answers.push(answer)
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
/** The call as it is. */
async function whole(scene: Scene): Promise<{ lines: string[]; bad: readonly string[] }> {
  const { side } = scene
  const before = scene.look()
  const calls = await callsIn(side.program, () => side.call(), before.files)
  const after = scene.look()
  const woken = scene.woken()
  const lines = calls.concat(
    woken.length === 0 ? [] : `wakes ${woken.join(" and ")}`,
    changesOf(before.look, after.look),
  )
  if (side.isDurable && side.hasChanged() && !lines.some((line) => line.startsWith(TO_SAVE)))
    lines.push("tells the disk that something has changed")
  return { lines, bad: side.broken() }
}

interface Left {
  readonly tables: Tables
  readonly onTerminals: string
}
/** What has changed so far in a state, as somebody sees it. */
interface Known {
  readonly left: Left
  readonly lines: readonly string[]
}
function leftBy(side: Side, room?: Tables): Left {
  const tables = comparable(side.live, room)
  clearListHints(tables)
  return { tables, onTerminals: side.onTerminals().join() }
}
const isSame = (a: Left, b: Left): boolean =>
  a.onTerminals === b.onTerminals && differences(a.tables, b.tables, true).length === 0
/** When it looks like another state, the words of the tables tell what is different. */
function linesOf(state: Known, known: readonly Known[]): readonly string[] {
  const twin = known.find(({ lines }) => lines.join("\n") === state.lines.join("\n"))
  if (!twin) return state.lines
  const words = onlyInTables(twin.left.tables, state.left.tables)
  return state.lines.concat(`${ONLY_IN_TABLES}${words.join(", ") || "bytes of a terminal"}`)
}
const ONLY_IN_TABLES = "only in the tables: "

/**
 * A stop at each step, and then somebody else looks after it. Answers what the states between the one before and the one after
 * have changed so far.
 */
async function stopped(
  scene: Scene,
  { isInPieces }: Case,
): Promise<{ between: (readonly string[])[]; steps: number; bad: readonly string[] }> {
  const { side } = scene
  const begin = side.keep()
  await side.mend()
  const first = scene.look().look
  const looks = (left: Left): Known => ({ left, lines: changesOf(first, scene.look().look) })
  const known: Known[] = [{ left: leftBy(side), lines: [] }]
  side.putBack(begin)
  await side.callStepped(() => {})
  await side.mend()
  known.push(looks(leftBy(side)))
  side.putBack(begin)
  const find = finder<Known>((one, two) => isSame(one.left, two.left))
  const between: (readonly string[])[] = []
  const bad: string[] = []
  let room: Tables | undefined
  const steps = await stopEverywhere(side, (step) => {
    bad.push(...side.broken().map((text) => `stopped at step ${step}: ${text}`))
    if (bad.length > 0) return false
    if (isInPieces) return true
    const left = leftBy(side, room)
    room = left.tables
    if (find({ left, lines: [] }, known)) return true
    const state = looks(left)
    between.push(linesOf(state, known))
    known.push(state)
    room = undefined
    return true
  })
  return { between, steps, bad: steps === 0 ? bad.concat(unstoppable(known)) : bad }
}
/** Somebody who changes something does that in steps. */
const unstoppable = ([before, after]: readonly Known[]): string[] =>
  isSame(before!.left, after!.left) ? [] : ["it changes something and cannot be stopped"]
interface ToldOnce extends Told {
  /** What can be left behind by a Worker that ends in the call. */
  readonly between: readonly string[]
}
async function runWay(version: Version, tried: Case, way: Way): Promise<ToldOnce> {
  const { lines, bad } = await whole(new Scene(version, tried, way))
  if (bad.length > 0 || hasNoStops(way, tried)) return { lines, bad, text: "", between: [] }
  const { between, steps, bad: later } = await stopped(new Scene(version, tried, way), tried)
  return { lines, bad: later, text: `${steps} steps`, between: inOrder(between) }
}
/** Each state between has mostly what the one before had and something more, so only that is told. */
function inOrder(states: readonly (readonly string[])[]): string[] {
  const told = states.map((state, i) => {
    const before = (states[i - 1] ?? []).filter((line) => !line.startsWith(ONLY_IN_TABLES))
    const isMore = i > 0 && before.every((line) => state.includes(line))
    const more = isMore ? state.filter((line) => !before.includes(line)) : state
    return `${isMore ? "or also" : "may stop with"}: ${more.join("; ")}`
  })
  return told.filter((line, i) => line !== told[i - 1])
}
/** Threads change what a call does with its files, and nothing about how it is cut off. */
const hasNoStops = ({ isShared }: Way, { needsThreads }: Case): boolean => isShared && !needsThreads
/** What another way has in place of these lines, and what it has beside them. */
function instead(name: string, plain: readonly string[], others: readonly string[]): string[] {
  const gone = plain.filter((line) => !others.includes(line)).map((line) => `- ${line}`)
  const more = others.filter((line) => !plain.includes(line)).map((line) => `+ ${line}`)
  if (gone.length + more.length === 0) return []
  return [`${name}:`].concat(gone.concat(more).map((line) => INDENT + line))
}
export async function tell(tried: Case, version: Version): Promise<Told> {
  const [first, ways] = tried.needsThreads ? [BESIDE[0]!, []] : [PLAIN, BESIDE]
  const plain = await runWay(version, tried, first)
  if (plain.bad.length > 0) return plain
  let lines = plain.lines.concat(plain.between)
  const texts = [plain.text]
  for (const way of ways) {
    const { lines: others, between, bad, text } = await runWay(version, tried, way)
    if (bad.length > 0) return { lines, bad: bad.map((one) => `${way.name}: ${one}`), text }
    const same = hasNoStops(way, tried) ? plain.between : between
    lines = lines.concat(instead(way.name, plain.lines.concat(plain.between), others.concat(same)))
    if (text) texts.push(`${way.name} ${text}`)
  }
  return { lines, bad: [], text: texts.join(", ") }
}
