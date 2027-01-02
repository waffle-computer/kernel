/** A program on the real core and the real bridge, whose stack can be put aside. Its turns only write down what they are asked for. */
import type { GuestImport } from "../../../../kernel/abi/imports.ts"
import { wrapped } from "../../../../kernel/abi/gate.ts"
import {
  causeOf,
  Jspi,
  jspiEntrance,
  jspiPlacement,
  type Placement,
} from "../../../../kernel/abi/placement.ts"
import type {
  Binder,
  EntryHost,
  MappedPrograms,
  Steps,
  ThreadTurns,
  TurnsOf,
} from "../../../../kernel/shared-memory/entry/contract.ts"
import { crossingOf } from "../../../../kernel/shared-memory/entry/crossings.ts"
import { NoteHeader } from "../../../../kernel/shared-memory/entry/notes.ts"
import {
  type Asleep,
  type EnteredThread,
  ProgramEntry,
  type Sleep,
} from "../../../../kernel/shared-memory/entry/program-entry.ts"
import { mapsFiles } from "../../../../kernel/shared-memory/entry/selected.ts"
import { makePlace, type Place } from "../../../../kernel/worker/program.ts"
import { RustCore } from "../../core.ts"
import { M, MEMORY_BASE, P } from "../../../../kernel/tables/layout.ts"
import { type Task } from "../../../../kernel/worker/task/task.ts"
import { giveMemory } from "../../given-memory.ts"
import { makeWorld } from "../../world.ts"
import { copy, first, programAt } from "../fixture.ts"
import { type Wake, wakeOf, wakingProgram } from "./table.ts"

const [WASI, PROC, FS] = ["wasi_snapshot_preview1", "runtime_proc", "runtime_fs"]
export const PAGE = 65536
/** Mapped, as far as the notes say. */
export const MAPPED = copy
/** Private memory of the program. */
export const PRIVATE = 1024
export const OUT = 512
const LIST = 256
const PAGES = copy / PAGE + 8
const HANDLED = 1
const PART = 1
const NONE_MAPPED = 0
/** By then a program that waits for a wake never gets one. */
const HANG_MS = 10_000
const ATOMIC = "__waffle_atomic"
const MAP: GuestImport = { module: FS, name: "mmap_shared" }
const CALLS: readonly GuestImport[] = [
  { module: WASI, name: "fd_read" },
  { module: WASI, name: "fd_write" },
  { module: WASI, name: "clock_time_get" },
  { module: WASI, name: "sched_yield" },
  { module: PROC, name: "pipe2" },
  { module: PROC, name: "getpid" },
  { module: PROC, name: "start_status" },
  { module: PROC, name: "__waffle_wait32" },
  { module: PROC, name: "__waffle_wait64" },
  { module: PROC, name: ATOMIC },
  { module: "wasi", name: "thread-spawn" },
]
/** The types of the two imports that the entry takes no part in. */
const RAW: Readonly<Record<string, string>> = { __waffle_wait32: "iiIi", __waffle_wait64: "iIIi" }

interface More {
  readonly isMapped?: boolean
  readonly hasNotes?: boolean
  /** Without it the program can't map anything. */
  readonly canMap?: boolean
  /** Whether its instructions are prepared for mappings. */
  readonly isPrepared?: boolean
  /** What it doesn't import. */
  readonly lacks?: readonly string[]
}

export class Rig {
  readonly world = makeWorld()
  readonly events: string[] = []
  readonly place: Place
  readonly placement: Placement<Task>
  readonly memory = new WebAssembly.Memory({ initial: PAGES, maximum: PAGES + 1, shared: true })
  readonly program = programAt(first)
  readonly task: Task = this.world.seat.proc
  thread: EnteredThread | undefined
  loads = 0
  /** What the exchange waits for on its way here. */
  loading: Promise<unknown> | undefined
  /** How often the program was asked for one page more. */
  grown = 0
  entries = 0
  isCaptured = false
  /** The program sleeps until something wakes it, and not only for a moment. */
  isPatient = false
  /** What happens once a call has to sleep, while the program is still in. */
  onBlock: (() => void) | undefined
  /** What happens while the program sleeps. */
  onSleep: (() => void) | undefined
  /** What an exchange has to wait for before it can begin. */
  hold: Promise<unknown> | undefined
  /** What an exchange throws. */
  fault: Error | undefined
  /** What leaving throws without leaving. The memory is as good as before. */
  stuck: Error | undefined
  /** An exchange needs the buffer of what is mapped. When it is not there, it comes with 0 and never with an errno. */
  refusal: number | undefined
  /** Whether the Worker has the buffer of what is mapped. */
  hasBuffer = true
  /** The buffer never comes, and nobody says so. */
  isLost = false
  /** Each turn that the exchange has heard of. */
  readonly turns: number[] = []
  /** What an instruction reads. */
  value = 0n
  errno = 0
  hasMaps = (at: number): boolean => Atomics.load(this.world.words, at) !== NONE_MAPPED
  private turn = 1
  private readonly buffer = new SharedArrayBuffer(8)
  private readonly memoryAt: number

