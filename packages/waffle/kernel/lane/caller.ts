/** The program's end of a lane: its imports, which copy what a call needs into the window and ask the kernel's end. */
import type { StringBlock } from "../abi/calls.ts"
import type { GuestImport } from "../abi/imports.ts"
import { LEAVE } from "../abi/trap.ts"
import { E2BIG, EFAULT, EINVAL, ENOSYS, type Guest, MOST_PIECES, writeNs } from "../abi/wire.ts"
import { sleep } from "../core.ts"
import { moveRequest } from "./exec-move.ts"
import { L, type LaneBuffers, Reply, ring, Special, Turn, WINDOW_START } from "./layout.ts"
import { fillRandom, now, wallTime } from "./realm.ts"
import { Kind, type Part, SHAPES } from "./shapes.ts"

/** What code that a program brings along can do with the lane: put something into the window, and call. */
export interface LaneCalls {
  readonly window: Uint8Array
  readonly view: DataView
  /** Its first word changes when something happened that the program may want to look at. `Atomics.waitAsync` waits for that. */
  readonly news: Int32Array
  /** Free bytes of the window. */
  readonly left: number
  /** Forget what is in the window. */
  begin(): void
  /** Room for so many bytes, or 0. */
  room(bytes: number): number
  /** An import by its full name. Pointers are places in the window, where results stay. */
  call(name: string, ...args: readonly number[]): number
}
export interface CallerOptions {
  /** How long to look for the answer before going to sleep, in tries. */
  readonly spins?: number
}
const SPINS = 2000
const IOVEC_BYTES = 8
const SUBSCRIPTION_BYTES = 48
const EVENT_BYTES = 32
const FDSTAT_BYTES = 24
const REGULAR_FILE = 4
const FDSTAT = "wasi_snapshot_preview1.fd_fdstat_get"
const RANDOM_CHUNK = 65536
/** Clocks with this number and the next one count CPU time. */
const CPU_CLOCKS = 2
const WORDS_PER_ARGUMENT = 2
const pause: () => void = (Atomics as unknown as { pause?: () => void }).pause ?? (() => {})
type Args = readonly (number | bigint)[]
type Import = (...args: never[]) => number
/** Adds the offset to the arguments of a read or write that has one. */
type Place = (moved: number, done: number) => void

interface Result {
  readonly ptr: number
  readonly at: number
  readonly bytes: number
}

export class Caller implements LaneCalls {
  private readonly words: Int32Array
  private readonly wide: BigInt64Array
  private readonly bell: Int32Array
  readonly window: Uint8Array
  readonly view: DataView
  readonly news: Int32Array
  /** The place of each import in the module's list. */
  private readonly places = new Map<string, number>()
  /** The next free byte of the window. */
  private top = WINDOW_START
  private readonly results: Result[] = []
  private readonly spins: number
  /** The program's signal dispatcher, once there is an instance. */
  dispatch: (() => number) | undefined

  constructor(
    { control, window, bell }: LaneBuffers,
    private readonly guest: Guest,
    options: CallerOptions = {},
  ) {
    this.words = new Int32Array(control)
    this.wide = new BigInt64Array(control)
    this.bell = new Int32Array(bell)
    this.news = new Int32Array(control, L.News * Int32Array.BYTES_PER_ELEMENT, 1)
    this.window = new Uint8Array(window)
    this.view = new DataView(window)
    this.spins = options.spins ?? SPINS
  }

  /** The imports of a program with these arguments and this environment. */
  imports(
    wanted: readonly GuestImport[],
    argv: StringBlock,
    environ: StringBlock,
  ): Record<string, Record<string, Import>> {
    const own = this.own(argv, environ)
    const all: Record<string, Record<string, Import>> = {}
    for (const [index, { module, name }] of wanted.entries()) {
      const key = `${module}.${name}`
      this.places.set(key, index)
      const fail =
        module === "runtime_proc"
          ? (errno: number): number => -errno
          : (errno: number): number => errno
      const make = own[key]
      const parts = SHAPES.get(key)
      const missing: Import = () => fail(ENOSYS)
      const shaped = parts && this.shaped(index, parts, fail)
      ;(all[module] ??= {})[name] = make?.(index) ?? shaped ?? missing
    }
    return all
  }

  // The lane

