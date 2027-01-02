/** Programs on the real core and the real exchange module. Only the way of a buffer to the Workers is short here. */
import { expect } from "bun:test"
import { Access, Open } from "../../../../kernel/abi/wire.ts"
import { Guest } from "../../../../kernel/abi/guest.ts"
import { MemoryPart } from "../../../../kernel/tables/regions.ts"
import { Answer } from "../../../../kernel/core/shared-numbers.ts"
import {
  BufferAction,
  Busy,
  MappingCalls,
  Pages,
  PartState,
} from "../../../../kernel/shared-memory/calls.ts"
import type { NotedProgram } from "../../../../kernel/shared-memory/exchange/contract.ts"
import type { FileAtomic, HeldPart } from "../../../../kernel/shared-memory/exchange/exchange.ts"
import type { Mapping } from "../../../../kernel/shared-memory/exchange/thread.ts"
import { PageProgress, PageTransfer } from "../../../../kernel/shared-memory/pages/transfer.ts"
import type {
  ExchangeBinding,
  MapReference,
  ThreadOptions,
} from "../../../../kernel/shared-memory/turns/part.ts"
import type { Steps, Wait } from "../../../../kernel/shared-memory/turns/steps.ts"
import { ThreadTurns, threadsIn } from "../../../../kernel/shared-memory/turns/thread.ts"
import { RustCore } from "../../core.ts"
import { Job, M, MEMORY_BASE, P, PAGE_OWNER } from "../../../../kernel/tables/layout.ts"
import { type Task } from "../../../../kernel/worker/task/task.ts"
import { Operation, PAGE, partAt, READ, WRITE } from "../../core/mapping-fixture.ts"
import { giveMemory } from "../../given-memory.ts"
import { programTask } from "../../processes.ts"
import { AT_CWD, makeWorld, newWorker, OTHER, WORKER, type World } from "../../world.ts"
import { bind, copy as COPY, first, piece, programAt, roomAt } from "../fixture.ts"

export { PAGE, piece }
export const PAGES = 64
/** Where a second and a third mapping go, each with its twin behind it. */
export const AT = [COPY, COPY + 4 * PAGE, COPY + 8 * PAGE] as const
/** Private memory of the program, between two mappings. */
export const HOLE = COPY + 3 * PAGE
const PROGRAM = 1
const NONE = -1

interface Admission {
  mapping_begin(caller: number, op: number, fd: number, offset: bigint, ...args: number[]): number
  mapping_finish(
    caller: number,
    first: number,
    previous: number,
    op: number,
    prot: number,
    commit: boolean,
  ): number
}
function hasAdmission(exports: WebAssembly.Exports): exports is WebAssembly.Exports & Admission {
  return typeof exports.mapping_begin === "function" && typeof exports.mapping_finish === "function"
}
function coreOf({ kernel: { core } }: World): RustCore {
  if (!(core instanceof RustCore)) throw new Error("these cases need a Rust core")
  return core
}

/** Runs an operation to its end. Without `wait` it may not wait for anything. */
export function run<T>(steps: Steps<T>, wait?: (wait: Wait) => void): T {
  for (;;) {
    const step = steps.next()
    if (step.done) return step.value
    if (!wait) throw new Error(`unexpected wait ${JSON.stringify(step.value)}`)
    wait(step.value)
  }
}

export class System {
  readonly world = makeWorld()
  readonly other: World
  readonly page: World
  readonly buffers = new Map<number, SharedArrayBuffer>()
  /** Parts whose message has not come to any Worker yet. */
  readonly late = new Set<number>()
  /** What else happens while somebody has a part. */
  held: ((part: number) => void) | undefined
  /** What happens before a part's number rises. The exchange has merged the first stretch by then. */
  raising: (() => void) | undefined
  readonly words = this.world.words

  constructor() {
    const { kernel, at, tasks } = this.world
    this.other = newWorker(kernel.memory, at, OTHER, tasks)
    this.page = newWorker(kernel.memory, at, PAGE_OWNER, tasks)
  }

  program(world = this.world): Program {
    return new Program(this, world, programTask(world.kernel))
  }

  busyOf(part: number): number {
    return this.words[partAt(part) + MemoryPart.Busy]!
  }

  bringsOf(part: number): bigint {
    return this.clock(part)[0]!
  }

  private clock(part: number): BigUint64Array {
    const { buffer, byteOffset } = this.words
    const at = (partAt(part) + MemoryPart.Brings) * Int32Array.BYTES_PER_ELEMENT
    return new BigUint64Array(buffer, byteOffset + at, 1)
  }

  /** The module for this comes with the publication. This one changes only the part's own number. */
  hold(_by: Thread, part: number, buffer: SharedArrayBuffer, brings: bigint): HeldPart {
    const clock = this.clock(part)
    expect(Atomics.load(clock, 0)).toBe(brings)
    this.held?.(part)
    return {
      buffer,
      get brings() {
        return Atomics.load(clock, 0)
      },
      raise: () => {
        this.raising?.()
        return Atomics.add(clock, 0, 1n) + 1n
      },
    }
  }

