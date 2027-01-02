/**
 * Programs on two Workers that map the same file, on the real core, bridge, delivery, exchange, turns, publication and storage.
 * They store and note as compiled code does.
 */
import { expect } from "bun:test"
import { wrapped } from "../../../../kernel/abi/gate.ts"
import type { GuestImport } from "../../../../kernel/abi/imports.ts"
import { BLOCK } from "../../../../kernel/abi/calls.ts"
import {
  causeOf,
  clearSeat,
  Jspi,
  jspiEntrance,
  jspiPlacement,
  type Placement,
  Restart,
} from "../../../../kernel/abi/placement.ts"
import { Access, EINTR, Signal } from "../../../../kernel/abi/wire.ts"
import { StoreNotes } from "../../../../kernel/shared-memory/exchange/contract.ts"
import type { FromPage, Recipient } from "../../../../kernel/shared-memory/delivery/mail.ts"
import { PageBuffers } from "../../../../kernel/shared-memory/delivery/page.ts"
import { workerBuffers } from "../../../../kernel/shared-memory/delivery/worker.ts"
import { threadsIn } from "../../../../kernel/shared-memory/turns/thread.ts"
import { crossingOf } from "../../../../kernel/shared-memory/entry/crossings.ts"
import { mappedWorker } from "../../../../kernel/mapped.ts"
import type { MappedThread } from "../../../../kernel/shared-memory/lifetime/contract.ts"
import { type Image, makePlace, type Place } from "../../../../kernel/worker/program.ts"
import type { ProgramEntry } from "../../../../kernel/shared-memory/entry/program-entry.ts"
import { get, I32 } from "../../../../kernel/worker/wasm-code.ts"
import { bytes, declareSharedMemoryPlatform } from "../../../../memory/platform.ts"
import { SharedMemoryLedger } from "../../../../memory/reservations.ts"
import { MemoryMap } from "../../../../kernel/tables/regions.ts"
import { type Busy, MappingCalls } from "../../../../kernel/shared-memory/calls.ts"
import { Lifetime } from "../../../../kernel/shared-memory/lifetime/lifetime.ts"
import { RustCore } from "../../core.ts"
import { TableOwner } from "../../../../kernel/core/host/table-owner.ts"
import {
  Errno,
  Job,
  LEAVING,
  M,
  MEMORY_BASE,
  P,
  PAGE_OWNER,
  signaled,
} from "../../../../kernel/tables/layout.ts"
import { makeTask, type Task } from "../../../../kernel/worker/task/task.ts"
import { mapAt, Operation, PROT } from "../../core/mapping-fixture.ts"
import { diskCore } from "../../core/version.ts"
import { giveMemory } from "../../given-memory.ts"
import { endProcess, forkProcess, programTask } from "../../processes.ts"
import { ProgramStarts } from "../../program-start.ts"
import { WorkerJobs } from "../../worker-jobs.ts"
import {
  AT_CWD,
  idle,
  makeWorld,
  newProgramMemory,
  newWorkerWith,
  OTHER,
  type World,
} from "../../world.ts"
import { build, call as calls, I64 } from "../../worker/module.ts"
import { bind, copy, first, programAt } from "../fixture.ts"
import { type Wake, wakeOf, wakingProgram } from "./table.ts"

import { Threads } from "../../../../kernel/worker/instances/threads.ts"
import { registerName } from "../../../../kernel/worker/prepare/registers.ts"

