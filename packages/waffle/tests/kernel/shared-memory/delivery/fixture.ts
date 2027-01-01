import { expect } from "bun:test"
import { AT_CWD, makeWorld, type World } from "../../world.ts"
import { Access, Open } from "../../../../kernel/abi/wire.ts"
import { Busy, MappingCalls, Pages, PartState } from "../../../../kernel/shared-memory/calls.ts"
import type { FromPage, Recipient } from "../../../../kernel/shared-memory/delivery/mail.ts"
import { PageBuffers } from "../../../../kernel/shared-memory/delivery/page.ts"
import { WorkerBuffers } from "../../../../kernel/shared-memory/delivery/worker.ts"
import { bytes, declareSharedMemoryPlatform } from "../../../../memory/platform.ts"
import { type ReservationAllocator, SharedMemoryLedger } from "../../../../memory/reservations.ts"
import { RustCore } from "../../core.ts"
import { TableOwner } from "../../../../kernel/core/host/table-owner.ts"
import { Errno, PAGE_OWNER } from "../../../../kernel/tables/layout.ts"
import { Operation, PAGE, PAGES, READ } from "../../core/mapping-fixture.ts"
import { diskCore } from "../../core/version.ts"
import { giveMemory } from "../../given-memory.ts"

export interface Admission {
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

const STORE_PAGE = 4096
const PAGES_PER_PIECE = 4
export const SIZE = PAGE + 4 * BigUint64Array.BYTES_PER_ELEMENT

interface Begun {
  readonly part: number
  readonly first: number
}
/** A process with a memory asks for some of an open file. Its part has no buffer yet. */
export function beginPart(
  core: RustCore,
  slot: number,
  fd: number,
  offset = 0,
  length = PAGE,
): Begun {
  const { kernel } = core
  if (!hasAdmission(kernel)) throw new Error("missing admission")
  const caller = core.caller(slot)
  const copy = PAGE + offset
  const place = [length, READ, 0, 0, copy, 0, length]
  const first = kernel.mapping_begin(caller, Operation.Map, fd, BigInt(offset), ...place)
  expect(first).toBeGreaterThan(0)
  const calls = new MappingCalls(core)
  let id = 0
  do {
    id = calls.call("mapping_copy", caller, id)
    expect(id).toBeGreaterThan(0)
  } while (id !== first)
  return { part: calls.map().part, first }
}

export class Scene {
  readonly world: World
  readonly errors: unknown[] = []
  readonly recipients = new Map<number, Recipient>()
  /** The numbers of those that the page has woken, in order. */
  readonly woken: number[] = []
  /** What else that does. */
  onWake = (_owner: number): void => {}
  readonly page: PageBuffers
  readonly core: RustCore
  readonly reader: MappingCalls
  readonly agent: RustCore
  readonly ledger: SharedMemoryLedger
  readonly fd: number

