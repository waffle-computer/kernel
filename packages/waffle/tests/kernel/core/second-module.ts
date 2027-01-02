/**
 * A second module of the kernel on the same tables, `crates/kernel/checks`: it repairs what the first one left half done, and the
 * first one what it left. It takes the lock from somebody who is gone, and writes a text. In a process: `LAB_CORE=rust-checked bun packages/waffle/tests/kernel/core/second-module.ts`.
 */
import { AREA } from "../../../kernel/core/area.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import { noteWaiter } from "../../../kernel/tables/lock.ts"
import { Answer, Caller } from "../../../kernel/core/shared-numbers.ts"
import { addressesOf, areaOf } from "../../../kernel/core/tables.ts"
import { fileNow, sharedNow } from "../../../store/clock.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Fate, repair, stopEverywhere, STOPS } from "../../../../../lab/combined/core/stops.ts"
import {
  DiskState,
  Head,
  IS_RETIRED,
  LOCK_WAITERS,
  ownerWord,
} from "../../../kernel/tables/store.ts"
import { Errno } from "../../../kernel/tables/files.ts"
import { G, P, WorkerState } from "../../../kernel/tables/layout.ts"
import { AT_CWD, broken, newWorker, OTHER, stopClock, WORKER, type World } from "../world.ts"
import { coreFile } from "./files.ts"
import { transparent } from "./sim.ts"
import { checkStores, forgetsReaders, readSites, saveReached, strayStores } from "./store-check.ts"
import { chooseCore, COUNTS, memories, settledWord, stateOf } from "./version.ts"

interface Checks {
  /** Repairs what the Worker `gone` left, and gives its lock back. How many words it put back, minus the number of a finished change, or `NOT_THEIRS`. */
  take_over(worker: number, gone: number): number
  /** Changes `G.Demand`, and stops with the lock. */
  stop_half_way(worker: number, value: number): number
  /** Gives the uppermost directory the rights `first` and then `second`, in two steps of one change. The second ends as `Ending` says. */
  two_steps(worker: number, first: number, second: number, how: Ending): number
  /** The first step alone, ended with the wrong savepoint, and then the change is refused. */
  step_while_open(worker: number, first: number): number
  /** Every process as a line on the stage. How many bytes that is stands in `more`. */
  processes(caller: number): number
  /** A text with parts of these lengths. How long it is then. */
  endless_text(worker: number, first: number, second: number): number
}
/** The numbers of `ending` in the module. */
enum Ending {
  WHOLE = 0,
  REFUSED = 1,
  /** The Worker ends with the lock. */
  GONE = 2,
}
/** The lock is somebody else's by now. */
const NOT_THEIRS = -(2 ** 31)
/** Whoever looks after a Worker that is gone. */
const TAKER = OTHER + 1

stopClock()
await chooseCore(process.env.LAB_CORE, coreFile)
await checkStores(process.env.LAB_CORE)
const module = await WebAssembly.compile(await coreFile("plain/checks.wasm"))
/** The same with a pause before each access that others could notice. */
const paused = await WebAssembly.compile(await coreFile("checked/checks.wasm"))
const nothing = (): void => {}
function instanceOf(
  { kernel: { memory }, at }: World,
  code: WebAssembly.Module,
  worker: number,
  before = nothing,
  look = (_site: number, _address: number): void => {},
): Checks {
  const tables = memories.get(memory)!
  const { exports } = new WebAssembly.Instance(code, {
    kernel: { memory: tables.tables },
    at: addressesOf(tables, at, worker),
    host: {
      now: fileNow,
      moment: sharedNow,
      of_wall: (ms: number) => ms,
      woken: nothing,
      ring: nothing,
      notes: nothing,
      spend: nothing,
      closed: nothing,
    },
    sim: {
      ...transparent(tables.tables, before),
      pause: (site: number, address: number) => {
        look(site, address)
        before()
      },
    },
  })
  return exports as unknown as Checks
}
/** The instances of each Worker on the same tables, by its number. */
const known = new WeakMap<SharedArrayBuffer, Map<number, Checks>>()
function checksOf(world: World, worker = WORKER): Checks {
  const { memory } = world.kernel
  const all = known.get(memory) ?? new Map<number, Checks>()
  known.set(memory, all)
  const checks = all.get(worker) ?? instanceOf(world, module, worker)
  all.set(worker, checks)
  return checks
}