  constructor({
    isMapped = true,
    hasNotes = true,
    canMap = true,
    isPrepared = true,
    lacks = [],
  }: More = {}) {
    const { world, task, memory } = this
    const { calls, kernel } = world
    const { core } = kernel
    if (!(core instanceof RustCore)) throw new Error("these cases need a Rust core")
    const id = giveMemory(kernel, task.slot, PAGES, PAGES)
    core.setMemoryPages(id, PAGES)
    this.memoryAt = MEMORY_BASE + id * M.WORDS
    this.placement = jspiPlacement<Task>(calls, (p) => {
      this.onBlock?.()
      return this.outside(p, this.waiting.sleep)
    })
    const own = CALLS.filter(({ name }) => (isPrepared || name !== ATOMIC) && !lacks.includes(name))
    const wanted = canMap ? own.concat(MAP) : own
    this.place = makePlace({ wanted }, calls, this.placement, core, memory, this.mapped(core))
    this.place.guest.bind(memory)
    this.place.seat.proc = task
    this.place.beside!.enter(task.slot)
    this.place.entry?.connect({
      exports: {
        ...(hasNotes && this.program),
        __waffle_grow: () => {
          this.grown++
          return PAGES - 1
        },
      },
      isCaptured: () => this.isCaptured,
    })
    if (isMapped) this.map()
  }

  static async started(more?: More): Promise<Rig> {
    const rig = new Rig(more)
    rig.thread = rig.place.entry!.begin(rig.task)
    // As a host does.
    await rig.place.entry!.readyToFill()
    await rig.thread.start()
    rig.take()
    return rig
  }

  private mapped(core: RustCore): MappedPrograms {
    const { kernel } = this.world
    const nothing = (() => 0) as WebAssembly.ImportValue
    const bind = (() => ({
      setTurn: (turn: number) => {
        this.turns.push(turn)
        this.program.note_turn.value = turn
      },
      note: () => {},
    })) as unknown as Binder
    const mapsOf = (id: number): number => MEMORY_BASE + id * M.WORDS + M.Maps
    const host: EntryHost = {
      kernel,
      buffers: {
        get: () => (this.hasBuffer ? this.buffer : undefined),
        request: () => this.request(),
      },
      partAt: (_caller, address) => (address >= MAPPED && address < MAPPED + PAGE ? PART : 0),
      caller: (slot) => core.caller(slot),
      hasMaps: (id) => this.hasMaps(mapsOf(id)),
      maps: {
        tables: core.modules.tables,
        at: (id) => mapsOf(id) * Int32Array.BYTES_PER_ELEMENT,
      },
      load: () => {
        this.loads++
        return this.loading?.then(() => bind) ?? Promise.resolve(bind)
      },
      turns: (options) => this.turnsOf(options),
      signalOf: (error) => (error === this.fault && error ? 9 : undefined),
      beforeMapping: () => {
        this.events.push("mapping")
        return this.errno
      },
    }
    return {
      enter: ({ wanted, memory }, ...given) => {
        if (!mapsFiles(wanted, memory.buffer instanceof SharedArrayBuffer)) return undefined
        this.entries++
        return new ProgramEntry(host, ...given)
      },
      files: () => ({
        need: () => 0,
        take: () => 0,
        finish: () => {},
        wait: () => 0,
        forget: () => {},
        putAside: () => () => {},
      }),
      work: () => ({ mapping_work: nothing, mapping_futex: nothing }),
    }
  }

  /** What the page answers when somebody needs the buffer. */
  request(): Promise<number> {
    this.events.push("request")
    if (this.isLost) return new Promise(() => {})
    const errno = this.refusal ?? 0
    if (errno === 0) this.hasBuffer = true
    return Promise.resolve(errno)
  }

  private turnsOf({ run }: TurnsOf): ThreadTurns {
    const { events } = this
    const says = (what: string) => this.steps(what)
    const enters = (): void => run.setTurn(++this.turn)
    return {
      *start() {
        enters()
        yield* says("start")
      },
      *enter() {
        enters()
        yield* says("enter")
      },
      leave: () => {
        const { stuck } = this
        this.stuck = undefined
        if (stuck) throw stuck
        events.push("leave")
        if (this.fault) throw this.fault
      },
      *before() {
        enters()
        yield* says("before")
      },
      after: () => says("after"),
      atomic: (opcode, address, first, second) => this.atomic(opcode, address, first, second),
      note: (address, bytes) => {
        run.note(address, bytes)
        events.push(`note ${address}+${bytes}`)
      },
      fill: () => {},
    }
  }
  private *steps(what: string): Steps<void> {
    this.events.push(what)
    if (this.fault) throw this.fault
    const { hold, refusal } = this
    while (refusal !== undefined && !this.hasBuffer) {
      yield { part: PART }
      if (this.fault) throw this.fault
    }
    if (!hold) return
    let isOver = false
    void hold.then(() => (isOver = true))
    while (!isOver) yield { settles: hold }
  }
  private *atomic(...given: [number, number, bigint, bigint]): Steps<bigint> {
    yield* this.steps(`atomic ${given.join(" ")}`)
    return this.value
  }

