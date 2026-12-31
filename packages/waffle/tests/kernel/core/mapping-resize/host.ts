/** The host's side of file calls on parts that are really mapped. It makes the calls in the order that a bridge has to, and holds one
 * Busy at a time. A test can come in between any two of them. */
import { strict as assert } from "node:assert"
import { AREA } from "../../../../kernel/core/area.ts"
import { MemoryMap, MemoryPart } from "../../../../kernel/core/regions.ts"
import { answerOf, valueOf } from "../../../../kernel/core/reply.ts"
import { Answer, OpenHas, OpenHow, Step } from "../../../../kernel/core/shared-numbers.ts"
import { BufferAction, Busy, MappingCalls, Pages } from "../../../../kernel/shared-memory/calls.ts"
import { PageTransfer } from "../../../../kernel/shared-memory/pages/transfer.ts"
import { FileTransfer } from "../../../../kernel/shared-memory/transfer.ts"
import { giveMemory } from "../../given-memory.ts"
import { newWorker, type World } from "../../world.ts"
import { Access, Open, type Whence } from "../../../../kernel/abi/wire.ts"
import { PAGE_OWNER } from "../../../../kernel/tables/layout.ts"
import { TimedCore } from "../checked.ts"
import { finish } from "../mapping-pages/file.ts"
import { mapAt, Operation, PAGES, partAt, PROT } from "../mapping-fixture.ts"

export const PART = 65536
export const PIECE = PART / 4
/** `Ready` belongs to a write that has a gap. */
const Resize = { Begin: 1, Continue: 2, Ready: 3, Abandon: 4 } as const
export const Need = {
  Mapping: -(2 ** 31) + 2,
  Transfer: -(2 ** 31) + 3,
  Resize: -(2 ** 31) + 4,
} as const
/** What a step of a resize says. After `Published` the call never begins again. */
export const Progress = { Done: 0, More: 1, Shorter: 2, Published: 3 } as const
const STATE_BYTES = 64
/** More steps than any case here takes. */
const MOST = 4096

export interface FileCalls {
  mapping_begin(caller: number, op: number, fd: number, from: bigint, ...args: number[]): number
  mapping_finish(
    caller: number,
    map: number,
    previous: number,
    op: number,
    prot: number,
    commit: number,
  ): number
  mapping_resize(caller: number, fd: number, action: number): number
  read_at(caller: number, fd: number, from: number, bytes: number, step: number): bigint
  write(caller: number, fd: number, from: number, bytes: number, step: number): bigint
  take_pages(caller: number, fd: number, from: number, bytes: number, step: number): bigint
  write_pages(caller: number, fd: number, from: number, bytes: number, step: number): bigint
  open_staged(caller: number, flags: number, how: number, mode: number, bytes: number): number
  let_go(caller: number): number
  allocate(
    caller: number,
    fd: number,
    offset: bigint,
    length: bigint,
    before: number,
    how: number,
    needed: bigint,
    contents: bigint,
    losses: number,
    available: bigint,
  ): bigint
  undo_allocation(
    caller: number,
    fd: number,
    before: number,
    contents: bigint,
    added: bigint,
    maps: number,
  ): number
  truncate(caller: number, fd: number, size: bigint, step: number): bigint
  seek(caller: number, fd: number, offset: bigint, whence: Whence): bigint
  add_seals(caller: number, fd: number, bits: number): number
  memfd_create(caller: number, bytes: number, flags: number): number
  ask_disk_alone(caller: number, asked: number): bigint
  is_brought_alone(caller: number, ticket: bigint): number
}

/** The buffer of a part, which all Workers of a test share. */
export class Home {
  readonly bytes: Uint8Array
  private readonly brought: BigUint64Array
  constructor(
    words: Int32Array,
    readonly part: number,
    readonly from: number,
    readonly buffer: SharedArrayBuffer,
  ) {
    this.bytes = new Uint8Array(buffer, 0, PART)
    const at = (partAt(part) + MemoryPart.Brings) * Int32Array.BYTES_PER_ELEMENT
    this.brought = new BigUint64Array(words.buffer, words.byteOffset + at, 1)
  }
  get brings(): bigint {
    return Atomics.load(this.brought, 0)
  }
  raise(): bigint {
    return Atomics.add(this.brought, 0, 1n) + 1n
  }
}

