/** Programs on two Workers that map files through the real bridge, with suspended stacks. The page's
 * delivery, the ledger, the file pages and the exchange module are real too. Only the scans of a
 * thread's stores and the storage behind the parts are stand-ins. */
import { expect } from "bun:test"
import type { Calls } from "../../../../kernel/abi/calls.ts"
import { JS_TAG } from "../../../../kernel/abi/gate.ts"
import { Guest } from "../../../../kernel/abi/guest.ts"
import { THROWN } from "../../../../kernel/abi/module-shape.ts"
import {
  causeOf,
  Jspi,
  jspiPlacement,
  newSeat,
  Restart,
  type Seat,
} from "../../../../kernel/abi/placement.ts"
import { Access } from "../../../../kernel/abi/wire.ts"
import type { Imports } from "../../../../kernel/core/core.ts"
import { MAX_MEMORY_OBJECTS, MemoryMap, MemoryPart } from "../../../../kernel/tables/regions.ts"
import {
  BufferAction,
  Busy,
  MappingCalls,
  PartState,
} from "../../../../kernel/shared-memory/calls.ts"
import type { FromPage, Recipient } from "../../../../kernel/shared-memory/delivery/mail.ts"
import { PageBuffers } from "../../../../kernel/shared-memory/delivery/page.ts"
import { WorkerBuffers } from "../../../../kernel/shared-memory/delivery/worker.ts"
import { StoreNotes } from "../../../../kernel/shared-memory/exchange/contract.ts"
import type { HeldPart } from "../../../../kernel/shared-memory/exchange/exchange.ts"
import type { MappingRange } from "../../../../kernel/shared-memory/exchange/thread.ts"
import type {
  MappedStorage,
  MappedThread,
  Steps,
  WaitingKernel,
  WorkHost,
} from "../../../../kernel/shared-memory/work/contract.ts"
import { mappingWork } from "../../../../kernel/shared-memory/work/work.ts"
import { bytes, declareSharedMemoryPlatform } from "../../../../memory/platform.ts"
import { SharedMemoryLedger } from "../../../../memory/reservations.ts"
import { RustCore } from "../../core.ts"
import { Scheduler } from "../../../../kernel/core/host/scheduler.ts"
import { Job, M, MEMORY_BASE, P, PAGE_OWNER } from "../../../../kernel/tables/layout.ts"
import { makeTask, type Task } from "../../../../kernel/worker/task/task.ts"
import { withTheRest } from "../../core/files.ts"
import {
  FREE,
  mapAt,
  NONE,
  Operation,
  PAGE,
  PAGES,
  partAt,
  PROT,
} from "../../core/mapping-fixture.ts"
import { diskCore } from "../../core/version.ts"
import { giveMemory } from "../../given-memory.ts"
import { programTask } from "../../processes.ts"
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
import { bind } from "../fixture.ts"

/** What the page pays for the buffer of one page of a file. */
export const SIZE = PAGE + (PAGE / StoreNotes.piece) * BigUint64Array.BYTES_PER_ELEMENT
/** In the first page, where no case maps anything. */
export const ROOM = 16384
export const OUT = 64
const RESULTS = 5
const PROGRAM = 0
const ENDLESS = 0x7fffffff

export const turn = (): Promise<void> => new Promise((resolve) => void setImmediate(resolve))
export async function until(isSo: () => boolean): Promise<void> {
  while (!isSo()) await turn()
}

interface Request {
  op?: number
  fd?: number
  offset?: number
  length?: number
  prot?: number
  old?: number
  oldLength?: number
  copy?: number
  twin?: number
  capacity?: number
}
function rustOf({ core }: Scheduler): RustCore {
  if (!(core instanceof RustCore)) throw new Error("A mapping needs the core in Rust")
  return core
}

export class System {
  readonly errors: unknown[] = []
  readonly other: World
  readonly ledger: SharedMemoryLedger
  readonly page: PageBuffers
  readonly recipients = new Map<number, Recipient>()
  readonly buffers = new Map<World, WorkerBuffers>()
  /** What the page has sent while a case holds it back. */
  held: (() => void)[] | undefined
  /** Whose mail is held back then. Otherwise that of both. */
  heldFor: World | undefined
  /** Whether a program of the second Worker has to let the others go on. */
  givesWay = false
  private readonly reader: MappingCalls
  private readonly agent: number

