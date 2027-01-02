/** The program's end of a lane: its imports, which copy what a call needs into the window and ask the kernel's end. */
import { now } from "../../store/clock.ts"
import { BLOCK, type StringBlock } from "../abi/calls.ts"
import { timeOf } from "../abi/clocks.ts"
import type { GuestImport } from "../abi/imports.ts"
import { LEAVE } from "../abi/trap.ts"
import {
  Clock,
  clockErrno,
  E2BIG,
  EFAULT,
  EINVAL,
  ENOSYS,
  type GuestMemory,
  MOST_PIECES,
  writeNs,
} from "../abi/wire.ts"
import { sleep } from "../tables/sleep.ts"
import { moveRequest } from "./exec-move.ts"
import { folderInPieces } from "./folders.ts"
import {
  AHEAD_BYTES,
  endsWaits,
  Flag,
  L,
  type LaneBuffers,
  PIECE_BYTES,
  REASON_BYTES,
  Reply,
  ring,
  Special,
  TRY_AGAIN,
  Turn,
  WINDOW_BYTES,
  WINDOW_START,
  WORDS_PER_ARGUMENT,
  WRITE_BYTES,
} from "./layout.ts"
import { fillRandom } from "./realm.ts"
import { failureOf, Kind, type Part, REQUEST_BYTES, type Shape, SHAPES } from "./shapes.ts"
import { type Cut, inPieces } from "./transfers.ts"

/** What code that a program brings along can do with the lane: put something into the window, and call. */
export interface LaneCalls {
  readonly window: Uint8Array
  readonly view: DataView
  /**
   * Its first word changes when something happened that the program may want to look at: a signal, a child that ended, or
   * news on a descriptor of the last `poll_oneoff` that didn't wait. That one has to have found none of its descriptors ready:
   * otherwise nobody watches the others. `Atomics.waitAsync` waits for that.
   */
  readonly news: Int32Array
  /** To the page, when `connect` was registered with the adapter. The scripts of the program can take it, so it proves nothing. */
  readonly port: MessagePort | undefined
  /** Free bytes of the window. */
  readonly left: number
  /** Forget what is in the window. */
  begin(): void
  /** Room for so many bytes, or 0. */
  room(bytes: number): number
  /** An import by its full name. Pointers are places in the window, where results stay. */
  call(name: string, ...args: Args): number
  /** Whether a call threw this because the process is over. Whoever catches it throws it again, and makes no more calls. */
  isOver(error: unknown): boolean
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
const STDERR = 2
const WRITE = "wasi_snapshot_preview1.fd_write"
const READDIR = "wasi_snapshot_preview1.fd_readdir"
const FDSTAT = "wasi_snapshot_preview1.fd_fdstat_get"
const RANDOM_CHUNK = 65536
const MASK_BYTES = 8
const LENGTH_BYTES = 4
/** Stands in the window for a pointer that leads out of the program's memory. The kernel finds the same wrong with it, and says so when it would without a lane. */
const NOWHERE = -1
const pause: () => void = (Atomics as unknown as { pause?: () => void }).pause ?? (() => {})
type Args = readonly (number | bigint)[]
type Import = (...args: never[]) => number
/** Adds the offset to the arguments of a read or write that has one. */
type Place = (moved: number, done: number) => void

/** Something that the kernel writes for the program. */
interface Result {
  readonly argument: number
  readonly ptr: number
  readonly at: number
  readonly bytes: number
  /** Only when the call succeeds. */
  readonly ifRight: boolean
  /** Where the window has the number of values that are written, each of `size` bytes, or 0 when it is all of them. */
  readonly filled: number
  readonly size: number
}

export class Caller implements LaneCalls, Cut {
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
  isCut = false
  port: MessagePort | undefined
  /** Signal handlers that run now, inside each other. */
  private depth = 0
  /** The program's signal dispatcher, once there is an instance. Until then a signal stays where it is. */
  dispatch = (): number => 0