  /** The bytes that are in the file. */
  file(part: number): Uint8Array {
    return new Uint8Array(this.buffers.get(part)!, 0, PAGE)
  }

  /** What the page does for a part that somebody has asked for, and then the first program that needs it. */
  deliver(part: number, by: Program): void {
    if (this.buffers.has(part)) return
    const core = coreOf(this.page)
    const calls = new MappingCalls(core)
    const caller = core.caller(0)
    expect(calls.call("mapping_part", caller, part)).toBe(PartState.Asked)
    const { pieces } = calls.part()
    const buffer = new SharedArrayBuffer(pieces * piece + pieces * BigUint64Array.BYTES_PER_ELEMENT)
    for (const owner of [WORKER, OTHER])
      expect(calls.call("mapping_buffer", caller, part, BufferAction.Share, owner)).toBe(1)
    expect(calls.call("mapping_buffer", caller, part, BufferAction.Ready, 0)).toBe(0)
    this.buffers.set(part, buffer)
    const pass = new PageTransfer({
      calls: by.calls,
      caller: by.caller,
      part,
      action: Pages.Load,
      buffer,
      current: (id) => this.buffers.get(id),
      capture: () => {
        throw new Error("a file in memory asked for the disk")
      },
    })
    let result = pass.step()
    while (result === PageProgress.More) result = pass.step()
    expect(result).toBe(Answer.DONE)
  }

  /** The page has a part for itself, as for the mutexes of an ended program. */
  asPage(part: number, action: Busy): void {
    const core = coreOf(this.page)
    expect(new MappingCalls(core).call("mapping_busy", core.caller(0), part, action)).toBe(0)
  }

  lose(worker: number): void {
    const page = coreOf(this.page)
    page.condemn(worker)
    page.takeOver(worker)
    page.bury(worker)
  }
}

interface Place {
  readonly at?: number
  readonly offset?: number
  readonly isWritten?: boolean
}

export class Program {
  readonly core: RustCore
  readonly calls: MappingCalls
  readonly caller: number
  readonly guest = new Guest()
  readonly data: Uint8Array
  readonly notes: Uint32Array
  readonly memory: number

  constructor(
    readonly system: System,
    readonly world: World,
    readonly task: Task,
  ) {
    const { kernel, by } = world
    this.core = coreOf(world)
    this.calls = new MappingCalls(this.core)
    this.caller = this.core.caller(task.slot)
    expect(by.chdir(task, "/open")).toBe(0)
    this.memory = giveMemory(kernel, task.slot, PAGES, PAGES)
    this.core.setMemoryPages(this.memory, PAGES)
    this.guest.bind(new WebAssembly.Memory({ initial: PAGES, maximum: PAGES, shared: true }))
    this.data = this.guest.bytes
    this.notes = new Uint32Array(this.data.buffer, first, (1 << 20) / 4)
  }

  word(field: M): number {
    return this.system.words[MEMORY_BASE + this.memory * M.WORDS + field]!
  }
  setWord(field: M, value: number): void {
    this.system.words[MEMORY_BASE + this.memory * M.WORDS + field] = value
  }

  open(path: string): number {
    const { by } = this.world
    const access = Access.READ | Access.WRITE
    const fd = by.open(this.task, AT_CWD, path, true, Open.CREAT, access, 0, 0o600)
    expect(fd).toBeGreaterThanOrEqual(0)
    return fd
  }

  /** As the guest bridge does it, with a copy and a twin from the program. */
  map(path: string, by: Thread, place: Place = {}): MapReference {
    const { at = AT[0], offset = 0, isWritten = true } = place
    const { caller, core } = this
    const { kernel } = core
    if (!hasAdmission(kernel)) throw new Error("missing admission")
    const prot = isWritten ? READ | WRITE : READ
    const twin = isWritten ? at + PAGE : 0
    const op = Operation.Map
    const from = BigInt(offset)
    const id = kernel.mapping_begin(
      caller,
      op,
      this.open(path),
      from,
      PAGE,
      prot,
      0,
      0,
      at,
      twin,
      PAGE,
    )
    expect(id).toBeGreaterThan(0)
    const map = this.unfinished(id)
    this.system.deliver(map.part, this)
    this.fill(map, twin, by)
    expect(kernel.mapping_finish(caller, id, 0, op, prot, true)).toBe(0)
    return map
  }

  private unfinished(id: number): MapReference {
    let next = 0
    do {
      next = this.calls.call("mapping_copy", this.caller, next)
      expect(next).toBeGreaterThan(0)
    } while (next !== id)
    const { part, copy, bytes } = this.calls.map()
    return { id, part, copy, bytes }
  }

  fill(map: MapReference, twin: number, by: Thread): void {
    const { calls } = this
    const { part, copy, bytes } = map
    const { caller } = by
    expect(calls.call("mapping_busy", caller, part, Busy.Take)).toBe(0)
    expect(calls.call("mapping_part", caller, part)).toBe(PartState.Full)
    const file = this.system.hold(by, part, this.system.buffers.get(part)!, calls.part().brings)
    by.turns.fill({ copy, twin, bytes }, file)
    expect(calls.call("mapping_fill", caller, map.id)).toBe(0)
    expect(calls.call("mapping_busy", caller, part, Busy.Release)).toBe(0)
  }