  constructor(
    readonly world = makeWorld(false),
    budget = 8 * SIZE,
  ) {
    const { kernel, at, tasks } = world
    const tick = (task: Task): number => {
      const { kernel: own } = this.other
      if (own.isStopped(task.slot)) return own.blockWhileStopped(task.slot)
      return this.givesWay ? own.blockUntil(task.slot) : idle.tick(task)
    }
    this.other = newWorkerWith(newProgramMemory(), kernel.memory, at, OTHER, tasks, undefined, {
      ...idle,
      tick,
    })
    const forPage = new Scheduler(kernel.memory, at, PAGE_OWNER)
    forPage.mutex.mayPark = false
    const agent = diskCore(forPage)
    this.reader = new MappingCalls(agent)
    this.agent = agent.caller(0)
    const platform = declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(budget),
      counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
    })
    this.ledger = new SharedMemoryLedger(platform)
    this.page = new PageBuffers({ ready: agent }, this.ledger.openRuntime(platform), {
      all: () => this.recipients.values(),
      current: (target) => this.recipients.get(target.number) === target,
      wake() {},
      failed: (error) => this.errors.push(error),
    })
    this.join(world)
    this.join(this.other)
  }

  private join(world: World): void {
    const core = rustOf(world.kernel)
    const number = core.worker
    const take = (message: FromPage): void => local.receive(message)
    const postMessage = (message: FromPage): void => {
      if (this.held && (this.heldFor ?? world) === world) this.held.push(() => take(message))
      else take(message)
    }
    const target = { number, worker: { postMessage } }
    const local = new WorkerBuffers(core, (message) => this.page.receive(target, message))
    this.recipients.set(number, target)
    this.buffers.set(world, local)
    this.page.welcome(target)
  }
  letGo(): void {
    const { held = [] } = this
    this.held = undefined
    for (const send of held) send()
  }

  /** A process with a memory of its own. The kernel can believe in more pages than there are. */
  program(world = this.world, pages = PAGES): Program {
    const { kernel } = world
    const task = programTask(kernel)
    world.tasks.push(task)
    const id = giveMemory(kernel, task.slot, pages, pages)
    rustOf(kernel).setMemoryPages(id, pages)
    const memory = new WebAssembly.Memory({ initial: PAGES, maximum: PAGES, shared: true })
    return new Program(this, world, task, memory, pages)
  }
  /** Another thread of the same program, on the second Worker. */
  thread({ world: { kernel }, seat, memory }: Program): Program {
    const { other } = this
    const { slot, pid } = seat.proc
    other.kernel.begin()
    rustOf(other.kernel).learnMemory(kernel.memoryOf(slot))
    other.kernel.addModule(PROGRAM, Job.Thread)
    const number = new ProgramStarts(kernel).spawnThread(slot, 0, 0)
    expect(number).toBeGreaterThan(1)
    const jobs = new WorkerJobs(other.kernel)
    const row = jobs.nextJob()
    expect(row).toBeGreaterThanOrEqual(0)
    other.kernel.takeJob(row)
    jobs.finishJob(row)
    return new Program(this, other, makeTask(row, pid, slot, number), memory)
  }

  state(part: number): number {
    return this.reader.call("mapping_part", this.agent, part)
  }
  /** Says for the page that a part has its buffer, or gets none, and that all bytes are there. For
   * parts that are too large to make. */
  describe({ world }: Program, part: number, isRefused = false): void {
    const say = (action: BufferAction, owner: number): number =>
      this.reader.call("mapping_buffer", this.agent, part, action, owner)
    if (isRefused) return expect(say(BufferAction.Refuse, 0)).toBe(0)
    expect(say(BufferAction.Share, rustOf(world.kernel).worker)).toBe(1)
    expect(say(BufferAction.Ready, 0)).toBe(0)
    const { words } = world
    const row = partAt(part)
    words[row + MemoryPart.Filled] = words[row + MemoryPart.Pieces]!
    words[row + MemoryPart.State] = PartState.Full
  }
  /** The parts that have a buffer, or wait for one. */
  parts(): number[] {
    return Array.from({ length: MAX_MEMORY_OBJECTS }, (_, i) => i + 1).filter((part) => {
      const state = this.state(part)
      return state > PartState.None && state !== PartState.Leaving
    })
  }

  /** Retires at once what nobody maps, as the real one does for parts without changes. */
  sweep(world: World): void {
    const core = rustOf(world.kernel)
    const calls = new MappingCalls(core)
    for (const part of this.parts()) this.retire(calls, core.caller(0), part)
  }
  private retire(calls: MappingCalls, caller: number, part: number): void {
    const state = this.state(part)
    const hasBuffer = state === PartState.Ready || state === PartState.Full
    if (hasBuffer && calls.call("mapping_busy", caller, part, Busy.Take) !== FREE) return
    const isOver = calls.call("mapping_retire", caller, part, false) === 1
    if (hasBuffer) expect(calls.call("mapping_busy", caller, part, Busy.Release)).toBe(0)
    if (isOver) this.page.leaving(part)
  }
  async isEmpty(): Promise<void> {
    await until(() => this.ledger.snapshot().reservedBytes === 0)
    expect(this.parts()).toEqual([])
    expect(this.errors).toEqual([])
  }
}