  private ask(index: number): number {
    const { words } = this
    words[L.Import] = index
    for (;;) {
      Atomics.store(words, L.Turn, Turn.Kernel)
      ring(this.bell)
      this.await()
      const reply: Reply = words[L.Reply]!
      if (reply === Reply.Done) return words[L.Result]!
      if (reply === Reply.Gone) throw LEAVE
      const flags = this.handle()
      words[L.Import] = Special.Handled
      words[L.Args] = flags
    }
  }
  private await(): void {
    const { words } = this
    for (let i = 0; i < this.spins; i++) {
      if (Atomics.load(words, L.Turn) === Turn.Program) return
      pause()
    }
    Atomics.store(words, L.Asleep, 1)
    while (Atomics.load(words, L.Turn) === Turn.Kernel) sleep(words, L.Turn, Turn.Kernel)
    Atomics.store(words, L.Asleep, 0)
  }
  /** Signal handlers make calls of their own, so what the waiting call had in the window is put aside. */
  private handle(): number {
    const top = this.top
    const kept = this.window.slice(0, top)
    const results = this.results.splice(0)
    const flags = this.dispatch?.() ?? 0
    this.window.set(kept)
    this.top = top
    this.results.push(...results)
    return flags
  }
  /** The program returned or threw. The answer is that it is gone, which this throws. */
  end(signal: number, code: number): never {
    this.put(0, signal)
    this.put(1, code)
    this.ask(Special.Ended)
    throw LEAVE
  }

  // The window

  begin(): void {
    this.top = WINDOW_START
    this.results.length = 0
  }
  get left(): number {
    return this.window.length - this.top
  }
  room(bytes: number): number {
    const at = this.top
    if (bytes > this.window.length - at) return 0
    this.top = (at + bytes + 7) & ~7
    return at
  }
  copyIn(ptr: number, bytes: number, at: number): void {
    this.window.set(this.guest.bytes.subarray(ptr, ptr + bytes), at)
  }
  private put(i: number, value: number | bigint): void {
    if (typeof value === "bigint")
      this.wide[(L.Args + i * WORDS_PER_ARGUMENT) / WORDS_PER_ARGUMENT] = value
    else this.words[L.Args + i * WORDS_PER_ARGUMENT] = value
  }
  /** Copies what a pointer names, and answers where it is now, or a negative errno. */
  private pass(ptr: number, bytes: number, writes: boolean): number {
    ptr >>>= 0
    bytes >>>= 0
    if (!this.guest.holds(ptr, bytes)) return -EFAULT
    const at = this.room(bytes)
    if (at === 0) return -E2BIG
    this.copyIn(ptr, bytes, at)
    if (writes) this.results.push({ ptr, at, bytes })
    return at
  }
  private finish(): void {
    for (const { ptr, at, bytes } of this.results)
      this.guest.bytes.set(this.window.subarray(at, at + bytes), ptr)
  }
  call(name: string, ...args: readonly number[]): number {
    for (const [i, value] of args.entries()) this.put(i, value)
    return this.ask(this.places.get(name)!)
  }
  /** Asks, and copies back what the kernel wrote. Only after `begin`, or it would copy the results of an earlier call again. */
  private pull(index: number): number {
    const result = this.ask(index)
    this.finish()
    return result
  }

  // Imports

  private shaped(index: number, parts: readonly Part[], fail: (errno: number) => number): Import {
    const arity = parts.length
    if (arity === 0) return () => this.ask(index)
    return ((...args: Args) => {
      this.begin()
      for (let i = 0, from = 0; i < arity; i++) {
        const { kind, bytes } = parts[i]!
        const value = args[from++]!
        if (kind === Kind.I32 || kind === Kind.I64) {
          this.put(from - 1, value)
          continue
        }
        const length = kind === Kind.Fixed ? bytes : (args[from] as number)
        const at =
          kind === Kind.Fixed && value === 0
            ? 0
            : this.pass(value as number, length, kind !== Kind.Input)
        if (at < 0) return fail(-at)
        this.put(from - 1, at)
        if (kind !== Kind.Fixed) this.put(from++, length)
      }
      return this.pull(index)
    }) as Import
  }

