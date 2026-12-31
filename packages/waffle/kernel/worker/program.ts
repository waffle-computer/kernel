import type { WorkerCalls } from "./task/binding.ts"
import type { GuestImport } from "../abi/imports.ts"
import { type Entrance, newSeat, type Placement, type Seat } from "../abi/placement.ts"
import { wrapped } from "../abi/gate.ts"
import { Guest, type SharedSize } from "../abi/wire.ts"
import { ContinuationAbi } from "../../interrupt/continuation-abi.ts"
import type { Beside, RustCore } from "../core.ts"
import { Doing, NONE } from "../tables/layout.ts"
import type { Task, ThreadEntry } from "./task/task.ts"
import { makeGuestImports } from "../calls/imports.ts"
import {
  Ask,
  type FirstMemory,
  type OutsideMemory,
  RESET,
  SIZE_CALLS,
  SizeCall,
} from "./first-memory.ts"
import { copiesIn, type ForkMap } from "./fork-stack.ts"
import { host } from "./task/host-calls.ts"
import { wantedBy } from "../abi/wanted.ts"
import type { MappedPrograms } from "../shared-memory/entry/contract.ts"
import type { NotedProgram } from "../shared-memory/exchange/contract.ts"
import type { ProgramEntry } from "../shared-memory/entry/program-entry.ts"

const COMPANION = ContinuationAbi.companion
export const Mode = ContinuationAbi.modes
const RED_ZONE = 128
export const PAGE = 65536

export interface Exports extends Partial<NotedProgram> {
  readonly memory: WebAssembly.Memory
  /** The size of this run in pages, for a private memory. */
  readonly __waffle_pages?: WebAssembly.Global<"i32">
  readonly __waffle_size: () => number
  readonly __waffle_grow: (pages: number) => number
  readonly __waffle_reset: () => number
  readonly __waffle_clear: (from: number, to: number) => void
  readonly __waffle_start?: () => void
  readonly __waffle_size_calls?: WebAssembly.Table
  readonly _start: () => void
  readonly wasi_thread_start?: (number: number, argument: number) => void
  /** Instead of `wasi_thread_start`, when a program from outside has a start function. */
  readonly __waffle_thread?: (number: number, argument: number) => void
  /** Instead of `_start`, when the program has a start function. */
  readonly __waffle_main?: () => void
  readonly __waffle_signal_dispatch?: () => number
  /** Where a program with a memory of its own finds the functions of `Ask`. */
  readonly __waffle_ask?: WebAssembly.Table
  readonly __wafflify_state?: () => number
  readonly __wafflify_arena?: () => number
  readonly __wafflify_rewind?: (arena: number) => void
  readonly __wafflify_rewind_thread?: (arena: number, number: number, argument: number) => void
  readonly __wafflify_get_i32?: (slot: number) => number
  readonly __wafflify_set_i32?: (value: number, slot: number) => void
  readonly __wafflify_copies?: WebAssembly.Table
}

/** Where a program keeps what a fork needs to know. The copies of its functions come later, as `Program.companions`. */
export interface ForkParts {
  /** In how many files those come: all in one, or the ones that forks usually need in the first and all others in the second. */
  readonly files: number
  /** Slots of the `__wafflify_get_i32` and `__wafflify_set_i32` accessors. */
  readonly stackPointer: number
  readonly started: number
  readonly setMode: number
}

/** The imports of one image. */
export interface Place {
  readonly seat: Seat<Task>
  readonly guest: Guest
  readonly imports: WebAssembly.Imports
  /** Wake threads of the program that wait for `address + offset`. */
  readonly wake: (address: number, count: number, offset: number) => number
  /** Makes the function that asks whether this program's turn is over, see `long-work.ts`. */
  readonly pause: () => WebAssembly.ImportValue
  /** The memory of the program, and with a core in Wasm the part of the core beside it. */
  readonly memory: WebAssembly.Memory | undefined
  readonly beside: Beside | undefined
  /** With `beside`: what the program and the copies for its forks call instead of `memory.atomic.notify`. */
  readonly wakes: WebAssembly.ImportValue | undefined
  /** Only for a program that can map files. */
  readonly entry: ProgramEntry | undefined
}

