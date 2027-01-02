import { strict as assert } from "node:assert"
import { Hand } from "../../../../../../lab/combined/core/cases.ts"
import { MemoryPart } from "../../../../kernel/tables/regions.ts"
import { Answer } from "../../../../kernel/core/shared-numbers.ts"
import {
  BufferAction,
  Busy,
  MappingCalls,
  type Pages,
  PartState,
} from "../../../../kernel/shared-memory/calls.ts"
import { StoreNotes } from "../../../../kernel/shared-memory/exchange/contract.ts"
import { PageProgress, PageTransfer } from "../../../../kernel/shared-memory/pages/transfer.ts"
import { RustCore } from "../../core.ts"
import { PAGE_OWNER } from "../../../../kernel/tables/layout.ts"
import { CREATE } from "../disk-volume.ts"
import { Operation, PAGE, PAGES, partAt, PROT } from "../mapping-fixture.ts"
import { giveMemory } from "../../given-memory.ts"
import { newWorker, type World } from "../../world.ts"
import { inOne } from "../replies.ts"

export const PATH = "/open/mapped"
export const PIECE = StoreNotes.piece
/** A page of a WebAssembly memory. */
const MEMORY_PAGE = 65_536

interface Exports {
  mapping_begin(caller: number, op: number, fd: number, from: bigint, ...args: number[]): number
  mapping_finish(
    caller: number,
    map: number,
    previous: number,
    op: number,
    prot: number,
    commit: boolean,
  ): number
  mapping_pages(
    caller: number,
    part: number,
    action: Pages,
    first: number,
    count: number,
    stamp: bigint,
  ): number
  ask_disk_alone(caller: number, asked: number): bigint
  is_brought_alone(caller: number, ticket: bigint): number
}

function available(wasm: WebAssembly.Exports): wasm is WebAssembly.Exports & Exports {
  return (
    typeof wasm.mapping_begin === "function" &&
    typeof wasm.mapping_finish === "function" &&
    typeof wasm.mapping_pages === "function" &&
    typeof wasm.ask_disk_alone === "function" &&
    typeof wasm.is_brought_alone === "function"
  )
}

function host({ kernel: { core }, seat }: World) {
  assert.ok(core instanceof RustCore)
  const api = inOne(core)
  assert.ok(available(api))
  return { api, core, calls: new MappingCalls(core), caller: core.caller(seat.proc.slot) }
}

type Host = ReturnType<typeof host>

export function heldOff<T>(h: Hand, work: () => T): T {
  const { mutex } = h.other.kernel
  assert.ok(mutex.tryTake())
  try {
    return work()
  } finally {
    mutex.drop()
  }
}

export function finish(pass: PageTransfer<unknown>): void {
  for (let i = 0; i < 128; i++) {
    const result = pass.step()
    if (result === Answer.DONE) return
    assert.equal(result, PageProgress.More)
  }
  assert.fail("File pages made no progress")
}

/** A real admission transaction, paused before the guest copy. The test is
 * the delivery service and can let another Worker run between steps. */
export class File {
  readonly program: Host
  readonly page: Host
  readonly part: number
  private readonly map: number
  readonly buffer: SharedArrayBuffer
  readonly home: Uint8Array
  readonly marks: BigUint64Array
  readonly brings: BigUint64Array

  constructor(
    readonly h = new Hand(false),
    readonly fd = h.open(PATH, CREATE),
    bytes = PAGE,
    readonly from = 0,
    place = PAGE,
  ) {
    const { kernel, at, tasks, words } = h.world
    this.program = host(h.world)
    this.page = host(newWorker(kernel.memory, at, PAGE_OWNER, tasks))
    const { api, caller, calls } = this.program
    // The mapping and its twin directly behind it.
    const memory = Math.max(PAGES, Math.ceil((place + 2 * bytes) / MEMORY_PAGE))
    this.program.core.setMemoryPages(giveMemory(kernel, h.task.slot, memory, memory), memory)
    this.map = api.mapping_begin(
      caller,
      Operation.Map,
      fd,
      BigInt(from),
      bytes,
      PROT,
      0,
      0,
      place,
      place + bytes,
      bytes,
    )
    assert.ok(this.map > 0, `mapping_begin returned ${this.map}`)
    assert.equal(calls.call("mapping_copy", caller, 0), this.map)
    this.part = calls.map().part
    const pieces = this.snapshot(PartState.Asked).pieces
    assert.equal(pieces * PIECE, bytes)
    this.buffer = new SharedArrayBuffer(bytes + pieces * BigUint64Array.BYTES_PER_ELEMENT)
    this.home = new Uint8Array(this.buffer, 0, bytes)
    this.marks = new BigUint64Array(this.buffer, bytes, pieces)
    const atBrings = (partAt(this.part) + MemoryPart.Brings) * Int32Array.BYTES_PER_ELEMENT
    this.brings = new BigUint64Array(words.buffer, words.byteOffset + atBrings, 1)
    this.share(this.program.core.worker)
    assert.equal(
      this.page.calls.call("mapping_buffer", this.page.caller, this.part, BufferAction.Ready, 0),
      0,
    )
  }

  share(owner: number): void {
    const { calls, caller } = this.page
    assert.equal(calls.call("mapping_buffer", caller, this.part, BufferAction.Share, owner), 1)
  }

  recipient(owner: number): Host {
    const { kernel, at, tasks } = this.h.world
    this.share(owner)
    return host(newWorker(kernel.memory, at, owner, tasks))
  }

  snapshot(state = PartState.Full) {
    const { caller, calls } = this.program
    assert.equal(calls.call("mapping_part", caller, this.part), state)
    return calls.part()
  }

  busy(action: Busy, { calls, caller } = this.program): void {
    assert.equal(calls.call("mapping_busy", caller, this.part, action), Answer.DONE)
  }

  free(): void {
    assert.equal(this.h.world.lockHolder, 0)
    this.busy(Busy.Take, this.page)
    this.busy(Busy.Release, this.page)
  }

  options(action: Pages, { calls, caller, api } = this.program) {
    const { part, buffer } = this
    return {
      calls,
      caller,
      part,
      action,
      buffer,
      current: (id: number) => (id === part ? buffer : undefined),
      capture: (by: number, asked: number) => api.ask_disk_alone(by, asked),
    }
  }

  run(action: Pages, by = this.program): void {
    finish(new PageTransfer(this.options(action, by)))
    this.free()
  }

  /** Retire the uncommitted mapping so ordinary reads see the actual pages. */
  retire(): void {
    const { api, calls, caller } = this.program
    assert.equal(api.mapping_finish(caller, this.map, 0, Operation.Map, PROT, false), 0)
    this.busy(Busy.Take)
    try {
      assert.equal(calls.call("mapping_retire", caller, this.part, false), 1)
    } finally {
      this.busy(Busy.Release)
    }
  }

  /** Keep the real status, stage and lock behavior while allowing an interleaving
   * at a precise page or acknowledgment. */
  observe(
    at: (action: Pages, first: number, count: number, stamp: bigint, call: () => number) => number,
  ) {
    const { core, api } = this.program
    const mapping_pages: Exports["mapping_pages"] = (caller, part, action, first, count, stamp) =>
      at(action, first, count, stamp, () =>
        api.mapping_pages(caller, part, action, first, count, stamp),
      )
    return new MappingCalls({
      kernel: { ...core.kernel, mapping_pages },
      stage: core.stage,
      whole: (work) => core.whole(work),
    })
  }
}