  /** As a host does it for a call of `p`. */
  outside(p: Task, work: Sleep): Promise<void> {
    return this.place.entry?.outside(p, work, this.waiting) ?? work(p)
  }
  private readonly waiting: Asleep = {
    sleep: () => this.asleep(),
    isOver: (p) => this.world.calls.gone(p),
  }
  private async asleep(): Promise<void> {
    const { kernel } = this.world
    const seen = kernel.parkedAt
    this.events.push("sleep")
    // Whoever has to wake it does that first.
    await new Promise((resolve) => setTimeout(resolve, 0))
    this.onSleep?.()
    const longest = performance.now() + HANG_MS
    while (this.isPatient && kernel.proc(this.task.slot, P.Wake) === seen) {
      if (performance.now() > longest) throw new Error("Nobody wakes the program")
      await new Promise((resolve) => setTimeout(resolve, 1))
    }
  }

  /** From now on something is mapped, or nothing. */
  map(isMapped = true): void {
    this.world.words[this.memoryAt + M.Maps] = Number(isMapped)
    if (isMapped) this.header.widen(MAPPED, PAGE)
  }
  get header(): NoteHeader {
    return new NoteHeader(this.memory, first)
  }
  get rooms(): bigint {
    return new BigUint64Array(this.memory.buffer, first - 16, 2)[1]!
  }
  get view(): DataView {
    return new DataView(this.memory.buffer)
  }
  /** What has happened since the last look. */
  take(): string[] {
    return this.events.splice(0)
  }

  async call(name: string, ...args: (number | bigint)[]): Promise<number> {
    const import_ = CALLS.concat(MAP).find((each) => each.name === name)!
    const signature = RAW[name] ?? crossingOf(import_)!.signature
    return this.run(signature, this.place.imports[import_.module]![name]!, args)
  }
  /** As a program calls it. */
  async run(
    signature: string,
    call: WebAssembly.ImportValue,
    args: readonly (number | bigint)[],
  ): Promise<number> {
    const { seat } = this.place
    const run = Jspi.promising(wrapped(signature, call, seat.broken))
    try {
      return await (run as (...args: unknown[]) => Promise<number>)(...args)
    } catch (error) {
      throw causeOf(seat, error)
    }
  }
  /** How it wakes with the instruction that the kernel has replaced, itself or as a forked process. */
  waking(isForked = false): Wake {
    const { place, memory } = this
    const words = Int32Array.of(PAGES)
    return wakeOf(wakingProgram(place, { memory, words, most: PAGES + 1 }), isForked)
  }
  /** An atomic instruction, and what it answers to the program. */
  async instruction(...given: [number, number, bigint, bigint]): Promise<bigint> {
    const run = Jspi.promising(this.place.imports.runtime_proc!.__waffle_atomic)
    try {
      return (await (run as (...args: unknown[]) => Promise<unknown>)(...given)) as bigint
    } catch (error) {
      throw causeOf(this.place.seat, error)
    }
  }

  async pipe(): Promise<{ readonly from: number; readonly to: number }> {
    if ((await this.call("pipe2", OUT, 0)) !== 0) throw new Error("no pipe")
    this.take()
    return { from: this.view.getInt32(OUT, true), to: this.view.getInt32(OUT + 4, true) }
  }
  move(name: "fd_read" | "fd_write", fd: number, at: number, bytes: number): Promise<number> {
    this.view.setUint32(LIST, at, true)
    this.view.setUint32(LIST + 4, bytes, true)
    return this.call(name, fd, LIST, 1, OUT)
  }

  /** The program has a handler for this, and it is due. */
  raise(signal: number, handler: () => void): void {
    const { signals } = this.world
    const { place, task } = this
    const dispatch = (): number => {
      signals.claimSignal(task.slot)
      handler()
      return HANDLED
    }
    const own = wrapped("", dispatch, place.seat.broken) as unknown as () => number
    place.seat.dispatch = jspiEntrance().dispatch(place.entry!.aroundHandlers(own))
    this.send(signal)
  }
  send(signal: number): void {
    const { signals } = this.world
    signals.handle(this.task.slot, signal)
    signals.kill(this.task.pid, signal)
  }
}