  private own(
    argv: StringBlock,
    environ: StringBlock,
  ): Readonly<Record<string, (index: number) => Import>> {
    const { guest } = this
    const spec: Readonly<Record<string, (index: number) => unknown>> = {
      "wasi_snapshot_preview1.args_sizes_get": () => (count: number, size: number) =>
        sizes(guest, argv, count, size),
      "wasi_snapshot_preview1.args_get": () => (pointers: number, at: number) =>
        strings(guest, argv, pointers >>> 0, at >>> 0),
      "wasi_snapshot_preview1.environ_sizes_get": () => (count: number, size: number) =>
        sizes(guest, environ, count, size),
      "wasi_snapshot_preview1.environ_get": () => (pointers: number, at: number) =>
        strings(guest, environ, pointers >>> 0, at >>> 0),
      // Its Worker runs nothing else, so the time since it began is near enough to its CPU time.
      "wasi_snapshot_preview1.clock_time_get":
        () => (clock: number, _precision: bigint, out: number) => {
          writeNs(guest.view, out >>> 0, clock < CPU_CLOCKS ? wallTime() : now())
          return 0
        },
      "wasi_snapshot_preview1.random_get": () => (ptr: number, length: number) =>
        random(guest, ptr >>> 0, length >>> 0),
      "wasi_snapshot_preview1.fd_read": (index) => this.reader(index, false),
      "wasi_snapshot_preview1.fd_pread": (index) => this.reader(index, true),
      "wasi_snapshot_preview1.fd_write":
        (index) => (fd: number, iovs: number, count: number, out: number) =>
          this.write(index, fd, iovs >>> 0, count, out >>> 0),
      "wasi_snapshot_preview1.fd_pwrite":
        (index) => (fd: number, iovs: number, count: number, offset: bigint, out: number) =>
          this.write(index, fd, iovs >>> 0, count, out >>> 0, (moved, done) =>
            this.offset(offset, moved, done),
          ),
      "wasi_snapshot_preview1.poll_oneoff":
        (index) => (from: number, to: number, count: number, events: number) =>
          this.poll(index, from >>> 0, to >>> 0, count, events >>> 0),
      "runtime_proc.exec": (index) => (ptr: number, length: number) =>
        this.start(index, ptr >>> 0, length >>> 0),
      "runtime_proc.spawn": (index) => (ptr: number, length: number) =>
        this.start(index, ptr >>> 0, length >>> 0),
      "runtime_proc.__waffle_fatal": (index) => () =>
        Atomics.load(this.words, L.Attention) === 0 ? 0 : this.ask(index),
    }
    return spec as Readonly<Record<string, (index: number) => Import>>
  }
  private start(index: number, ptr: number, length: number): number {
    this.begin()
    const at = moveRequest(this.guest, this.view, this, ptr, length)
    if (at < 0) return at
    this.put(0, at)
    this.put(1, length)
    return this.ask(index)
  }
  private poll(index: number, from: number, to: number, count: number, events: number): number {
    this.begin()
    const input = this.pass(from, count * SUBSCRIPTION_BYTES, false)
    const output = this.pass(to, count * EVENT_BYTES, true)
    const found = this.pass(events, 4, true)
    if (input < 0 || output < 0 || found < 0) return EFAULT
    this.put(0, input)
    this.put(1, output)
    this.put(2, count)
    this.put(3, found)
    return this.pull(index)
  }

  /** The address and the length of each buffer of a list, read once, see `Guest`. Or an errno. A handler can change the list while the call waits. */
  private buffers(iovs: number, count: number): Uint32Array | number {
    const { guest } = this
    if (count >>> 0 > MOST_PIECES) return EINVAL
    if (!guest.holds(iovs, count * IOVEC_BYTES)) return EFAULT
    const list = new Uint32Array(guest.bytes.slice(iovs, iovs + count * IOVEC_BYTES).buffer)
    for (let i = 0; i < list.length; i += 2) if (!guest.holds(list[i]!, list[i + 1]!)) return EFAULT
    return list
  }
  /** Copies `length` bytes between the window and a list of buffers, from byte `skip` of the list on. */
  private spread(list: Uint32Array, skip: number, length: number, at: number, into: boolean): void {
    const { bytes } = this.guest
    for (let i = 0; length > 0; i += 2) {
      const size = list[i + 1]!
      if (skip >= size) {
        skip -= size
        continue
      }
      const ptr = list[i]! + skip
      const part = Math.min(size - skip, length)
      if (into) bytes.set(this.window.subarray(at, at + part), ptr)
      else this.window.set(bytes.subarray(ptr, ptr + part), at)
      at += part
      length -= part
      skip = 0
    }
  }
  /** One buffer of `bytes` bytes in the window, as a list. Answers where its bytes are. The count that moved comes back at `WINDOW_START`. */
  private piece(fd: number, bytes: number): number {
    this.begin()
    const moved = this.room(8)
    const iov = this.room(IOVEC_BYTES)
    const at = this.room(bytes)
    this.view.setUint32(iov, at, true)
    this.view.setUint32(iov + 4, bytes, true)
    this.put(0, fd)
    this.put(1, iov)
    this.put(2, 1)
    this.put(3, moved)
    return at
  }
  private get largest(): number {
    return this.window.length - WINDOW_START - 8 - IOVEC_BYTES
  }
  private isRegular(fd: number): boolean {
    this.begin()
    const at = this.room(FDSTAT_BYTES)
    return this.call(FDSTAT, fd, at) === 0 && this.window[at] === REGULAR_FILE
  }

