/** A guest of the real bridge. The home provider supplies only the conditions
 * for a fill. All decisions about allocation and ownership stay in Rust. */
import { strict as assert } from "node:assert"
import { RIGHT_READ, RIGHT_WRITE } from "../../../kernel/abi/wire.ts"
import { JS_TAG, newBroken } from "../../../kernel/abi/gate.ts"
import { THROWN } from "../../../kernel/abi/module-shape.ts"
import type { Imports } from "../../../kernel/core/core.ts"
import {
  MAX_MEMORY_OBJECTS,
  MEMORY_MAP_BASE,
  MEMORY_OBJECT_BASE,
  MemoryMap,
  MemoryObjectKind,
  MemoryPart,
} from "../../../kernel/core/regions.ts"
import { Durable, Errno, FOLLOW, formatFiles, kernelLayout, M, MEMORY_BASE, RustCore } from "../core.ts"
import { giveMemory } from "../given-memory.ts"
import { programTask } from "../processes.ts"
import { AT_CWD, FURNITURE, newWorker, tablesFor, WORKER, type World } from "../world.ts"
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
const State = { Asked: 1, Full: 3, Leaving: 4 } as const
const FILLED = 1
const WRITABLE = 2
const ALLOW_SEALING = 2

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

interface Calls {
  mapping_fill(caller: number, id: number): number
  mapping_retire(caller: number, part: number, lost: number): number
  add_seals(caller: number, fd: number, seals: number): number
  memfd_create(caller: number, bytes: number, flags: number): number
}

export const mapAt = (id: number): number => MEMORY_MAP_BASE + (id - 1) * MemoryMap.WORDS
export const partAt = (id: number): number => MEMORY_OBJECT_BASE + (id - 1) * MemoryPart.WORDS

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
      const flags = this.words[at + MemoryMap.Flags]!
      const enough = (flags & FILLED) !== 0 && (!(prot & WRITE) || (flags & WRITABLE) !== 0)
      if (!enough) this.fill(id, part)
      left -= this.words[partAt(part) + MemoryPart.Pieces]! * (PAGE / 4)
      id = this.words[at + MemoryMap.NextOfMemory]!
    }
    assert.equal(left, 0)
    return 0
  }

  private fill(map: number, part: number): void {
    const at = partAt(part)
    const busy = at + MemoryPart.Busy
    const state = at + MemoryPart.State
    assert.ok(this.words[state] === State.Asked || this.words[state] === State.Full)
    assert.equal(this.kernel.mapping_fill(this.caller, map), -Errno.BUSY)
    this.words[state] = State.Full
    assert.equal(Atomics.compareExchange(this.words, busy, 0, this.core.worker + 1), 0)
    try {
      assert.equal(this.kernel.mapping_fill(this.caller, map), 0)
    } finally {
      Atomics.store(this.words, busy, 0)
    }
  }

  private sweep(): number {
    for (let part = 1; part <= MAX_MEMORY_OBJECTS; part++) {
      const at = partAt(part)
      if (this.words[at + MemoryPart.Kind] !== MemoryObjectKind.Part) continue
      if (this.words[at + MemoryPart.State] === State.Leaving) continue
      const busy = at + MemoryPart.Busy
      assert.equal(Atomics.compareExchange(this.words, busy, 0, this.core.worker + 1), 0)
      const retired = this.kernel.mapping_retire(this.caller, part, 0)
      Atomics.store(this.words, busy, 0)
      assert.ok(retired === 0 || retired === 1)
      if (retired) assert.equal(this.words[at + MemoryPart.State], State.Leaving)
    }
    return 0
  }
}
