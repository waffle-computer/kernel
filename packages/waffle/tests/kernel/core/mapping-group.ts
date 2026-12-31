/** Processes that share one memory, with real files, admission, turns and buffers on one set of Rust tables. */
import { expect, test } from "bun:test"
import type { KernelExports } from "../../../kernel/core/host-calls.ts"
import {
  MAX_MEMORY_MAPS,
  MEMORY_MAP_BASE,
  MEMORY_OBJECT_BASE,
  MemoryMap,
  MemoryPart,
} from "../../../kernel/tables/regions.ts"
import { Answer, SpawnHow, Step } from "../../../kernel/core/shared-numbers.ts"
import { CORE_FILE } from "../../../kernel/core/source.ts"
import { formatFiles } from "../core.ts"
import { Errno, Job, M, P, ProcState } from "../../../kernel/tables/layout.ts"
import { Durable, InodeField } from "../../../kernel/tables/store.ts"
import { buildOf, Core, coreNamed } from "./builds.ts"
import { coreFile } from "./files.ts"
import {
  Busy,
  makeProcess,
  mapBase,
  PAGE,
  partBase,
  type Turn as Turns,
  Turn,
} from "./mapping-table.ts"
import { memoryWord, processWord } from "./memory-groups/table.ts"
import { FIRST, type GroupCalls, halvesOf, NOW, SECOND, Workers } from "./memory-groups/workers.ts"

export const core = coreNamed(process.env.LAB_CORE)
export const isChecked = core === Core.CHECKED
export const inRust = test.skipIf(core === Core.TYPESCRIPT)
const code =
  core === Core.TYPESCRIPT
    ? undefined
    : await WebAssembly.compile(await buildOf(core, coreFile)(CORE_FILE))

/** The first member lives in the first Worker, and the one that is lost in the second. */
export const [LIVING, LOST]: readonly [number, number] = [0, 1]
export const STARTING_TURN = 2
/** The word of a process that says in which turn its thread counts. */
export const COUNTED_IN = 93 as P
export const Counted = { Out: 0, Even: 1, Odd: 2 } as const
const PAGES = 24
const COPY = 4 * PAGE
const TWIN = 8 * PAGE
const PROT = { READ: 1, WRITE: 2 } as const
const Operation = { MAP: 1, UNMAP: 4 } as const
const Buffer = { SHARE: 1, READY: 2 } as const
const LOAD = 1
const PAGES_PER_PIECE = 4
const LOADED_AT_ONCE = 2
const ALLOW_SEALING = 2
const NO_FILE = -1
const PROGRAM = 0

export interface Calls
  extends GroupCalls, Pick<KernelExports, "pass_memory" | "spawn_thread" | "add_program"> {
  memfd_create(caller: number, bytes: number, flags: number): number
  set_memory_pages(memory: number, pages: number): void
  take_long(caller: number, offset: number): bigint
  mapping_begin(caller: number, op: number, fd: number, offset: bigint, ...args: number[]): number
  mapping_finish(
    caller: number,
    first: number,
    previous: number,
    op: number,
    prot: number,
    commit: number,
  ): number
  mapping_wait(caller: number, how: number): bigint
  mapping_fill(caller: number, map: number): number
  mapping_next(caller: number, after: number): number
  mapping_turn(caller: number, action: number, value: number): number
  mapping_busy(caller: number, part: number, action: number): number
  mapping_buffer(caller: number, part: number, action: number, owner: number): number
  mapping_pages(
    caller: number,
    part: number,
    action: number,
    first: number,
    count: number,
    stamp: bigint,
  ): number
  mapping_exchange(
    caller: number,
    map: number,
    seen: bigint,
    brought: number,
    advance: number,
  ): number
}
type Action = (typeof Turns)[keyof typeof Turns]

/** Everything that a mapping can change outside the rows of processes. */
interface Mappings {
  readonly objects: Int32Array
  readonly inodes: Int32Array
  readonly memory: Int32Array
}

export class Scene {
  readonly workers: Workers
  readonly words: Int32Array
  readonly memory: number
  readonly fd: number
  private readonly longs: BigUint64Array

  constructor({ turn = STARTING_TURN, members = 2, isGroup = true } = {}) {
    if (!code) throw new Error("this needs the Rust core")
    this.workers = new Workers(code)
    this.words = this.workers.words
    this.longs = new BigUint64Array(this.words.buffer)
    formatFiles(this.words.buffer as SharedArrayBuffer, this.workers.at, Durable.NO)
    makeProcess(this.workers, LIVING, FIRST)
    // A member that has ended leaves its row at once.
    this.workers.put(LIVING, P.NoChildWait, 1)
    this.memory = this.give(LIVING)
    this.words[memoryWord(this.memory, M.Turn)] = turn
    this.fd = this.openFile(LIVING)
    if (!isGroup) return
    const [calls, caller] = this.by(LIVING)
    expect(calls.open_group(caller)).toBe(0)
    if (members > 1) expect(this.join(SECOND)).toBe(LOST)
  }

