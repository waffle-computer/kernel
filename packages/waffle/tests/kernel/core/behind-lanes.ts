/**
 * Programs behind lanes for the tests of the core in Rust, see `kernel/core/lane-core.ts`: they have a window each and share one room
 * in the kernel's memory. Each case plays them, and the Worker that lets them go on.
 */
import { deadlineOf, type Task } from "../../../kernel/worker/task/task.ts"
import type { Calls } from "../../../kernel/abi/calls.ts"
import { newSeat, promisedWaits, type Seat } from "../../../kernel/abi/placement.ts"
import { Clock, ENOSYS, SignalMode } from "../../../kernel/abi/wire.ts"
import { FOLLOW, STAT_BYTES } from "../../../kernel/abi/file-calls.ts"
import { type Imports, offeredBy, type RustCore } from "../../../kernel/core/core.ts"
import type { Offers } from "../../../kernel/core/host-calls.ts"
import { LANES_FILE } from "../../../kernel/core/source.ts"
import { laneRoomOf } from "../../../kernel/core/tables.ts"
import { LaneCore, type LaneImport } from "../../../kernel/core/lane-core.ts"
import { WindowGuest } from "../../../kernel/lane/window-guest.ts"
import { WINDOW_BYTES } from "../../../kernel/lane/layout.ts"
import type { Args } from "../../../kernel/lane/room.ts"
import type { FileParts } from "../../../kernel/shared-memory/entry/contract.ts"
import { FileImports } from "../../../kernel/shared-memory/files/imports.ts"
import { publishFor } from "../../../kernel/shared-memory/files/publish.ts"
import { workerFiles } from "../../../kernel/shared-memory/files/worker.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import type { MaskChange } from "../../../kernel/tables/process.ts"
import { P } from "../../../kernel/tables/layout.ts"
import { LockKeeper } from "../lock-keeper.ts"
import { AT_CWD, makeWorld, OTHER, WORKER } from "../world.ts"
import { buildOf, Core } from "./builds.ts"
import { coreFile } from "./files.ts"
import { childOf } from "./relatives.ts"
import { nameForWasm } from "./replies.ts"

/** What an import returns when its answer comes later. */
const NOTED = -0x7777
/** Bytes of somebody else, and what a window has in it before. */
export const [SECRET, OWN] = [0x53, 0x11]
/** Where a program has its things in the window. */
export const [LIST, OUT, STAT, PATH, SECOND, MASK, TIME, INFO, EVENT, BUFFER] = [
  1024, 1536, 2048, 4096, 8192, 10240, 10304, 10368, 10432, 16384,
]
export const PIECE_BYTES = 8
export const PAGE = 4096
/** The calls of the kernel that tell when the module makes them. */
const WATCHED = [
  "epoll_wait",
  "peek",
  "poll",
  "push",
  "read",
  "read_at",
  "reap",
  "receive",
  "send",
  "take_pages",
  "truncate",
  "write",
  "write_pages",
]
/** What a dispatcher answers after a handler, and after one with `SA_RESTART`. */
export const [RAN, RAN_AND_RESTARTS] = [1, 1 | 2]
const HANG_MS = 10_000
export const WASI = "wasi_snapshot_preview1"
export const [FS, PROC, NET] = ["runtime_fs", "runtime_proc", "runtime_net"]
export const bytesOf = buildOf(Core.RUST, coreFile)
const module = await WebAssembly.compile(await bytesOf(LANES_FILE))
export const NAMES = offeredBy(module)

const turn = (): Promise<void> => new Promise((resolve) => void setImmediate(resolve))
/** Bytes that tell where they belong. */
export const counted = (bytes: number): Uint8Array =>
  Uint8Array.from({ length: bytes }, (_, i) => i % 251)