  /** `mprotect` to reading only. The twin keeps its place. */
  onlyRead({ copy, bytes }: MapReference): void {
    const { caller, core } = this
    const { kernel } = core
    if (!hasAdmission(kernel)) throw new Error("missing admission")
    const op = Operation.Protect
    const space = [copy, copy + bytes, bytes]
    const id = kernel.mapping_begin(caller, op, NONE, 0n, bytes, READ, copy, bytes, ...space)
    expect(id).toBeGreaterThan(0)
    expect(kernel.mapping_finish(caller, id, 0, op, READ, true)).toBe(0)
  }

  unmap({ copy, bytes }: MapReference): void {
    const { caller, core } = this
    const { kernel } = core
    if (!hasAdmission(kernel)) throw new Error("missing admission")
    const op = Operation.Unmap
    const id = kernel.mapping_begin(caller, op, NONE, 0n, 0, 0, copy, bytes, 0, 0, 0)
    expect(id).toBeGreaterThan(0)
    expect(kernel.mapping_finish(caller, id, 0, op, 0, true)).toBe(1)
  }

  /** The row as the kernel tells it. */
  row({ copy, bytes }: MapReference) {
    expect(this.calls.call("mapping_find", this.caller, copy, bytes)).toBeGreaterThan(0)
    return this.calls.map()
  }

  thread(more: More = {}): Thread {
    return new Thread(this, this.world, this.task.slot, more)
  }

  /** The first thread of a child that borrows this memory. */
  sharedWith(slot: number): Thread {
    return new Thread(this, this.world, slot, {})
  }

  /** Another thread of this program, in this Worker or in another one. */
  sibling(world = this.world, more: More = {}): Thread {
    const { kernel } = this.world
    const { slot } = this.task
    const core = coreOf(world)
    const isHere = world === this.world
    if (!isHere) core.learnMemory(this.memory)
    core.beReady()
    core.addProgram(PROGRAM, Job.Thread)
    expect(this.core.spawnThread(slot, PROGRAM, 0, 0n)).toBeGreaterThan(1)
    const next = kernel.proc(slot, P.NextThread) - 1
    if (isHere) expect(core.nextJob(true)).toBe(next)
    expect(kernel.proc(next, P.Worker)).toBe(world.kernel.worker)
    core.finishJob(next)
    return new Thread(this, world, next, { room: 1, ...more })
  }
}

interface More {
  readonly room?: number
  readonly hasNotes?: boolean
  /** Puts something of a test between the thread and what it is given. */
  readonly change?: (given: ThreadOptions, thread: Thread) => ThreadOptions
}

/** The real exchange, which also keeps what it was told about the other threads. */
function watched(run: ExchangeBinding, alone: boolean[]): ExchangeBinding {
  function exchange(map: Mapping, file: HeldPart): bigint
  function exchange(map: Mapping, file: HeldPart, op: FileAtomic): { seen: bigint; value: bigint }
  function exchange(map: Mapping, file: HeldPart, op?: FileAtomic) {
    alone.push(map.alone)
    return op ? run.exchange(map, file, op) : run.exchange(map, file)
  }
  return { ...run, exchange }
}

/** It stores as a prepared program does: first the note of the first byte's piece, then the bytes. */
export class Thread {
  readonly program: NotedProgram = programAt(first)
  readonly turns: ThreadTurns
  readonly core: RustCore
  readonly caller: number
  /** For each exchange of this thread, whether it could take the memory as its own. */
  readonly alone: boolean[] = []
  /** Parts whose message has not come to this thread's Worker yet. */
  readonly late = new Set<number>()
  private readonly hasNotes: boolean

  constructor(
    readonly of: Program,
    world: World,
    readonly slot: number,
    { room = 0, hasNotes = true, change = (given) => given }: More,
  ) {
    const { system, guest, memory } = of
    const core = coreOf(world)
    this.core = core
    this.caller = core.caller(slot)
    this.hasNotes = hasNotes
    const given: ThreadOptions = {
      core,
      caller: this.caller,
      guest,
      notes: hasNotes ? this.program.store_notes.value : 0,
      run: watched(
        bind(guest, hasNotes ? { program: this.program, room: roomAt(room) } : { room: PAGE }),
        this.alone,
      ),
      homes: {
        get: (part) =>
          system.late.has(part) || this.late.has(part) ? undefined : system.buffers.get(part),
      },
      hold: (part, buffer, brings) => system.hold(this, part, buffer, brings),
      inside: threadsIn(system.words, memory),
    }
    this.turns = new ThreadTurns(change(given, this))
  }

  get turn(): number {
    return this.program.note_turn.value >>> 0
  }

  store(address: number, ...bytes: number[]): void {
    if (this.hasNotes) this.of.notes[Math.floor(address / piece)] = this.turn
    this.of.data.set(bytes, address)
  }

  /** A call that nobody sleeps in. */
  call(during: () => void = () => {}): void {
    run(this.turns.before())
    during()
    run(this.turns.after())
  }
}