const wrong: string[] = []
const equal = (what: string, got: unknown, want: unknown): void => {
  if (got !== want) wrong.push(`${what}: ${String(got)} instead of ${String(want)}`)
}
/** The word that a Worker changes before it stops, and what it says then. Nothing else uses it here. */
const CHANGED = 77
const demandOf = ({ world }: Hand): number => world.words[G.Demand]!
const coreOf = ({ kernel }: World): RustCore => {
  if (!kernel.core) throw new Error("this Worker has no core in Rust")
  return kernel.core as RustCore
}
/** The module stops at an instruction of its own. An access outside the memory is another trap, and has another text. */
const TRAP = "a trap"
const IS_TRAP = /^unreachable/i
/** What a call answers, or how it stops. An error that is no trap is none of the module. */
function endOf(call: () => number): number | string {
  try {
    return call()
  } catch (error) {
    if (!(error instanceof WebAssembly.RuntimeError)) throw error
    return IS_TRAP.test(error.message) ? TRAP : error.message
  }
}
/** The Worker ends in the middle of a change, with the lock. */
function leaveHalfWay({ world }: Hand, worker = WORKER, checks = checksOf(world, worker)): void {
  equal(
    `Worker ${worker} ends half way`,
    endOf(() => checks.stop_half_way(worker, CHANGED)),
    TRAP,
  )
}
interface Left {
  readonly lock: number
  readonly undo: number
  readonly demand: number
}
/** Who has the lock and whether somebody waits for it, what is left to undo, and the word. */
function looksLike(what: string, h: Hand, { lock, undo, demand }: Left): void {
  const { store } = h.world
  equal(`${what}: the lock`, store[Head.LOCK], lock)
  equal(`${what}: words to undo`, store[Head.UNDO], undo)
  equal(`${what}: the word`, demandOf(h), demand)
}
/** Nobody has the lock, and the tables are right. The look takes the lock too, and would wait for good for one that never comes back. */
function isWhole(what: string, world: World): boolean {
  const lock = world.store[Head.LOCK]
  equal(`${what}: the lock`, lock, 0)
  if (lock !== 0) return false
  equal(`${what}: the tables`, broken(world).join(), "")
  return true
}
/** The next one gets the lock for a change of files, through this module and through the kernel's. */
function goesOn(what: string, { world, task }: Hand, worker = TAKER): void {
  if (!isWhole(what, world)) return
  let hadLock = false
  const { two_steps } = instanceOf(world, paused, worker, () => {
    hadLock ||= world.lockHolder === worker + 1
  })
  const answer = endOf(() => two_steps(worker, 0o711, 0o755, Ending.WHOLE))
  equal(`${what}: the next change`, answer, Answer.DONE)
  equal(`${what}: the next one had the lock`, hadLock, true)
  const judge = newWorker(world.kernel.memory, world.at, OTHER, world.tasks)
  equal(`${what}: a new directory`, judge.by.mkdir(task, AT_CWD, "/open/next", 0o755), 0)
  equal(`${what}: its rights`, judge.root.look("/open/next").mode & 0o777, 0o755)
  isWhole(`${what}, after that`, judge)
}

/** Wherever a Worker stops in the middle of a call, this module repairs the tables, and nobody else had to. */
let [undone, finished] = [0, 0]
repair.with = (judge, gone) => {
  const { words } = judge
  const before = COUNTS.map((count) => words[count]!)
  const states = stateOf(gone)
  const lived = states.map((state) => settledWord(judge, state))
  const count = checksOf(judge, OTHER).take_over(OTHER, gone)
  const settled = Math.max(0, count)
  const counted = COUNTS.map((each, i) => words[each]! - before[i]!)
  equal("what it counts", counted.join(), [1, Math.min(1, settled), settled].join())
  // They are for the reports, and no part of what the call has left.
  for (const [i, each] of COUNTS.entries()) words[each] = before[i]!
  for (const [i, state] of states.entries()) {
    equal("the Worker is gone", words[state], WorkerState.Dead)
    words[state] = lived[i]!
  }
  equal("somebody else has the lock", count === NOT_THEIRS, false)
  if (count > 0) undone++
  if (count < 0) finished++
  // Only a look: another repair would hide what this module has left out.
  equal("words that are left to undo", judge.store[Head.UNDO], 0)
}
const { steps, bad } = stopEverywhere(STOPS)
wrong.push(...bad)
if (undone === 0 || finished === 0)
  wrong.push(`it undid ${undone} changes and finished ${finished}`)