/** The Worker is gone in the middle of a call. */
export class Lost extends Error {}

export class Host {
  readonly calls: FileCalls
  readonly mappings: MappingCalls
  readonly caller: number
  private readonly transfer: FileTransfer
  private readonly area: DataView
  /** Runs when nobody holds a part, after so many steps of a resize. */
  between: ((steps: number) => void) | undefined
  /** Hears what each step of a resize has answered. */
  heard: ((answer: number) => void) | undefined
  /** Runs under Busy, before the host does what an answer says. */
  beforeTransfer: (() => void) | undefined
  /** The disk brings what was asked for. */
  serve: (() => void) | undefined
  steps = 0
  /** What the last `open` that had more to cut has opened, also when that went no further. */
  opened = -1
  /** What the last step of a resize has left. */
  private state = new Uint8Array(STATE_BYTES)

  constructor(
    readonly core: TimedCore,
    slot: number,
    readonly homes: Map<number, Home>,
  ) {
    this.calls = core.kernel as unknown as FileCalls
    this.mappings = new MappingCalls(core)
    this.caller = core.caller(slot)
    this.transfer = new FileTransfer(core.stage)
    this.area = new DataView(core.stage.buffer, core.stage.byteOffset - AREA.STAGE, AREA.BYTES)
  }
  static of(world: World, homes: Map<number, Home>): Host {
    const { core } = world.kernel
    assert.ok(core instanceof TimedCore)
    return new Host(core, world.seat.proc.slot, homes)
  }

  get stage(): Uint8Array {
    return this.core.stage
  }
  /** Where the area of this Worker is, in bytes. */
  get areaAt(): number {
    return this.area.byteOffset
  }
  get tag(): number {
    return this.area.getInt32(AREA.NEED_FIRST, true)
  }

  /** The call, once more under Busy of each part that it asks for, and once more after the disk. */
  private made(call: () => number, writes: boolean): number {
    let asked = 0
    for (let tries = 0; tries < MOST; tries++) {
      const first = call()
      const part = this.transfer.needed(first)
      const answer = part === 0 ? first : this.holding(part, call, writes)
      if (answer === Answer.FROM_DISK) {
        // The call has asked already.
        this.bring()
        continue
      }
      if (answer !== Answer.NEEDS || this.tag === Need.Resize) return answer
      if (this.tag === Need.Mapping) continue
      const ticket = this.calls.ask_disk_alone(this.caller, asked++)
      assert.ok(ticket >= 0n, `ask_disk_alone: ${ticket}`)
      this.bring()
      assert.equal(this.calls.is_brought_alone(this.caller, ticket), 1)
    }
    throw new Error("a file call made no progress")
  }
  private bring(): void {
    assert.ok(this.serve, "nobody serves the disk")
    this.serve()
  }
  private holding(part: number, call: () => number, writes: boolean): number {
    const home = this.homes.get(part)
    assert.ok(home, `no buffer for part ${part}`)
    assert.equal(this.mappings.call("mapping_busy", this.caller, part, Busy.Take), 0)
    // A Worker that is lost here releases nothing.
    const answer = call()
    if (answer >= 0) this.beforeTransfer?.()
    this.transfer.finish(answer, part, home, writes)
    assert.equal(this.mappings.call("mapping_busy", this.caller, part, Busy.Release), 0)
    return answer
  }

  /** `open` with `O_TRUNC`: the descriptor, or a negative errno. Tells whether that call itself has asked for a resize. */
  empty(path: string): { opened: number; asks: boolean } {
    const how = OpenHow.FOLLOW | Access.READ | Access.WRITE
    const answer = this.made(() => {
      const bytes = new TextEncoder().encode(path)
      this.core.stage.set(bytes)
      return this.calls.open_staged(this.caller, Open.TRUNC, how, 0, bytes.length)
    }, true)
    const asks = this.tag === Need.Resize
    if (answer < OpenHas.TOO_LONG) return { opened: answer, asks }
    const opened = answer - OpenHas.TOO_LONG
    this.opened = opened
    assert.equal(this.resize(opened, 0, Step.MORE | Step.LATER), 0)
    assert.equal(this.calls.let_go(this.caller), 0)
    return { opened, asks }
  }

