/** Two Workers and the page with the module on one set of small tables. Each can be stopped before any of its stores. */
import type { KernelExports } from "../../../../kernel/core/host-calls.ts"
import { AREA } from "../../../../kernel/core/area.ts"
import { longOf } from "../../../../kernel/core/reply.ts"
import { Answer, Caller } from "../../../../kernel/core/shared-numbers.ts"
import { addressesOf, areaOf, newTables, type Tables } from "../../../../kernel/core/tables.ts"
import {
  GroupRow,
  GroupsHead,
  type GroupTable,
  MemberField,
} from "../../../../kernel/core/memory-groups.ts"
import {
  F,
  FILE_BASE,
  FIRST_UMASK,
  FileKind,
  G,
  I,
  M,
  MAX_FILES,
  MAX_MEMORIES,
  MEMORY_BASE,
  MemoryState,
  P,
  PAGE_OWNER,
  PIPE_BASE,
  PROC_BASE,
  ProcState,
  Signal,
  W,
  WORKER_BASE,
  WorkerState,
} from "../../../../kernel/tables/layout.ts"
import { Head } from "../../../../kernel/tables/store.ts"
import { type KernelLayout, kernelLayout } from "../../../../kernel/tables/memory.ts"
import { transparent } from "../sim.ts"
import { AREAS } from "../builds.ts"
import { watch } from "../version.ts"
import {
  HOST,
  isRowFree,
  memoryWord,
  PROCESS_ROWS,
  PROCESSES,
  processWord,
  rowWord,
  slots,
} from "./table.ts"

/** Every memory will do, and there is room for more than any case needs. */
const [ALL, MOST_PAGES] = [-1, 2 ** 30] as const
/** What starts and ends processes, and gives them memories. */
type ProcessCalls = Pick<
  KernelExports,
  | "create_host"
  | "fork"
  | "spawn_child"
  | "prepare_exec"
  | "replace"
  | "finish_job"
  | "end"
  | "keep_memory"
  | "made_memory"
  | "use_memory"
  | "learn_memory"
  | "release_memory"
  | "condemn"
  | "take_over"
  | "bury"
  | "revive"
>
/** What the module offers for groups, and what else these tests need. */
export interface GroupCalls extends ProcessCalls {
  abandon(caller: number, now: number): void
  kill(caller: number, pid: number, signal: number): number
  pipe(caller: number, flags: number): number
  read(caller: number, fd: number, bytes: number, how: number): number
  write(caller: number, fd: number, place: number, bytes: number, how: number): number
  be_ready(caller: number): void
  open_group(caller: number): number
  new_runner(caller: number): number
  place_pages(caller: number, runner: number, pages: number): number
  grow_pages(caller: number, pages: number): number
  runner_gone(caller: number, runner: number, now: number): number
  create_area(caller: number, bytes: number, align: number): number
  attach_area(caller: number, handle: number): number
  detach_area(caller: number, handle: number): number
  pin_area(caller: number, handle: number): number
  unpin_area(caller: number, handle: number): number
  publish_area(caller: number, handle: number, topic: number, meta: number): number
  open_publication(caller: number, token: number, topic: number): readonly number[]
  withdraw_area(caller: number, token: number): number
  enter_wait(caller: number, address: number): number
  leave_wait(caller: number): number
  wake_at(caller: number, address: number, count: number): number
}
export class Stopped extends Error {}
export const [FIRST, SECOND] = [1, 2] as const
/** The two that run programs. */
export const BOTH: readonly number[] = [FIRST, SECOND]
/** Half of the processes begin in the first Worker, and the others in the second one. */
export const workerOf = (slot: number): number => (slot < PROCESSES / 2 ? FIRST : SECOND)
/** Few, so that they run out. The first `MAX_MEMORIES` are for the memories. */
export const ROWS = 64
export const MEMBERS = 4
const PIPES = 16
/** Nothing here looks at the time. */
export const NOW = 0

