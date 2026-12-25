/** Two Workers with the module on one set of small tables. Each can be stopped before any of its stores. */
import { Answer, Caller } from "../../../../kernel/core/shared-numbers.ts"
import { addressesOf, newTables } from "../../../../kernel/core/tables.ts"
import { GroupRow, GroupsHead, type GroupTable } from "../../../../kernel/core/memory-groups.ts"
import { MemoryState } from "../../../../kernel/core-ts/combined/kernel/layout.ts"
import {
  G,
  Head,
  type KernelLayout,
  kernelLayout,
  M,
  MAX_MEMORIES,
  MEMORY_BASE,
  P,
  PROC_BASE,
  ProcState,
} from "../../core.ts"
import { transparent } from "../sim.ts"
import { watch } from "../version.ts"
import { memberAt, memoryWord, PROCESSES, processWord, rowAt, rowWord } from "./table.ts"

/** What the module offers for groups, and what else these tests need. */
export interface GroupCalls {
  add_memory(caller: number, maximum: number): number
  take_memory(caller: number, preferred: number): number
  take_over(caller: number, gone: number): number
  open_group(caller: number): number
  join_group(caller: number, child: number): number
  new_runner(caller: number): bigint
  place_pages(caller: number, runner: number, pages: number): number
  grow_pages(caller: number, pages: number): number
  leave_group(caller: number, slot: number): number
  holder_gone(caller: number, slot: number): number
  runner_gone(caller: number, runner: number): number
  create_area(caller: number, bytes: number, align: number): bigint
  attach_area(caller: number, handle: number): number
  detach_area(caller: number, handle: number): number
  pin_area(caller: number, handle: number): number
  unpin_area(caller: number, handle: number): number
  publish_area(caller: number, handle: number, topic: number, meta: number): bigint
  open_publication(caller: number, token: number, topic: number): readonly number[]
  withdraw_area(caller: number, token: number): number
}
export class Stopped extends Error {}
/** Half of the processes are in the first Worker, and the others in the second one. */
export const [FIRST, SECOND] = [1, 2] as const
export const workerOf = (slot: number): number => (slot < PROCESSES / 2 ? FIRST : SECOND)
/** Few, so that they run out. The first `MAX_MEMORIES` are for the memories. */
export const ROWS = 64
export const MEMBERS = 4

export class Workers {
  readonly at: KernelLayout = kernelLayout({
    processes: 32,
    pipes: 16,
    blocks: 32,
    pages: 64,
    rows: 64,
  })
  readonly words: Int32Array
  readonly calls: ReadonlyMap<number, GroupCalls>
  /** How many more stores the Worker makes before it stops. */
  left = Infinity
  private readonly parts: readonly Int32Array[]
  constructor(module: WebAssembly.Module, groups: GroupTable = { rows: ROWS, members: MEMBERS }) {
    const tables = newTables(this.at, groups.rows > 0 ? groups : undefined)
    this.words = new Int32Array(tables.buffer)
    this.calls = new Map(
      [FIRST, SECOND].map((worker) => [worker, this.start(module, tables, worker)]),
    )
    for (let slot = 0; slot < PROCESSES; slot++) {
      this.words[processWord(slot, P.State)] = ProcState.Running
      this.words[processWord(slot, P.Home)] = slot
    }
    const part = (first: number, count: number): Int32Array =>
      this.words.subarray(first, first + count)
    this.parts = [
      part(0, G.WORDS),
      part(MEMORY_BASE, MAX_MEMORIES * M.WORDS),
      part(PROC_BASE, PROCESSES * P.WORDS),
      part(
        rowWord(this.words, 0, 0),
        groups.rows * (rowWord(this.words, 1, 0) - rowWord(this.words, 0, 0)),
      ),
    ]
  }
  private start(
    module: WebAssembly.Module,
    tables: WebAssembly.Memory,
    worker: number,
  ): GroupCalls {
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
      kernel: { memory: tables },
      at: addressesOf(tables, at),
      host: {
        now: () => 0,
        moment: () => 0,
        woken: nothing,
        ring: nothing,
        notes: nothing,
        spend: nothing,
      },
      sim: { ...transparent(tables, step), pause },
    })
    return exports as unknown as GroupCalls
  }
  /** The calls of a Worker, and who calls: the process `slot` in it. */
  by(slot: number, worker = workerOf(slot)): readonly [GroupCalls, number] {
    return [this.calls.get(worker)!, slot | (worker << Caller.SLOT_BITS)]
  }
  of(slot: number, field: Parameters<typeof processWord>[1]): number {
    return this.words[processWord(slot, field)]!
  }
  put(slot: number, field: Parameters<typeof processWord>[1], value: number): void {
    this.words[processWord(slot, field)] = value
  }
  /** What the end of a process does elsewhere, when it has a memory and is in no group: nobody else has that memory. */
  endAlone(slot: number): void {
    const { memory, lostAt } = memberAt(this.words, slot)
    if (memory < 0 || lostAt !== 0) return
    if (rowAt(this.words, memory).words[GroupRow.Members] !== 0) return
    this.put(slot, P.Memory, 0)
    this.words[memoryWord(memory, M.State)] = MemoryState.Free
  }
  stateOf(memory: number): number {
    return this.words[memoryWord(memory, M.State)]!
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
  /** The first Worker is gone, and the second one takes back what it left half done. */
  repair(): void {
    const [calls, caller] = this.by(0, SECOND)
    calls.take_over(caller, FIRST)
    if (this.words[this.at.base + Head.LOCK] !== 0) throw new Error("the lock is still taken")
    if (this.words[this.at.base + Head.UNDO] !== 0) throw new Error("something is left to undo")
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
const IN_FREE_ROW: ReadonlySet<number> = new Set([GroupRow.UsedFor, GroupRow.Times])
/** For each of the parts that `save` keeps, in the same order. */
const MAY_DIFFER: readonly (undefined | ((part: Int32Array, at: number) => boolean))[] = [
  (_, at) => IN_HEAD.has(at),
  undefined,
  undefined,
  (rows, at) => {
    const field = at % GroupRow.WORDS
    return !IN_FREE_ROW.has(field) && rows[at - field + GroupRow.UsedFor] === 0
  },
]
const VALUE_BITS = 32n
/** The two halves of an answer: what the call says, and one more number. */
export const halvesOf = (reply: bigint): readonly [number, number] => [
  Number(BigInt.asIntN(32, reply >> VALUE_BITS)),
  Number(BigInt.asUintN(32, reply)),
]
export const isDone = (answer: number): boolean => answer >= Answer.DONE