  constructor(
    { control, window, bell }: LaneBuffers,
    private readonly guest: GuestMemory,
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
    // Without a prototype, so that no name reaches an inherited function.
    const all = Object.create(null) as Record<string, Record<string, Import>>
    for (const [index, { module, name }] of wanted.entries()) {
      const key = `${module}.${name}`
      this.places.set(key, index)
      const make = own[key]
      const shape = SHAPES.get(key)
      const missing: Import = () => failureOf(key, ENOSYS)
      const shaped = shape && this.shaped(index, key, shape)
      const space = (all[module] ??= Object.create(null) as Record<string, Import>)
      space[name] = make?.(index) ?? shaped ?? missing
    }
    return all
  }

  // The lane

  /**
   * `tell` copies what the call has told into the program's memory. It is called once, with the result, as soon as the call is over:
   * the handlers that run before it returns can see that, change it, or jump out.
   */
  private ask(index: number, tell?: (result: number) => void): number {
    const { words } = this
    let isTold = false
    words[L.Import] = index
    words[L.Depth] = this.depth
    for (;;) {
      Atomics.store(words, L.Turn, Turn.Kernel)
      ring(this.bell)
      this.await()
      const reply: Reply = words[L.Reply]!
      if (reply === Reply.Gone) throw LEAVE
      const result = words[L.Result]!
      if (!isTold && (reply === Reply.Done || result !== BLOCK)) {
        isTold = true
        tell?.(result)
      }
      if (reply === Reply.Done) return result
      const flags = this.handle()
      words[L.Import] = Special.Handled
      words[L.Args] = flags
      words[L.Depth] = this.depth + 1
    }
  }
  private await(): void {
    const { words } = this
    for (let i = 0; i < this.spins; i++) {
      if (Atomics.load(words, L.Turn) === Turn.Program) return
      pause()
    }
    Atomics.store(words, L.Asleep, Flag.Up)
    while (Atomics.load(words, L.Turn) === Turn.Kernel) sleep(words, L.Turn, Turn.Kernel)
    Atomics.store(words, L.Asleep, Flag.Down)
  }
  /** Signal handlers make calls of their own, so what the waiting call had in the window is put aside. */
  private handle(): number {
    const { top, isCut } = this
    const kept = this.window.slice(0, top)
    const results = this.results.splice(0)
    const flags = this.run()
    this.window.set(kept)
    this.top = top
    // The last call of a handler leaves its own here. The program has them already, and their places hold other bytes now.
    this.results.length = 0
    this.results.push(...results)
    this.isCut = isCut || endsWaits(flags)
    return flags
  }
  /** The first word over a lane, before any code of the program runs. That could say it too, and is not listened to. */
  begins(): void {
    this.ask(Special.Begins)
  }
  /** Instead of `begins`: the program can't run, and why. The answer is that it is gone, which this throws. */
  refuse(why: string): never {
    const text = new TextEncoder().encode(why).subarray(0, REASON_BYTES)
    this.window.set(text, WINDOW_START)
    this.put(0, text.length)
    this.ask(Special.Refuses)
    throw LEAVE
  }
  /**
   * Returns when it is worth another try. Otherwise a first launch ends with ENOMEM. After `exec` there is no caller left to report
   * it, so the program says it itself.
   */
  noMemory(name: string): void {
    const status = this.ask(Special.NoMemory)
    if (status === TRY_AGAIN) return
    this.begin()
    const iov = this.room(IOVEC_BYTES)
    const out = this.room(LENGTH_BYTES)
    const text = new TextEncoder().encode(`${name}: Out of memory\n`)
    const at = this.room(text.length)
    this.window.set(text, at)
    this.view.setUint32(iov, at, true)
    this.view.setUint32(iov + LENGTH_BYTES, text.length, true)
    this.call(WRITE, STDERR, iov, 1, out)
    this.end(0, status)
  }
  /** A handler can jump out, and then this call never returns to the program. */
  private run(): number {
    this.depth++
    try {
      return this.dispatch()
    } finally {
      this.depth--
    }
  }
  /** The program returned or threw. The answer is that it is gone, which this throws. */
  end(signal: number, code: number): never {
    this.put(0, signal)
    this.put(1, code)
    this.ask(Special.Ended)
    throw LEAVE
  }

  // The window