export class Workers {
  readonly at: KernelLayout = kernelLayout({
    processes: PROCESS_ROWS,
    pipes: PIPES,
    blocks: 32,
    pages: 64,
    rows: 64,
  })
  readonly words: Int32Array
  private readonly tables: Tables
  private readonly calls: ReadonlyMap<number, GroupCalls>
  /** How many more stores the Worker makes before it stops. */
  left = Infinity
  private readonly parts: readonly Int32Array[]
  constructor(module: WebAssembly.Module, groups: GroupTable = { rows: ROWS, members: MEMBERS }) {
    const tables = newTables(this.at, AREAS, groups.rows > 0 ? groups : undefined)
    this.words = new Int32Array(tables.tables.buffer)
    this.tables = tables
    this.calls = new Map(
      BOTH.concat(PAGE_OWNER).map((worker) => [worker, this.start(module, tables, worker)]),
    )
    for (const slot of slots) this.put(slot, P.Home, slot)
    const [page, caller] = this.page
    this.into(HOST, () => page.create_host(caller, 0, 0, FIRST_UMASK, NOW))
    // Then a process that has ended is gone at once, because nobody will ask for it. Those that it starts have this too, and
    // keep it when they go on with another program.
    this.put(HOST, P.Ignored, 1 << Signal.CHLD)
    for (const worker of BOTH) this.ofWorker(worker, (calls, caller) => calls.be_ready(caller))
    const part = (first: number, count: number): Int32Array =>
      this.words.subarray(first, first + count)
    this.parts = [
      part(0, G.WORDS),
      part(MEMORY_BASE, MAX_MEMORIES * M.WORDS),
      part(PROC_BASE, (HOST + 1) * P.WORDS),
      part(WORKER_BASE, (SECOND + 1) * W.WORDS),
      part(rowWord(this.words, 0, 0), groups.rows * GroupRow.WORDS),
      part(FILE_BASE, MAX_FILES * F.WORDS),
      part(PIPE_BASE, PIPES * I.WORDS),
    ]
  }
  private start(module: WebAssembly.Module, tables: Tables, worker: number): GroupCalls {
    const { at } = this
    const look = watch.stores?.(tables, { kernel: { at, worker } })
    const step = (): void => {
      if (this.left-- <= 0) throw new Stopped()
    }
    const pause = (site: number, address: number): void => {
      look?.(site, address)
      step()
    }
    const nothing = (): void => {}
    const { exports } = new WebAssembly.Instance(module, {
      kernel: { memory: tables.tables },
      at: addressesOf(tables, at, worker),
      host: {
        bad_caller: nothing,
        now: () => 0,
        moment: () => 0,
        woken: nothing,
        ring: nothing,
        notes: nothing,
        spend: nothing,
        closed: nothing,
        measure: nothing,
        ask: nothing,
        ask_contents: nothing,
        program_of: () => 0,
        show: () => 0,
        fill_source: () => 0,
        pour: nothing,
        asked_over: nothing,
        random: nothing,
        of_wall: () => 0,
      },
      sim: { ...transparent(tables.tables, step), pause },
    })
    return exports as unknown as GroupCalls
  }
  /** The calls of a Worker, and who calls: the process `slot`, where it runs now or would begin. */
  by(slot: number, worker = this.whereIs(slot)): readonly [GroupCalls, number] {
    return [this.calls.get(worker)!, slot | (worker << Caller.SLOT_BITS)]
  }
  /** What a call has answered, and the second number that it has left for this caller. */
  both(caller: number, answer: number): readonly [number, number] {
    const { buffer, byteOffset } = areaOf(this.tables, this.at, caller >>> Caller.SLOT_BITS)
    return [answer, new DataView(buffer, byteOffset).getUint32(AREA.MORE, true)]
  }
  /** An answer of 64 bits, where both halves are one number that a test can count with. */
  long(caller: number, answer: number): number {
    return Number(longOf(...this.both(caller, answer)))
  }
  whereIs(slot: number): number {
    const worker = this.of(slot, P.Worker)
    return this.calls.has(worker) ? worker : workerOf(slot)
  }
  /** The page calls for nobody. */
  get page(): readonly [GroupCalls, number] {
    return this.by(0, PAGE_OWNER)
  }
  ofWorker<T>(worker: number, act: (calls: GroupCalls, caller: number) => T): T {
    return act(...this.by(0, worker))
  }
  isDead(worker: number): boolean {
    return this.words[WORKER_BASE + worker * W.WORDS + W.State] === WorkerState.Dead
  }
  of(slot: number, field: Parameters<typeof processWord>[1]): number {
    return this.words[processWord(slot, field)]!
  }
  put(slot: number, field: Parameters<typeof processWord>[1], value: number): void {
    this.words[processWord(slot, field)] = value
  }
  /** This Worker begins a process that waits for one. */
  take(slot: number, worker: number): void {
    this.words[G.Queued]!--
    this.put(slot, P.State, ProcState.Running)
    this.put(slot, P.Worker, worker)
  }
  /** A new process gets the first free row. During `act` that is `slot`, or one behind it if that isn't free. */
  into(slot: number, act: () => number): number {
    const before = slots.filter((one) => one < slot && isRowFree(this.words, one))
    for (const one of before) this.put(one, P.HeldBy, FIRST + 1)
    const answer = act()
    for (const one of before) this.put(one, P.HeldBy, 0)
    return answer
  }
  stateOf(memory: number): number {
    return this.words[memoryWord(memory, M.State)]!
  }
  /** The process begins in a memory with so many pages, which nobody has. The number of that, or -1. */
  giveMemory(slot: number, pages: number): number {
    const [calls, caller] = this.by(slot)
    const isKept = calls.keep_memory(caller, ALL, 0, 1, pages, 0, 0, MOST_PAGES, MOST_PAGES)
    if (isKept === 0) return -1
    calls.made_memory(caller, 1)
    calls.use_memory(caller)
    return this.of(slot, P.Memory) - 1
  }
  /** Runs `act`, which ends before its store number `at`. Whether it came that far. */
  stopAt(at: number, act: () => void): boolean {
    this.left = at
    try {
      act()
    } catch (error) {
      if (!(error instanceof Stopped)) throw error
      return true
    } finally {
      this.left = Infinity
    }
    return false
  }
  /** That Worker has stopped for good, so the page takes back what it left half done. */
  repair(worker: number): void {
    const [page, caller] = this.page
    page.take_over(caller, worker)
    this.isOver()
  }
  /** Only a call of the page was cut off, and the page goes on. It takes back itself what that left half done. */
  abandon(): void {
    const [page, caller] = this.page
    page.abandon(caller, NOW)
    this.isOver()
  }
  private isOver(): void {
    if (this.words[this.at.base + Head.LOCK] !== 0) throw new Error("the lock is still taken")
    if (this.words[this.at.base + Head.UNDO] !== 0) throw new Error("something is left to undo")
  }
  /** The same for a test that goes on with this Worker. Its programs may trust their memories again, which `repair` tells them not to. */
  undo(worker: number): void {
    const { words } = this
    const rows = Array.from({ length: MAX_MEMORIES }, (_, memory) => MEMORY_BASE + memory * M.WORDS)
    const trust = rows.flatMap((row) => [row + M.Lost, row + M.Torn])
    const before = trust.map((word) => words[word]!)
    this.repair(worker)
    for (const [i, word] of trust.entries()) words[word] = before[i]!
  }
  /** After that: its programs end, and another Worker gets its number. That one has every memory, because the page sends them. */
  bury(worker: number): number {
    const [page, caller] = this.page
    const answer = page.bury(caller, worker, NOW)
    page.revive(caller, worker)
    this.ofWorker(worker, (calls, own) => {
      calls.be_ready(own)
      for (let memory = 0; memory < MAX_MEMORIES; memory++)
        if (this.stateOf(memory) !== MemoryState.None) calls.learn_memory(own, memory)
    })
    return answer
  }
  save(): readonly Int32Array[] {
    return this.parts.map((part) => part.slice())
  }
  restore(saved: readonly Int32Array[]): void {
    for (const [index, part] of this.parts.entries()) part.set(saved[index]!)
  }
  /** Whether all is as it was, but for hints, for what counts how often somebody was lost, and for what is left in a free row. */
  isAs(saved: readonly Int32Array[]): boolean {
    return this.parts.every((part, index) =>
      part.every((word, at) => word === saved[index]![at] || MAY_DIFFER[index]?.(part, at)),
    )
  }
}
const IN_HEAD: ReadonlySet<number> = new Set([
  GroupsHead.GroupRowHint,
  G.LocksRecovered,
  G.UpdatesUndone,
  G.WordsUndone,
])
const IN_FREE_PROCESS: ReadonlySet<number> = new Set([P.State, P.HeldBy, MemberField.Runner])
/** Whoever is woken once too often looks and sleeps again. And whoever takes over a lock says that the Worker which had it is gone. */
const IN_WORKER: ReadonlySet<number> = new Set([W.Wake, W.Woken, W.Woken + 1, W.State])
/** Whoever takes over says of the memories of that Worker that it may still write there, and that a call of it is torn. */
const IN_MEMORY: ReadonlySet<number> = new Set([M.Lost, M.Lost + 1, M.Torn])
const isFreeMemory = (rows: Int32Array, row: number): boolean =>
  rows[row + M.State] === MemoryState.None
