/**
 * A second module of the kernel on the same tables, `crates/kernel/checks`: it repairs what the first one and TypeScript left
 * half done, takes the lock from somebody who is gone, and writes a text. In a process: `LAB_CORE=rust-checked bun packages/waffle/tests/kernel/core/second-module.ts`.
 */
import { AREA } from "../../../kernel/core/area.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import { Answer, Caller } from "../../../kernel/core/shared-numbers.ts"
import { addressesOf, areaOf } from "../../../kernel/core/tables.ts"
import { sharedNow } from "../../../store/clock.ts"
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
import { broken, newWorker, OTHER, stopClock, WORKER, type World } from "../world.ts"
import { coreFile } from "./files.ts"
import { transparent } from "./sim.ts"
import { checkStores, forgetsReaders, readSites, saveReached, strayStores } from "./store-check.ts"
import { chooseCore, COUNTS, memories, stateOf } from "./version.ts"

interface Checks {
  /** Repairs what the Worker `gone` left, and gives its lock back. How many words it put back, minus the number of a finished change, or `NOT_THEIRS`. */
  take_over(worker: number, gone: number): number
  /** Changes `G.Demand`, and stops with the lock. */
  stop_half_way(worker: number, value: number): number
  /** Gives the uppermost directory the rights `first` and then `second`, in two steps of one change. The second ends as `Ending` says. */
  two_steps(worker: number, first: number, second: number, how: Ending): number
  /** The first step alone, ended with the wrong savepoint, and then the change is refused. */
  step_while_open(worker: number, first: number): number
  processes(caller: number): bigint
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
const ANSWER_SHIFT = 32n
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
      now: () => Date.now(),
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

/** Wherever a Worker stops in the middle of a call, this module repairs the tables, and nobody else had to. */
let [undone, finished] = [0, 0]
repair.with = (judge, gone) => {
  const { words } = judge
  const before = COUNTS.map((count) => words[count]!)
  const states = stateOf(gone)
  const lived = states.map((state) => words[state]!)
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
  // Only a look: a repair in TypeScript would hide what this module has left out.
  equal("words that are left to undo", judge.files.w[Head.UNDO], 0)
}
const { steps, bad } = stopEverywhere(STOPS)
wrong.push(...bad)
if (undone === 0 || finished === 0)
  wrong.push(`it undid ${undone} changes and finished ${finished}`)

/** It ends with the lock and a change of its own, and TypeScript repairs that. */
{
  const h = new Hand(false)
  const { kernel, words, at } = h.world
  const before = words[G.Demand]
  let hasTrapped = false
  try {
    checksOf(h.world, OTHER).stop_half_way(OTHER, 77)
  } catch (error) {
    hasTrapped = error instanceof WebAssembly.RuntimeError
  }
  equal("a trap", hasTrapped, true)
  equal("the lock is with", words[at.base + Head.LOCK], OTHER + 1)
  equal("the word meanwhile", words[G.Demand], 77)
  equal("the lock comes over", h.world.files.lock.takeOver(OTHER + 1), true)
  h.world.files.mend()
  h.world.files.lock.drop()
  equal("the word after the repair", words[G.Demand], before)
  kernel.update(() => {})
  equal("the tables", broken(h.world).join(), "")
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
const CHANGED = 77
const demandOf = ({ world }: Hand): number => world.words[G.Demand]!
function throws(act: () => void): boolean {
  try {
    act()
    return false
  } catch (error) {
    if (!(error instanceof RangeError)) throw error
    return true
  }
}
/** The Worker ends in the middle of a change, with the lock. */
function leaveHalfWay({ world }: Hand): void {
  try {
    checksOf(world).stop_half_way(WORKER, CHANGED)
  } catch (error) {
    if (!(error instanceof WebAssembly.RuntimeError)) throw error
  }
}
const MEETINGS: Readonly<Record<string, Meeting>> = {
  "one who waited takes the lock from a Worker that was told to stop, and begins a change": {
    leave({ world: { words, at } }) {
      words[at.base + Head.RETIRED + WORKER + 1] = 1
      words[at.base + Head.LOCK] = WORKER + 1
    },
    meet({ other: { kernel } }) {
      kernel.mutex.take()
      kernel.set(G.Demand, CHANGED)
    },
    after(h, answer) {
      const { kernel } = h.other
      equal("the answer", answer, NOT_THEIRS)
      equal("the one who waited has the lock", kernel.mutex.held(), true)
      equal("its half-made change", demandOf(h), CHANGED)
      equal("words that it can take back", h.world.words[h.world.at.base + Head.UNDO], 1)
      if (kernel.mutex.held()) kernel.commit()
      equal("its change", demandOf(h), CHANGED)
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
    equal(`${name}, at access ${at}: the lock is with`, mutex.holder, 0)
    // The Worker that is gone may not take the lock any more, so another one looks at the tables.
    const judge = newWorker(h.world.kernel.memory, h.world.at, OTHER, h.world.tasks)
    equal(`${name}, at access ${at}: the tables`, broken(judge).join(), "")
  }
  return times
}
const met = Object.entries(MEETINGS).map(([name, meeting]) => meetEverywhere(name, meeting))
// Before the look at the lock, and between that and the swap.
for (const times of met) equal("they were in time", times, 2)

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
    isOver = !throws(() => (doomed.kernel.core as RustCore).abandon())
    const what = `it ends at step ${steps} of tidying up`
    if (isOver) equal(`${what}: the lock before anybody else came`, kernel.mutex.holder, 0)
    checksOf(h.world, TAKER).take_over(TAKER, WORKER)
    equal(`${what}: the lock`, kernel.mutex.holder, 0)
    equal(`${what}: the word`, demandOf(h), before)
    const judge = newWorker(kernel.memory, at, OTHER, tasks)
    equal(`${what}: the tables`, broken(judge).join(), "")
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
  checksOf(h.world).stop_half_way(WORKER, CHANGED)
  equal("a change of one that was told to stop", demandOf(h), before)
  equal("the lock that it has won once more", words[lock], 0)
}
/** What a change of files leaves that ends in its second step: the first one, and nobody who waits. */
{
  const [FIRST, SECOND] = [0o755, 0o711]
  const ends = [
    [Ending.WHOLE, SECOND],
    [Ending.REFUSED, FIRST],
    [Ending.GONE, FIRST],
  ] as const
  for (const [how, mode] of ends) {
    const h = new Hand(false)
    const { words, at } = h.world
    const say = (what: string): string => `two steps, ${Ending[how]}: ${what}`
    const head = (word: Head): number => words[at.base + word]!
    const [names, moved, changes] = [head(Head.NAMES), head(Head.MOVED), head(Head.CHANGES)]
    words[at.base + Head.DISK_IDLE] = DiskState.IDLE
    let hasTrapped = false
    try {
      const answer = checksOf(h.world).two_steps(WORKER, FIRST, SECOND, how)
      equal(say("the answer"), answer, how === Ending.WHOLE ? Answer.DONE : -Errno.XDEV)
    } catch (error) {
      hasTrapped = error instanceof WebAssembly.RuntimeError
    }
    equal(say("it stopped"), hasTrapped, how === Ending.GONE)
    if (hasTrapped)
      equal(say("it left something"), checksOf(h.world, TAKER).take_over(TAKER, WORKER) > 0, true)
    equal(say("the lock is with"), head(Head.LOCK), 0)
    // Two for the first step, and two more for the second, however it ended.
    equal(say("the names"), head(Head.NAMES), names + 4)
    equal(say("the names that moved"), head(Head.MOVED), moved + 4)
    equal(say("changes for the disk"), head(Head.CHANGES) - changes, how === Ending.WHOLE ? 2 : 1)
    equal(say("the disk Worker"), head(Head.DISK_IDLE), DiskState.AWAKE)
    equal(say("the rights"), h.look("/").mode, mode)
    equal(say("the tables"), broken(h.world).join(), "")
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
  const packed = checksOf(h.world).processes(h.task.slot | (WORKER << Caller.SLOT_BITS))
  const bytes = Number(BigInt.asUintN(32, packed))
  equal("the answer", Number(packed >> ANSWER_SHIFT), Answer.DONE)
  const stage = areaOf(memories.get(kernel.memory)!, at, WORKER).slice(
    AREA.STAGE,
    AREA.STAGE + bytes,
  )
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
  const { kernel, words, at } = h.world
  const area = areaOf(memories.get(kernel.memory)!, at, WORKER)
  const lock = at.base + Head.LOCK
  const first = (lock * Int32Array.BYTES_PER_ELEMENT - area.byteOffset - AREA.STAGE) >>> 0
  const kept = area.slice(AREA.KEPT, AREA.WAKES)
  const length = checksOf(h.world).endless_text(WORKER, first, -first)
  equal("the length of a text without an end", length >>> 0, 2 ** 32 - 1)
  equal("the lock", words[lock], 0)
  equal("the tables", broken(h.world).join(), "")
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