  /** `ftruncate`, or a negative errno. */
  resize(fd: number, size: number, how: number = Step.MORE): number {
    let more = 0
    do {
      const errno = this.made(() => {
        const reply = this.calls.truncate(this.caller, fd, BigInt(size), how)
        more = valueOf(reply)
        return answerOf(reply)
      }, true)
      if (errno < 0) return errno
      if (more === 1 && this.tag === Need.Resize) return this.steppedResize(fd).errno
      how = Step.MORE | Step.LATER
      if (more === 1) this.between?.(++this.steps)
    } while (more === 1)
    return 0
  }

  /** All that `mapping_resize` has to do after a call that has asked for it. */
  steppedResize(fd: number): { errno: number; state: Uint8Array } {
    let action: number = Resize.Begin
    let state = new Uint8Array(STATE_BYTES)
    for (let step = 0; step < MOST; step++) {
      const errno = this.made(() => {
        if (action !== Resize.Begin) this.core.stage.set(state)
        const answer = this.calls.mapping_resize(this.caller, fd, action)
        if (answer >= 0) state = this.core.stage.slice(0, STATE_BYTES)
        return answer
      }, true)
      this.state = state
      this.heard?.(errno)
      if (errno <= 0) return { errno, state }
      action = Resize.Continue
      this.between?.(++this.steps)
    }
    throw new Error("a resize made no progress")
  }

  /** A resize that a program stops after its first batch of pages, as for a signal. */
  givenUp(fd: number, size: number): number {
    const asked = this.calls.truncate(this.caller, fd, BigInt(size), Step.MORE)
    assert.equal(valueOf(asked), 1)
    assert.equal(this.tag, Need.Resize)
    for (const action of [Resize.Begin, Resize.Continue]) {
      assert.equal(this.calls.mapping_resize(this.caller, fd, action), 1)
    }
    return this.action(fd, this.core.stage.slice(0, STATE_BYTES), Resize.Abandon)
  }

  /** The host doesn't go on with the last resize. */
  abandon(fd: number): number {
    const answer = this.action(fd, this.state, Resize.Abandon)
    this.state = this.core.stage.slice(0, STATE_BYTES)
    return answer
  }

  private action(fd: number, state: Uint8Array, action: number): number {
    this.core.stage.set(state)
    return this.calls.mapping_resize(this.caller, fd, action)
  }