const IN_FREE_ROW: ReadonlySet<number> = new Set([GroupRow.UsedFor, GroupRow.Times])
/** For each of the parts that `save` keeps, in the same order. */
const MAY_DIFFER: readonly (undefined | ((part: Int32Array, at: number) => boolean))[] = [
  (_, at) => IN_HEAD.has(at),
  (rows, at) => {
    const field = at % M.WORDS
    return IN_MEMORY.has(field) || (field === M.Turn && isFreeMemory(rows, at - field))
  },
  (rows, at) => {
    const field = at % P.WORDS
    if (field === P.Wake) return true
    return !IN_FREE_PROCESS.has(field) && rows[at - field + P.State] === ProcState.Free
  },
  (_, at) => IN_WORKER.has(at % W.WORDS),
  (rows, at) => {
    const field = at % GroupRow.WORDS
    return !IN_FREE_ROW.has(field) && rows[at - field + GroupRow.UsedFor] === 0
  },
  (rows, at) => at % F.WORDS !== F.Kind && rows[at - (at % F.WORDS) + F.Kind] === FileKind.Free,
  (rows, at) => at % I.WORDS !== I.State && rows[at - (at % I.WORDS) + I.State] === 0,
]
export const isDone = (answer: number): boolean => answer >= Answer.DONE
