/**
 * A Worker changes names and files, and others look at them without the lock. After every step of a change one looks that knows
 * nothing yet, and one that remembers what was there before. As long as the change can be taken back, both are told what was
 * there before, or wait. And once anybody was told of the change, everybody is.
 *
 * Then the Worker ends at that step. While another one takes the change back, a third one asks for the names. What it was told must
 * be as before the change, also afterwards. `LAB_CORE=rust-checked bun packages/waffle/tests/kernel/core/readers.ts [CHANGE...]`.
 * With `LAB_CORE=typescript` TypeScript makes the change. Each time it is taken back in Rust, and once more in TypeScript,
 * because the Worker that comes next may have either.
 */
import { beforeStores } from "./between-stores.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import type { Calls } from "../../../kernel/abi/calls.ts"
import { causeOf, parkPlacement } from "../../../kernel/abi/placement.ts"
import { Open } from "../../../kernel/abi/wire.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import { addressesOf, newTables } from "../../../kernel/core/tables.ts"
import { makePlace, type Place } from "../../../kernel/worker/program.ts"
import { FOLLOW, Head, InodeField as I, LockTaken, STAT_BYTES, type Task } from "../core.ts"
import {
  answering,
  AT_CWD,
  broken,
  clock,
  copyOf,
  newProgramMemory,
  newWorker,
  newWorkerWith,
  OTHER,
  restore,
  stopClock,
  type Tables,
  tablesOf,
  WORKER,
  type World,
} from "../world.ts"
import { Core, coreNamed } from "./builds.ts"
import { coreFile } from "./files.ts"
import {
  chmod,
  fill,
  link,
  mkdir,
  open,
  rename,
  resize,
  rmdir,
  symlink,
  unlink,
} from "./programs.ts"
import { transparent } from "./sim.ts"
import { chooseCore, memories } from "./version.ts"

const [ROOT, OWNER] = [0, 1]
const [TAKER, STRANGE, KNOWING, LAST] = [OTHER + 1, OTHER + 2, OTHER + 3, OTHER + 4] as const
const [PATH_AT, OUT_AT] = [1024, 8192]
const PATHS = ["", "/a", "/mine", "/e", "/d", "/d/in", "/fresh", "/fresh/in"].map(
  (path) => `/open${path}`,
)
/** Of an open directory a reader asks without any name. So only the directory itself can keep it out. */
const DIRECTORIES = ["/open", "/open/d"]
/** What a program does, with an errno or 0 as its answer. */
type Change = (h: Hand) => number
const CHANGES: Readonly<Record<string, Change>> = {
  "make a file": (h) => (open(h, "/open/fresh", Open.CREAT) < 0 ? 1 : 0),
  "make a directory": (h) => mkdir(h, "/open/fresh"),
  "make a link": (h) => symlink(h, "a", "/open/fresh"),
  "give a file a second name": (h) => link(h, "/open/a", "/open/fresh"),
  "remove a file": (h) => unlink(h, "/open/a"),
  "remove a directory": (h) => rmdir(h, "/open/e"),
  "give a file another name": (h) => rename(h, "/open/a", "/open/fresh"),
  "put a file in the place of another one": (h) => rename(h, "/open/a", "/open/d/in"),
  "give a directory another name": (h) => rename(h, "/open/d", "/open/fresh"),
  "change a mode": (h) => chmod(h, "/open/mine", 0o600),
  "cut a file": (h) => resize(h, kept, 10),
}
const FSTAT = "fd_filestat_ext"
/** The memory of the program for `FSTAT`. */
const seen = new WebAssembly.Memory({ initial: 1, maximum: 1 })
const THEN = 1_700_000_000_000
class Stopped extends Error {}
const nothing = (): void => {}
const chosen = coreNamed(process.env.LAB_CORE)
/** TypeScript frees a file in a change of its own, after the one that takes its last name away. That one stays when this one is taken back. */
const FREES_LATER = chosen === Core.TYPESCRIPT