  constructor(
    {
      stored = false,
      budget = SIZE,
      counted = true,
      pageCore = (own: RustCore): RustCore => own,
    } = {},
    allocator?: ReservationAllocator,
    world = makeWorld(stored),
  ) {
    this.world = world
    const { kernel } = this.world
    if (!(kernel.core instanceof RustCore)) throw new Error("missing core")
    this.core = kernel.core
    this.agent = this.forWorker(PAGE_OWNER)
    this.reader = new MappingCalls(this.agent)
    const id = giveMemory(kernel, this.world.seat.proc.slot, PAGES, PAGES)
    this.core.setMemoryPages(id, PAGES)
    this.fd = this.world.by.open(
      this.world.seat.proc,
      AT_CWD,
      "/open/buffer",
      true,
      Open.CREAT,
      Access.READ | Access.WRITE,
      0,
      0o600,
    )
    expect(this.fd).toBeGreaterThanOrEqual(0)
    const platform = declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(budget),
      counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
    })
    this.ledger = new SharedMemoryLedger(platform, allocator)
    const ledger = counted ? this.ledger.openRuntime(platform) : undefined
    this.page = new PageBuffers({ ready: pageCore(this.agent) }, ledger, {
      all: () => this.recipients.values(),
      current: (target) => this.recipients.get(target.number) === target,
      wake: (owner) => {
        this.woken.push(owner)
        this.onWake(owner)
      },
      failed: (error) => this.errors.push(error),
    })
  }

  forWorker(number: number): RustCore {
    const { kernel, at } = this.world
    const joined = new TableOwner(kernel.memory, at, number)
    if (number === PAGE_OWNER) joined.mutex.mayPark = false
    return diskCore(joined)
  }

  join(number: number, send?: (message: FromPage, local: WorkerBuffers) => void) {
    const core = number === this.core.worker ? this.core : this.forWorker(number)
    const messages: FromPage[] = []
    const worker = {
      postMessage: (message: FromPage): void => {
        messages.push(message)
        if (send) send(message, local)
        else local.receive(message)
      },
    }
    const target = { number, worker }
    const local = new WorkerBuffers(core, (message) => this.page.receive(target, message))
    this.recipients.set(number, target)
    this.page.welcome(target)
    return { local, target, messages }
  }

  begin(offset = 0, length = PAGE): Begun {
    const begun = beginPart(this.core, this.world.seat.proc.slot, this.fd, offset, length)
    expect(this.state(begun.part)).toBe(PartState.Asked)
    return begun
  }

  /** The first Worker gets the buffer and reads the file into it. */
  async fill(
    { first, part }: { first: number; part: number },
    local: WorkerBuffers,
  ): Promise<SharedArrayBuffer> {
    const calls = new MappingCalls(this.core)
    const caller = this.core.caller(this.world.seat.proc.slot)
    expect(await local.request(part)).toBe(0)
    const home = local.get(part)!
    const bytes = new Uint8Array(home)
    expect(calls.call("mapping_busy", caller, part, Busy.Take)).toBe(0)
    try {
      for (let at = 0; at < PAGE / STORE_PAGE; at += 2) {
        expect(calls.call("mapping_pages", caller, part, Pages.Load, at, 2, 0n)).toBe(2)
        bytes.set(calls.stage, at * STORE_PAGE)
        if ((at + 2) % PAGES_PER_PIECE === 0)
          expect(calls.call("mapping_pages", caller, part, Pages.Load, at + 2, 0, 0n)).toBe(0)
      }
      expect(calls.call("mapping_fill", caller, first)).toBe(0)
    } finally {
      expect(calls.call("mapping_busy", caller, part, Busy.Release)).toBe(0)
    }
    expect(this.state(part)).toBe(PartState.Full)
    return home
  }

  state(part: number): number {
    return this.reader.call("mapping_part", this.agent.caller(0), part)
  }

  rollback({ first, part }: { first: number; part: number }): void {
    const { kernel } = this.core
    if (!hasAdmission(kernel)) throw new Error("missing rollback")
    const caller = this.core.caller(this.world.seat.proc.slot)
    expect(kernel.mapping_finish(caller, first, 0, Operation.Map, READ, false)).toBe(0)
    this.retire(part)
  }

  commitAndUnmap(first: number): void {
    const { kernel } = this.core
    if (!hasAdmission(kernel)) throw new Error("missing admission")
    const caller = this.core.caller(this.world.seat.proc.slot)
    expect(kernel.mapping_finish(caller, first, 0, Operation.Map, READ, true)).toBe(0)
    expect(kernel.mapping_begin(caller, Operation.Unmap, -1, 0n, 0, 0, PAGE, PAGE, 0, 0, 0)).toBe(
      first,
    )
    expect(kernel.mapping_finish(caller, first, 0, Operation.Unmap, 0, true)).toBe(1)
  }

  retire(part: number): void {
    const page = this.agent.caller(0)
    const state = this.state(part)
    const ready = state === PartState.Ready || state === PartState.Full
    if (ready) expect(this.reader.call("mapping_busy", page, part, Busy.Take)).toBe(0)
    expect(this.reader.call("mapping_retire", page, part, false)).toBe(1)
    if (ready) expect(this.reader.call("mapping_busy", page, part, Busy.Release)).toBe(0)
    expect(this.state(part)).toBe(PartState.Leaving)
  }

  async freed(part: number): Promise<void> {
    expect(await this.page.request(part)).toBe(Errno.AGAIN)
    expect(this.page.get(part)).toBeUndefined()
    expect(this.state(part)).toBe(PartState.None)
    expect(this.ledger.snapshot().reservedBytes).toBe(0)
  }
}