const PAGE = 65536
const PAGES = copy / PAGE + 8
/** With a page for the exchanges of each of two threads that have no notes. */
const MOST_PAGES = PAGES + 2
const [LIST, OUT, DATA] = [256, 512, 1024]
const COPY = copy
const TWIN = copy + PAGE
const COPY_2 = copy + 2 * PAGE
const TWIN_2 = copy + 3 * PAGE
const PATH = "/open/mapped"
const PATH_2 = "/open/second"
const [WASI, PROC, FS] = ["wasi_snapshot_preview1", "runtime_proc", "runtime_fs"]
const CALLS: readonly GuestImport[] = [
  { module: WASI, name: "fd_read" },
  { module: WASI, name: "fd_write" },
  { module: WASI, name: "fd_pread" },
  { module: WASI, name: "fd_pwrite" },
  { module: WASI, name: "sched_yield" },
  { module: WASI, name: "clock_time_get" },
  { module: PROC, name: "__waffle_wait32" },
  { module: PROC, name: "__waffle_wait64" },
  { module: PROC, name: "__waffle_atomic" },
  { module: FS, name: "mmap_shared" },
]
/** What a program calls whose instructions nobody has prepared for mappings. */
const UNPREPARED = CALLS.filter(({ name }) => name !== "__waffle_atomic")
const [NOTIFY, WAIT32, ADD32, LOAD32] = [0, 1, 0x1e, 0x10]
const WAIT_TYPES: Readonly<Record<string, string>> = {
  __waffle_wait32: "iiIi",
  __waffle_wait64: "iIIi",
}
const PROGRAM = 0
const turn = (): Promise<void> => new Promise((resolve) => void setImmediate(resolve))

function rustOf({ core }: World["kernel"]): RustCore {
  if (!(core instanceof RustCore)) throw new Error("A mapping needs the core in Rust")
  return core
}

class System {
  readonly other: World
  readonly forPage: TableOwner
  readonly errors: unknown[] = []
  readonly ledger: SharedMemoryLedger
  readonly page: PageBuffers
  private readonly recipients = new Map<number, Recipient>()
  readonly locals = new Map<World, ReturnType<typeof workerBuffers>>()
  private readonly workers = new Map<World, ReturnType<typeof mappedWorker>>()
  loads = 0
  /** Whether filling a copy breaks off. */
  breaks = false
  /** The page has no room for a buffer that a Worker asks for. */
  refuses = false
  private isTurnOver = false
  /** The buffers that are on their way, while they don't arrive. */
  private readonly late = new Map<World, (() => void)[]>()

