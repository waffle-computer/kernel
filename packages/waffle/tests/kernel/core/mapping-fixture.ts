/** A guest of the real bridge. The home provider supplies only the conditions
 * for a fill. All decisions about allocation and ownership stay in Rust. */
import { strict as assert } from "node:assert"
import { RIGHT_READ, RIGHT_WRITE } from "../../../kernel/abi/wire.ts"
import { JS_TAG, newBroken } from "../../../kernel/abi/gate.ts"
import { THROWN } from "../../../kernel/abi/module-shape.ts"
import { causeOf, parkPlacement } from "../../../kernel/abi/placement.ts"
import type { Imports } from "../../../kernel/core/core.ts"
import type { KernelExports } from "../../../kernel/core/host-calls.ts"
import {
  MAX_MEMORY_OBJECTS,
  MemoryMap,
  MemoryObjectKind,
  MemoryPart,
} from "../../../kernel/tables/regions.ts"
import { formatFiles, RustCore } from "../core.ts"
import { FOLLOW } from "../../../kernel/abi/file-calls.ts"
import { Errno, M, MEMORY_BASE, PAGE_OWNER } from "../../../kernel/tables/layout.ts"
import { kernelLayout } from "../../../kernel/tables/memory.ts"
import { Durable } from "../../../kernel/tables/store.ts"
import { giveMemory } from "../given-memory.ts"
import { programTask } from "../processes.ts"
import { AT_CWD, FURNITURE, newWorker, tablesFor, WORKER, type World } from "../world.ts"
import { Busy, Flags, mapBase as mapAt, partBase as partAt, State } from "./mapping-table.ts"
import type { GroupCalls } from "./memory-groups/workers.ts"
import { withTheRest } from "./files.ts"

export const PAGE = 65536
export const PAGES = 24
export const READ = 1
export const WRITE = 2
export const PROT = READ | WRITE
export const NONE = -1
export const OUT = 64
export const Operation = { Map: 1, Remap: 2, Protect: 3, Unmap: 4, Sync: 5 } as const
export const Work = { Prepare: 1, Exchange: 2, Sync: 3, Sweep: 4, Wait: 5 } as const
export const BufferAction = { Share: 1, Ready: 2, Refuse: 3, Drop: 4, Free: 5 } as const
const LOAD = 1
const STORE_PAGES_PER_PIECE = 4
const PIECES_PER_PAGE = 4
const ALLOW_SEALING = 2
export const FREE = 0
export { mapAt, partAt }

interface Request {
  op?: number
  fd?: number
  offset?: bigint
  length?: number
  prot?: number
  old?: number
  oldLength?: number
  copy?: number
  twin?: number
  capacity?: number
  out?: number
}

interface Calls
  extends
    Pick<GroupCalls, "enter_wait" | "leave_wait" | "finish_job">,
    Pick<KernelExports, "spawn_thread" | "add_program" | "next_job"> {
  mapping_begin(caller: number, op: number, fd: number, offset: bigint, ...args: number[]): number
  mapping_copy(caller: number, after: number): number
  mapping_next(caller: number, after: number): number
  mapping_split(caller: number, mover: number): number
  mapping_busy(caller: number, part: number, action: number): number
  mapping_pages(
    caller: number,
    part: number,
    action: number,
    first: number,
    count: number,
    stamp: bigint,
  ): number
  mapping_fill(caller: number, id: number): number
  mapping_retire(caller: number, part: number, lost: number): number
  add_seals(caller: number, fd: number, seals: number): number
  memfd_create(caller: number, bytes: number, flags: number): number
}

function worker(): World {
  const at = kernelLayout({ pages: 256, processes: 64 })
  const memory = tablesFor(at)
  formatFiles(memory, at, Durable.NO)
  const world = newWorker(memory, at, WORKER, [])
  world.make(FURNITURE)
  const task = programTask(world.kernel)
  world.tasks.push(task)
  world.seat.proc = task
  return world
}