/** The Worker that answers lanes, without its loop. */
export class Lanes {
  readonly h: Hand
  readonly room: Uint8Array
  /** The calls that went on to TypeScript. */
  readonly missed: string[] = []
  /** Runs when the module makes one of the calls in `WATCHED`, before the kernel has it. */
  onCall: (name: string) => void = () => {}
  /** Runs when a call looks whether the disk has answered, before it does. */
  onLook: () => void = () => {}
  /** The errno of one of those calls in place of what the kernel says, or nothing. The kernel doesn't hear of it then. */
  failsWith: (name: string) => number | undefined = () => undefined
  private readonly waiting = new Map<Task, () => void>()
  private readonly rust: LaneCore
  private late: Promise<number> | undefined
  private other: Rival | undefined
  /** Use a prepared world and its file parts, or choose the number of pages in a fresh cache. */
  constructor(durable = false, handOrPages: Hand | number = new Hand(durable), files?: FileParts) {
    this.h =
      typeof handOrPages === "number"
        ? new Hand(durable).with(makeWorld(durable, handOrPages))
        : handOrPages
    const { kernel, calls } = this.h.world
    const core = kernel.core as unknown as RustCore
    const waits = promisedWaits(calls as Calls<Task>, (p) => this.wait(p))
    const note = (answer: Promise<number>): number => {
      this.late = answer
      return NOTED
    }
    this.room = new Uint8Array(
      core.modules.tables.buffer,
      laneRoomOf(core.around.at, core.modules.workers),
      WINDOW_BYTES,
    ).fill(SECRET)
    const watched = Object.create(core, { kernel: { value: this.watch(core.kernel) } }) as RustCore
    const later = { note, take: () => this.take() }
    const parts = files ?? new FileImports(workerFiles(core, publishFor(core)))
    this.rust = new LaneCore(watched, module, calls, waits, later, parts)
  }
  private watch(kernel: Offers): Offers {
    const watched = WATCHED.map((name) => {
      const offered = nameForWasm(kernel, name)
      const make = kernel[offered] as unknown as (...args: Args) => bigint | number
      const tells = (...args: Args): bigint | number => {
        this.onCall(name)
        const errno = this.failsWith(name)
        return errno === undefined ? make(...args) : BigInt(-errno) << 32n
      }
      return [offered, tells] as const
    })
    const offered = nameForWasm(kernel, "is_brought")
    const look = kernel[offered] as unknown as (...args: Args) => bigint
    const looks = (...args: Args): bigint => {
      this.onLook()
      return look(...args)
    }
    return { ...kernel, ...Object.fromEntries(watched), [offered]: looks } as Offers
  }
  /** Only for a case that asks: from then on whoever waits for the lock needs it to be there. */
  get rival(): Rival {
    this.other ??= new Rival(this.h.world)
    return this.other
  }
  take(): Promise<number> | undefined {
    const { late } = this
    this.late = undefined
    return late
  }
  /** A program of this process. */
  program(task = this.h.task): Behind {
    const imports: Imports = {}
    for (const { module, name, whole } of NAMES) {
      const slow = (): number => {
        this.missed.push(whole)
        return ENOSYS
      }
      ;(imports[module] ??= {})[name] = slow as WebAssembly.ImportValue
    }
    const seat = newSeat(task)
    const window = new SharedArrayBuffer(WINDOW_BYTES)
    const guest = new WindowGuest(window)
    this.rust.join(imports, seat, guest)
    return new Behind(this, imports, seat, window, guest)
  }
  /** One of a child, which has the same open files. */
  child(): Behind {
    return this.program(childOf(this.h, this.h.task, WORKER))
  }
  private wait(p: Task): Promise<void> {
    p.seen = this.h.world.kernel.parkedAt
    return new Promise((resolve) => {
      this.waiting.set(p, () => {
        p.deadline = Infinity
        resolve()
      })
    })
  }
  /** Lets those go on that were woken or whose time is over, and all of them until none can. */
  async settle(): Promise<void> {
    await turn()
    const { kernel } = this.h.world
    const isUp = (p: Task): boolean =>
      kernel.proc(p.slot, P.Wake) !== p.seen || deadlineOf(p) <= performance.now()
    const up = Array.from(this.waiting).filter(([p]) => isUp(p))
    if (up.length === 0) return
    for (const [p, go] of up) {
      this.waiting.delete(p)
      go()
    }
    return this.settle()
  }
  /** What a call answers in the end. */
  async through(answer: number | Promise<number>): Promise<number> {
    let isOver = false
    const over = (): void => void (isOver = true)
    void Promise.resolve(answer).then(over, over)
    const begun = performance.now()
    while (!isOver) {
      if (performance.now() - begun > HANG_MS) throw new Error("the call never ends")
      await this.settle()
    }
    return answer
  }
}
export class Behind {
  readonly bytes: Uint8Array
  readonly view: DataView
  constructor(
    private readonly lanes: Lanes,
    private readonly imports: Imports,
    readonly seat: Seat<Task>,
    window: SharedArrayBuffer,
    readonly guest: WindowGuest,
  ) {
    this.bytes = new Uint8Array(window)
    this.view = new DataView(window)
  }
  get pid(): number {
    return this.seat.proc.pid
  }
  /** A promise when it waits, or when there is a handler to run. */
  call(space: string, name: string, ...args: Args): number | Promise<number> {
    const now = (this.imports[space]![name] as unknown as LaneImport)(...args)
    return this.lanes.take() ?? now
  }
  /** For a call that is over at once. */
  now(space: string, name: string, ...args: Args): number {
    const answer = this.call(space, name, ...args)
    if (typeof answer !== "number") throw new Error(`${name} waits`)
    return answer
  }
  text(at: number, text: string): [at: number, bytes: number] {
    const bytes = new TextEncoder().encode(text)
    this.bytes.set(bytes, at)
    return [at, bytes.length]
  }
  list(...pieces: readonly (readonly [at: number, bytes: number])[]): [at: number, count: number] {
    pieces.forEach(([at, bytes], index) => {
      this.view.setUint32(LIST + index * PIECE_BYTES, at, true)
      this.view.setUint32(LIST + index * PIECE_BYTES + 4, bytes, true)
    })
    return [LIST, pieces.length]
  }
  /** Where the answer of a call is, unless it says otherwise. */
  get out(): number {
    return this.view.getUint32(OUT, true)
  }
  pipe(): readonly [reads: number, writes: number] {
    const errno = this.now(PROC, "pipe2", OUT, 0)
    if (errno !== 0) throw new Error(`pipe: ${errno}`)
    return [this.view.getUint32(OUT, true), this.view.getUint32(OUT + 4, true)]
  }
  read(fd: number, bytes: number, at = BUFFER): number | Promise<number> {
    return this.call(WASI, "fd_read", fd, ...this.list([at, bytes]), OUT)
  }
  write(fd: number, bytes: Uint8Array, at = BUFFER): number | Promise<number> {
    this.bytes.set(bytes, at)
    return this.call(WASI, "fd_write", fd, ...this.list([at, bytes.length]), OUT)
  }
  open(path: string, rights: number, flags = 0, writes = 0): number | Promise<number> {
    const how = [flags, BigInt(rights), 0n, writes, 0o666, OUT] as const
    return this.call(FS, "path_open_mode", AT_CWD, FOLLOW, ...this.text(PATH, path), ...how)
  }
  makeDirectory(path: string): number | Promise<number> {
    return this.call(WASI, "path_create_directory", AT_CWD, ...this.text(PATH, path))
  }
  sleep(milliseconds: number): number | Promise<number> {
    this.view.setBigUint64(TIME, 0n, true)
    this.view.setUint32(TIME + 8, milliseconds * 1e6, true)
    return this.call(PROC, "clock_nanosleep", Clock.MONOTONIC, 0, TIME, OUT)
  }
  mask(how: MaskChange, set: bigint, old = 0): number | Promise<number> {
    this.view.setBigUint64(MASK, set, true)
    return this.call(PROC, "signal_mask", how, MASK, old)
  }
  /** From now on `handler` runs for the signal. Its calls use the window too, so what was there is put back, as the caller does. */
  handle(signal: number, handler: () => void | Promise<void>, flags = RAN): void {
    this.now(PROC, "signal", signal, SignalMode.HANDLE)
    this.seat.dispatch = async () => {
      const kept = this.bytes.slice()
      const claimed = this.now(PROC, "claim_signal", INFO)
      if (claimed !== signal) throw new Error(`the signal ${claimed} came`)
      await handler()
      this.bytes.set(kept)
      return flags
    }
  }
  kill(pid: number, signal: number): number | Promise<number> {
    return this.call(PROC, "kill", pid, signal)
  }
}
/** Two programs with a pipe between them, and a file with other bytes that the second one can read meanwhile. */
export function two(lanes = new Lanes()): {
  readonly lanes: Lanes
  readonly first: Behind
  readonly second: Behind
  readonly reads: number
  readonly writes: number
  /** The second one makes calls with the same addresses, which say something else. */
  readonly disturb: () => void
} {
  const first = lanes.program()
  const [reads, writes] = first.pipe()
  const file = lanes.h.open("/open/a", { write: true })
  const second = lanes.child()
  const disturb = (): void => {
    second.bytes.fill(SECRET, BUFFER, BUFFER + PAGE)
    const pieces = second.list([BUFFER, PAGE - 1], [BUFFER + PAGE - 1, 1])
    second.now(WASI, "fd_pwrite", file, ...pieces, 0n, OUT)
    second.now(WASI, "fd_pread", file, ...second.list([BUFFER * 2, PAGE]), 0n, OUT)
    second.now(
      FS,
      "path_filestat_ext",
      AT_CWD,
      FOLLOW,
      ...second.text(PATH, "/etc/passwd"),
      STAT,
      STAT_BYTES,
    )
  }
  return { lanes, first, second, reads, writes, disturb }
}
/** Another Worker that has the lock now and then. It lets go when somebody waits for the lock, and at no other time. */
class Rival {
  /** How often it has taken the lock, and how often a call has waited for it. */
  taken = 0
  waited = 0
  private readonly keeper: LockKeeper
  constructor({ kernel }: Hand["world"]) {
    this.keeper = new LockKeeper(kernel, OTHER)
    const awaitLock = kernel.awaitLock.bind(kernel)
    // It is played in this thread. A missing release must fail instead of sleeping on it.
    kernel.mutex.mayPark = false
    kernel.awaitLock = () => {
      this.keeper.drop()
      this.waited++
      awaitLock()
    }
  }
  take(): void {
    this.keeper.take()
    this.taken++
  }
}
/** Each step of this call finds that somebody else has the lock, and is made again when that is over. */
export function busyAt(lanes: Lanes, call: string): () => number {
  const { disturb, waits } = busyEveryOtherTry(lanes)
  lanes.onCall = (name) => {
    if (name === call) disturb()
  }
  return waits
}
/** `waits` answers how many steps have found the lock taken until now. Each of them has waited for it once. */
export function busyEveryOtherTry({ rival }: Lanes): {
  readonly disturb: () => void
  readonly waits: () => number
} {
  const { taken, waited } = rival
  let tries = 0
  return {
    disturb() {
      if (tries++ % 2 === 0) rival.take()
    },
    waits() {
      const waits = rival.waited - waited
      const takes = rival.taken - taken
      if (waits !== takes)
        throw new Error(`${waits} waits for a lock that was taken ${takes} times`)
      return waits
    },
  }
}
export const areOf = (bytes: Uint8Array, byte: number): boolean =>
  bytes.every((one) => one === byte)
export const isSame = (got: Uint8Array, want: Uint8Array): boolean =>
  Buffer.compare(Buffer.from(got), Buffer.from(want)) === 0