  /**
   * Sends bytes ahead of the next call, which gets all of them at once and finds them behind the window. `put` copies some of them
   * into the window, from `WINDOW_START` on. Answers 0, or an errno when the kernel's end has no room for them.
   */
  private sendAhead(
    total: number,
    isWrite: boolean,
    put: (done: number, bytes: number) => void,
  ): number {
    const most = this.window.length - WINDOW_START
    for (let done = 0; done < total; done += most) {
      const bytes = Math.min(total - done, most)
      put(done, bytes)
      this.put(0, done)
      this.put(1, bytes)
      this.put(2, total)
      this.put(3, isWrite ? 1 : 0)
      const errno = this.ask(Special.Ahead)
      if (errno !== 0) return errno
    }
    return 0
  }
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
  private put(i: number, value: number | bigint): void {
    if (typeof value === "bigint")
      this.wide[(L.Args + i * WORDS_PER_ARGUMENT) / WORDS_PER_ARGUMENT] = value
    else this.words[L.Args + i * WORDS_PER_ARGUMENT] = value
  }
  /** Gives the kernel a copy of what a pointer names, and has `results` bring it back when the call `writes` there. False when there is no room for it. */
  private pass(i: number, ptr: number, bytes: number, writes: boolean): boolean {
    ptr >>>= 0
    if (!this.guest.holds(ptr, bytes)) {
      this.put(i, NOWHERE)
      return true
    }
    const at = this.room(bytes)
    if (at === 0) return false
    this.guest.copyTo(this.window, at, ptr, bytes)
    this.put(i, at)
    if (writes)
      this.results.push({ argument: i, ptr, at, bytes, ifRight: false, filled: 0, size: 1 })
    return true
  }
  /** A place for a number that the program doesn't want to know. Nothing of it is copied back. */
  private passPlace(i: number, size: number): boolean {
    const at = this.room(size)
    if (at === 0) return false
    this.put(i, at)
    this.results.push({ argument: i, ptr: 0, at, bytes: 0, ifRight: true, filled: 0, size: 1 })
    return true
  }
  private passPartial({ at: i, bytes: size, filled }: Part, args: Args): void {
    const ptr = (args[i] as number) >>> 0
    const count = (args[i + 1] as number) >>> 0
    if (!this.guest.holds(ptr, count * size)) {
      this.put(i, NOWHERE)
      this.put(i + 1, count)
      return
    }
    const most = Math.floor(Math.min(this.left, PIECE_BYTES) / size)
    const offered = Math.min(count, most)
    const bytes = offered * size
    const at = this.room(bytes)
    this.put(i, at)
    this.put(i + 1, offered)
    const place = this.words[L.Args + filled * WORDS_PER_ARGUMENT]!
    this.results.push({ argument: i, ptr, at, bytes, ifRight: true, filled: place, size })
  }
  /** The length is read once. What the kernel finds in the window is how much of the program's memory it may fill. */
  private passSized(i: number, ptr: number, lengthAt: number): void {
    ptr >>>= 0
    lengthAt >>>= 0
    if (ptr === 0 && lengthAt === 0) {
      this.put(i, 0)
      this.put(i + 1, 0)
      return
    }
    const { guest } = this
    const asked = lengthAt === 0 ? undefined : guest.take(lengthAt, LENGTH_BYTES)
    if (!asked) {
      this.put(i, NOWHERE)
      this.put(i + 1, NOWHERE)
      return
    }
    const place = this.room(LENGTH_BYTES)
    const bytes = Math.min(asked.getUint32(0, true), this.left, PIECE_BYTES)
    const isHeld = guest.holds(ptr, bytes)
    const at = isHeld ? this.room(bytes) : NOWHERE
    this.view.setUint32(place, bytes, true)
    this.put(i, at)
    this.put(i + 1, place)
    if (isHeld)
      this.results.push({ argument: i, ptr, at, bytes, ifRight: true, filled: place, size: 1 })
    const length = { argument: i + 1, ptr: lengthAt, at: place, bytes: LENGTH_BYTES, ifRight: true }
    this.results.push({ ...length, filled: 0, size: 1 })
  }
  private readonly finish = (result: number): void => {
    for (const { ptr, at, bytes, ifRight, filled, size } of this.results) {
      if (ifRight && result !== 0) continue
      const used = filled === 0 ? bytes : this.view.getUint32(filled, true) * size
      this.guest.bytes.set(this.window.subarray(at, at + Math.min(bytes, used)), ptr)
    }
  }
  written(argument: number): number {
    const result = this.results.find((one) => one.argument === argument)
    return result ? this.view.getUint32(result.at, true) : 0
  }
  call(name: string, ...args: Args): number {
    const index = this.places.get(name)
    if (index === undefined) throw new TypeError(`this lane has no ${name}`)
    for (const [i, value] of args.entries()) this.put(i, value)
    return this.ask(index)
  }
  isOver(error: unknown): boolean {
    return error === LEAVE
  }
  /** Asks, and copies back what the kernel wrote. Only after `begin`, or it would copy the results of an earlier call again. */
  private pull(index: number): number {
    return this.ask(index, this.finish)
  }