export class Guest {
  readonly world = worker()
  readonly core = this.world.kernel.core as RustCore
  readonly words = this.world.words
  private readonly page = newWorker(
    this.world.kernel.memory,
    this.world.at,
    PAGE_OWNER,
    this.world.tasks,
  ).kernel.core
  readonly kernel = this.core.kernel as unknown as Calls
  readonly caller = this.core.caller(this.world.seat.proc.slot)
  readonly memory = new WebAssembly.Memory({ initial: PAGES, maximum: PAGES, shared: true })
  readonly output = new Uint32Array(this.memory.buffer, OUT, 5)
  readonly fd = this.kernel.memfd_create(this.caller, 0, ALLOW_SEALING)
  readonly work: number[] = []
  readonly parts = new Set<number>()
  readonly call: (...args: (number | bigint)[]) => number
  beforeFill?: (map: number, part: number) => number
  beforeFinish?: () => void
  onWait?: (part: number) => void
  memoryAt = 0

  constructor(shared = true) {
    assert.ok(this.core instanceof RustCore)
    assert.ok(this.fd >= 0)
    const module = this.core.modules.sharedBridge
    const offered = {
      program: { memory: this.memory, pages: () => PAGES },
      kernel: this.core.kernel,
      host: { mapping_work: this.exchange.bind(this) },
      turns: {
        budget: new WebAssembly.Global({ value: "i32", mutable: true }, 10000),
        broken: newBroken(),
        [THROWN[1]]: JS_TAG,
      },
    } as unknown as Imports
    const { exports } = new WebAssembly.Instance(module, withTheRest(module, offered))
    ;(exports.current as WebAssembly.Global).value = this.caller
    this.call = exports["runtime_fs.mmap_shared"] as typeof this.call
    assert.equal(typeof this.call, "function")
    if (!shared) return
    const id = giveMemory(this.world.kernel, this.world.seat.proc.slot, PAGES, PAGES)
    this.core.setMemoryPages(id, PAGES)
    this.memoryAt = MEMORY_BASE + id * M.WORDS
  }

  open(path: string, flags = 0, write = false): number {
    const bytes = new TextEncoder().encode(path)
    const { guest, five } = this.world
    const start = 4096
    guest.bytes.set(bytes, start)
    const rights = write ? RIGHT_READ | RIGHT_WRITE : RIGHT_READ
    assert.equal(five.open(AT_CWD, FOLLOW, start, bytes.length, flags, rights, 0, 0o600, OUT), 0)
    return guest.view.getInt32(OUT, true)
  }

  get first(): number {
    return this.words[this.memoryAt + M.Maps]!
  }

  request({
    op = Operation.Map,
    fd = this.fd,
    offset = 0n,
    length = PAGE,
    prot = PROT,
    old = 0,
    oldLength = 0,
    copy = 0,
    twin = 0,
    capacity = 0,
    out = OUT,
  }: Request = {}): number {
    return this.call(op, fd, offset, length, prot, old, oldLength, copy, twin, capacity, out)
  }

  release(old: number, oldLength = PAGE, op: number = Operation.Unmap): void {
    assert.equal(this.request({ op, fd: NONE, old, oldLength, prot: 0, length: 0 }), 0)
  }

  seal(bits: number): number {
    return this.kernel.add_seals(this.caller, this.fd, bits)
  }

  private exchange(
    caller: number,
    work: number,
    first: number,
    bytes: number,
    prot: number,
  ): number {
    assert.equal(caller, this.caller)
    this.work.push(work)
    if (work === Work.Sweep) return this.sweep()
    if (work === Work.Wait) {
      assert.ok(this.onWait)
      this.onWait(first)
      return 0
    }
    assert.ok(first > 0 && bytes > 0)
    if (work !== Work.Prepare) {
      this.beforeFinish?.()
      return 0
    }
    let left = bytes
    let id = first
    while (left > 0) {
      assert.ok(id > 0)
      const at = mapAt(id)
      const part = this.words[at + MemoryMap.Part]!
      this.parts.add(part)
      const error = this.beforeFill?.(id, part) ?? 0
      if (error !== 0) return error
      this.fill(id, part, prot)
      left -= this.words[partAt(part) + MemoryPart.Pieces]! * (PAGE / PIECES_PER_PAGE)
      id = this.words[at + MemoryMap.NextOfMemory]!
    }
    assert.equal(left, 0)
    return 0
  }

  buffer(part: number, action: number, owner = 0): number {
    assert.ok(this.page instanceof RustCore)
    const call = this.page.kernel.mapping_buffer
    assert.ok(typeof call === "function")
    const result: unknown = call(this.page.caller(this.world.seat.proc.slot), part, action, owner)
    assert.ok(typeof result === "number")
    return result
  }