/** It ends with the lock and a change of its own, and the kernel's module repairs that, with nothing done in TypeScript before. */
for (const [build, code] of Object.entries({ plain: module, paused })) {
  const h = new Hand(false)
  const { world } = h
  const before = demandOf(h)
  const what = `the kernel after the ${build} module`
  leaveHalfWay(h, OTHER, instanceOf(world, code, OTHER))
  looksLike(`${what}, stopped`, h, { lock: OTHER + 1, undo: 1, demand: CHANGED })
  noteWaiter(world.store)
  const waitedFor = (OTHER + 1) | LOCK_WAITERS
  looksLike(`${what}, waited for`, h, { lock: waitedFor, undo: 1, demand: CHANGED })
  equal(`${what}: words put back`, coreOf(world).takeOver(OTHER), 1)
  looksLike(`${what}, repaired`, h, { lock: 0, undo: 0, demand: before })
  equal(`${what}: once more`, coreOf(world).takeOver(OTHER), undefined)
  goesOn(what, h)
}
/**
 * Not between two modules: TypeScript reads the list that the module has written. A host does so when it waits for the lock that it
 * has still itself, and has no instance of the kernel's module.
 */
{
  const h = new Hand(false)
  const { kernel, words } = h.world
  const [before, undone] = [demandOf(h), words[G.WordsUndone]!]
  const what = "the host in TypeScript"
  leaveHalfWay(h)
  looksLike(`${what}, stopped`, h, { lock: WORKER + 1, undo: 1, demand: CHANGED })
  kernel.core = undefined
  kernel.awaitLock()
  looksLike(`${what}, repaired`, h, { lock: 0, undo: 0, demand: before })
  equal(`${what}: words put back`, words[G.WordsUndone]! - undone, 1)
  goesOn(what, h)
}
/** What others may do to the lock of a Worker that is gone, while somebody takes it over. */
interface Meeting {
  /** How the Worker ends, with the lock. */
  leave(h: Hand): void
  /** What somebody else does then. */
  meet(h: Hand): void
  /** What has to be true if they were in time. */
  after(h: Hand, answer: number, before: number): void
}
function throws(act: () => void): boolean {
  try {
    act()
    return false
  } catch (error) {
    if (!(error instanceof RangeError)) throw error
    return true
  }
}
const MEETINGS: Readonly<Record<string, Meeting>> = {
  "one who waited takes the lock from a Worker that was told to stop, and begins a change": {
    leave({ world: { words, at } }) {
      words[at.base + Head.RETIRED + WORKER + 1] = 1
      words[at.base + Head.LOCK] = WORKER + 1
    },
    meet(h) {
      // Its host waits, and its module makes the change once the lock is free.
      h.other.kernel.awaitLock()
      leaveHalfWay(h, OTHER)
    },
    after(h, answer, before) {
      equal("the answer", answer, NOT_THEIRS)
      looksLike("the one who waited", h, { lock: OTHER + 1, undo: 1, demand: CHANGED })
      coreOf(h.other).abandon()
      looksLike("the one who waited takes it back", h, { lock: 0, undo: 0, demand: before })
    },
  },
  "one who waits says so in the word of the lock": {
    leave: leaveHalfWay,
    meet: ({ world: { words, at } }) => void Atomics.or(words, at.base + Head.LOCK, LOCK_WAITERS),
    after(h, answer, before) {
      equal("words put back", answer, 1)
      equal("the word", demandOf(h), before)
    },
  },
}
/** Lets them meet right before one access after the other. Answers how often they were in time. */
function meetEverywhere(name: string, { leave, meet, after }: Meeting): number {
  let times = 0
  let isOver = false
  for (let at = 0; !isOver; at++) {
    const h = new Hand(false)
    const { mutex } = h.world.kernel
    const before = demandOf(h)
    leave(h)
    let left = at
    let hasMet = false
    const { take_over } = instanceOf(h.world, paused, TAKER, () => {
      if (left-- !== 0 || mutex.holder !== WORKER + 1) return
      meet(h)
      hasMet = true
    })
    const answer = take_over(TAKER, WORKER)
    isOver = left >= 0
    if (hasMet) after(h, answer, before)
    if (hasMet) times++
    else equal("without them", answer === NOT_THEIRS, false)
    // The Worker that is gone may not take the lock any more, so another one looks at the tables.
    const judge = newWorker(h.world.kernel.memory, h.world.at, OTHER, h.world.tasks)
    isWhole(`${name}, at access ${at}`, judge)
  }
  return times
}
const met = Object.entries(MEETINGS).map(([name, meeting]) => meetEverywhere(name, meeting))
// Before the look at the lock, and between that and the swap.
for (const times of met) equal("they were in time", times, 2)