stopClock()
await chooseCore(chosen, coreFile)
/** Whoever makes the change stops at every step. The others have the build that a page loads, which is much faster. */
const stepped = { ...answering }
if (chosen === Core.CHECKED) await chooseCore(Core.RUST, coreFile)
else {
  // The module for the repair needs a memory of Wasm.
  answering.tables = (at) => {
    const tables = newTables(at)
    memories.set(tables.buffer as never, tables)
    return tables.buffer as never
  }
}
const plain = { ...answering }
const paused = await WebAssembly.compile(await coreFile("checked/checks.wasm"))
/** Takes the lock over and the change back. Answers how many words that were. `before` runs before each store. */
type TakeOver = (world: World, before: () => void) => number
const inRust: TakeOver = ({ kernel: { memory }, at }, before) => {
  const tables = memories.get(memory)!
  const { exports } = new WebAssembly.Instance(paused, {
    kernel: { memory: tables },
    at: addressesOf(tables, at),
    host: { now: () => clock.now, woken: nothing, ring: nothing, notes: nothing, spend: nothing },
    sim: { ...transparent(tables, before) },
  })
  const { take_over: take } = exports as unknown as {
    take_over(worker: number, gone: number): number
  }
  return take(TAKER, WORKER)
}
const inTypeScript: TakeOver = (_, before) => {
  const { files } = another(TAKER)
  if (!files.lock.takeOver(WORKER + 1)) return 0
  const undone = beforeStores(before, () => files.mend())
  files.lock.drop()
  return undone
}
const places = new WeakMap<World, Place>()
function placeOf(world: World): Place {
  const known = places.get(world)
  if (known) return known
  const { calls, kernel } = world
  const placement = parkPlacement(calls as Calls<Task>, () => {
    throw new Error("nobody has to wait here")
  })
  const wanted = [{ module: "runtime_fs", name: FSTAT }]
  const place = makePlace({ wanted }, calls, placement, kernel.core as RustCore, seen)
  place.guest.bind(seen)
  places.set(world, place)
  return place
}
function fstat(world: World, fd: number): number {
  const place = placeOf(world)
  const task = world.tasks[OWNER]!
  place.seat.proc = task
  place.beside?.enter(task.slot)
  const call = place.imports["runtime_fs"]![FSTAT] as unknown as (...args: number[]) => number
  try {
    return call(fd, OUT_AT, STAT_BYTES)
  } catch (error) {
    throw causeOf(place.seat, error)
  }
}
/** What a Worker is told about one of `LOOKS`. */
function look(world: World, what: string | number): string {
  const { five, guest, seat, tasks } = world
  const isOpen = typeof what === "number"
  if (!isOpen) guest.bytes.set(new TextEncoder().encode(what), PATH_AT)
  seat.proc = tasks[OWNER]!
  const errno = isOpen
    ? fstat(world, what)
    : five.stat(AT_CWD, FOLLOW, PATH_AT, what.length, OUT_AT, STAT_BYTES)
  const bytes = isOpen ? new Uint8Array(seen.buffer) : guest.bytes
  const said = errno === 0 ? bytes.slice(OUT_AT, OUT_AT + STAT_BYTES).join() : `errno ${errno}`
  return `${what}: ${said}`
}
const view = (world: World): string[] => LOOKS.map((what) => look(world, what))
/** Readers may go on. Otherwise one would wait for whoever has the lock, and that is us. */
function isOpen({ words, at }: World): boolean {
  if (((words[at.base + Head.NAMES]! | words[at.base + Head.MOVED]!) & 1) !== 0) return false
  for (let row = at.inode; row + I.WORDS <= at.dentry; row += I.WORDS)
    if ((words[at.base + row + I.SEQ]! & 1) !== 0) return false
  return true
}

/** The same for one who doesn't wait. Nothing for a path when it would have to, until the change is done. */
function glance(world: World): (string | undefined)[] {
  const locks = [world.kernel.mutex, world.files.lock]
  for (const lock of locks) lock.mayPark = false
  const told = LOOKS.map((what) => glanceAt(world, what))
  for (const lock of locks) lock.mayPark = true
  return told
}
function glanceAt(world: World, what: string | number): string | undefined {
  try {
    return look(world, what)
  } catch (error) {
    if (error instanceof LockTaken) return undefined
    throw error
  }
}

clock.now = THEN
const hand = new Hand(false)
const {
  kernel: { memory },
  at,
  tasks,
} = hand.world
/** Each Worker makes one call at a time, so one memory does for all their programs. Making one takes longer than all their calls. */
const program = newProgramMemory()
const another = (worker: number): World => newWorkerWith(program, memory, at, worker, tasks)
const ofPage = hand.as(ROOT).open("/open/d/in", { flags: Open.CREAT, write: true })
hand.world.five.close(ofPage)
/** The descriptor of "/open/mine", which stays open. */
const kept = hand.as(OWNER).open("/open/mine", { flags: Open.CREAT, write: true })
if (fill(hand, kept, 100) !== 0) throw new Error("nothing to cut")
/** What readers ask about: paths and descriptors. */
const LOOKS = (PATHS as readonly (string | number)[]).concat(
  DIRECTORIES.map((path) => hand.open(path, { flags: Open.DIRECTORY })),
  kept,
)
const live = tablesOf(hand.world)
const before = copyOf(live)
clock.now = THEN + 1_000_000_001
let left = Infinity
let relic: Tables | undefined
const step = (): void => {
  if (left-- > 0) return
  relic ??= copyOf(live)
  throw new Stopped()
}

/** What happened during one kind of change. A test in which one of these is 0 is none. */
interface Result {
  stops: number
  undone: number
  /** Looks during a repair. */
  looks: number
  /** Answers that had to wait. */
  waits: number
  /** Steps after which somebody was told of the change, and the Worker still had the lock. */
  early: number
}