/** A compiled program. */
export class Program {
  module: WebAssembly.Module | undefined
  wanted: readonly GuestImport[] = []
  fork: ForkParts | undefined
  /** The copies of its functions that a forked process goes on in. The first come when it first forks. */
  companions: readonly WebAssembly.Module[] = []
  /** The numbers of those that are here. */
  copies: ReadonlySet<number> = new Set()
  /** Only for one with more than one file, and how often a stack was looked at because not all copies are here. */
  forkMap: ForkMap | undefined
  looks = 0
  /** Processes that waited for more copies in vain, and why, as an errno. */
  readonly forkFailures = new WeakMap<Task, number>()
  /** The memory that each instance gets. Undefined when it is shared. */
  outside: OutsideMemory | undefined
  first: FirstMemory = { pages: 0, from: 0, bytes: new Uint8Array(0), length: 0 }
  /** Whether an instance can run it more than once. */
  again = false
  /** How many processes have begun with it in this Worker. */
  runs = 0
  /** Whether it has threads, and so a shared memory. */
  shared = false
  /** Whether it has instructions that can take long, and so the table for `Place.pause`. A program could have an export of that name itself. */
  long = false
  /** What its tables take in each instance, in pages. 0 for a program of ours. */
  tables = 0
  /** Why it cannot run, as an errno, or 0. `ENOEXEC` is for good, and after any other one the next `exec` tries again. */
  failure = 0
  /** How many programs the page vouched for when this Worker last looked whether this is one of them. */
  vouched = 0
  /** Set while it is compiled, or while its companion is made. Ends that when nobody waits for it any more. */
  work: AbortController | undefined
  /** The stack pointer of an instance that has not run. */
  stackTop = 0
  /** The program with a number that this file is a copy of. */
  same: Program | undefined
  /** Its bytes, as long as copies of its functions may have to be made of them and nobody else has them. */
  source: Uint8Array | undefined
  /** Processes that wait until that is done. */
  waiting: number[] = []
  /** It asks which descriptors it began with. */
  asksInherited = false
  /** Whether it has all of its copies. */
  get isWhole(): boolean {
    return this.companions.length >= (this.fork?.files ?? 1)
  }
  /**
   * What a process of this file runs. Until the program that it is a copy of is compiled that is the file itself, so that its
   * bytes are compared again before they are compiled as that one.
   */
  get toRun(): Program {
    return this.same?.module ? this.same : this
  }
  /** `id` is its number in the system image or among those that the page vouches for, or `NONE` for any other file. */
  constructor(
    readonly name: string,
    readonly id: number,
  ) {}
}

interface Range {
  readonly from: number
  readonly end: number
}
/** The bytes of a process that lent its instance to a child. */
export interface Snapshot {
  readonly proc: Task
  /** The saved ranges of linear memory, back to back. */
  readonly bytes: Uint8Array
  readonly ranges: readonly Range[]
  readonly pages: number
  readonly arena: number
  /** Its child borrows its memory (`vfork`), so it waits for as long as the child has the instance. */
  readonly shared: boolean
}

/** Calls `make`, which makes an instance on a memory, in the way that this memory needs. */
export type MakeOn = <T>(make: () => T) => T
const atOnce: MakeOn = (make) => make()

/** The size of a run, in pages. */
export interface RunSize {
  value: number
}
/** A shared memory, which the kernel lends to one process at a time. */
export interface SharedMemory {
  readonly number: number
  readonly memory: WebAssembly.Memory
  /** How many pages a program may have in it. */
  readonly most: number
  readonly size: RunSize
  readonly sizeAt: SharedSize
  /** Every instance on it is made in here, see `settled.ts`. */
  readonly makeOn: MakeOn
  /** As `memory.grow`. `clear` gets the addresses of what somebody had before. */
  grow(pages: number, clear: Exports["__waffle_clear"]): number
}