  /** A world that is given has its files already. */
  constructor(
    readonly world = makeWorld(false),
    hasFiles = false,
  ) {
    const { kernel, at, tasks } = this.world
    const lifecycle = { ...idle, tick: (p: Task) => this.tick(p) }
    const own = newProgramMemory()
    this.other = newWorkerWith(own, kernel.memory, at, OTHER, tasks, undefined, lifecycle)
    const forPage = new TableOwner(kernel.memory, at, PAGE_OWNER)
    forPage.mutex.mayPark = false
    const core = diskCore(forPage)
    forPage.core = core
    this.forPage = forPage
    const platform = declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(16 * PAGE),
      counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
    })
    this.ledger = new SharedMemoryLedger(platform)
    this.page = new PageBuffers({ ready: core }, this.ledger.openRuntime(platform), {
      all: () => this.recipients.values(),
      current: (target) => this.recipients.get(target.number) === target,
      wake() {},
      failed: (error) => this.errors.push(error),
    })
    this.join(this.world)
    this.join(this.other)
    if (hasFiles) return
    for (const path of [PATH, PATH_2])
      this.world.root.put(
        path,
        Uint8Array.from({ length: PAGE }, (_, i) => i % 251),
        0o666,
      )
  }
  /** The next call of a program on the second Worker ends with giving way to others there. */
  endTurn(): void {
    this.isTurnOver = true
    this.other.calls.moves(Infinity)
  }
  private tick(p: Task): number {
    const { kernel } = this.other
    if (kernel.isStopped(p.slot)) return kernel.blockWhileStopped(p.slot)
    if (p.yielding) return BLOCK
    if (!this.isTurnOver) return 0
    this.isTurnOver = false
    p.yielding = true
    return BLOCK
  }
  /** From now on this Worker gets nothing from the page. */
  holdBack(world: World): void {
    this.late.set(world, [])
  }
  arrive(world: World): void {
    const late = this.late.get(world) ?? []
    this.late.delete(world)
    for (const deliver of late) deliver()
  }
  private deliver(world: World, message: () => void): void {
    const late = this.late.get(world)
    if (late) late.push(message)
    else message()
  }
  private join(world: World): void {
    const core = rustOf(world.kernel)
    const target: Recipient = {
      number: core.worker,
      worker: {
        postMessage: (message: FromPage) => this.deliver(world, () => local.receive(message)),
      },
    }
    const local = workerBuffers(core, (message) => {
      if (!this.refuses || !("wantPart" in message)) return this.page.receive(target, message)
      const { wantPart: answeredPart, request } = message
      queueMicrotask(() => local.receive({ answeredPart, request, errno: Errno.NOMEM }))
    })
    this.locals.set(world, local)
    this.recipients.set(core.worker, target)
    this.page.welcome(target)
    const { kernel } = world
    const load = async () => {
      this.loads++
      return this.binder
    }
    this.workers.set(world, mappedWorker(core, { kernel, beforeMapping: () => 0 }, load))
  }
  private readonly binder: typeof bind = (...given) => {
    const own = bind(...given)
    const fill: typeof own.fill = (...what) => {
      if (this.breaks) throw new Error("the copy is half filled")
      own.fill(...what)
    }
    return { ...own, fill }
  }
  /** `hasNotes`: whether its compiled code is prepared for mappings. */
  async program(world = this.world, hasNotes = true, share = false): Promise<Program> {
    const { kernel } = world
    const task = programTask(kernel)
    world.tasks.push(task)
    const id = giveMemory(kernel, task.slot, PAGES, MOST_PAGES)
    rustOf(kernel).setMemoryPages(id, PAGES)
    return this.begun(new Program(world, task, id, this.workers.get(world)!, hasNotes, share))
  }
  /** Another thread on the second Worker or in the same instance. */
  async thread(sibling: Program, local = false): Promise<Program> {
    const {
      task: { slot, pid },
      id,
      memory,
      pages,
      hasNotes,
      supply,
    } = sibling
    const { world } = this
    const other = local ? world : this.other
    other.kernel.begin()
    if (!local) rustOf(other.kernel).learnMemory(id)
    other.kernel.addModule(PROGRAM, Job.Thread)
    const number = new ProgramStarts(world.kernel).spawnThread(slot, 0, 0)
    expect(number).toBeGreaterThan(1)
    const jobs = new WorkerJobs(other.kernel)
    const row = jobs.nextJob()
    expect(row).toBeGreaterThanOrEqual(0)
    other.kernel.takeJob(row)
    jobs.finishJob(row)
    const task = makeTask(row, pid, slot, number)
    const worker = this.workers.get(other)!
    return this.begun(
      new Program(other, task, id, worker, hasNotes, local && sibling, memory, pages, supply),
    )
  }
  private async begun(program: Program): Promise<Program> {
    await program.begin()
    return program
  }
}

/** A call that answers an i32, with something before it. */
function after(
  first: WebAssembly.ImportValue,
  signature: string,
  wait: WebAssembly.ImportValue,
): WebAssembly.ImportValue {
  const params = Array.from(signature, (letter) => (letter === "I" ? I64 : I32))
  const type = { params, results: [I32] }
  const bytes = build({
    imports: [
      { module: "m", name: "first", params: [], results: [] },
      { module: "m", name: "wait", ...type },
    ],
    functions: [
      {
        ...type,
        code: calls(0).concat(
          params.flatMap((_, i) => get(i)),
          calls(1),
        ),
        export: "both",
      },
    ],
  })
  const { exports } = new WebAssembly.Instance(new WebAssembly.Module(bytes), {
    m: { first, wait },
  })
  return exports.both as WebAssembly.ImportValue
}

class Program {
  readonly notes = programAt(first)
  readonly place: Place
  readonly placement: Placement<Task>
  thread: MappedThread | undefined
  /** As the host has it: this begins and ends the turns of whoever runs here. */
  private readonly lifetime: Lifetime<Image>
  private readonly image: Image
  private lender: Task | undefined
  /** With the instruction, of a program without notes. The second one is that of the copies that its forks go on in. */
  wake!: Wake
  wakeInFork!: Wake
  /** What happens in its next short wait, after the exchange and before the kernel counts it as a waiter. */
  onLook: (() => void) | undefined
  /** What happens in its next read before the kernel looks whether there is something. */
  onRead: (() => Promise<void>) | undefined
  sleeps = 0
  /** What happens at its next sleep. */
  onSleep: (() => void | Promise<void>) | undefined
  /** What happens once its next call has to sleep, while it is still in. */
  onBlock: (() => void) | undefined
  private readonly view: DataView