/** Whoever is at work under the lock keeps it at every step of its change, and finishes that, while another one looks for a Worker that is gone. */
{
  const [FIRST, SECOND] = [0o755, 0o711]
  const h = new Hand(false)
  const { world } = h
  const what = "one at work"
  let looks = 0
  const { two_steps } = instanceOf(world, paused, OTHER, () => {
    if (world.lockHolder !== OTHER + 1) return
    looks++
    const answer = checksOf(world, TAKER).take_over(TAKER, WORKER)
    equal(`${what}, look ${looks}: the answer`, answer, NOT_THEIRS)
    equal(`${what}, look ${looks}: the lock is with`, world.lockHolder, OTHER + 1)
  })
  const answer = endOf(() => two_steps(OTHER, FIRST, SECOND, Ending.WHOLE))
  equal(`${what}: the answer`, answer, Answer.DONE)
  equal(`${what}: somebody looked`, looks > 0, true)
  equal(`${what}: the rights`, h.look("/").mode, SECOND)
  goesOn(what, h)
}

/** A Worker goes on after a call that was cut off, and ends while it tidies up, at every step of that. */
{
  let steps = 0
  let isOver = false
  for (; !isOver; steps++) {
    const h = new Hand(false)
    const { kernel, at, tasks } = h.world
    const before = demandOf(h)
    leaveHalfWay(h)
    let left = steps
    const doomed = newWorker(kernel.memory, at, WORKER, tasks, () => {
      if (left-- <= 0) throw new RangeError("the end of this Worker")
    })
    left = steps
    isOver = !throws(() => coreOf(doomed).abandon())
    const what = `it ends at step ${steps} of tidying up`
    if (isOver) equal(`${what}: the lock before anybody else came`, kernel.mutex.holder, 0)
    checksOf(h.world, TAKER).take_over(TAKER, WORKER)
    equal(`${what}: the word`, demandOf(h), before)
    const judge = newWorker(kernel.memory, at, OTHER, tasks)
    isWhole(what, judge)
  }
  equal("it tidies up in several steps", steps > 5, true)
}

/** One that goes on finishes what was done but for its readers. `hard-tests.ts cut-off` cuts off every call. */
wrong.push(
  ...stopEverywhere(
    ["make a file", "empty a file", "close the last of an unlinked file"],
    Fate.GOES_ON,
  ).bad,
)