/** A running instance. */
export interface Image {
  readonly program: Program
  readonly place: Place
  readonly exports: Exports
  readonly memory: WebAssembly.Memory
  readonly size: RunSize
  /** The number of its shared memory, or `NONE`. */
  readonly number: number
  /** For another instance on its memory. */
  readonly makeOn: MakeOn
  /** Runs it. The answer is a promise unless it runs on the Worker's own stack. `main` runs `_start`. */
  start: () => unknown
  readonly main: () => unknown
  /** Processes that wait for the current one to give the instance back, the nearest last. */
  lenders: Snapshot[]
  /** One for each of the program's `companions` that it has, which gives those copies their first state. */
  readonly resetCopies: (() => void)[]
  /** Nobody else gets it, because its program was cut off or broke down, or because the next one needs the room. */
  spoiled: boolean
  /** Its program has ended, and what it left is still there. */
  used: boolean
}

const idle = (): Doing => Doing.Other
/** Notes which engine call this Worker is in, because WebKit does not always come back from them. */
export const engine: { doing: (what: Doing) => Doing } = { doing: idle }

/** A compiled program as one Worker sends it to the others. */
export interface Compiled {
  readonly id: number
  readonly module: WebAssembly.Module
  readonly first: FirstMemory
  readonly again: boolean
  readonly shared: boolean
  readonly long: boolean
  readonly tables: number
  readonly fork: ForkParts | undefined
  readonly outside: OutsideMemory | undefined
  /** Only once a process of it has forked, and it may come again with more. */
  readonly companions?: readonly WebAssembly.Module[]
  /** See `Program`. The Workers share these. */
  readonly source?: Uint8Array
}
/** Which file has a compiled program. Its key also says which contents, so nobody has to read them to know. */
export interface CompiledFile {
  readonly key: string
  /** Without `source`: whoever hears of a program with a number here has heard of it as `Compiled` before. */
  readonly compiled: Compiled & { readonly source?: undefined }
}

export function adopt(
  program: Program,
  { module, first, again, shared, long, tables, fork, outside, source }: Compiled,
): void {
  program.wanted = wantedBy(module)
  program.asksInherited = program.wanted.some(({ name }) => name === "inherited_fd")
  program.first = first
  program.again = again
  program.shared = shared
  program.long = long
  program.tables = tables
  program.fork = fork
  program.outside = outside
  program.source = source
  program.module = module
}

/** What `adopt` took, for another Worker. */
export function compiledOf(program: Program): Compiled {
  const { id, first, again, shared, long, tables, fork, outside, source } = program
  return { id, module: program.module!, first, again, shared, long, tables, fork, outside, source }
}

/** The memories of programs. A test may give them one that changes while a call reads it. */
export const guests = { make: (): Guest => new Guest() }
/**
 * A long read or write of a file that Rust has begun goes on with the second one in TypeScript, also in a program that never asks
 * for that.
 */
const GOES_ON = [
  ["fd_read", "fd_pread"],
  ["fd_write", "fd_pwrite"],
] as const
function withPlaces(wanted: readonly GuestImport[]): readonly GuestImport[] {
  const has = (which: string): boolean => wanted.some(({ name }) => name === which)
  const missing = GOES_ON.filter(([first, second]) => has(first) && !has(second))
  return wanted.concat(missing.map(([, name]) => ({ module: "wasi_snapshot_preview1", name })))
}
/**
 * `given` is the memory of a program with threads, or one that another program has left. Without `core` TypeScript answers all calls,
 * and without `mapped` no program can use a file that somebody has mapped.
 */
