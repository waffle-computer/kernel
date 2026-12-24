/** A program without code: a test makes its calls and looks into its memory. */
import type { Calls } from "../../../kernel/abi/calls.ts"
import { parkPlacement } from "../../../kernel/abi/placement.ts"
import { type Clock, TIMER_ABSTIME, Whence } from "../../../kernel/abi/wire.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import { makePlace, type Place } from "../../../kernel/worker/program.ts"
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import type { Task } from "../core.ts"

const WASI = "wasi_snapshot_preview1"
const PROC = "runtime_proc"
const WANTED = [
  [WASI, "fd_read"],
  [WASI, "fd_write"],
  [WASI, "fd_seek"],
  [WASI, "path_rename"],
  [PROC, "pipe2"],
  [PROC, "waitid"],
  [PROC, "clock_nanosleep"],
  // A program that can have threads lets go of its files when a call is over, and before a handler.
  ["wasi", "thread-spawn"],
] as const
const PAGE = 65536
/** Where a program has its list of pieces, the answers of the kernel, and its bytes. */
const LIST = 0
const OUT = 256
const SEEK_OUT = 264
const TIME = 272
const TIME_LEFT = 288
const COUNT_UNTOUCHED = 0xdead
export const BUFFER = 4096
const PIECE_BYTES = 8
/** Where the second path of a call begins. */
const SECOND_PATH = BUFFER + 256
const [MS_PER_SECOND, NS_PER_MS] = [1e3, 1e6]
/** An address and a length. */
export type Piece = readonly [at: number, bytes: number]

/** What a test throws where a program would sleep. Nothing else may come out of a call. */
export class Asleep extends Error {}

export class Program {
  readonly place: Place
  /** Runs where the program would sleep. The call goes on when it returns. */
  onPark: () => void = () => {
    throw new Asleep("it waits")
  }
  constructor(
    readonly h: Hand,
    pages = 4,
    shared?: WebAssembly.Memory,
  ) {
    const { world } = h
    const placement = parkPlacement(world.calls as Calls<Task>, () => this.onPark())
    const wanted = WANTED.map(([module, name]) => ({ module, name }))
    const outside = { initial: pages, maximum: pages }
    const core = world.kernel.core as RustCore | undefined
    this.place = makePlace({ wanted, outside }, world.calls, placement, core, shared)
    this.place.guest.bind(this.place.memory!)
  }
  /** Who calls, when it isn't the first process. */
  by: Task | undefined
  private get task(): Task {
    return this.by ?? this.h.task
  }
  get view(): DataView {
    return new DataView(this.place.memory!.buffer)
  }
  get bytes(): Uint8Array {
    return new Uint8Array(this.place.memory!.buffer)
  }
  fill(byte: number, bytes = PAGE): void {
    this.bytes.fill(byte, BUFFER, BUFFER + bytes)
  }
  /** The list that the next `read` and `write` get. */
  list(...pieces: readonly Piece[]): void {
    pieces.forEach(([at, bytes], index) => {
      this.view.setUint32(LIST + index * PIECE_BYTES, at, true)
      this.view.setUint32(LIST + index * PIECE_BYTES + 4, bytes, true)
    })
    this.pieces = pieces.length
  }
  private pieces = 0
  /** How many bytes the last call moved, or `undefined` when it did not say. */
  get moved(): number | undefined {
    const count = this.view.getUint32(OUT, true)
    return count === COUNT_UNTOUCHED ? undefined : count
  }
  /** `undefined` when the program would sleep. */
  private call(module: string, name: string, ...args: (number | bigint)[]): number | undefined {
    const { task } = this
    this.place.seat.proc = task
    this.place.beside?.enter(task.slot)
    this.view.setUint32(OUT, COUNT_UNTOUCHED, true)
    const call = this.place.imports[module]![name] as unknown as (
      ...args: (number | bigint)[]
    ) => number
    try {
      return call(...args)
    } catch (error) {
      if (error instanceof Asleep) return undefined
      throw error
    }
  }
  pipe(flags = 0): number | undefined {
    return this.call(PROC, "pipe2", OUT, flags)
  }
  read(fd: number): number | undefined {
    return this.call(WASI, "fd_read", fd, LIST, this.pieces, OUT)
  }
  write(fd: number): number | undefined {
    return this.call(WASI, "fd_write", fd, LIST, this.pieces, OUT)
  }
  /** Sets the position of a file. A function of its own, for loops that are timed. */
  readonly seekTo = (fd: number, position: number): number | undefined =>
    this.call(WASI, "fd_seek", fd, BigInt(position), Whence.SET, SEEK_OUT)
  /** The paths are below open directories. */
  rename(fromDir: number, from: string, toDir: number, to: string): number | undefined {
    const text = new TextEncoder()
    this.bytes.set(text.encode(from), BUFFER)
    this.bytes.set(text.encode(to), SECOND_PATH)
    const [first, second] = [
      [fromDir, BUFFER, from.length],
      [toDir, SECOND_PATH, to.length],
    ] as const
    return this.call(WASI, "path_rename", ...first, ...second)
  }
  /** The same without a net around it, for a stack that is full. The task is the one that called last. */
  get rawWrite(): (fd: number) => number {
    const write = this.place.imports[WASI]!.fd_write as unknown as (...args: number[]) => number
    return (fd) => write(fd, LIST, this.pieces, OUT)
  }
  waitid(kind: number, id: number, options: number): number | undefined {
    return this.call(PROC, "waitid", kind, id, options, OUT)
  }
  /** Until a time of the clock, or with `isLong` for so many milliseconds. */
  sleep(clock: Clock, milliseconds: number, isLong: boolean): number | undefined {
    this.view.setBigInt64(TIME, BigInt(Math.floor(milliseconds / MS_PER_SECOND)), true)
    this.view.setInt32(TIME + 8, (milliseconds % MS_PER_SECOND) * NS_PER_MS, true)
    this.view.setBigInt64(TIME_LEFT, -1n, true)
    const flags = isLong ? 0 : TIMER_ABSTIME
    return this.call(PROC, "clock_nanosleep", clock, flags, TIME, TIME_LEFT)
  }
  /** Milliseconds that the last sleep did not get, or `undefined` when it did not say. */
  get left(): number | undefined {
    const seconds = this.view.getBigInt64(TIME_LEFT, true)
    if (seconds === -1n) return undefined
    return Number(seconds) * MS_PER_SECOND + this.view.getInt32(TIME_LEFT + 8, true) / NS_PER_MS
  }
}
