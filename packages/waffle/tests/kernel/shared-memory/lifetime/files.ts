/**
 * Mapped files of the programs in one Worker, with the kernel's own rows, the real buffers and the real loops that exchange. It
 * stands in for what drives a thread, and writes down what a host asks it for.
 */
import { strict as assert } from "node:assert"
import type { Host } from "../../../../kernel/worker/host.ts"
import type { Image, Program } from "../../../../kernel/worker/program.ts"
import { MemoryMap, MemoryObject, MemoryPart } from "../../../../kernel/tables/regions.ts"
import {
  Busy,
  MapFlag,
  MappingCalls,
  Pages,
  PartState,
  Turn,
} from "../../../../kernel/shared-memory/calls.ts"
import type { FromPage } from "../../../../kernel/shared-memory/delivery/mail.ts"
import { PageBuffers } from "../../../../kernel/shared-memory/delivery/page.ts"
import { pause } from "../../../../kernel/shared-memory/delivery/table.ts"
import {
  type WorkerBuffers,
  workerBuffers,
} from "../../../../kernel/shared-memory/delivery/worker.ts"
import type { MappingRange } from "../../../../kernel/shared-memory/exchange/thread.ts"
import type {
  MappedThread,
  MappedThreads,
} from "../../../../kernel/shared-memory/lifetime/contract.ts"
import { PageProgress, PageTransfer } from "../../../../kernel/shared-memory/pages/transfer.ts"
import { bytes, declareSharedMemoryPlatform } from "../../../../memory/platform.ts"
import { SharedMemoryLedger } from "../../../../memory/reservations.ts"
import { Answer, RustCore } from "../../core.ts"
import { M, MEMORY_BASE, NONE } from "../../../../kernel/tables/layout.ts"
import { type Task } from "../../../../kernel/worker/task/task.ts"
import { mapAt, Operation, PAGE, partAt, PROT } from "../../core/mapping-fixture.ts"
import { bind } from "../fixture.ts"

const BUDGET = 1 << 24
const NOBODY = 0
/** What `mapping_finish` answers when nobody has that mapping any more. */
const RELEASED = 1
const NOWHERE = 0
/** No test here has more. */
const MOST_PARTS = 16
const MOST_TRIES = 500

interface Admission {
  memfd_create(caller: number, nameBytes: number, flags: number): number
  close(caller: number, fd: number): number
  mapping_begin(caller: number, op: number, fd: number, from: bigint, ...args: number[]): number
  mapping_finish(
    caller: number,
    map: number,
    previous: number,
    op: number,
    prot: number,
    commit: boolean,
  ): number
}

/** Where a program has its mappings, and room for the loops. All of them are whole pages. */
export interface Layout {
  readonly room: number
  readonly copy: number
  readonly twin: number
}

export class MappedFiles implements MappedThreads<Image> {
  readonly log: string[] = []
  readonly core: RustCore
  readonly buffers: WorkerBuffers
  readonly calls: MappingCalls
  readonly ledger: SharedMemoryLedger
  /** Runs while somebody waits for a part that somebody else has. */
  onBusy: (part: number, holder: number) => void = () => {}
  /** Runs when a thread has just gone in, and can fail there as a buffer does that never comes. */
  onIn: () => void = () => {}
  /** What a thread waits for before it exchanges, as for a module that is not there yet. */
  onBefore: (() => Promise<void>) | undefined
  /** Where the loops have their room in each program. */
  room = 0
  private readonly page: PageBuffers
  /** What the page has for its own calls. */
  private readonly agent: { ready: RustCore | undefined } = { ready: undefined }