export function makePlace(
  program: Pick<Program, "wanted"> & Partial<Pick<Program, "outside">>,
  calls: WorkerCalls,
  placement: Placement<Task>,
  core?: RustCore,
  given?: WebAssembly.Memory,
  mapped?: MappedPrograms,
): Place {
  const seat = newSeat(undefined as unknown as Task)
  const guest = guests.make()
  // The start function wakes the threads that wait for it. When the kernel calls it there are none, and no process yet.
  const wake = (address: number, count: number, offset: number): number =>
    host.calling || !("wakeAt" in calls)
      ? 0
      : calls.wakeAt(seat.proc, (address >>> 0) + (offset >>> 0), count >>> 0)
  const wanted = core ? withPlaces(program.wanted) : program.wanted
  const imports = makeGuestImports(wanted, seat, guest, calls, placement)
  const memory = given ?? (program.outside && new WebAssembly.Memory(program.outside))
  const { wanted: asked } = program
  const entry = memory && mapped?.enter({ wanted: asked, memory }, seat, guest, placement)
  const beside =
    memory &&
    core?.beside(
      memory,
      () => guest.pages(),
      imports,
      placement.budget,
      core.waitsOf(
        seat,
        calls,
        placement,
        (fd, at, left, how, socket, until, before): number =>
          beside!.resumeTransfer(fd, at, left, how, socket, until, before),
        { files: mapped?.files(), work: entry && mapped?.work(seat, placement, entry) },
      ),
      seat.broken,
    )
  // Around what the bridge offers, which reaches the raw imports by itself. So each call has one exchange.
  const wakes = beside && (entry?.surround(imports, program.wanted, beside.wake) ?? beside.wake)
  const pause = (): WebAssembly.ImportValue => {
    const own = placement.pause(seat)
    return entry?.aroundPause(own) ?? own
  }
  return { seat, guest, wake, imports, pause, memory, beside, wakes, entry }
}

/** Throws a `RangeError` when the engine has no room for its memory. */
/** Makes the memory of an instance so many pages larger, or answers false. */
export type Grow = (image: Image, missing: number) => boolean
/** `given` is a shared memory, or `Grow` for a program with a memory of its own. */
export function instantiate(
  program: Program,
  place: Place,
  entrance: Entrance | undefined,
  given: SharedMemory | Grow,
): Image {
  const shared = typeof given === "function" ? undefined : given
  engine.doing(Doing.NewInstance)
  const fromOutside = shared?.memory ?? place.memory
  const imports = fromOutside
    ? { ...place.imports, env: { ...place.imports.env, memory: fromOutside } }
    : place.imports
  const instance = new WebAssembly.Instance(program.module!, imports)
  engine.doing(Doing.Other)
  const exports = instance.exports as unknown as Exports
  const memory = shared?.memory ?? exports.memory
  const own = shared ? undefined : exports.__waffle_pages!
  place.guest.bind(memory, shared?.sizeAt, own)
  if (shared) connect(program, exports, place, shared)
  if (program.fork)
    program.stackTop ||= exports.__wafflify_get_i32!(program.fork.stackPointer) >>> 0
  const entry = exports.__waffle_main ?? exports._start
  const main = entrance ? entrance.start(entry) : entry
  const image: Image = {
    program,
    place,
    exports,
    memory,
    size: shared?.size ?? own!,
    number: shared?.number ?? NONE,
    makeOn: shared?.makeOn ?? atOnce,
    start: main,
    main,
    lenders: [],
    resetCopies: [],
    spoiled: false,
    used: false,
  }
  place.entry?.connect({ exports, isCaptured: () => isCaptured(image) })
  if (typeof given !== "function") return image
  if (program.long) exports.__waffle_ask!.set(Ask.PAUSE, place.pause())
  exports.__waffle_ask!.set(
    Ask.GROW,
    wrapped(
      "i",
      ((missing: number) => Number(given(image, missing))) as WebAssembly.ImportValue,
      place.seat.broken,
    ),
  )
  return image
}
/** Gives a program with a shared memory the functions that it calls through its table. */
function connect(
  { long }: Program,
  exports: Exports,
  place: Place,
  { size, grow }: SharedMemory,
): void {
  const calls = exports.__waffle_size_calls!
  const { broken } = place.seat
  const more = (pages: number): number => grow(pages, exports.__waffle_clear)
  calls.set(
    SizeCall.SIZE,
    wrapped("", () => size.value, broken),
  )
  calls.set(SizeCall.GROW, wrapped("i", more as WebAssembly.ImportValue, broken))
  const own = wrapped("iii", place.wake as WebAssembly.ImportValue, broken)
  calls.set(SizeCall.WAKE, place.wakes ?? own)
  if (long) calls.set(SizeCall.PAUSE, place.pause())
}
/** Fill the memory of a program that has a shared one, as the engine would when it makes an instance. The process is about to run it. */
export function fillMemory({ exports, place }: Image, { slot }: Task): void {
  // The start function wakes whoever waits for it, and a kept instance still calls for the process that had it.
  place.beside?.enter(slot)
  direct(() => exports.__waffle_start?.())
}

