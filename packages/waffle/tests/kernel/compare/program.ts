/** A program without code. What it passes to the kernel is put into its memory, and its imports are called one by one. */
import { HostSignals } from "../host-signals.ts"
import { makeTask, type Task } from "../../../kernel/worker/task/task.ts"
import { forkProcess, setProcessWord, childSlot, endProcess } from "../processes.ts"
import type { Calls } from "../../../kernel/abi/calls.ts"
import { causeOf, clearSeat, parkPlacement } from "../../../kernel/abi/placement.ts"
import { LEAVE } from "../../../kernel/abi/trap.ts"
import { Kind, type Part, SHAPES } from "../../../kernel/lane/shapes.ts"
import { makePlace, type Place } from "../../../kernel/worker/program.ts"
import { correctBlocks } from "../blocks.ts"
import type { ChildStart } from "../../../kernel/tables/process.ts"
import { P } from "../../../kernel/tables/layout.ts"
import type { RustCore } from "../core.ts"
import { jumpOut, StillWaits } from "../still-waits.ts"
import { OTHER } from "../workers.ts"
import type { World } from "../world.ts"

/** How a call ended that did not return. */
export const Ended = {
  /** It would have to wait. The program can make it again. */
  WAITS: "waits",
  /** The process is over. */
  LEFT: "left",
} as const
export type Answer = number | (typeof Ended)[keyof typeof Ended]

/** So many bytes of a program's memory. */
export interface Room {
  readonly at: number
  readonly length: number
}
/** A pointer as it is, also a wrong one. */
export interface At {
  readonly at: number
  readonly length?: number
}
/**
 * What a call gets, by its shape in `lane/shapes.ts`: a number, a text or bytes to read, how many values it may write, or
 * `null` for no pointer. Room for a result can be left out at the end.
 */
export type Given = number | bigint | string | Uint8Array | null | At | undefined

/** More than a pipe holds. */
const PAGES = 4
const MOST_PAGES = 65536
/** Arguments and small results come first, and then what is read and written. */
const START = 64
export const BUFFER = 32768
const ALIGNED = 8
const PIECE_BYTES = 8
/** Of the word that says how long a value is. */
const LENGTH_BYTES = 4
/** What nobody has written yet. */
export const UNTOUCHED = 0xee
const PROC = "runtime_proc"
const SPACES = ["wasi_snapshot_preview1", "runtime_fs", "runtime_net", PROC] as const
const WAIT = "__waffle_wait32"
const LAST_CALL = "thread_exit"
/** With this import a program can have threads, and its calls keep the files that they use. */
const THREADS = { module: "wasi", name: "thread-spawn" }
const FOR_EVER = -1n
const encoder = new TextEncoder()

const isPointer = (given: Given): given is At =>
  typeof given === "object" && given !== null && !(given instanceof Uint8Array) && "at" in given
interface Import {
  readonly module: string
  readonly full: string
  readonly parts: readonly Part[]
}
export function importOf(name: string): Import {
  for (const module of SPACES) {
    const full = `${module}.${name}`
    // A shape has them in the order of a lane's window, and a case gives them in that of the arguments.
    const parts = SHAPES.get(full)?.parts.toSorted((one, other) => one.at - other.at)
    if (parts) return { module, full, parts }
  }
  throw new Error(`lane/shapes.ts knows no call ${name}`)
}

/** What the calls of a program need of their world. */
export type InWorld = Pick<World, "seat" | "tasks" | "calls" | "kernel" | "files">

export class Program<In extends InWorld = World> {
  readonly memory: WebAssembly.Memory
  /** Its children, in the order in which it made them. */
  readonly children: Task[] = []
  /** Where the last call had room for its results. */
  rooms: readonly Room[] = []
  /** Takes the place of each call, for somebody who writes down what it does. It makes the call itself. */
  around: (name: string, make: () => Answer) => Answer = (_name, make) => make()
  private next = START
  private readonly places = new Map<string, Place>()
  /** Who still waits, and in which call. */
  private readonly asleep = new Map<Task, Place>()
  constructor(
    readonly world: In,
    readonly isShared: boolean,
    memory?: WebAssembly.Memory,
    /** Whoever has to wait runs this instead, and looks again. Without it the call is over then, see `Ended.WAITS`. */
    private readonly whileWaiting?: () => void,
  ) {
    this.memory =
      memory ??
      new WebAssembly.Memory({
        initial: PAGES,
        maximum: isShared ? MOST_PAGES : PAGES,
        shared: isShared,
      })
  }
  /** The same program in another Worker that has the same tables. */
  in(world: World): Program {
    const program = new Program(world, this.isShared, this.memory)
    program.children.push(...this.children)
    return program.as(this.task)
  }
  get bytes(): Uint8Array {
    return new Uint8Array(this.memory.buffer)
  }
  get kernel(): World["kernel"] {
    return this.world.kernel
  }
  /** Who calls. */
  get task(): Task {
    return this.world.seat.proc
  }
  /** One of `USERS`, by its place there, or a process. */
  as(caller: number | Task): this {
    this.world.seat.proc = typeof caller === "number" ? this.world.tasks[caller]! : caller
    return this
  }