  private offset(offset: bigint, moved: number, done: number): void {
    this.put(3, offset + BigInt(done))
    this.put(4, moved)
  }
  private reader(index: number, positioned: boolean): unknown {
    if (positioned)
      return (fd: number, iovs: number, count: number, offset: bigint, out: number) =>
        this.read(index, fd, iovs >>> 0, count, out >>> 0, (moved, done) =>
          this.offset(offset, moved, done),
        )
    return (fd: number, iovs: number, count: number, out: number) =>
      this.read(index, fd, iovs >>> 0, count, out >>> 0)
  }
  /** A read that is larger than the window goes on only for a regular file, because another read may wait. */
  private read(
    index: number,
    fd: number,
    iovs: number,
    count: number,
    out: number,
    place?: Place,
  ): number {
    const list = this.buffers(iovs, count)
    if (typeof list === "number") return list
    const total = roomOf(list)
    let done = 0
    do {
      const bytes = Math.min(total - done, this.largest)
      const at = this.piece(fd, bytes)
      place?.(WINDOW_START, done)
      const errno = this.ask(index)
      if (errno !== 0 && done === 0) return errno
      const moved = errno === 0 ? this.view.getUint32(WINDOW_START, true) : 0
      this.spread(list, done, moved, at, true)
      done += moved
      if (moved < bytes) break
    } while (done < total && this.isRegular(fd))
    this.guest.view.setUint32(out, done, true)
    return 0
  }
  private write(
    index: number,
    fd: number,
    iovs: number,
    count: number,
    out: number,
    place?: Place,
  ): number {
    const list = this.buffers(iovs, count)
    if (typeof list === "number") return list
    const total = roomOf(list)
    let done = 0
    do {
      const bytes = Math.min(total - done, this.largest)
      const at = this.piece(fd, bytes)
      place?.(WINDOW_START, done)
      this.spread(list, done, bytes, at, false)
      const errno = this.ask(index)
      if (errno !== 0 && done === 0) return errno
      const moved = errno === 0 ? this.view.getUint32(WINDOW_START, true) : 0
      done += moved
      if (moved < bytes) break
    } while (done < total)
    this.guest.view.setUint32(out, done, true)
    return 0
  }
}

/** How many bytes all buffers of a list have room for. */
function roomOf(list: Uint32Array): number {
  let sum = 0
  for (let i = 1; i < list.length; i += 2) sum += list[i]!
  return sum
}
function sizes(
  guest: Guest,
  { count, bytes }: StringBlock,
  countAt: number,
  sizeAt: number,
): number {
  guest.view.setUint32(countAt >>> 0, count, true)
  guest.view.setUint32(sizeAt >>> 0, bytes.length, true)
  return 0
}
function strings(
  guest: Guest,
  { count, bytes }: StringBlock,
  pointers: number,
  at: number,
): number {
  if (!guest.holds(at, bytes.length) || !guest.holds(pointers, count * 4)) return EFAULT
  guest.bytes.set(bytes, at)
  for (let i = 0, start = 0; i < count; i++) {
    guest.view.setUint32(pointers + i * 4, at + start, true)
    start = bytes.indexOf(0, start) + 1
  }
  return 0
}
function random(guest: Guest, ptr: number, length: number): number {
  if (!guest.holds(ptr, length)) return EFAULT
  for (let at = 0; at < length; at += RANDOM_CHUNK)
    guest.bytes.set(fillRandom(new Uint8Array(Math.min(RANDOM_CHUNK, length - at))), ptr + at)
  return 0
}