/** Fork copies of a program's functions live in modules of their own. This adds those that `image` does not have yet. */
export function makeForkable(image: Image): void {
  const {
    program: { companions },
    resetCopies,
  } = image
  while (resetCopies.length < companions.length) addCopies(image, companions[resetCopies.length]!)
}
function addCopies(image: Image, companion: WebAssembly.Module): void {
  const main = image.exports as unknown as Record<string, WebAssembly.ImportValue>
  const own: Record<string, WebAssembly.ImportValue> = {}
  for (const name in main)
    if (name.startsWith(COMPANION.reserved_export_prefix)) own[name] = main[name]!
  engine.doing(Doing.NewCompanion)
  const { exports: copies } = image.makeOn(
    () =>
      new WebAssembly.Instance(companion, {
        env: { memory: image.memory },
        runtime_proc: image.place.imports.runtime_proc!,
        [COMPANION.main_module]: own,
      }),
  )
  engine.doing(Doing.Other)
  const calls = copies[SIZE_CALLS] as WebAssembly.Table
  calls.set(SizeCall.SIZE, image.exports.__waffle_size)
  calls.set(SizeCall.GROW, image.exports.__waffle_grow)
  if (image.exports.__waffle_size_calls)
    calls.set(SizeCall.WAKE, image.exports.__waffle_size_calls.get(SizeCall.WAKE))
  const table = image.exports.__wafflify_copies!
  for (const copy of copiesIn(companion))
    table.set(copy, copies[`${COMPANION.copy_export_prefix}${copy}`])
  image.resetCopies.push(copies[RESET] as () => void)
}

/** The size of its memory, in pages. */
export const sizeOf = ({ place }: Image): number => place.guest.all.length / PAGE
/** What counts for an instance with a memory of its own, in pages. */
export const weightOf = (image: Image): number => sizeOf(image) + image.program.tables
/** The numbers of the program's functions that the kernel calls when a process or a thread starts or goes on. */
export const rootsOf = ({ exports }: Image): number[] =>
  [exports._start, exports.wasi_thread_start, exports.__wafflify_rewind_thread].flatMap((root) =>
    root ? [Number(root.name)] : [],
  )

/** The size of the program that runs in it, in pages. Its memory may be larger. */
export const pagesOf = ({ size }: Image): number => size.value

const spareBytes: Uint8Array[] = []
/** Up to this size nobody counts them. */
const MOST_SPARE = 1 << 23
/**
 * One larger one, which counts as this Worker's memory. A program with 16 MB that forks in a loop would wait four times
 * as long if each fork took new memory from the system.
 */
let largeSpare: Uint8Array | undefined
const uncounted = (_pages: number): void => {}
/** Set by the host: this Worker keeps `pages` more, or fewer. */
export const spareMemory = { counts: uncounted }

/** One host per Worker. In tests a new host can take over before the previous one stops. */
export function observePrograms(
  doing: typeof engine.doing,
  counts: typeof spareMemory.counts,
): (retired: boolean) => void {
  // Charge a leftover fork buffer to the host that kept it.
  dropLarge()
  engine.doing = doing
  spareMemory.counts = counts
  return (retired) => {
    if (engine.doing === doing) engine.doing = idle
    if (spareMemory.counts !== counts) return
    // The page recovers a retired Worker's count. It must not write to its row again.
    if (retired) largeSpare = undefined
    else dropLarge()
    spareMemory.counts = uncounted
  }
}