  by(slot: number, worker?: number): readonly [Calls, number] {
    return this.workers.by(slot, worker) as readonly [Calls, number]
  }
  private get page(): readonly [Calls, number] {
    return this.workers.page as readonly [Calls, number]
  }
  of(slot: number, field: P): number {
    return this.workers.of(slot, field)
  }
  its(field: M, memory = this.memory): number {
    return this.words[memoryWord(memory, field)]!
  }
  /** How many threads count as in, by the parity of their turn. */
  get counts(): readonly [even: number, odd: number] {
    return [this.its(M.In), this.its(M.InNext)]
  }

  give(slot: number): number {
    const memory = this.workers.giveMemory(slot, PAGES)
    expect(memory).toBeGreaterThanOrEqual(0)
    this.by(slot)[0].set_memory_pages(memory, PAGES)
    return memory
  }
  openFile(slot: number): number {
    const [calls, caller] = this.by(slot)
    const fd = calls.memfd_create(caller, 0, ALLOW_SEALING)
    expect(fd).toBeGreaterThanOrEqual(0)
    return fd
  }
  /** One more member, which has the descriptors of the first one. */
  join(worker: number): number {
    const [calls, caller] = this.by(LIVING)
    const slot = calls.spawn_child(caller, NOW, SpawnHow.SHARES_MEMORY, 0, 0, 0)
    expect(slot).toBeGreaterThan(LIVING)
    this.workers.put(slot, P.Worker, worker)
    const [own, agent] = this.by(slot)
    expect(own.learn_memory(agent, this.memory)).toBe(0)
    return slot
  }
  /** A process with a memory of its own that maps a file, in the Worker that is lost. */
  addMapped(slot: number): void {
    makeProcess(this.workers, slot, SECOND)
    this.give(slot)
    this.map(slot, this.openFile(slot))
  }

  // Turns

  turn(slot: number, action: Action, value = 0): number {
    const [calls, caller] = this.by(slot)
    expect(calls.mapping_turn(caller, action, value)).toBe(0)
    return Number(calls.take_long(caller, 0))
  }
  enter = (slot: number): number => this.turn(slot, Turn.In)
  /** Out and in again: the turn that the thread is in, and the one that it was told. */
  renew(slot: number): readonly [entered: number, since: number] {
    const entered = this.turn(slot, Turn.Renew)
    const [calls, caller] = this.by(slot)
    return [entered, Number(calls.take_long(caller, BigUint64Array.BYTES_PER_ELEMENT))]
  }

  // Mappings

  private begin(slot: number, fd: number, copy: number, twin: number, capacity: number): number {
    const [calls, caller] = this.by(slot)
    const prot = PROT.READ | PROT.WRITE
    return calls.mapping_begin(
      caller,
      Operation.MAP,
      fd,
      0n,
      PAGE,
      prot,
      0,
      0,
      copy,
      twin,
      capacity,
    )
  }
  /** The first of the two admission calls, which only asks how much room is needed. */
  size = (slot = LIVING, fd = this.fd): number => this.begin(slot, fd, 0, 0, 0)
  /** The second one, with the room that the program has found. */
  attach = (slot = LIVING, fd = this.fd): number => this.begin(slot, fd, COPY, TWIN, PAGE)

