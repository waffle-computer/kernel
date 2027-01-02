import { expect } from "bun:test"
import { Access, Open, Whence } from "../../../../kernel/abi/wire.ts"
import {
  MAX_MEMORY_OBJECTS,
  MEMORY_OBJECT_BASE,
  MemoryObjectKind,
  MemoryPart,
} from "../../../../kernel/tables/regions.ts"
import { Busy, MappingCalls, Pages, PartState } from "../../../../kernel/shared-memory/calls.ts"
import type { FromPage, Recipient } from "../../../../kernel/shared-memory/delivery/mail.ts"
import { PageBuffers } from "../../../../kernel/shared-memory/delivery/page.ts"
import { WorkerBuffers } from "../../../../kernel/shared-memory/delivery/worker.ts"
import { StoreNotes } from "../../../../kernel/shared-memory/exchange/contract.ts"
import { PageProgress, PageTransfer } from "../../../../kernel/shared-memory/pages/transfer.ts"
import { PageSweep } from "../../../../kernel/shared-memory/sweep/page.ts"
import { bytes, declareSharedMemoryPlatform } from "../../../../memory/platform.ts"
import { SharedMemoryLedger } from "../../../../memory/reservations.ts"
import { RustCore } from "../../core.ts"
import { TableOwner } from "../../../../kernel/core/host/table-owner.ts"
import { G, Job, P, PAGE_OWNER } from "../../../../kernel/tables/layout.ts"
import { WaitResult } from "../../../../kernel/tables/process.ts"
import { InodeField } from "../../../../kernel/tables/store.ts"
import { Operation, PAGE, PROT } from "../../core/mapping-fixture.ts"
import { diskCore } from "../../core/version.ts"
import { giveMemory } from "../../given-memory.ts"
import { AT_CWD, makeWorld, type World } from "../../world.ts"
import { inOne } from "../../core/replies.ts"

export { PAGE, PartState }
export const STORE_PAGE = 4096
export const PIECE = StoreNotes.piece
const NOTE = BigUint64Array.BYTES_PER_ELEMENT
const WORD = Int32Array.BYTES_PER_ELEMENT
const MEMORY_PAGES = 256
const ROOMY = 64 * PAGE
/** Longer than any test, so that only a wake-up can have started what a test sees. */
export const NEVER_MS = 600_000
const LOOK_MS = 2
/** 5 s and more. Counted in turns, because everybody shares this thread: when it stands still for seconds, nobody has had time. */
const TURNS_MOST = 2500
/** Whoever never waits for anything asks for ever, and then no timer ends the test either. */
const RETIRES_MOST = 1000
const PROGRAM = 0
const NOW = 0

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
interface Threads {
  add_program(caller: number, program: number, kind: number): number
  spawn_thread(caller: number, program: number, ...args: number[]): number
  next_job(caller: number, most: number, now: number): number
  finish_job(caller: number): number
}
interface Futex {
  enter_wait(caller: number, address: number): number
  leave_wait(caller: number): number
}
export interface Alone {
  ask_disk_alone(caller: number, asked: number): bigint
  is_brought_alone(caller: number, ticket: bigint): number
}
export interface Mapping {
  readonly part: number
  readonly first: number
  readonly length: number
  readonly address: number
}

export function rowOf(part: number): number {
  return MEMORY_OBJECT_BASE + (part - 1) * MemoryPart.WORDS
}

export async function until(what: string, isDone: () => boolean): Promise<void> {
  for (let turns = 0; !isDone(); turns++) {
    if (turns === TURNS_MOST) throw new Error(`waited in vain until ${what}`)
    await new Promise((resolve) => setTimeout(resolve, LOOK_MS))
  }
}

type Call = (...args: (number | bigint)[]) => number
export type Calls = Record<"mapping_retire" | "mapping_part" | "mapping_pages", Call>
/** Some of the kernel's calls in another way. */
export type ChangeCalls = (own: Calls) => Partial<Calls>

/** The same core for one caller whose calls a test has changed. */
export function withCalls(core: RustCore, change: ChangeCalls): RustCore {
  const kernel = core.kernel as unknown as Calls
  return Object.create(core, { kernel: { value: { ...kernel, ...change(kernel) } } })
}

interface Options {
  readonly world?: World
  /** Of the page's sweep. */
  readonly calls?: ChangeCalls
  readonly budget?: number
  readonly lookMs?: number
  /** Between two looks for what waits for the disk. */
  readonly serve?: () => void
}

/** A program Worker, the page with its buffers and its sweep, and a real ledger. A test adds the other Workers. */
export class Scene {
  readonly world: World
  readonly core: RustCore
  readonly calls: MappingCalls
  readonly caller: number
  readonly page: PageBuffers
  /** The page's own tables, which can end a Worker. */
  readonly kernel: TableOwner
  readonly agent: RustCore
  readonly ledger: SharedMemoryLedger
  readonly recipients = new Map<number, Recipient>()
  readonly errors: unknown[] = []
  /** How often the page has tried to let a part go. */
  retires = 0
  readonly sweep: PageSweep
  readonly program: WorkerBuffers
  private readonly serve: () => void
  private readonly before: string
  private opened = 0
  private nextAddress = PAGE