  constructor(
    readonly world: World,
    public task: Task,
    readonly id: number,
    worker: ReturnType<typeof mappedWorker>,
    readonly hasNotes: boolean,
    share: boolean | Program,
    readonly memory = new WebAssembly.Memory({ initial: PAGES, maximum: MOST_PAGES, shared: true }),
    /** How many pages the threads of the program have. */
    readonly pages = Int32Array.of(PAGES),
    /** Whether the program can have no more memory. */
    readonly supply = { isEmpty: false },
  ) {
    this.view = new DataView(memory.buffer)
    const { calls, kernel } = world
    this.lifetime = new Lifetime(rustOf(kernel), kernel, worker)
    if (typeof share !== "boolean") {
      this.notes = share.notes
      this.placement = share.placement
      this.image = share.image.threads!.take()
      this.place = this.image.place
      this.place.seat.proc = task
      task.image = this.image
      return
    }
    const isOver = (p: Task): boolean => calls.gone(p)
    const asleep = (p: Task): Promise<void> => this.asleep(p)
    this.placement = jspiPlacement<Task>(calls, (p) => {
      const { onBlock } = this
      this.onBlock = undefined
      onBlock?.()
      return (
        (p.image?.place ?? this.place).entry?.outside(p, asleep, { sleep: asleep, isOver }) ??
        asleep(p)
      )
    })
    this.place = makePlace(
      { wanted: hasNotes ? CALLS : UNPREPARED },
      calls,
      this.placement,
      rustOf(kernel),
      memory,
      { ...worker.programs, enter: (...given) => this.looking(worker.programs.enter(...given)) },
    )
    const program = { wanted: CALLS, shared: true }
    const exports = hasNotes ? { ...this.notes, [registerName(0)]: this.notes.note_turn } : {}
    this.image = { place: this.place, program, exports, number: id } as unknown as Image
    this.place.guest.bind(memory, { words: pages, at: 0 })
    this.place.seat.proc = task
    this.place.beside!.enter(task.slot)
    this.place.entry!.connect({
      exports: { ...(hasNotes && this.notes), __waffle_grow: (more) => this.grow(more) },
      isCaptured: () => false,
    })
    if (share) {
      this.image = new Threads(this.image, Number(hasNotes)).take(true)
      this.place = this.image.place
      this.place.seat.proc = task
      task.image = this.image
    }
    if (hasNotes) return
    // It has an instance as the kernel makes one, and wakes through its table.
    const instance = wakingProgram(this.place, { memory, words: pages, most: MOST_PAGES })
    this.wake = wakeOf(instance)
    this.wakeInFork = wakeOf(instance, true)
  }
  private looking(entry: ProgramEntry | undefined): ProgramEntry | undefined {
    if (!entry) return undefined
    const surround = entry.surround.bind(entry)
    entry.surround = (imports, wanted, wake) => {
      const own = imports.runtime_proc!
      const looks = (): void => {
        const { onLook } = this
        this.onLook = undefined
        onLook?.()
      }
      own.__waffle_wait32 = after(looks, WAIT_TYPES.__waffle_wait32!, own.__waffle_wait32!)
      const files = imports[WASI]!
      const reads = new Jspi.Suspending(() => {
        const { onRead } = this
        this.onRead = undefined
        return onRead?.()
      })
      files.fd_read = after(reads, "iiii", files.fd_read!)
      return surround(imports, wanted, wake)
    }
    return entry
  }
  async begin(): Promise<void> {
    this.place.seat.enter?.()
    await this.lifetime.comesIn(this.image)
    this.thread = this.lifetime.threadIn(this.image)
  }
  /** What the host does with a program that has ended. Answers the status that its parent hears. */
  async isOver(): Promise<number | undefined> {
    const { task, world } = this
    const why = world.kernel.proc(task.slot, P.Kill)
    if (why !== 0) task.over ??= why === LEAVING ? world.kernel.exitOf(task.slot) : signaled(why)
    await this.end().catch(() => (task.over = signaled(Signal.KILL)))
    clearSeat(this.place.seat)
    return task.over
  }
  private async occupy(task: Task): Promise<void> {
    this.task = task
    this.place.seat.proc = task
    this.place.beside!.enter(task.slot)
    await this.begin()
  }
  /** Forks, and the child goes on here in the same memory. */
  async lends(): Promise<void> {
    const { world, task } = this
    const { kernel } = world
    await this.end()
    const slot = forkProcess(kernel, task.slot)
    expect(slot).toBeGreaterThan(0)
    const child = makeTask(slot, kernel.proc(slot, P.Pid))
    world.tasks.push(child)
    rustOf(kernel).passMemory(task.slot, slot)
    this.lender = task
    await this.occupy(child)
  }
  /** The child is over, and whoever has lent it the memory goes on. */
  async givesBack(): Promise<void> {
    const { world, task, lender } = this
    rustOf(world.kernel).passMemory(task.slot, lender!.slot)
    this.lifetime.ends(task.slot)
    endProcess(world.kernel, task.slot, task.over!)
    this.lifetime.sweep()
    await this.occupy(lender!)
  }