  constructor(
    private readonly host: Host,
    public selected: (program: Program) => boolean = () => true,
  ) {
    assert.ok(host.core)
    this.core = host.core
    this.calls = new MappingCalls(this.core)
    const platform = declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(BUDGET),
      counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
    })
    this.ledger = new SharedMemoryLedger(platform)
    const target = {
      number: this.core.worker,
      worker: { postMessage: (message: FromPage) => this.buffers.receive(message) },
    }
    this.page = new PageBuffers(this.agent, this.ledger.openRuntime(platform), {
      all: () => [target],
      current: () => true,
      wake() {},
      failed: (error) => assert.fail(String(error)),
    })
    this.buffers = workerBuffers(this.core, (message) => this.page.receive(target, message))
  }

  joinPage(core: unknown): void {
    assert.ok(core instanceof RustCore)
    this.agent.ready = core
  }

  selects(program: Program): boolean {
    return this.selected(program)
  }
  make(image: Image, proc: Task): MappedThread {
    return new Thread(this, image, proc)
  }
  async busyOver(part: number, holder: number): Promise<void> {
    this.log.push("busy")
    this.onBusy(part, holder)
    await pause()
  }
  /** As a Worker does it, but the bytes of a file that nobody has open any more go nowhere. */
  sweep(): void {
    this.log.push("sweep")
    for (const part of this.parts()) if (this.first(part) === NOBODY) this.retire(part)
  }

  // What the page and the programs do

  /** A new file of one page that `proc` has mapped. Only the mapping keeps it. Answers its part. */
  async map(image: Image, proc: Task, { copy, twin }: Omit<Layout, "room">): Promise<number> {
    const { api, core, calls } = this
    const caller = core.caller(proc.slot)
    const fd = this.opens(proc)
    const map = api.mapping_begin(caller, Operation.Map, fd, 0n, PAGE, PROT, 0, 0, copy, twin, PAGE)
    assert.ok(map > 0, `mapping_begin answered ${map}`)
    const part = this.host.kernel.words[mapAt(map) + MemoryMap.Part]!
    assert.equal(await this.buffers.request(part), Answer.DONE)
    this.load(caller, part)
    this.held(caller, part, () => {
      this.runOf(image).fill({ copy, twin, bytes: PAGE }, this.heldPart(part))
      assert.equal(calls.call("mapping_fill", caller, map), Answer.DONE)
    })
    assert.equal(api.mapping_finish(caller, map, 0, Operation.Map, PROT, true), Answer.DONE)
    assert.equal(api.close(caller, fd), Answer.DONE)
    return part
  }
  /** The import of a program that makes a file. Whatever cuts it off is left as it is, for the host. */
  opens({ slot }: Task): number {
    const fd = this.api.memfd_create(this.core.caller(slot), 0, 0)
    assert.ok(fd >= 0, `memfd_create answered ${fd}`)
    return fd
  }
  /** Takes the mapping of `proc` that `row` says away, as `munmap` does at its end. */
  unmap({ slot }: Task, row: number): void {
    const { api, core } = this
    const caller = core.caller(slot)
    const at = this.host.kernel.words[mapAt(row) + MemoryMap.Address]!
    const { Unmap } = Operation
    assert.equal(api.mapping_begin(caller, Unmap, -1, 0n, 0, 0, at, PAGE, 0, 0, 0), row)
    assert.equal(api.mapping_finish(caller, row, 0, Unmap, 0, true), RELEASED)
  }
  runOf({ place }: Image) {
    return bind(place.guest, { room: this.room })
  }
  heldPart(part: number) {
    const buffer = this.buffers.get(part)
    assert.ok(buffer)
    const { brings } = this
    return {
      buffer,
      get brings() {
        return brings(part)
      },
      raise: () => {
        Atomics.add(this.bringsAt(part), 0, 1n)
        return brings(part)
      },
    }
  }
  /** Does `work` with the part's Busy. */
  held(caller: number, part: number, work: () => void): void {
    const { calls } = this
    assert.equal(calls.call("mapping_busy", caller, part, Busy.Take), Answer.DONE)
    work()
    assert.equal(calls.call("mapping_busy", caller, part, Busy.Release), Answer.DONE)
  }
  private load(caller: number, part: number): void {
    const buffer = this.buffers.get(part)!
    const pass = new PageTransfer({
      calls: this.calls,
      caller,
      part,
      action: Pages.Load,
      buffer,
      current: () => buffer,
      capture: () => assert.fail("a file in memory needs no disk"),
    })
    let answer = pass.step()
    while (answer === PageProgress.More) answer = pass.step()
    assert.equal(answer, Answer.DONE)
  }
  private retire(part: number): void {
    const { calls } = this
    const caller = this.core.caller(0)
    const state = calls.call("mapping_part", caller, part)
    if (state === PartState.Leaving) return
    this.held(caller, part, () =>
      assert.equal(calls.call("mapping_retire", caller, part, false), 1),
    )
    this.page.leaving(part)
  }

  // What is in the tables

  private get api(): Admission {
    return this.core.kernel as unknown as Admission
  }
  private readonly brings = (part: number): bigint => Atomics.load(this.bringsAt(part), 0)
  private bringsAt(part: number): BigUint64Array {
    const { buffer, byteOffset } = this.host.kernel.words
    const at = (partAt(part) + MemoryPart.Brings) * Int32Array.BYTES_PER_ELEMENT
    return new BigUint64Array(buffer, byteOffset + at, 1)
  }
  /** The mapping of a part that came last. */
  first(part: number): number {
    return this.host.kernel.words[partAt(part) + MemoryPart.Maps]!
  }
  /** Those that somebody can still map. */
  parts(): readonly number[] {
    return this.withState((state) => state !== PartState.Leaving)
  }
  private withState(isWanted: (state: number) => boolean): readonly number[] {
    const caller = this.core.caller(0)
    return Array.from({ length: MOST_PARTS }, (_, at) => at + 1).filter((part) => {
      const state = this.calls.call("mapping_part", caller, part)
      return state > 0 && isWanted(state)
    })
  }
  /** How many threads can store in the memory now. */
  inside(memory: number): number {
    const { words } = this.host.kernel
    const row = MEMORY_BASE + memory * M.WORDS
    return words[row + M.In]! + words[row + M.InNext]!
  }
  /** How many mappings may write into the file of `part`. */
  writers(part: number): number {
    const { words } = this.host.kernel
    const file = words[partAt(part) + MemoryPart.OfFile]!
    return words[partAt(file) + MemoryObject.Writers]!
  }
  /** All rows of the process, also of one that only has them for later. */
  rows(slot: number): readonly number[] {
    const { words } = this.host.kernel
    const memory = this.host.kernel.memoryOf(slot)
    const rows: number[] = []
    let id = memory < NONE ? -(memory + 1) : this.firstOf(slot, memory)
    for (; id !== 0; id = words[mapAt(id) + MemoryMap.NextOfMemory]!) rows.push(id)
    return rows
  }
  private firstOf(slot: number, memory: number): number {
    if (memory === NONE) return 0
    const answer = this.calls.call("mapping_copy", this.core.caller(slot), 0)
    assert.ok(answer >= 0, `mapping_copy answered ${answer}`)
    return answer
  }
  flags(row: number): number {
    return this.host.kernel.words[mapAt(row) + MemoryMap.Flags]!
  }
  setFlags(row: number, flags: number): void {
    this.host.kernel.words[mapAt(row) + MemoryMap.Flags] = flags
  }
  isFilled(row: number): boolean {
    return (this.flags(row) & MapFlag.Filled) !== 0
  }
  /** The bytes of the file. */
  home(part: number): Uint8Array {
    return new Uint8Array(this.buffers.get(part)!, 0, PAGE)
  }
  /** Until the page has got back what the parts had. */
  async drained(): Promise<number> {
    const isLeft = (): boolean => this.withState(() => true).length > 0
    for (let tries = 0; tries < MOST_TRIES && isLeft(); tries++) await pause()
    return this.ledger.snapshot().reservedBytes
  }
}
/** One thread. Its notes are nowhere, so each exchange looks at the whole copy. */
class Thread implements MappedThread {
  isIn = false
  private readonly caller: number
  private readonly run: ReturnType<typeof bind>
  private turn: number | undefined