/** Makes one kind of change again and again, up to another step each time. */
class Trial {
  readonly result: Result = { stops: 0, undone: 0, looks: 0, waits: 0, early: 0 }
  readonly wrong: string[] = []
  private readonly old: readonly string[]
  private readonly fresh: readonly string[]
  constructor(
    private readonly change: Change,
    private readonly takeOver: TakeOver,
  ) {
    restore(live, before)
    this.old = view(another(OTHER))
    if (this.isStoppedAt(Infinity)) throw new Error("no step stops it")
    this.fresh = view(another(OTHER))
    if (this.old.join() === this.fresh.join()) this.wrong.push("nobody sees this change")
  }
  /** Makes the change up to the step `stop`. Answers false when it was made. */
  private isStoppedAt(stop: number): boolean {
    relic = undefined
    Object.assign(answering, stepped)
    const doomed = newWorker(memory, at, WORKER, tasks, step)
    Object.assign(answering, plain)
    left = stop
    try {
      const errno = this.change(hand.with(doomed).as(OWNER))
      if (errno !== 0) throw new Error(`the change fails with ${errno}`)
      return false
    } catch (error) {
      if (!(error instanceof Stopped)) throw error
      live.kernel.set(relic!.kernel)
      live.store.set(relic!.store)
      return true
    } finally {
      left = Infinity
    }
  }
  /** What several Workers were told, one after the other: what was there before, and from some moment on what is there now. */
  private inOrder(what: string, told: readonly (readonly (string | undefined)[])[]): void {
    const { old, fresh, wrong } = this
    let hasChanged = false
    for (const [place, answer] of told.flatMap((answers) => Array.from(answers.entries()))) {
      if (answer === undefined) continue
      const isOld = answer === old[place]
      const isFresh = answer === fresh[place]
      if (!isOld && !isFresh) wrong.push(`${what}: half of the change is seen: ${answer}`)
      if (hasChanged && !isFresh) wrong.push(`${what}: ${LOOKS[place]} is as before again`)
      hasChanged ||= isFresh && !isOld
    }
  }
  /** Answers false when there is no such step. */
  tryStop(stop: number): boolean {
    const { result, wrong, takeOver } = this
    restore(live, before)
    const reader = another(OTHER)
    const knowing = another(KNOWING)
    const old = this.old.join()
    if (view(reader).join() !== old || view(knowing).join() !== old)
      throw new Error("not everything is as it was")
    if (!this.isStoppedAt(stop)) return false
    result.stops++
    const isAtWork = reader.files.lock.holder === WORKER + 1
    const told = [glance(another(STRANGE)), glance(knowing)]
    result.waits += told.flat().filter((answer) => answer === undefined).length
    const isTold = told[0]!.some((answer, place) => answer && answer !== this.old[place])
    if (isAtWork && isTold) result.early++
    if (!isAtWork) {
      this.inOrder(`step ${stop}`, told.concat([view(another(LAST))]))
      return true
    }
    const looks: string[] = []
    const count = takeOver(reader, () => {
      if (isOpen(reader)) looks.push(view(reader).join())
    })
    result.looks += looks.length
    const last = view(another(LAST))
    this.inOrder(`step ${stop}`, told.concat([last]))
    if (count <= 0) return true
    result.undone++
    const now = last.join()
    if (now !== old && !(FREES_LATER && now === this.fresh.join()))
      wrong.push(`step ${stop}: a new Worker sees the change`)
    const torn = looks.filter((look) => look !== now).length
    if (torn > 0) wrong.push(`step ${stop}: ${torn} looks during the repair saw something else`)
    if (view(reader).join() !== now)
      wrong.push(`step ${stop}: long after the repair the reader is still told something else`)
    const parts = broken(reader)
    if (parts.length > 0) wrong.push(`step ${stop}: broken: ${parts.slice(0, 3).join()}`)
    return true
  }
}
/** Stops one kind of change at each of its steps. Answers whether all was right. */
function isRight(what: string, change: Change, takeOver: TakeOver, name: string): boolean {
  const trial = new Trial(change, takeOver)
  for (let stop = 0; trial.tryStop(stop); stop++);
  const { result, wrong } = trial
  for (const [happens, times] of Object.entries(result))
    if (times === 0) wrong.push(`it never came to that: ${happens}`)
  const said = `${chosen}, ${what}, taken back in ${name}: ${JSON.stringify(result)}`
  console.log(`${said}, ${wrong.length} wrong`)
  for (const line of wrong.slice(0, 10)) console.log(`WRONG: ${line.slice(0, 400)}`)
  return wrong.length === 0
}
const asked = process.argv.slice(2)
const wanted = Object.entries(CHANGES).filter(
  ([what]) => asked.length === 0 || asked.includes(what),
)
const verdicts = Object.entries({ Rust: inRust, TypeScript: inTypeScript }).flatMap(
  ([name, takeOver]) => wanted.map(([what, change]) => isRight(what, change, takeOver, name)),
)
process.exit(verdicts.length > 0 && verdicts.every(Boolean) ? 0 : 1)