function keepLarge(bytes: Uint8Array): void {
  dropLarge()
  largeSpare = bytes
  spareMemory.counts(bytes.length / PAGE)
}
/** Answers whether there was one. */
export function dropLarge(): boolean {
  if (!largeSpare) return false
  spareMemory.counts(-largeSpare.length / PAGE)
  largeSpare = undefined
  return true
}
/** Only for a program of nearly its size, because what is saved in it counts as large as the program. */
function largeRoom(length: number): Uint8Array {
  const spare = largeSpare
  dropLarge()
  if (spare && spare.length >= length && spare.length <= length + (length >> 2)) return spare
  return newRoom(length)
}
/** The engine has no room for a copy of a program. */
class NoCopy extends RangeError {}
function room(length: number): Uint8Array {
  if (length > MOST_SPARE) return largeRoom(length)
  const spare = spareBytes.pop()
  return spare && spare.length >= length ? spare : newRoom(length)
}
function newRoom(length: number): Uint8Array {
  try {
    return new Uint8Array(Math.ceil(length / PAGE) * PAGE + PAGE)
  } catch (error) {
    throw new NoCopy("no room for a copy of a program", { cause: error })
  }
}
export function forget({ bytes }: Snapshot): void {
  if (bytes.length > MOST_SPARE + PAGE) return keepLarge(bytes)
  if (spareBytes.length < 4) spareBytes.push(bytes)
}
/** What a saved program takes, in pages. */
export const heldBy = ({ ranges }: Snapshot): number =>
  Math.ceil(ranges.reduce((sum, { from, end }) => sum + end - from, 0) / PAGE)

/** Calls functions of a program that aren't part of what it does. */
export function direct<T>(call: () => T): T {
  host.calling = true
  try {
    return call()
  } finally {
    host.calling = false
  }
}
export const isCaptured = ({ exports }: Image): boolean =>
  direct(() => exports.__wafflify_state?.() === Mode.CAPTURED)
/** Where a captured program has saved its stack. */
export const arenaOf = ({ exports }: Image): number =>
  direct(() => exports.__wafflify_arena!()) >>> 0
/** Make a captured program go on where it called `fork`. A thread goes on through an entrance of its own. */
export function rewind(
  image: Image,
  arena: number,
  entry: ThreadEntry | undefined,
  entrance: Entrance | undefined,
): void {
  const { exports } = image
  if (!entry) {
    image.start = image.main
    return direct(() => exports.__wafflify_rewind!(arena))
  }
  const run = exports.__wafflify_rewind_thread!
  const { number, argument } = entry
  image.start = entrance
    ? entrance.thread(run, arena, number, argument)
    : () => run(arena, number, argument)
}
/** Give `image` a copy of the memory of `from`, which has `pages`. */
export const copyMemory = (from: Image, image: Image, pages: number): void =>
  direct(() => {
    resize(image, pages)
    image.place.guest.bytes.set(from.place.guest.all.subarray(0, pages * PAGE))
  })

/**
 * Save the memory of a captured program. A `vfork` child may change its parent's memory, so then only
 * the stack is saved: what was captured, which the child uses up, and the frames in linear memory, which
 * its calls overwrite. Undefined when the engine has no room for the copy.
 */