  /** Where the last call put its results. */
  get outs(): readonly number[] {
    return this.rooms.map(({ at }) => at)
  }
  /** Where the last call put its first result. */
  get out(): number {
    return this.outs[0] ?? 0
  }

  /** Calls the import with this name as a program would. Its result is an errno, except where docs/host-abi.md says otherwise. */
  call(name: string, ...given: readonly Given[]): Answer {
    const { module, parts } = importOf(name)
    this.rooms = []
    const args: (number | bigint)[] = []
    parts.forEach((part, i) => {
      const [first, count] = this.passed(part, given[i])
      args[part.at] = first!
      // It isn't always the next argument.
      if (count !== undefined) args[part.count] = count
    })
    this.next = START
    return this.around(name, () => this.make(module, name, args))
  }
  protected make(module: string, name: string, args: readonly (number | bigint)[]): Answer {
    this.goOn()
    const place = this.enter(module, name)
    const call = place.imports[module]![name] as unknown as (
      ...args: readonly (number | bigint)[]
    ) => number
    try {
      const result = this.withCause(place, () => call(...args))
      if (!this.kernel.core) correctBlocks(this.world.files, this.memory, name, args, result)
      return result
    } catch (error) {
      if (error instanceof StillWaits) {
        error.over()
        this.asleep.set(this.task, place)
        return Ended.WAITS
      }
      if (error === LEAVE) return Ended.LEFT
      throw error
    }
  }
  /** Whoever makes another call sleeps no more, so a handler has jumped out of the one in which they waited. */
  goOn(): void {
    const place = this.asleep.get(this.task)
    if (!place) return
    this.asleep.delete(this.task)
    place.seat.proc = this.task
    jumpOut(place.seat)
  }
  /** What breaks off a call in Rust reaches its caller as a trap. */
  private withCause(place: Place, call: () => number): number {
    try {
      return call()
    } catch (thrown) {
      const error = causeOf(place.seat, thrown)
      if (!(error instanceof StillWaits)) this.cutOff(place)
      throw error
    }
  }
  private enter(module: string, name: string): Place {
    const place = this.placeOf(module, name)
    place.seat.proc = this.task
    place.beside?.enter(this.task.slot)
    return place
  }
  /** The last call of a thread. No lane has it. */
  leave(): Answer {
    return this.around(LAST_CALL, () => this.make(PROC, LAST_CALL, []))
  }
  /** Waits while the word at `address` is 0, for so many nanoseconds or for ever. Only programs with threads do that, so no lane has it. */
  waitAt(address: number, timeout = FOR_EVER): Answer {
    return this.around(WAIT, () => this.make(PROC, WAIT, [address, 0, timeout, 0]))
  }
  /** Wakes up to `count` threads that wait there. */
  wakeAt(address: number, count: number): number {
    const place = this.enter(PROC, WAIT)
    const { beside, wake } = place
    return this.withCause(place, () => (beside?.wake ?? wake)(address, count, 0))
  }
  read(fd: number, ...lengths: readonly number[]): Answer {
    return this.move("fd_read", fd, lengths)
  }
  write(fd: number, ...lengths: readonly number[]): Answer {
    this.fill()
    return this.move("fd_write", fd, lengths)
  }
  writeText(fd: number, text: string): Answer {
    const bytes = encoder.encode(text)
    this.bytes.set(bytes, BUFFER)
    return this.move("fd_write", fd, [bytes.length])
  }
  /** From a place in the file on. Its position stays. */
  readAt(fd: number, position: number, ...lengths: readonly number[]): Answer {
    return this.move("fd_pread", fd, lengths, position)
  }
  writeAt(fd: number, position: number, ...lengths: readonly number[]): Answer {
    this.fill()
    return this.move("fd_pwrite", fd, lengths, position)
  }
  /** A word of the last call's first result. */
  word(index = 0): number {
    return new DataView(this.memory.buffer).getInt32(this.out + index * 4, true)
  }
  /** A list with one piece, for a call that reads or writes. The bytes are where `moved` finds them. */
  pieceOf(bytes: Uint8Array): Uint8Array {
    this.bytes.set(bytes, BUFFER)
    return new Uint8Array(Uint32Array.of(BUFFER, bytes.length).buffer)
  }
  /** What the last call wrote or read into its pieces. */
  moved(): Uint8Array {
    return this.bytes.slice(BUFFER, BUFFER + this.word())
  }
  /** A signal sent by the system, also on Linux. */
  signalProcess(pid: number, signal: number): number {
    return new HostSignals(this.kernel).trySignal(pid, signal)
  }
  signalGroup(group: number, signal: number): number {
    return new HostSignals(this.kernel).tryGroup(group, signal)
  }
  /** Stage a fixture before the next call. Linux has no process table to edit. */
  setProcessWord(slot: number, field: P, value: number): void {
    setProcessWord(this.kernel, slot, field, value)
  }
  /** Finish this process or one of its children, including on Linux. */
  end(slot: number, status: number): void {
    endProcess(this.kernel, slot, status)
  }
  /** A child of the caller, in the Worker of the other programs. It is answered as a number when there is none. */
  fork(worker = OTHER): Task | number {
    return this.born(forkProcess(this.kernel, this.task.slot), worker)
  }
  /** A child for `posix_spawn`, which is as after `fork` where `start` says nothing else. */
  spawn(start: Partial<ChildStart>): Task | number {
    const same = { beginsSession: false, group: undefined, mask: undefined, defaults: 0 }
    const slot = (this.kernel.core ?? this.kernel).spawnChild(this.task.slot, { ...same, ...start })
    return this.born(childSlot(this.kernel, this.task.slot, slot), OTHER)
  }
  private born(slot: number, worker: number): Task | number {
    const { kernel } = this
    if (slot < 0) return slot
    const child = makeTask(slot, kernel.proc(slot, P.Pid))
    this.setProcessWord(slot, P.Worker, worker)
    this.children.push(child)
    return child
  }