  constructor(
    private readonly files: MappedFiles,
    image: Image,
    private readonly proc: Task,
  ) {
    this.caller = files.core.caller(proc.slot)
    this.run = files.runOf(image)
  }
  private take(action: Turn, value = 0): number {
    const { calls } = this.files
    assert.equal(
      calls.call("mapping_turn", this.caller, action, value),
      Answer.DONE,
      `turn ${action}`,
    )
    return Number(calls.first())
  }
  async start(): Promise<void> {
    this.files.log.push(`in ${this.proc.pid}`)
    this.take(Turn.Start, NOWHERE)
    this.enter()
    this.exchange()
  }
  private enter(): void {
    this.turn = this.take(Turn.In)
    this.isIn = true
    this.files.onIn()
  }
  async before(): Promise<void> {
    this.files.log.push(`before ${this.proc.pid}`)
    if (this.files.onBefore) await this.files.onBefore()
    this.out()
    this.turn = this.take(Turn.Renew)
    const { since } = this.files.calls.turns()
    this.files.onIn()
    this.exchange(since)
  }
  leave(): void {
    this.isIn = false
    this.out()
    this.files.log.push(`out ${this.proc.pid}`)
  }
  private out(): void {
    const { turn } = this
    assert.notEqual(turn, undefined, "the thread is not in")
    this.turn = undefined
    this.take(Turn.Out, turn)
  }
  fill(part: number, map: MappingRange): void {
    this.files.log.push(`fill ${part}`)
    this.run.fill(map, this.files.heldPart(part))
  }
  private exchange(since?: number): void {
    const { files, caller } = this
    const { calls } = files
    for (let id = 0; (id = calls.call("mapping_next", caller, id)) !== 0;) {
      assert.ok(id > 0, `mapping_next answered ${id}`)
      const map = calls.map()
      files.held(caller, map.part, () => {
        const seen = this.run.exchange({ ...map, alone: true }, files.heldPart(map.part))
        const advances = since !== undefined
        const brought = since ?? map.brought
        assert.equal(
          calls.call("mapping_exchange", caller, id, seen, brought, advances),
          Answer.DONE,
        )
      })
    }
  }
}