  constructor({
    world = makeWorld(),
    budget = ROOMY,
    lookMs,
    serve = () => {},
    calls = () => ({}),
  }: Options = {}) {
    this.world = world
    this.serve = serve
    const { core } = world.kernel
    if (!(core instanceof RustCore)) throw new Error("missing core")
    this.core = core
    this.calls = new MappingCalls(core)
    this.caller = core.caller(world.seat.proc.slot)
    core.setMemoryPages(
      giveMemory(world.kernel, world.seat.proc.slot, MEMORY_PAGES, MEMORY_PAGES),
      MEMORY_PAGES,
    )
    this.kernel = new TableOwner(world.kernel.memory, world.at, PAGE_OWNER)
    this.kernel.mutex.mayPark = false
    this.agent = diskCore(this.kernel)
    this.kernel.core = this.agent
    const platform = declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(budget),
      counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
    })
    this.ledger = new SharedMemoryLedger(platform)
    const failed = (error: unknown): void => void this.errors.push(error)
    this.page = new PageBuffers({ ready: this.agent }, this.ledger.openRuntime(platform), {
      all: () => this.recipients.values(),
      current: (target) => this.recipients.get(target.number) === target,
      wake() {},
      failed,
    })
    this.sweep = new PageSweep({
      kernel: this.kernel,
      page: { ready: withCalls(this.countedAgent(), calls) },
      homes: this.page,
      failed,
      ...(lookMs !== undefined && { lookMs }),
    })
    this.program = this.join(core)
    this.before = this.inUse()
  }

  private countedAgent(): RustCore {
    return withCalls(this.agent, ({ mapping_retire }) => ({
      mapping_retire: (...args) => {
        if (++this.retires > RETIRES_MOST) throw new Error("tries to let a part go for ever")
        return mapping_retire(...args)
      },
    }))
  }

  forWorker(number: number): RustCore {
    return diskCore(new TableOwner(this.world.kernel.memory, this.world.at, number))
  }

  /** `send` decides what becomes of the page's messages to it. */
  join(
    core: RustCore,
    send = (message: FromPage, local: WorkerBuffers): void => local.receive(message),
  ): WorkerBuffers {
    const target: Recipient = {
      number: core.worker,
      worker: { postMessage: (message: FromPage) => send(message, local) },
    }
    const local = new WorkerBuffers(core, (message) => this.page.receive(target, message))
    this.recipients.set(core.worker, target)
    this.page.welcome(target)
    return local
  }

  open(path: string): number {
    const { by, seat } = this.world
    const access = Access.READ | Access.WRITE
    const fd = by.open(seat.proc, AT_CWD, path, true, Open.CREAT, access, 0, 0o600)
    expect(fd).toBeGreaterThanOrEqual(0)
    this.opened++
    return fd
  }
  close(fd: number): void {
    expect(this.world.by.close(this.world.seat.proc, fd)).toBe(0)
    this.opened--
  }

  /** What the tables and the ledger have for mapped files, and how often files are open. */
  private inUse(): string {
    const { store, at, words } = this.world
    const objects = Array.from({ length: MAX_MEMORY_OBJECTS }, (_, i) => words[rowOf(i + 1)]!)
    let opens = 0
    for (let ino = 0; ino < at.inodes; ino++) {
      const row = at.inode + ino * InodeField.WORDS
      if (store[row + InodeField.MODE] !== 0) opens += store[row + InodeField.OPENS]!
    }
    const files = objects.filter((kind) => kind === MemoryObjectKind.File).length
    const parts = objects.filter((kind) => kind === MemoryObjectKind.Part).length
    const { reservedBytes } = this.ledger.snapshot()
    return `${files} files, ${parts} parts, ${opens - this.opened} opens, ${reservedBytes} bytes`
  }
  /** All that the mappings have taken was given back. */
  async isBack(): Promise<void> {
    await this.isFree()
    expect(this.errors).toEqual([])
  }
  /** The same where the page had something to complain about. */
  async isFree(): Promise<void> {
    await until(`${this.inUse()} are ${this.before}`, () => this.inUse() === this.before)
  }
  get reserved(): number {
    return this.ledger.snapshot().reservedBytes
  }

  // What a program does

  private get admission(): Admission {
    return this.core.kernel as unknown as Admission
  }
  /** Everything up to the wait for the buffer. */
  begin(fd: number, length = PAGE, offset = 0): Mapping {
    const copy = this.nextAddress
    this.nextAddress += 2 * length
    const { caller } = this
    const from = BigInt(offset)
    const first = this.admission.mapping_begin(
      caller,
      Operation.Map,
      fd,
      from,
      length,
      PROT,
      0,
      0,
      copy,
      copy + length,
      length,
    )
    expect(first).toBeGreaterThan(0)
    let id = 0
    do {
      id = this.calls.call("mapping_copy", caller, id)
      expect(id).toBeGreaterThan(0)
    } while (id !== first)
    return { part: this.calls.map().part, first, length, address: copy }
  }
  /** With the buffer, and all of the file in it. */
  async map(fd: number, length = PAGE, offset = 0): Promise<Mapping> {
    const mapping = this.begin(fd, length, offset)
    const { part, first } = mapping
    expect(await this.program.request(part)).toBe(0)
    await this.fill(part)
    expect(this.state(part)).toBe(PartState.Full)
    this.busy(part, Busy.Take)
    expect(this.calls.call("mapping_fill", this.caller, first)).toBe(0)
    this.busy(part, Busy.Release)
    this.finish(first, Operation.Map, true)
    return mapping
  }
  private finish(first: number, operation: number, isDone: boolean): number {
    const { admission, caller } = this
    const answer = admission.mapping_finish(caller, first, 0, operation, PROT, isDone)
    expect(answer).toBeGreaterThanOrEqual(0)
    return answer
  }
  private async fill(part: number): Promise<void> {
    const alone = inOne(this.core) as unknown as Alone
    const pass = new PageTransfer({
      calls: this.calls,
      caller: this.caller,
      part,
      action: Pages.Load,
      buffer: this.program.get(part)!,
      current: (id) => this.program.get(id),
      capture: (caller, asked) => alone.ask_disk_alone(caller, asked),
    })
    for (let result = pass.step(); result !== 0; result = pass.step()) {
      if (typeof result === "object" && "need" in result) {
        const { need } = result
        this.serve()
        await until("the page is there", () => alone.is_brought_alone(this.caller, need) === 1)
      } else expect(result).toBe(PageProgress.More)
    }
  }
  /** As an exchange does it: the bytes, the number of the store on their piece, and the part's last number. */
  write(part: number, at: number, value: number): void {
    const buffer = this.program.get(part)!
    const pieces = buffer.byteLength / (PIECE + NOTE)
    this.busy(part, Busy.Take)
    const brings = Atomics.add(this.longs(part, MemoryPart.Brings), 0, 1n) + 1n
    new BigUint64Array(buffer, pieces * PIECE, pieces)[Math.floor(at / PIECE)] = brings
    new Uint8Array(buffer)[at] = value
    this.busy(part, Busy.Release)
  }
  /** The whole mapping goes, as in `munmap`, and nobody has swept yet. */
  unmap({ first, length, address }: Mapping): void {
    const { admission, caller } = this
    const { Unmap } = Operation
    const old = [address, length, 0, 0, 0] as const
    expect(admission.mapping_begin(caller, Unmap, -1, 0n, 0, 0, ...old)).toBe(first)
    expect(this.finish(first, Unmap, true)).toBe(1)
  }
  /** `mmap` fails before anything is in the copy. */
  rollBack({ first }: Mapping): void {
    this.finish(first, Operation.Map, false)
  }

  busy(part: number, action: Busy, calls = this.calls, caller = this.caller): void {
    expect(calls.call("mapping_busy", caller, part, action)).toBe(0)
  }
  state(part: number): PartState {
    return this.world.words[rowOf(part) + MemoryPart.State]!
  }
  isDirty(part: number): boolean {
    return this.longs(part, MemoryPart.Brings)[0] !== this.longs(part, MemoryPart.Saved)[0]
  }
  private longs(part: number, field: MemoryPart): BigUint64Array {
    const { words } = this.world
    return new BigUint64Array(words.buffer, words.byteOffset + (rowOf(part) + field) * WORD, 1)
  }
  /** What a program reads of a file of which nothing is in a buffer. */
  read(fd: number, at: number): number {
    const { by, seat } = this.world
    const into = new Uint8Array(1)
    expect(by.seek(seat.proc, fd, at, Whence.SET)).toBe(at)
    expect(by.read(seat.proc, fd, into)).toBe(1)
    return into[0]!
  }
  resize(fd: number, size: number): void {
    expect(this.world.by.truncate(this.world.seat.proc, fd, size)).toBe(0)
  }
  /** Another thread of the program sleeps on a futex in the file. This wakes it. */
  sleepOn({ part, address }: Mapping): () => void {
    const calls = this.core.kernel as unknown as Futex
    const waiter = this.sibling()
    expect(calls.enter_wait(waiter, address)).toBe(part)
    return () => {
      expect(calls.leave_wait(waiter)).toBe(WaitResult.Changed)
      // As the page's own bell does it for a change that was made in its thread.
      Atomics.notify(this.world.words, G.OverWake)
    }
  }
  /** Another thread of the program, in the same Worker. */
  private sibling(): number {
    const { core, caller, world } = this
    const calls = core.kernel as unknown as Threads
    core.beReady()
    expect(calls.add_program(caller, PROGRAM, Job.Thread)).toBe(0)
    expect(calls.spawn_thread(caller, PROGRAM, 0, 0, 0, NOW)).toBeGreaterThan(1)
    const slot = world.kernel.proc(world.seat.proc.slot, P.NextThread) - 1
    expect(calls.next_job(caller, 1, NOW)).toBe(slot + 1)
    expect(calls.finish_job(core.caller(slot))).toBe(0)
    return core.caller(slot)
  }

  end(): void {
    this.sweep.stop()
    this.page.leave()(true)
  }
}