  /** One `pwrite` of what fits onto the stage: the count, or a negative errno. Below 0 it goes where the file's position is. */
  write(fd: number, from: number, bytes: Uint8Array): number {
    return this.prepared(fd, (again) => {
      this.core.stage.set(bytes)
      return this.calls.write(this.caller, fd, from, bytes.length, Step.WHOLE | again)
    })
  }
  /** A write whose gap is prepared for all of `bytes`, and which then has only the first `fewer` of them. */
  writeFewer(fd: number, from: number, bytes: Uint8Array, fewer: number): number {
    const { calls, caller, core } = this
    core.stage.set(bytes)
    const asked = calls.write(caller, fd, from, bytes.length, Step.WHOLE)
    assert.equal(answerOf(asked), Answer.NEEDS)
    assert.equal(this.tag, Need.Resize)
    const { errno, state } = this.steppedResize(fd)
    assert.equal(errno, 0)
    let count = 0
    const written = this.made(() => {
      const ready = this.action(fd, state, Resize.Ready)
      if (ready < 0) return ready
      core.stage.set(bytes.subarray(0, fewer))
      const reply = calls.write(caller, fd, from, fewer, Step.WHOLE)
      count = valueOf(reply)
      return answerOf(reply)
    }, true)
    return written < 0 ? written : count
  }
  /** The write, once more when its gap is prepared, if it has one. */
  private prepared(fd: number, write: (again: number) => bigint): number {
    let state: Uint8Array | undefined
    let count = 0
    for (let tries = 0; tries < MOST; tries++) {
      const errno = this.made(() => {
        const ready = state ? this.action(fd, state, Resize.Ready) : 0
        if (ready < 0) return ready
        // It goes on in the open file that its thread keeps.
        const reply = write(state ? Step.AGAIN : 0)
        count = valueOf(reply)
        return answerOf(reply)
      }, true)
      if (errno === 0) return count
      if (errno !== Answer.NEEDS) {
        if (state) assert.equal(this.action(fd, state, Resize.Abandon), 0)
        return errno
      }
      const prepared = this.steppedResize(fd)
      if (prepared.errno < 0) return prepared.errno
      ;({ state } = prepared)
      this.between?.(++this.steps)
    }
    throw new Error("a write made no progress")
  }
  /** One `pwrite` whose bytes go into pages first. Below 0 it goes where the file's position is. */
  writeLong(fd: number, from: number, bytes: Uint8Array): number {
    const { calls, caller } = this
    let hasPages = false
    return this.prepared(fd, () => {
      if (!hasPages) this.take(fd, from, bytes)
      const reply = calls.write_pages(caller, fd, from, bytes.length, Step.MORE | Step.AGAIN)
      // A wait for the disk gives the pages back.
      hasPages = answerOf(reply) !== Answer.FROM_DISK
      return reply
    })
  }
  private take(fd: number, from: number, bytes: Uint8Array): void {
    const taken = this.calls.take_pages(this.caller, fd, from, bytes.length, Step.MORE)
    assert.equal(answerOf(taken), 0)
    assert.equal(valueOf(taken), bytes.length)
    this.core.held.add(bytes)
  }
  /** `fallocate`, which gives its last batch back when it fails. */
  allocate(fd: number, offset: number, length: number): number {
    const { calls, caller, core } = this
    const slots = new BigUint64Array(core.stage.buffer, core.stage.byteOffset, 6)
    let [needed, contents, added, maps, losses, available] = new BigUint64Array(6)
    let state: Uint8Array | undefined
    let before = 0
    for (let tries = 0; tries < MOST; tries++) {
      let next = 0
      const errno = this.made(() => {
        const ready = state ? this.action(fd, state, Resize.Ready) : 0
        if (ready < 0) return ready
        const how = Step.MORE | (before === 0 ? 0 : Step.LATER)
        const progress = [before, how, needed!, contents!, Number(losses), available!] as const
        const reply = calls.allocate(caller, fd, BigInt(offset), BigInt(length), ...progress)
        next = valueOf(reply)
        return answerOf(reply)
      }, true)
      if (errno === 0 && next === 0) return 0
      if (errno === 0) {
        before = next
        ;[needed, contents, added, maps, losses, available] = slots.slice()
        this.between?.(++this.steps)
        continue
      }
      if (errno !== Answer.NEEDS) {
        const undo = [before, contents!, added!, Number(maps)] as const
        if (before !== 0) assert.equal(calls.undo_allocation(caller, fd, ...undo), 0)
        if (state) assert.equal(this.action(fd, state, Resize.Abandon), 0)
        return errno
      }
      const prepared = this.steppedResize(fd)
      if (prepared.errno < 0) return prepared.errno
      ;({ state } = prepared)
      this.between?.(++this.steps)
    }
    throw new Error("an allocation made no progress")
  }
  writeAll(fd: number, from: number, bytes: Uint8Array): void {
    for (let at = 0; at < bytes.length;) {
      const done = this.write(fd, from + at, bytes.subarray(at, at + AREA.STAGE_BYTES))
      assert.ok(done > 0, `a write at ${from + at} answered ${done}`)
      at += done
    }
  }

  read(fd: number, from: number, length: number): Uint8Array {
    const bytes = new Uint8Array(length)
    let at = 0
    while (at < length) {
      let count = 0
      const errno = this.made(() => {
        const asked = Math.min(length - at, AREA.STAGE_BYTES)
        const reply = this.calls.read_at(this.caller, fd, from + at, asked, Step.WHOLE)
        count = valueOf(reply) & (AREA.STAGE_BYTES * 2 - 1)
        return answerOf(reply)
      }, false)
      assert.equal(errno, 0)
      if (count === 0) break
      bytes.set(this.core.stage.subarray(0, count), at)
      at += count
    }
    return bytes.subarray(0, at)
  }
}

/** Maps parts of a file in the first process, and knows their buffers. */
export class Mapped {
  readonly homes = new Map<number, Home>()
  readonly host: Host
  private readonly page: MappingCalls
  private readonly pageCaller: number
  private readonly pageCore: TimedCore
  private readonly workers: number[]
  private places: number

