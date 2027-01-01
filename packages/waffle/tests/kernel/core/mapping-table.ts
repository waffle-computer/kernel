/** Two Workers and the page on the same Rust tables. Only the mapping rows are
 * fixtures, so a case can start between admission, fill and publication. */
import { strictEqual as equal, ok } from "node:assert"
import type { KernelExports } from "../../../kernel/core/host-calls.ts"
import { longOf } from "../../../kernel/core/reply.ts"
import {
  MEMORY_MAP_BASE,
  MEMORY_OBJECT_BASE,
  MemoryMap as MapRow,
  MemoryObject,
  MemoryObjectKind,
  MemoryPart,
} from "../../../kernel/tables/regions.ts"
import { Job, M, P, ProcState } from "../../../kernel/tables/layout.ts"
import { HOST, memoryWord } from "./memory-groups/table.ts"
import { FIRST, type GroupCalls, NOW, SECOND, Workers } from "./memory-groups/workers.ts"

export const Turn = { In: 1, Out: 2, Renew: 3, Start: 4, Torn: 5 } as const
export const Busy = { Take: 1, Release: 2, Check: 3 } as const
export const State = { Asked: 1, Ready: 2, Full: 3, Leaving: 4 } as const
export const Flags = { Filled: 1, Write: 2, MayWrite: 4, Last: 8, Changing: 16 } as const
export const PAGE = 65536
export const LAST_PAGE = 2 ** 32 - PAGE
export const [HOME, OTHER] = [0, 1] as const
/** What a thread says of itself while it is counted in a turn. */
export const Side = { Out: 0, Even: 1, Odd: 2 } as const
export const [FILE, PART, COPY] = [1, 4, 7] as const
export const INITIAL = 2
export const BIG = 0xfedcba98_76543210n
export const OWNER = FIRST + 1
export const RECIPIENTS = (1 << FIRST) | (1 << SECOND)

interface Calls
  extends GroupCalls, Pick<KernelExports, "pass_memory" | "spawn_thread" | "add_program"> {
  mapping_turn(caller: number, action: number, value: number): number
  mapping_find(caller: number, address: number, bytes: number): number
  mapping_next(caller: number, after: number): number
  mapping_copy(caller: number, after: number): number
  mapping_busy(caller: number, part: number, action: number): number
  mapping_exchange(
    caller: number,
    map: number,
    seen: bigint,
    brought: number,
    advance: number,
  ): number
  take_long(caller: number, offset: number): number
}

export function actor(workers: Workers, slot: number, worker: number) {
  const [exports, caller] = workers.by(slot, worker)
  const calls = exports as Calls
  const stage = (index = 0) => {
    const upper = calls.take_long(caller, index * BigUint64Array.BYTES_PER_ELEMENT)
    return BigInt.asUintN(64, longOf(...workers.both(caller, upper)))
  }
  const turn = (action: number, value = 0): number => {
    equal(calls.mapping_turn(caller, action, value), 0)
    return Number(stage())
  }
  /** Out and in again: the turn that the thread is in, and the one that it was told. */
  const renew = (): readonly [entered: number, since: number] => {
    const entered = turn(Turn.Renew)
    return [entered, Number(stage(1))]
  }
  return { calls, caller, stage, turn, renew }
}

export function makeProcess(workers: Workers, slot: number, worker: number): void {
  const [host, agent] = workers.by(HOST)
  equal(
    workers.into(slot, () => host.spawn_child(agent, NOW, 0, 0, 0, 0)),
    slot,
  )
  workers.put(slot, P.Worker, worker)
}

export function startSibling(workers: Workers, memory: number) {
  const { calls, caller } = actor(workers, HOME, FIRST)
  const sibling = actor(workers, OTHER, SECOND)
  const program = 1
  equal(sibling.calls.learn_memory(sibling.caller, memory), 0)
  equal(sibling.calls.add_program(sibling.caller, program, Job.Thread), 0)
  equal(calls.spawn_thread(caller, program, 0, 0, 0, NOW), 2)
  equal(workers.of(HOME, P.NextThread), OTHER + 1)
  equal(workers.of(OTHER, P.State), ProcState.Running)
  equal(workers.of(OTHER, P.Worker), SECOND)
  equal(sibling.calls.finish_job(sibling.caller), 0)
  return sibling
}

export const mapBase = (id: number) => MEMORY_MAP_BASE + (id - 1) * MapRow.WORDS
export const partBase = (id: number) => MEMORY_OBJECT_BASE + (id - 1) * MemoryPart.WORDS
export const part = partBase(PART)
export const copy = mapBase(COPY)
export const file = partBase(FILE)
export const busy = part + MemoryPart.Busy
export const known = part + MemoryPart.Known
export const rights = Flags.Filled | Flags.MayWrite | Flags.Write | Flags.Last

export function fixture(code: WebAssembly.Module) {
  const workers = new Workers(code, { rows: 0, members: 0 })
  const { words } = workers
  const longs = new BigUint64Array(words.buffer)
  makeProcess(workers, HOME, FIRST)
  const memory = workers.giveMemory(HOME, 16)
  ok(memory >= 0)
  const base = memoryWord(memory, M.State)
  words[base + M.Turn] = INITIAL
  words[base + M.Maps] = COPY
  words[file + MemoryObject.Kind] = MemoryObjectKind.File
  words[file + MemoryObject.Parts] = PART
  words[file + MemoryObject.Writers] = 1
  words[part + MemoryPart.Kind] = MemoryObjectKind.Part
  words[part + MemoryPart.OfFile] = FILE
  words[part + MemoryPart.Pieces] = 4
  words[part + MemoryPart.Maps] = COPY
  words[part + MemoryPart.State] = State.Full
  words[known] = RECIPIENTS
  longs[(part + MemoryPart.Brings) / 2] = BIG
  words[copy + MapRow.Part] = PART
  words[copy + MapRow.Memory] = memory + 1
  words[copy + MapRow.Address] = LAST_PAGE
  words[copy + MapRow.Twin] = PAGE
  words[copy + MapRow.Count] = 2
  words[copy + MapRow.Flags] = rights
  words[copy + MapRow.Brought] = INITIAL - 1
  longs[(copy + MapRow.Seen) / 2] = BIG - 1n
  return { workers, words, longs, memory, base, ...actor(workers, HOME, FIRST) }
}