  // Imports

  private shaped(index: number, key: string, { parts }: Shape): Import {
    if (parts.length === 0) return () => this.ask(index)
    const call = (args: Args, tell?: (errno: number) => void): number => {
      this.begin()
      for (const part of parts) if (!this.place(part, args)) return failureOf(key, E2BIG)
      if (!tell) return this.pull(index)
      return this.ask(index, (result) => {
        this.finish(result)
        tell(result)
      })
    }
    if (key === READDIR) return folderInPieces(this.guest, call) as Import
    return inPieces(this.guest, this, key, call) as Import
  }
  /** Puts one or two arguments into the lane. False when the window has no room for what they lead to. */
  private place(part: Part, args: Args): boolean {
    const { kind, at: i, bytes: size } = part
    const value = args[i]!
    switch (kind) {
      case Kind.I32:
      case Kind.I64:
        this.put(i, value)
        return true
      case Kind.Fixed:
        if (value !== 0) return this.pass(i, value as number, size, true)
        if (part.hasPlace) return this.passPlace(i, size)
        this.put(i, 0)
        return true
      case Kind.Input:
      case Kind.Output: {
        const count = (args[part.count] as number) >>> 0
        this.put(part.count, count)
        return this.pass(i, value as number, count * size, kind === Kind.Output)
      }
      case Kind.Partial:
        this.passPartial(part, args)
        return true
      case Kind.Sized:
        this.passSized(i, value as number, args[i + 1] as number)
        return true
    }
  }