type Before = () => Steps<void>
/** What a case does at one of the places where a program uses its host. */
interface Hooks {
  /** Before each hold of a part, and before a sweep. */
  stack?(): void
  /** Between the looks and stores that a wait consists of. */
  words?(): void
  proc?(): void
  parked?(): void
  sleep?(): void
  /** Can answer in place of the buffer that this Worker has. */
  buffer?(part: number): SharedArrayBuffer | undefined
  /** Can answer in place of the page. */
  request?(part: number): Promise<number> | undefined
  /** Before the work looks at what it has to do. */
  load?(): void
  /** In place of a fill, with Busy held. */
  fill?(map: MappingRange, file: HeldPart): void
}

/** One thread that runs in an image with its own bridge. */
export class Program {
  readonly seat: Seat<Task>
  readonly calls: MappingCalls
  readonly guest = new Guest()
  readonly output: Uint32Array
  readonly bytes: Uint8Array
  readonly hooks: Hooks = {}
  readonly saved: number[] = []
  before: Before = function* () {}
  save: MappedStorage["save"] = function* () {
    yield { turn: true }
    return 0
  }
  sleeps = 0
  loads = 0
  sweeps = 0
  private readonly exports: WebAssembly.Exports
  private readonly map: (...args: (number | bigint)[]) => Promise<number>
  /** Any other call. The program rests in it when it is stopped. */
  readonly nextCall: () => Promise<number>

  constructor(
    readonly system: System,
    readonly world: World,
    task: Task,
    readonly memory: WebAssembly.Memory,
    pages = PAGES,
  ) {
    this.seat = newSeat(task)
    this.guest.bind(memory)
    this.output = new Uint32Array(memory.buffer, OUT, RESULTS)
    this.bytes = new Uint8Array(memory.buffer)
    this.calls = new MappingCalls(this.core)
    const placement = jspiPlacement(world.calls as Calls<Task>, (p) => this.sleep(p))
    const owner = { operation: undefined }
    const work = mappingWork(this.seat, placement, this.host(), () => owner)
    const next = placement.blocking(this.seat, {
      arity: 0,
      restart: Restart.SYS,
      interrupted: () => 0,
      call: () => 0,
    })
    this.nextCall = Jspi.promising(next)
    const module = this.core.modules.sharedBridge
    const offered = {
      program: { memory, pages: () => pages },
      kernel: this.core.kernel,
      host: {
        ...work,
        wait_for_lock: () => this.core.around.awaitLock(),
        wait_once: () => {
          throw new Error("No case sleeps for a word")
        },
      },
      turns: {
        budget: new WebAssembly.Global({ value: "i32", mutable: true }, ENDLESS),
        broken: this.seat.broken,
        [THROWN[1]]: JS_TAG,
      },
    } as unknown as Imports
    this.exports = new WebAssembly.Instance(module, withTheRest(module, offered)).exports
    this.enter(task)
    this.map = Jspi.promising(this.exports["runtime_fs.mmap_shared"]) as Program["map"]
  }

  get core(): RustCore {
    return rustOf(this.world.kernel)
  }
  get caller(): number {
    return this.core.caller(this.seat.proc.slot)
  }
  /** This process uses the image from now on. */
  enter(task: Task): void {
    this.seat.proc = task
    const { current } = this.exports
    if (!(current instanceof WebAssembly.Global)) throw new Error("No caller in the bridge")
    current.value = this.caller
  }