  constructor(
    readonly world: World,
    readonly fd: number,
    /** Where in memory its first part goes, counted in parts. With another file the process has that memory already. */
    place?: number,
  ) {
    const { kernel, at, tasks, seat } = world
    this.host = Host.of(world, this.homes)
    this.places = place ?? 1
    if (place === undefined)
      this.host.core.setMemoryPages(giveMemory(kernel, seat.proc.slot, PAGES, PAGES), PAGES)
    const { core } = newWorker(kernel.memory, at, PAGE_OWNER, tasks).kernel
    assert.ok(core instanceof TimedCore)
    this.pageCore = core
    this.page = new MappingCalls(core)
    this.pageCaller = core.caller(seat.proc.slot)
    this.workers = [this.host.core.worker]
  }

  /** The page, which makes calls for the process too. */
  onPage(): Host {
    return new Host(this.pageCore, this.world.seat.proc.slot, this.homes)
  }
  /** Another Worker in the same program, with the same file. */
  peer(worker: number): Host {
    const { kernel, at, tasks, seat } = this.world
    const world = newWorker(kernel.memory, at, worker, tasks)
    world.seat.proc = seat.proc
    this.workers.push(worker)
    for (const { part } of this.homes.values()) this.deliver(part, worker)
    return Host.of(world, this.homes)
  }
  private deliver(part: number, worker: number): void {
    const { page, pageCaller } = this
    assert.equal(page.call("mapping_buffer", pageCaller, part, BufferAction.Share, worker), 1)
  }

  /** `mmap` of one part, with all steps of the host. */
  map(from: number, prot: number = PROT): Home {
    const { mappings, caller, calls } = this.host
    const copy = this.places * PART
    this.places += 2
    const begun = [PART, prot, 0, 0, copy, prot === PROT ? copy + PART : 0, PART]
    const map = calls.mapping_begin(caller, Operation.Map, this.fd, BigInt(from), ...begun)
    assert.ok(map > 0, `mapping_begin: ${map}`)
    const part = this.world.words[mapAt(map) + MemoryMap.Part]!
    const marks = (PART / PIECE) * BigUint64Array.BYTES_PER_ELEMENT
    const home = new Home(this.world.words, part, from, new SharedArrayBuffer(PART + marks))
    this.homes.set(part, home)
    for (const worker of this.workers) this.deliver(part, worker)
    const { page, pageCaller } = this
    assert.equal(page.call("mapping_buffer", pageCaller, part, BufferAction.Ready, 0), 0)
    this.pass(home, Pages.Load)
    if (prot === PROT) this.pass(home, Pages.Reserve)
    assert.equal(mappings.call("mapping_busy", caller, part, Busy.Take), 0)
    assert.equal(mappings.call("mapping_fill", caller, map), 0)
    assert.equal(mappings.call("mapping_busy", caller, part, Busy.Release), 0)
    assert.equal(calls.mapping_finish(caller, map, 0, Operation.Map, prot, 1), 0)
    return home
  }
  /** What a sync does: the pages get what the homes have before the end of the file. */
  save(): void {
    for (const home of this.homes.values()) this.pass(home, Pages.Save)
  }
  /** `munmap` of everything, after a save. From then on a read sees the pages. */
  unmap(): void {
    this.save()
    const { mappings, caller, calls } = this.host
    for (const { part } of Array.from(this.homes.values())) {
      const map = this.world.words[partAt(part) + MemoryPart.Maps]!
      const at = this.world.words[mapAt(map) + MemoryMap.Address]!
      const old = [0, 0, at, PART, 0, 0, 0]
      assert.equal(calls.mapping_begin(caller, Operation.Unmap, -1, 0n, ...old), map)
      // The answer says that this was the last copy.
      assert.equal(calls.mapping_finish(caller, map, 0, Operation.Unmap, 0, 1), 1)
      assert.equal(mappings.call("mapping_busy", caller, part, Busy.Take), 0)
      assert.equal(mappings.call("mapping_retire", caller, part, false), 1)
      assert.equal(mappings.call("mapping_busy", caller, part, Busy.Release), 0)
      this.homes.delete(part)
    }
    // A file that is removed and closed goes with its last part. Whoever lets go of that frees it.
    this.world.kernel.core!.reap()
  }
  private pass({ part, buffer }: Home, action: Pages): void {
    const { mappings: calls, caller } = this.host
    const current = (id: number): SharedArrayBuffer | undefined => this.homes.get(id)?.buffer
    const capture = (): never => assert.fail("the file is not in memory")
    finish(new PageTransfer({ calls, caller, part, action, buffer, current, capture }))
  }
}