  private own(
    argv: StringBlock,
    environ: StringBlock,
  ): Readonly<Record<string, (index: number) => Import>> {
    const { guest } = this
    // The Worker may have waited for this program before.
    const began = now()
    const spec: Readonly<Record<string, (index: number) => unknown>> = {
      "wasi_snapshot_preview1.args_sizes_get": () => (count: number, size: number) =>
        sizes(guest, argv, count, size),
      "wasi_snapshot_preview1.args_get": () => (pointers: number, at: number) =>
        strings(guest, argv, pointers >>> 0, at >>> 0),
      "wasi_snapshot_preview1.environ_sizes_get": () => (count: number, size: number) =>
        sizes(guest, environ, count, size),
      "wasi_snapshot_preview1.environ_get": () => (pointers: number, at: number) =>
        strings(guest, environ, pointers >>> 0, at >>> 0),
      // Its Worker runs nothing else, so the time since the program began is near enough to its CPU time.
      "wasi_snapshot_preview1.clock_time_get":
        () => (clock: number, _precision: bigint, out: number) => {
          const errno = clockErrno(guest, clock, out)
          if (errno !== 0) return errno
          writeNs(guest.view, out >>> 0, clock < Clock.PROCESS_CPU ? timeOf(clock) : now() - began)
          return 0
        },
      "wasi_snapshot_preview1.random_get": () => (ptr: number, length: number) =>
        random(guest, ptr >>> 0, length >>> 0),
      "wasi_snapshot_preview1.fd_read": (index) => this.reader(index, false),
      "wasi_snapshot_preview1.fd_pread": (index) => this.reader(index, true),
      [WRITE]: (index) => (fd: number, iovs: number, count: number, out: number) =>
        this.move(false, index, fd, iovs >>> 0, count, out >>> 0),
      "wasi_snapshot_preview1.fd_pwrite":
        (index) => (fd: number, iovs: number, count: number, offset: bigint, out: number) =>
          this.move(false, index, fd, iovs >>> 0, count, out >>> 0, (moved, done) =>
            this.offset(offset, moved, done),
          ),
      "wasi_snapshot_preview1.poll_oneoff":
        (index) => (from: number, to: number, count: number, events: number) =>
          this.poll(from, to, count, events) ? this.pull(index) : EINVAL,
      "runtime_proc.ppoll":
        (index) => (from: number, to: number, count: number, events: number, mask: number) => {
          const fits = this.poll(from, to, count, events)
          if (mask === 0) this.put(4, 0)
          else this.pass(4, mask, MASK_BYTES, false)
          return fits ? this.pull(index) : -EINVAL
        },
      "runtime_proc.tty_ioctl": (index) => (fd: number, request: number, argument: number) => {
        this.begin()
        this.put(0, fd)
        this.put(1, request)
        const bytes = REQUEST_BYTES.get(request >>> 0)
        if (bytes === undefined || argument === 0) this.put(2, argument)
        else this.pass(2, argument, bytes, true)
        return this.pull(index)
      },
      "runtime_proc.exec": (index) => (ptr: number, length: number) =>
        this.start(index, ptr >>> 0, length >>> 0),
      "runtime_proc.spawn": (index) => (ptr: number, length: number) =>
        this.start(index, ptr >>> 0, length >>> 0),
      "runtime_proc.__waffle_fatal": (index) => () =>
        Atomics.load(this.words, L.Attention) === Flag.Down ? 0 : this.ask(index),
    }
    return spec as Readonly<Record<string, (index: number) => Import>>
  }
  /** A request that fits into the window needs none of the room that all programs share, so it starts whatever others have sent. */
  private start(index: number, ptr: number, length: number): number {
    this.begin()
    const request = moveRequest(this.guest, ptr, length, WINDOW_START, this.left)
    if (request === -E2BIG) return this.startAhead(index, ptr, length)
    if (typeof request === "number") return request
    const at = this.room(request.length)
    this.window.set(request, at)
    this.put(0, at)
    this.put(1, length)
    return this.ask(index)
  }
  private startAhead(index: number, ptr: number, length: number): number {
    const request = moveRequest(this.guest, ptr, length, WINDOW_BYTES, AHEAD_BYTES)
    if (typeof request === "number") return request
    const errno = this.sendAhead(request.length, false, (done, bytes) =>
      this.window.set(request.subarray(done, done + bytes), WINDOW_START),
    )
    if (errno !== 0) return -errno
    this.begin()
    this.put(0, WINDOW_BYTES)
    this.put(1, length)
    return this.ask(index)
  }
  /** The arguments of `poll_oneoff`. False when there are more subscriptions than any program has descriptors for. */
  private poll(from: number, to: number, count: number, events: number): boolean {
    this.begin()
    this.put(2, count)
    count >>>= 0
    return (
      this.pass(3, events, LENGTH_BYTES, true) &&
      this.pass(0, from, count * SUBSCRIPTION_BYTES, false) &&
      this.pass(1, to, count * EVENT_BYTES, true)
    )
  }