  private host(): WorkHost {
    const { world, system, hooks } = this
    const local = system.buffers.get(world)!
    return {
      core: this.core,
      kernel: this.watched(world.kernel),
      buffers: {
        get: (part) => hooks.buffer?.(part) ?? local.get(part),
        request: (part) => hooks.request?.(part) ?? local.request(part),
      },
      thread: () => this.thread(),
      storage: {
        save: (caller, part) => this.saves(caller, part),
        sweep: () => {
          this.sweeps++
          system.sweep(world)
        },
      },
      tryStack: () => hooks.stack?.(),
    }
  }
  private watched(kernel: WaitingKernel): WaitingKernel {
    const { hooks } = this
    return {
      get words() {
        hooks.words?.()
        return kernel.words
      },
      get parkedAt() {
        return kernel.parkedAt
      },
      set parkedAt(seen) {
        hooks.parked?.()
        kernel.parkedAt = seen
      },
      proc(slot, field) {
        hooks.proc?.()
        return kernel.proc(slot, field)
      },
      wakeProcess: (slot) => kernel.wakeProcess(slot),
    }
  }
  private *thread(): Steps<MappedThread> {
    this.hooks.load?.()
    if (this.loads++ === 0) yield { turn: true }
    const run = bind(this.guest, { room: ROOM })
    return {
      before: () => this.before(),
      fill: (map, file) => (this.hooks.fill ?? run.fill)(map, file),
    }
  }
  private *saves(caller: number, part: number): Steps<number> {
    this.saved.push(part)
    return yield* this.save(caller, part)
  }

  /** As a Worker does it: until the wake word moves or the time is over. */
  private async sleep(task: Task): Promise<void> {
    const { kernel, lockHolder, words } = this.world
    const seen = kernel.parkedAt
    this.sleeps++
    expect(lockHolder).toBe(0)
    for (let part = 1; part <= MAX_MEMORY_OBJECTS; part++)
      expect(words[partAt(part) + MemoryPart.Busy]).not.toBe(this.core.worker + 1)
    this.hooks.sleep?.()
    const { slot, deadline } = task
    await until(() => kernel.proc(slot, P.Wake) !== seen || performance.now() >= deadline)
  }

  open(path: string, access = Access.READ | Access.WRITE): number {
    const fd = this.world.by.open(this.seat.proc, AT_CWD, path, true, 0, access, 0, 0)
    expect(fd).toBeGreaterThanOrEqual(0)
    return fd
  }
  async request({
    op = Operation.Map,
    fd = NONE,
    offset = 0,
    length = PAGE,
    prot = PROT,
    old = 0,
    oldLength = 0,
    copy = 0,
    twin = 0,
    capacity = 0,
  }: Request): Promise<number> {
    const given = [op, fd, BigInt(offset), length, prot, old, oldLength, copy, twin, capacity, OUT]
    try {
      return await this.map(...given)
    } catch (error) {
      throw causeOf(this.seat, error)
    }
  }
  unmap(old: number, oldLength = PAGE): Promise<number> {
    return this.request({ op: Operation.Unmap, length: 0, prot: 0, old, oldLength })
  }
  /** `memory.atomic.wait32` or `wait64` of the program. */
  wait(name: string, ...args: (number | bigint)[]): number {
    const call = this.exports[`runtime_proc.${name}`]
    if (typeof call !== "function") throw new Error(`No ${name} in the bridge`)
    return call(...args)
  }

  /** The row of the memory with its list of mappings and whether it is torn. */
  memoryWord(field: M): number {
    return MEMORY_BASE + this.world.kernel.memoryOf(this.seat.proc.slot) * M.WORDS + field
  }
  /** Its mappings, the newest allocation first. */
  get maps(): number[] {
    const { words } = this.world
    const found: number[] = []
    let id = words[this.memoryWord(M.Maps)]!
    while (id !== 0) {
      found.push(id)
      id = words[mapAt(id) + MemoryMap.NextOfMemory]!
    }
    return found
  }
  field(map: number, field: MemoryMap): number {
    return this.world.words[mapAt(map) + field]!
  }
  copyOf(at: number, length = PAGE): Uint8Array {
    return this.bytes.slice(at, at + length)
  }
  busy(part: number, action: Busy): void {
    expect(this.calls.call("mapping_busy", this.caller, part, action)).toBe(0)
  }
}