/** The number belonged to others before. Whoever looked at the lock when one of those had it must not take it from this one. */
{
  const h = new Hand(false)
  const { words, at } = h.world
  const [lock, retired] = [at.base + Head.LOCK, at.base + Head.RETIRED + WORKER + 1]
  const [earlier, life] = [10, 12]
  const before = demandOf(h)
  words[retired] = life
  leaveHalfWay(h)
  equal("the lock of the one that has the number now", words[lock], ownerWord(WORKER + 1, life))
  const seen = ownerWord(WORKER + 1, earlier)
  equal(
    "a swap for the one before",
    Atomics.compareExchange(words, lock, seen, OTHER + 1) === seen,
    false,
  )
  equal("words put back", checksOf(h.world, TAKER).take_over(TAKER, WORKER), 1)
  equal("the word", demandOf(h), before)
  equal("the lock", words[lock], 0)
  words[retired] = life | IS_RETIRED
  const refused = endOf(() => checksOf(h.world).stop_half_way(WORKER, CHANGED))
  equal("the answer to one that was told to stop", refused, Answer.BUSY)
  equal("a change of one that was told to stop", demandOf(h), before)
  equal("the lock that it has won once more", words[lock], 0)
}
/** What a change of files leaves that ends in its second step: the first one, and nobody who waits. */
{
  const [FIRST, SECOND] = [0o755, 0o711]
  const ends = [
    [Ending.WHOLE, SECOND, Answer.DONE],
    [Ending.REFUSED, FIRST, -Errno.XDEV],
    [Ending.GONE, FIRST, TRAP],
  ] as const
  for (const [how, mode, answer] of ends) {
    const h = new Hand(false)
    const { words, at } = h.world
    const say = (what: string): string => `two steps, ${Ending[how]}: ${what}`
    const head = (word: Head): number => words[at.base + word]!
    const [names, moved, changes] = [head(Head.NAMES), head(Head.MOVED), head(Head.CHANGES)]
    words[at.base + Head.DISK_IDLE] = DiskState.IDLE
    const end = endOf(() => checksOf(h.world).two_steps(WORKER, FIRST, SECOND, how))
    equal(say("the answer"), end, answer)
    if (how === Ending.GONE)
      equal(say("it left something"), checksOf(h.world, TAKER).take_over(TAKER, WORKER) > 0, true)
    // Before the look at the rights, because a call of this Worker would repair what it left itself.
    isWhole(`two steps, ${Ending[how]}`, h.world)
    // Two for the first step, and two more for the second, however it ended.
    equal(say("the names"), head(Head.NAMES), names + 4)
    equal(say("the names that moved"), head(Head.MOVED), moved + 4)
    equal(say("changes for the disk"), head(Head.CHANGES) - changes, how === Ending.WHOLE ? 2 : 1)
    equal(say("the disk Worker"), head(Head.DISK_IDLE), DiskState.AWAKE)
    equal(say("the rights"), h.look("/").mode, mode)
  }
}
/** The savepoint for changes that nobody reads meanwhile, in one of files: `store-check.ts` has to find it, because no other test would. */
{
  const h = new Hand(false)
  const { kernel, words, at } = h.world
  const sites = await readSites("checks")
  const list = addressesOf(memories.get(kernel.memory)!, at, WORKER).undo! >> 2
  let found = 0
  const { two_steps, step_while_open } = instanceOf(
    h.world,
    paused,
    WORKER,
    nothing,
    (index, address) => {
      const isCount = address >> 2 === at.base + Head.UNDO
      if (isCount && forgetsReaders(words, at, list, sites[index]!)) found++
    },
  )
  two_steps(WORKER, 0o755, 0o711, Ending.WHOLE)
  equal("steps that let the readers in", found, 0)
  step_while_open(WORKER, 0o755)
  equal("a step that forgets its readers", found, 1)
}
/** All processes as lines, from one moment. */
{
  const h = new Hand(false)
  const { kernel, tasks, words, at } = h.world
  const answer = checksOf(h.world).processes(h.task.slot | (WORKER << Caller.SLOT_BITS))
  equal("the answer", answer, Answer.DONE)
  const area = areaOf(memories.get(kernel.memory)!, at, WORKER)
  const bytes = new DataView(area.buffer, area.byteOffset).getUint32(AREA.MORE, true)
  const stage = area.slice(AREA.STAGE, AREA.STAGE + bytes)
  const parentOf = (slot: number): string => {
    const parent = kernel.proc(slot, P.Parent)
    return parent < 0 ? "" : ` of the parent in row ${parent}`
  }
  const lines = tasks.map(({ slot, pid }) => `process ${pid}${parentOf(slot)}\n`)
  equal("the text", new TextDecoder().decode(stage), lines.join(""))
  equal("the lock", words[at.base + Head.LOCK], 0)
}
/** The second part would bring the end of the text around, and its bytes onto the lock. */
{
  const h = new Hand(false)
  const { kernel, at } = h.world
  const area = areaOf(memories.get(kernel.memory)!, at, WORKER)
  const lock = at.base + Head.LOCK
  const first = (lock * Int32Array.BYTES_PER_ELEMENT - area.byteOffset - AREA.STAGE) >>> 0
  const kept = area.slice(AREA.KEPT, AREA.WAKES)
  const length = checksOf(h.world).endless_text(WORKER, first, -first)
  equal("the length of a text without an end", length >>> 0, 2 ** 32 - 1)
  isWhole("a text without an end", h.world)
  const paths = area.subarray(AREA.KEPT, AREA.WAKES)
  equal("what lies behind the stage", Buffer.compare(kept, paths), 0)
}
wrong.push(...strayStores)
await saveReached()
console.log(
  wrong.length === 0
    ? `ok: stopped ${steps} times, undid ${undone} changes and finished ${finished}, met ${met.join(" and ")} times`
    : `WRONG\n${wrong.slice(0, 40).join("\n")}`,
)
process.exit(wrong.length === 0 ? 0 : 1)