  /** The address and the length of each buffer of a list, read once, see `Guest`. Or an errno. A handler can change the list while the call waits. */
  private buffers(iovs: number, count: number): Uint32Array | number {
    const { guest } = this
    if (count >>> 0 > MOST_PIECES) return EINVAL
    const list = guest.pieces(iovs, count)?.slice(0, count * 2)
    if (!list) return EFAULT
    for (let i = 0; i < list.length; i += 2) if (!guest.holds(list[i]!, list[i + 1]!)) return EFAULT
    return list
  }
  /** Copies `length` bytes between the window and a list of buffers, from byte `skip` of the list on. */
  private spread(list: Uint32Array, skip: number, length: number, at: number, into: boolean): void {
    const { guest } = this
    for (let i = 0; length > 0; i += 2) {
      const size = list[i + 1]!
      if (skip >= size) {
        skip -= size
        continue
      }
      const ptr = list[i]! + skip
      const part = Math.min(size - skip, length)
      if (into) guest.bytes.set(this.window.subarray(at, at + part), ptr)
      else guest.copyTo(this.window, at, ptr, part)
      at += part
      length -= part
      skip = 0
    }
  }
  /**
   * One buffer of `bytes` bytes in the window, as a list, or behind it when they were sent ahead. Answers where its bytes are. The
   * count that moved comes back at `WINDOW_START`.
   */
  private piece(fd: number, bytes: number): number {
    this.begin()
    const moved = this.room(8)
    const iov = this.room(IOVEC_BYTES)
    const at = bytes > this.largest ? WINDOW_BYTES : this.room(bytes)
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
        this.move(true, index, fd, iovs >>> 0, count, out >>> 0, (moved, done) =>
          this.offset(offset, moved, done),
        )
    return (fd: number, iovs: number, count: number, out: number) =>
      this.move(true, index, fd, iovs >>> 0, count, out >>> 0)
  }
  /**
   * A read that is larger than the window goes on only for a regular file, because another read may wait. So does a write
   * after a handler that ends waits. Linux would go on as long as there is room.
   *
   * A write into a file is one change for everybody else, so what is larger than the window goes ahead of the call, as much as can be
   * one. Without room for that it goes in pieces, like a write to anything else, which takes the bytes as it has room for them.
   */
  private move(
    isRead: boolean,
    index: number,
    fd: number,
    iovs: number,
    count: number,
    out: number,
    place?: Place,
  ): number {
    const list = this.buffers(iovs, count)
    if (typeof list === "number") return list
    if (!this.guest.holds(out, 4)) return EFAULT
    const total = roomOf(list)
    let done = 0
    let at = 0
    let moved = 0
    const tell = (errno: number): void => {
      moved = errno === 0 ? this.view.getUint32(WINDOW_START, true) : 0
      if (isRead) this.spread(list, done, moved, at, true)
      done += moved
      if (errno === 0) this.guest.view.setUint32(out, done, true)
    }
    this.isCut = false
    const { largest } = this
    const sends = (bytes: number): boolean =>
      this.sendAhead(bytes, true, (sent, some) =>
        this.spread(list, done + sent, some, WINDOW_START, false),
      ) === 0
    let most = !isRead && total > largest && this.isRegular(fd) ? WRITE_BYTES : largest
    do {
      const whole = Math.min(total - done, most)
      const isAhead = whole > largest && sends(whole)
      if (!isAhead) most = largest
      const bytes = Math.min(whole, most)
      at = this.piece(fd, bytes)
      // One empty piece is a `read` or `write`, and the kernel looks at more for those than for an empty list.
      if (total === 0 && count !== 1 && !place) this.put(2, 0)
      place?.(WINDOW_START, done)
      if (!isRead && !isAhead) this.spread(list, done, bytes, at, false)
      const errno = this.ask(index, tell)
      if (errno !== 0 && done === 0) return errno
      if (moved < bytes) break
    } while (done < total && ((!isRead && !this.isCut) || this.isRegular(fd)))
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
  guest: GuestMemory,
  { count, bytes }: StringBlock,
  countAt: number,
  sizeAt: number,
): number {
  if (!guest.holds(countAt >>> 0, 4) || !guest.holds(sizeAt >>> 0, 4)) return EFAULT
  guest.view.setUint32(countAt >>> 0, count, true)
  guest.view.setUint32(sizeAt >>> 0, bytes.length, true)
  return 0
}
function strings(
  guest: GuestMemory,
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
function random(guest: GuestMemory, ptr: number, length: number): number {
  if (!guest.holds(ptr, length)) return EFAULT
  for (let at = 0; at < length; at += RANDOM_CHUNK)
    guest.bytes.set(fillRandom(new Uint8Array(Math.min(RANDOM_CHUNK, length - at))), ptr + at)
  return 0
}