  /** What the host asks after a first call that was sent back. With `NOT_YET` comes the wake word to sleep at. */
  wait(how = 0): readonly [answer: number, wake: number] {
    const [calls, caller] = this.by(LIVING)
    return halvesOf(calls.mapping_wait(caller, how))
  }
  share(part: number, worker: number): void {
    const [page, agent] = this.page
    expect(page.mapping_buffer(agent, part, Buffer.SHARE, worker)).toBe(1)
  }
  partOf(map: number): number {
    return this.words[mapBase(map) + MemoryMap.Part]!
  }
  busyOf(part: number): number {
    return this.words[partBase(part) + MemoryPart.Busy]!
  }
  /** Brings the file into the part and from there into the copy, as the Worker does after it has attached. */
  finish(slot: number, map: number): void {
    const [calls, caller] = this.by(slot)
    const [page, agent] = this.page
    const part = this.partOf(map)
    this.share(part, this.workers.whereIs(slot))
    expect(page.mapping_buffer(agent, part, Buffer.READY, 0)).toBe(0)
    expect(calls.mapping_busy(caller, part, Busy.Take)).toBe(0)
    const pieces = this.words[partBase(part) + MemoryPart.Pieces]!
    for (let piece = 0; piece < pieces; piece++) this.load(slot, part, piece)
    expect(calls.mapping_fill(caller, map)).toBe(0)
    expect(calls.mapping_busy(caller, part, Busy.Release)).toBe(0)
    expect(calls.mapping_finish(caller, map, 0, Operation.MAP, PROT.READ | PROT.WRITE, 1)).toBe(0)
  }
  private load(slot: number, part: number, piece: number): void {
    const [calls, caller] = this.by(slot)
    const load = (first: number, count: number): number =>
      calls.mapping_pages(caller, part, LOAD, first, count, 0n)
    const end = (piece + 1) * PAGES_PER_PIECE
    for (let first = end - PAGES_PER_PIECE; first < end; first += LOADED_AT_ONCE)
      expect(load(first, LOADED_AT_ONCE)).toBe(LOADED_AT_ONCE)
    expect(load(end, 0)).toBe(0)
  }
  map(slot = LIVING, fd = this.fd): number {
    expect(this.size(slot, fd)).toBe(0)
    const map = this.attach(slot, fd)
    expect(map).toBeGreaterThan(0)
    this.finish(slot, map)
    expect(this.by(slot)[0].mapping_next(this.by(slot)[1], 0)).toBe(map)
    return map
  }
  beginUnmap(slot = LIVING): number {
    const [calls, caller] = this.by(slot)
    return calls.mapping_begin(caller, Operation.UNMAP, NO_FILE, 0n, 0, 0, COPY, PAGE, 0, 0, 0)
  }
  finishUnmap(map: number, slot = LIVING): number {
    const [calls, caller] = this.by(slot)
    return calls.mapping_finish(caller, map, 0, Operation.UNMAP, 0, 1)
  }
  publish(slot: number, map: number, brought: number): number {
    const [calls, caller] = this.by(slot)
    const brings = this.longs[(partBase(this.partOf(map)) + MemoryPart.Brings) / 2]!
    return calls.mapping_exchange(caller, map, brings, brought, 1)
  }
  /** The first process, which is in, is told `now` before a call, and holds the part of the mapping. */
  exchangeAt(now: number, map: number): void {
    expect(this.renew(LIVING)[1]).toBe(now)
    const [calls, caller] = this.by(LIVING)
    expect(calls.mapping_busy(caller, this.partOf(map), Busy.Take)).toBe(0)
  }
  broughtOf(map: number): number {
    return this.words[mapBase(map) + MemoryMap.Brought]!
  }
  get mappings(): Mappings {
    const { at } = this.workers
    const end = MEMORY_MAP_BASE + MAX_MEMORY_MAPS * MemoryMap.WORDS
    const inodes = at.base + at.inode
    const memory = memoryWord(this.memory, M.State)
    return {
      objects: this.words.slice(MEMORY_OBJECT_BASE, end),
      inodes: this.words.slice(inodes, inodes + at.inodes * InodeField.WORDS),
      memory: this.words.slice(memory, memory + M.WORDS),
    }
  }

  // Loss

  condemn(worker: number = SECOND): void {
    const [page, agent] = this.page
    expect(page.condemn(agent, worker, NOW)).toBe(0)
  }
  /** The Worker has provably stopped. */
  bury(worker: number = SECOND): void {
    const [page, agent] = this.page
    this.workers.repair(worker)
    expect(page.bury(agent, worker, NOW)).toBe(0)
  }
  runner(slot: number): number {
    const [calls, caller] = this.by(slot)
    const [answer, runner] = halvesOf(calls.new_runner(caller))
    expect(answer).toBe(0)
    expect(calls.place_pages(caller, runner, 1)).toBeGreaterThan(0)
    return runner
  }
  runnerGone(runner: number): void {
    const [page, agent] = this.page
    expect(page.runner_gone(agent, runner, NOW)).toBe(0)
  }
  /** With `THREAD_OVER` only this thread ends, and the others go on. */
  end(slot: number, status = 0): void {
    const [calls, caller] = this.by(slot)
    expect(calls.end(caller, status, NOW)).toBe(0)
  }
  thread(slot: number): number {
    const [calls, caller] = this.by(slot)
    expect(calls.add_program(caller, PROGRAM, Job.Thread)).toBe(0)
    return calls.spawn_thread(caller, PROGRAM, 0, 0, 0, NOW)
  }
}

/** Neither of the two admission calls changes anything, and the caller has to sleep. The wake word that it sleeps at. */
export function expectClosed(scene: Scene): number {
  const before = scene.mappings
  expect(scene.size()).toBe(-Errno.AGAIN)
  expect(scene.attach()).toBe(-Errno.AGAIN)
  expect(scene.mappings).toEqual(before)
  return expectWait(scene)
}
export function expectWait(scene: Scene, how = 0): number {
  const [answer, wake] = scene.wait(how)
  expect(answer).toBe(Answer.NOT_YET)
  expect(wake | 0).toBe(scene.of(LIVING, P.Wake))
  return wake | 0
}
/** Whoever slept at `wake` was woken, and can map a file now. */
export function expectOpened(scene: Scene, wake: number): void {
  expect(scene.of(LIVING, P.Wake)).not.toBe(wake)
  expect(scene.wait(Step.AGAIN)[0]).toBe(0)
  expect(scene.wait()[0]).toBe(-Errno.AGAIN)
  scene.map()
  expect(scene.its(M.Torn)).toBe(0)
}
export const isRunning = (scene: Scene, slot: number): boolean =>
  scene.of(slot, P.State) === ProcState.Running
export const recordOf = (scene: Scene, slot: number): number =>
  scene.words[processWord(slot, COUNTED_IN)]!