export function save(image: Image, proc: Task, stackOnly: boolean): Snapshot | undefined {
  try {
    return direct(() => copyOut(image, proc, stackOnly && proc.entry === undefined))
  } catch (error) {
    if (error instanceof NoCopy) return undefined
    throw error
  }
}
function copyOut(image: Image, proc: Task, stackOnly: boolean): Snapshot {
  const { exports, place, program } = image
  place.guest.follow()
  const memory = place.guest.bytes
  const pages = pagesOf(image)
  const arena = exports.__wafflify_arena!() >>> 0
  const sp = exports.__wafflify_get_i32!(program.fork!.stackPointer) >>> 0
  // Memory under the stack pointer of a first thread is dead. The stack of another one lies among everything else.
  const from = proc.entry === undefined ? Math.max(0, sp - RED_ZONE) : 0
  const ranges = stackOnly
    ? [
        { from, end: program.stackTop },
        { from: arena, end: place.guest.view.getUint32(arena + ContinuationAbi.header.top, true) },
      ]
    : [{ from, end: pages * PAGE }]
  // The program keeps these numbers in its own memory. With wrong ones, the copy would have holes with what others left in the buffer.
  if (ranges.some((range) => range.from > range.end || range.end > memory.length))
    throw new RangeError("a saved stack outside the memory")
  const bytes = room(ranges.reduce((sum, range) => sum + range.end - range.from, 0))
  let at = 0
  for (const range of ranges) {
    bytes.set(memory.subarray(range.from, range.end), at)
    at += range.end - range.from
  }
  return { proc, bytes, ranges, pages, arena, shared: stackOnly }
}
/** `memory` begins at the address `start`. */
function putBack(memory: Uint8Array, { bytes, ranges }: Snapshot, start = 0): void {
  let at = 0
  for (const { from, end } of ranges) {
    memory.set(bytes.subarray(at, at + end - from), from - start)
    at += end - from
  }
}
/** What a `vfork` parent is once its child has left `image`: the memory they shared, with the parent's stack put back. */
export function whole(image: Image, snapshot: Snapshot): Snapshot {
  const memory = image.place.guest.all
  putBack(memory, snapshot)
  forget(snapshot)
  const { from } = snapshot.ranges[0]!
  const pages = pagesOf(image)
  const end = pages * PAGE
  const bytes = room(end - from)
  bytes.set(memory.subarray(from, end))
  return { ...snapshot, bytes, ranges: [{ from, end }], pages, shared: false }
}
/**
 * The same when the child is gone and had lent the instance itself: then the memory they shared is what was saved of the
 * child. It takes the place of both.
 */
export function wholeFrom(child: Snapshot, parent: Snapshot): Snapshot {
  const { from: childFrom, end } = child.ranges[0]!
  // Either may have more on the stack than the other.
  const from = Math.min(childFrom, parent.ranges[0]!.from)
  const isRoomy = child.bytes.length >= end - from
  const bytes = isRoomy ? child.bytes : room(end - from)
  bytes.set(child.bytes.subarray(0, end - childFrom), childFrom - from)
  putBack(bytes, parent, from)
  if (!isRoomy) forget(child)
  forget(parent)
  return { ...parent, bytes, ranges: [{ from, end }], pages: child.pages, shared: false }
}
/**
 * Give the program in `image` another size. What a larger one before it had beyond that is cleared, and in a private memory
 * also what one has written behind its end. In a shared one that waits until a program grows to there.
 */
function resize({ size, place: { guest }, number, exports }: Image, pages: number): void {
  const old = size.value
  const { all } = guest
  if (old > pages) all.fill(0, pages * PAGE, old * PAGE)
  if (number === NONE) exports.__waffle_clear(Math.max(old, pages) * PAGE, all.length)
  size.value = pages
  guest.follow()
}
/** Put a saved program into `image`. */
export const restore = (image: Image, snapshot: Snapshot): void =>
  direct(() => copyIn(image, snapshot))
function copyIn(image: Image, snapshot: Snapshot): void {
  const { exports, place, program } = image
  // What a `vfork` child did to the size stays, as the rest of the memory they share.
  if (!snapshot.shared) resize(image, snapshot.pages)
  putBack(place.guest.bytes, snapshot)
  // An instance that has run says NORMAL, and rewinds only when it says that it was captured.
  const { started, setMode } = program.fork!
  if (exports.__wafflify_get_i32!(started) !== 0)
    exports.__wafflify_set_i32!(Mode.CAPTURED, setMode)
}