  withBusy(part: number, work: () => void): void {
    const word = partAt(part) + MemoryPart.Busy
    const holder = this.core.worker + 1
    assert.equal(Atomics.compareExchange(this.words, word, FREE, holder), FREE)
    try {
      assert.equal(this.kernel.mapping_busy(this.caller, part, Busy.Check), 0)
      work()
    } finally {
      assert.equal(Atomics.compareExchange(this.words, word, holder, FREE), holder)
    }
  }

  ready(part: number): void {
    assert.equal(this.buffer(part, BufferAction.Share, this.core.worker), 1)
    assert.equal(this.buffer(part, BufferAction.Ready), 0)
    this.withBusy(part, () => {
      const pieces = this.words[partAt(part) + MemoryPart.Pieces]!
      for (let piece = 0; piece < pieces; piece++) this.loadPiece(part, piece)
    })
    assert.equal(this.words[partAt(part) + MemoryPart.State], State.Full)
  }

  private loadPiece(part: number, piece: number): void {
    const end = (piece + 1) * STORE_PAGES_PER_PIECE
    const batch = 2
    for (let first = end - STORE_PAGES_PER_PIECE; first < end; first += batch) {
      assert.equal(this.kernel.mapping_pages(this.caller, part, LOAD, first, batch, 0n), batch)
    }
    assert.equal(this.kernel.mapping_pages(this.caller, part, LOAD, end, 0, 0n), 0)
  }

  private fill(map: number, part: number, prot: number): void {
    assert.equal(this.kernel.mapping_fill(this.caller, map), -Errno.BUSY)
    if (this.words[partAt(part) + MemoryPart.State] === State.Asked) this.ready(part)
    this.withBusy(part, () => {
      const flags = this.words[mapAt(map) + MemoryMap.Flags]!
      if ((flags & Flags.Filled) !== 0 && (!(prot & WRITE) || (flags & Flags.Write) !== 0)) return
      assert.equal(this.kernel.mapping_fill(this.caller, map), 0)
    })
  }

  sweep(): number {
    for (let part = 1; part <= MAX_MEMORY_OBJECTS; part++) {
      const at = partAt(part)
      if (this.words[at + MemoryPart.Kind] !== MemoryObjectKind.Part) continue
      const state = this.words[at + MemoryPart.State]
      if (state === State.Leaving || this.words[at + MemoryPart.Maps] !== 0) continue
      if (Atomics.load(this.words, at + MemoryPart.Busy) !== FREE) continue
      if (state === State.Ready || state === State.Full)
        this.withBusy(part, () => this.retire(part))
      else this.retire(part)
    }
    return 0
  }

  private retire(part: number): void {
    const retired = this.kernel.mapping_retire(this.caller, part, 0)
    assert.ok(retired === 0 || retired === 1)
    if (retired) assert.equal(this.words[partAt(part) + MemoryPart.State], State.Leaving)
  }
}

interface Beside {
  readonly kernel: object
  readonly work: (caller: number, work: number, first: number, bytes: number) => number
}
/** The guest's call through a bridge with the waits that a program has. `park` comes each time that the program sleeps. */
export function waitingCall(
  guest: Guest,
  park: () => void,
  { kernel, work }: Beside,
): Guest["call"] {
  const { core, memory, caller, world } = guest
  const { seat, calls } = world
  const placement = parkPlacement(calls, park)
  const waits = core.waitsOf(seat, calls, placement, () => assert.fail("nothing is moved"))
  const module = core.modules.sharedBridge
  const offered = {
    program: { memory, pages: () => PAGES },
    kernel,
    host: { ...waits, mapping_work: work },
    turns: { budget: placement.budget, broken: seat.broken, [THROWN[1]]: JS_TAG },
  } as unknown as Imports
  const { exports } = new WebAssembly.Instance(module, withTheRest(module, offered))
  ;(exports.current as WebAssembly.Global).value = caller
  const call = exports["runtime_fs.mmap_shared"] as Guest["call"]
  return (...args) => {
    try {
      return call(...args)
    } catch (error) {
      throw causeOf(seat, error)
    }
  }
}