  private grow(more: number): number {
    if (this.supply.isEmpty) return -1
    const had = this.memory.grow(more)
    this.pages[0]! += more
    return had
  }

  private async asleep(p: Task): Promise<void> {
    const { kernel } = this.world
    const seen = kernel.parkedAt
    const { slot, deadline } = p
    this.sleeps++
    const { onSleep } = this
    this.onSleep = undefined
    await onSleep?.()
    // It only gives way, so it goes on without a wake.
    if (p.yielding) {
      p.yielding = false
      return turn()
    }
    while (kernel.proc(slot, P.Wake) === seen && performance.now() < deadline) {
      if (this.world.calls.gone(p)) return
      await turn()
    }
  }

  /** Which rooms the threads of the program have. */
  get rooms(): BigUint64Array {
    return new BigUint64Array(this.memory.buffer, first - StoreNotes.header + 8, 1)
  }
  /** As its compiled code stores: the note first. */
  store(at: number, value: number): void {
    this.place.seat.enter?.()
    const { store_notes, note_turn } = this.notes
    const note = store_notes.value + Math.floor(at / StoreNotes.piece) * 4
    if (this.hasNotes) Atomics.store(new Uint32Array(this.memory.buffer), note / 4, note_turn.value)
    this.view.setUint32(at, value, true)
  }
  load(at: number): number {
    return this.view.getUint32(at, true)
  }
  async call(name: string, ...args: (number | bigint)[]): Promise<number> {
    this.place.seat.enter?.()
    const wanted = CALLS.find((each) => each.name === name)!
    const { seat, imports } = this.place
    const call = imports[wanted.module]![name]!
    const signature = WAIT_TYPES[name] ?? crossingOf(wanted)!.signature
    const run = Jspi.promising(wrapped(signature, call, seat.broken))
    try {
      return await (run as (...args: unknown[]) => Promise<number>)(...args)
    } catch (error) {
      throw causeOf(seat, error)
    }
  }
  async atomic(...given: [number, number, bigint, bigint]): Promise<bigint> {
    this.place.seat.enter?.()
    const run = Jspi.promising(this.place.imports.runtime_proc!.__waffle_atomic)
    try {
      return (await (run as (...args: unknown[]) => Promise<unknown>)(...given)) as bigint
    } catch (error) {
      throw causeOf(this.place.seat, error)
    }
  }
  move(name: "fd_read" | "fd_write", fd: number, at: number, length = 1): Promise<number> {
    this.view.setUint32(LIST, at, true)
    this.view.setUint32(LIST + 4, length, true)
    return this.call(name, fd, LIST, 1, OUT)
  }
  open(path = PATH): number {
    return this.world.by.open(this.task, AT_CWD, path, true, 0, Access.READ | Access.WRITE, 0, 0)
  }
  moveAt(
    name: "fd_pread" | "fd_pwrite",
    fd: number,
    place: number,
    length: number,
  ): Promise<number> {
    this.view.setUint32(LIST, DATA, true)
    this.view.setUint32(LIST + 4, length, true)
    return this.call(name, fd, LIST, 1, BigInt(place), OUT)
  }
  map(fd: number, prot = PROT, twin = TWIN, at = COPY, from = 0n): Promise<number> {
    const { Map } = Operation
    return this.call("mmap_shared", Map, fd, from, PAGE, prot, 0, 0, at, twin, PAGE, OUT)
  }
  /** How many threads of the program can store now. */
  get inside(): number {
    return threadsIn(this.world.words, this.id)()
  }
  /** Just before the first work of the next mapping call, and after its own exchange. */
  atWork(happens: () => void): void {
    const entry = this.place.entry!
    const { working } = entry
    entry.working = () => {
      entry.working = working
      happens()
      return working.call(entry)
    }
  }
  /** Its handler for this sleeps once in its first call. */
  raiseAsleep(signal: number, asleep: () => void): void {
    const { kernel, signals } = this.world
    const { seat, entry } = this.place
    const { task } = this
    let hasSlept = false
    const own = this.placement.blocking(seat, {
      arity: 0,
      restart: Restart.SYS,
      interrupted: () => EINTR,
      call: () => {
        if (hasSlept) return 1
        hasSlept = true
        signals.claimSignal(task.slot)
        kernel.parkedAt = kernel.proc(task.slot, P.Wake)
        this.onSleep = () => {
          asleep()
          kernel.wakeProcess(task.slot)
        }
        return BLOCK
      },
    })
    seat.dispatch = jspiEntrance().dispatch(entry!.aroundHandlers(own as unknown as () => number))
    signals.handle(task.slot, signal)
    signals.kill(task.pid, signal)
  }
  /** It has a handler for this, and gets it now. */
  raise(signal: number, handler: () => void): void {
    const { signals } = this.world
    const { seat, entry } = this.place
    const { task } = this
    const dispatch = (): number => {
      signals.claimSignal(task.slot)
      handler()
      return 1
    }
    const own = wrapped("", dispatch, seat.broken) as unknown as () => number
    seat.dispatch = jspiEntrance().dispatch(entry!.aroundHandlers(own))
    signals.handle(task.slot, signal)
    signals.kill(task.pid, signal)
  }
  unmap(): Promise<number> {
    const { Unmap } = Operation
    return this.call("mmap_shared", Unmap, -1, 0n, 0, 0, COPY, PAGE, 0, 0, 0, OUT)
  }
  /** The part of its only mapping. */
  get part(): number {
    const { words } = this.world
    const map = words[MEMORY_BASE + this.id * M.WORDS + M.Maps]!
    return words[mapAt(map) + MemoryMap.Part]!
  }
  get maps(): number {
    const { words } = this.world
    let count = 0
    let map = words[MEMORY_BASE + this.id * M.WORDS + M.Maps]!
    for (; map !== 0; map = words[mapAt(map) + MemoryMap.NextOfMemory]!) count++
    return count
  }
  get turns(): number {
    return this.world.words[MEMORY_BASE + this.id * M.WORDS + M.Turn]!
  }
  busy(part: number, action: Busy): void {
    const core = rustOf(this.world.kernel)
    const answer = new MappingCalls(core).call(
      "mapping_busy",
      core.caller(this.task.slot),
      part,
      action,
    )
    expect(answer).toBe(0)
  }
  get isMapped(): boolean {
    return this.world.words[MEMORY_BASE + this.id * M.WORDS + M.Maps] !== 0
  }
  async end(): Promise<void> {
    await this.lifetime.goesOut(this.image)
    this.image.threads?.leave(this.image)
  }
}

export {
  PAGE,
  PAGES,
  OUT,
  DATA,
  COPY,
  TWIN,
  COPY_2,
  TWIN_2,
  PATH,
  PATH_2,
  NOTIFY,
  WAIT32,
  ADD32,
  LOAD32,
  turn,
  rustOf,
  System,
  Program,
}