  /** Each byte says where it is. */
  private fill(): void {
    const { bytes } = this
    for (let at = BUFFER; at < bytes.length; at++) bytes[at] = at + (at >>> 8)
  }
  private move(
    name: string,
    fd: number,
    lengths: readonly number[],
    ...position: number[]
  ): Answer {
    // With any other shape the call would get another number of pieces than the case names, or none.
    const takesPieces = ({ kind, bytes }: Part): boolean =>
      kind === Kind.Input && bytes === PIECE_BYTES
    if (!importOf(name).parts.some(takesPieces)) throw new Error(`${name} takes no list of pieces`)
    const list = new Uint32Array(lengths.flatMap((length) => [BUFFER, length]))
    let at = BUFFER
    lengths.forEach((length, i) => {
      list[i * 2] = at
      at += length
    })
    return this.call(name, fd, new Uint8Array(list.buffer), ...position)
  }
  /** Room for so many bytes, which nobody has written yet. */
  private room(length: number): number {
    const at = this.next
    this.next += Math.ceil(length / ALIGNED) * ALIGNED
    if (this.next > BUFFER) throw new RangeError("this is too much for one call")
    this.bytes.fill(UNTOUCHED, at, at + length)
    return at
  }
  private put(bytes: Uint8Array): number {
    const at = this.room(bytes.length)
    this.bytes.set(bytes, at)
    return at
  }
  private passed({ kind, bytes }: Part, given: Given): readonly (number | bigint)[] {
    if (kind === Kind.I32) return [given as number]
    if (kind === Kind.I64) return [BigInt(given as number | bigint)]
    const hasLength = kind !== Kind.Fixed
    if (given === null) return hasLength ? [0, 0] : [0]
    if (kind === Kind.Sized) return this.sized(given)
    if (isPointer(given)) return hasLength ? [given.at, given.length!] : [given.at]
    if (kind === Kind.Input) {
      const text = typeof given === "string" ? encoder.encode(given) : given
      // Anything else would become an empty list, and the call would do nothing on both sides.
      if (!(text instanceof Uint8Array)) throw new Error(`bytes are wanted, and not ${given}`)
      return [this.put(text), text.length / bytes]
    }
    if (given instanceof Uint8Array) return [this.put(given)]
    const count = hasLength ? (given as number) : 1
    const at = this.room(count * bytes)
    this.rooms = this.rooms.concat({ at, length: count * bytes })
    return hasLength ? [at, count] : [at]
  }
  /** Room for so many bytes, and a word with that number. After the call it says how long the value is. */
  private sized(room: Given): readonly number[] {
    if (typeof room !== "number") throw new Error("the most that finds room is wanted")
    const at = this.room(room)
    const length = this.put(new Uint8Array(Uint32Array.of(room).buffer))
    this.rooms = this.rooms.concat({ at, length: room }, { at: length, length: LENGTH_BYTES })
    return [at, length]
  }
  private placeOf(module: string, name: string): Place {
    const { pid, slot, threaded } = this.task
    const key = [pid, slot, name, threaded].join()
    const known = this.places.get(key)
    if (known) return known
    const { calls, kernel } = this.world
    const { whileWaiting } = this
    const stop = (): never => {
      throw new StillWaits(place.seat)
    }
    const placement = parkPlacement(calls as Calls<Task>, whileWaiting ?? stop)
    const place: Place = makePlace(
      // Only a program that has this one has threads, and its calls hold the files that they use.
      { wanted: [{ module, name }].concat(this.isShared || threaded ? THREADS : []) },
      calls,
      placement,
      kernel.core as RustCore | undefined,
      this.memory,
    )
    place.guest.bind(this.memory)
    this.places.set(key, place)
    return place
  }
  /** Nothing of a call that did not return is there for the next one. */
  private cutOff({ seat }: Place): void {
    clearSeat(seat)
    for (const note of seat.notes) note.forget()
  }
}
