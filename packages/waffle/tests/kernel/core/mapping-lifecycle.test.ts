import { expect, test } from "bun:test"
import type { KernelExports } from "../../../kernel/core/host-calls.ts"
import {
  MAX_MEMORY_MAPS,
  MAX_MEMORY_OBJECTS,
  MEMORY_MAP_BASE,
  MEMORY_OBJECT_BASE,
  MemoryMap as MapField,
  MemoryObject as File,
  MemoryObjectKind as Kind,
  MemoryPart as Part,
} from "../../../kernel/tables/regions.ts"
import { SpawnHow } from "../../../kernel/core/shared-numbers.ts"
import { CORE_FILE } from "../../../kernel/core/source.ts"
import {
  Errno,
  G,
  Job,
  M,
  MemoryState,
  NONE,
  P,
  ProcState,
  Signal,
  THREAD_OVER,
} from "../../../kernel/tables/layout.ts"
import { buildOf, Core, coreNamed } from "./builds.ts"
import { coreFile } from "./files.ts"
import { HOST, memoryWord } from "./memory-groups/table.ts"
import { FIRST, type GroupCalls, halvesOf, NOW, SECOND, Workers } from "./memory-groups/workers.ts"

const core = coreNamed(process.env.LAB_CORE)
const inRust = test.skipIf(core === Core.TYPESCRIPT)
const code =
  core === Core.TYPESCRIPT
    ? undefined
    : await WebAssembly.compile(await buildOf(core, coreFile)(CORE_FILE))
const PARENT = 0
const PAGE = 65536
const PAGES = 40_000
const TABLES = 23
const ROOM = 2 * (PAGES + TABLES)
const COPY = 0x8000_0000
const TWIN = 0x9000_0000
const NOTES = 0x10000
const INITIAL_TURN = 2
const TURN = 41
const PARTS = 2
const MOST_PARTS = MAX_MEMORY_OBJECTS - 1
const COUNT = 3
const Flag = { FILLED: 1, WRITE: 2, MAY_WRITE: 4, LAST: 8, CHANGING: 16 } as const
const WRITER = Flag.WRITE | Flag.MAY_WRITE
const FULL = 3
const Busy = { TAKE: 1, RELEASE: 2 } as const
const ALL_MEMORIES = -1
const PROGRAM = 0

interface Calls
  extends
    GroupCalls,
    Pick<
      KernelExports,
      "pass_memory" | "pass_kept" | "prepare_exec" | "spawn_thread" | "add_program" | "next_job"
    > {
  mapping_split(caller: number, mover: number): number
  mapping_copy(caller: number, after: number): number
  mapping_next(caller: number, after: number): number
  mapping_find(caller: number, address: number, bytes: number): number
  mapping_busy(caller: number, part: number, action: number): number
  mapping_fill(caller: number, map: number): number
}

function lifecycle(calls: GroupCalls): asserts calls is Calls {
  if (!(
    "mapping_copy" in calls &&
    "mapping_next" in calls &&
    "mapping_find" in calls &&
    "mapping_busy" in calls &&
    "mapping_fill" in calls &&
    "mapping_split" in calls
  ))
    throw new Error("missing mapping exports")
  if (!(
    "pass_memory" in calls &&
    "pass_kept" in calls &&
    "prepare_exec" in calls &&
    "spawn_thread" in calls &&
    "add_program" in calls &&
    "next_job" in calls
  ))
    throw new Error("missing lifecycle exports")
}

/** Start real processes and memory reservations. Supply just the settled mapping
 * list that admission would have published, before any of the calls under test. */
function scene(count = PARTS) {
  if (!code) throw new Error("lifecycle needs the Rust core")
  const workers = new Workers(code)
  const [page, host] = workers.by(HOST)
  expect(page.spawn_child(host, NOW, 0, 0, 0, 0)).toBe(PARENT)
  workers.put(PARENT, P.Worker, FIRST)
  const { words } = workers
  const [calls, parent] = workers.by(PARENT)
  lifecycle(calls)
  const caller = (slot: number) => workers.by(slot, FIRST)[1]
  const reserve = (who: number) => {
    expect(calls.keep_memory(who, ALL_MEMORIES, 0, PAGES, PAGES, 0, TABLES, ROOM, ROOM)).toBe(1)
  }
  const use = (who: number) => {
    expect(calls.made_memory(who, PAGES)).toBe(0)
    expect(calls.use_memory(who)).toBe(0)
  }
  reserve(parent)
  use(parent)
  const original = workers.of(PARENT, P.Memory) - 1
  const memory = (field: M) => memoryWord(original, field)
  expect(words[memory(M.Turn)]).toBe(INITIAL_TURN)
  words[memory(M.Turn)] = TURN
  words[memory(M.Notes)] = NOTES
  words[memory(M.Maps)] = count === 0 ? 0 : 1
  const file = words.subarray(MEMORY_OBJECT_BASE, MEMORY_OBJECT_BASE + File.WORDS)
  file[File.Kind] = Kind.File
  file[File.Parts] = count === 0 ? 0 : 2
  const parts = Math.min(count, MOST_PARTS)
  file[File.Writers] = parts
  const part = (id: number) => MEMORY_OBJECT_BASE + id * Part.WORDS
  const map = (id: number) => MEMORY_MAP_BASE + (id - 1) * MapField.WORDS
  for (let id = 1; id <= parts; id++) {
    const last = id === parts
    words[part(id) + Part.Kind] = Kind.Part
    words[part(id) + Part.OfFile] = 1
    words[part(id) + Part.State] = FULL
    words[part(id) + Part.Known] = 1 << FIRST
    words[part(id) + Part.Filled] = 4
    words[part(id) + Part.Brings] = 5
    words[part(id) + Part.From] = (id - 1) * 4
    words[part(id) + Part.Pieces] = 4
    words[part(id) + Part.NextOfFile] = last ? 0 : id + 2
    words[part(id) + Part.Maps] = id
    words[map(id) + MapField.Part] = id + 1
    words[map(id) + MapField.Memory] = original + 1
    words[map(id) + MapField.Address] = COPY + (id - 1) * PAGE
    words[map(id) + MapField.Twin] = TWIN + (id - 1) * PAGE
    words[map(id) + MapField.Count] = COUNT
    words[map(id) + MapField.NextOfMemory] = last ? 0 : id + 1
    words[map(id) + MapField.Flags] = Flag.FILLED | WRITER | (last ? Flag.LAST : 0)
    words[map(id) + MapField.Seen] = 5
    words[map(id) + MapField.Brought] = 9
  }
  // A read-only alias of the first part takes the last map slot. Its file
  // and parts already occupy every object slot.
  if (count > parts) {
    const alias = map(count)
    words[map(parts) + MapField.NextOfMemory] = count
    words[alias + MapField.Part] = 2
    words[alias + MapField.Memory] = original + 1
    words[alias + MapField.Address] = COPY + parts * PAGE
    words[alias + MapField.Count] = 1
    words[alias + MapField.Flags] = Flag.FILLED | Flag.LAST
    words[alias + MapField.NextOfPart] = 1
    words[part(1) + Part.Maps] = count
  }
  const fork = () => {
    const slot = calls.fork(parent, NOW)
    expect(slot).toBeGreaterThan(PARENT)
    expect(workers.of(slot, P.State)).toBe(ProcState.Running)
    return slot
  }
  const thread = () => {
    expect(calls.add_program(parent, PROGRAM, Job.Thread)).toBe(0)
    expect(calls.spawn_thread(parent, PROGRAM, 0, 0, 0, NOW)).toBeGreaterThan(1)
    const slot = workers.of(PARENT, P.NextThread) - 1
    expect(calls.next_job(parent, 1, NOW)).toBe(slot + 1)
    expect(calls.finish_job(caller(slot))).toBe(0)
    return caller(slot)
  }
  return {
    calls,
    workers,
    parent,
    caller,
    original,
    words,
    memory,
    file,
    part,
    map,
    reserve,
    use,
    fork,
    thread,
  }
}

inRust("a loan needs no free map row and returns the same memory at child exec", () => {
  const { calls, workers, parent, caller, fork, words, memory, original, file, reserve } =
    scene(MAX_MEMORY_MAPS)
  reserve(parent)
  const kept = workers.of(PARENT, P.KeptMemory) - 1
  const child = fork()
  expect(calls.pass_memory(parent, child)).toBe(0)
  expect(workers.of(PARENT, P.Memory)).toBe(0)
  expect(workers.of(child, P.Memory)).toBe(original + 1)
  expect(words[memoryWord(kept, M.Counts)]).toBe(PAGES + TABLES)
  expect(calls.pass_memory(caller(child), PARENT)).toBe(0)
  expect(calls.prepare_exec(caller(child))).toBe(0)
  expect(calls.end(caller(child), 0, NOW)).toBe(0)
  expect(workers.of(PARENT, P.Memory)).toBe(original + 1)
  expect(words[memory(M.Notes)]).toBe(NOTES)
  expect(words[memory(M.Maps)]).toBe(1)
  expect(words[memory(M.Turn)]).toBe(TURN)
  expect(file[File.Writers]).toBe(MOST_PARTS)
  expect(words[memoryWord(kept, M.Counts)]).toBe(0)
  expect(calls.end(parent, 0, NOW)).toBe(0)
  expect(file[File.Writers]).toBe(0)
})

inRust(
  "a moving lender pins the file before its child exits and keeps the original addresses for refill",
  () => {
    const { calls, parent, workers, words, memory, caller, fork, reserve, use, file, part, map } =
      scene()
    reserve(parent)
    const child = fork()
    expect(calls.pass_memory(parent, child)).toBe(0)
    expect(calls.mapping_split(caller(child), PARENT)).toBe(0)
    const first = -workers.of(PARENT, P.Memory)
    expect(first).toBeGreaterThan(PARTS)
    expect(file[File.Writers]).toBe(2 * PARTS)
    expect(words[map(first) + MapField.Memory]).toBe(0)
    expect(words[part(1) + Part.Maps]).toBe(first)
    expect(words[map(first) + MapField.NextOfPart]).toBe(1)
    const second = words[map(first) + MapField.NextOfMemory]!
    expect(second).toBeGreaterThan(first)
    expect(words[map(second) + MapField.NextOfMemory]).toBe(0)
    expect(calls.end(caller(child), 0, NOW)).toBe(0)
    expect(file[File.Writers]).toBe(PARTS)
    expect(words[memory(M.Maps)]).toBe(0)
    expect(words[map(first) + MapField.NextOfPart]).toBe(0)
    use(parent)
    const moved = workers.of(PARENT, P.Memory) - 1
    expect(words[memoryWord(moved, M.Maps)]).toBe(first)
    expect(words[memoryWord(moved, M.Turn)]).toBe(TURN)
    expect(words[memoryWord(moved, M.Counts)]).toBe(PAGES)
    expect(calls.mapping_copy(parent, 0)).toBe(first)
    expect(calls.mapping_copy(parent, first)).toBe(second)
    expect(calls.mapping_next(parent, 0)).toBe(0)
    expect(calls.mapping_fill(parent, first)).toBe(-Errno.BUSY)
    for (const [index, id] of [first, second].entries()) {
      const at = map(id)
      expect(words[at + MapField.Memory]).toBe(moved + 1)
      expect(words[at + MapField.Count]).toBe(COUNT)
      expect(words[at + MapField.Address]! >>> 0).toBe(COPY + index * PAGE)
      expect(words[at + MapField.Twin]! >>> 0).toBe(TWIN + index * PAGE)
      expect(words[at + MapField.Flags]).toBe(WRITER | (index === 0 ? 0 : Flag.LAST))
      expect(words[at + MapField.Seen]).toBe(0)
      const reference = index + 2
      expect(calls.mapping_busy(parent, reference, Busy.TAKE)).toBe(0)
      expect(calls.mapping_fill(parent, id)).toBe(0)
      expect(calls.mapping_busy(parent, reference, Busy.RELEASE)).toBe(0)
      expect(words[at + MapField.Seen]).toBe(5)
      expect(words[at + MapField.Brought]).toBe(TURN - 1)
      expect(words[at + MapField.Flags]! & (Flag.FILLED | WRITER)).toBe(Flag.FILLED | WRITER)
    }
    expect(calls.mapping_next(parent, 0)).toBe(first)
    expect(calls.mapping_next(parent, first)).toBe(second)
    expect(calls.end(parent, 0, NOW)).toBe(0)
    expect(file[File.Writers]).toBe(0)
    expect(words[part(1) + Part.Maps]).toBe(0)
  },
)

inRust("a failed send reverts to a loan and a torn borrower leaves its lender unfilled", () => {
  const { calls, parent, caller, fork, file, words, memory, map } = scene()
  const child = fork()
  expect(calls.mapping_split(parent, child)).toBe(0)
  expect(file[File.Writers]).toBe(2 * PARTS)
  expect(calls.pass_memory(parent, child)).toBe(0)
  expect(file[File.Writers]).toBe(PARTS)
  words[memory(M.Torn)] = 1
  words[memory(M.InNext)] = 1
  expect(calls.pass_memory(caller(child), PARENT)).toBe(0)
  expect(calls.end(caller(child), 0, NOW)).toBe(0)
  expect(words[memory(M.Torn)]).toBe(0)
  expect(words[memory(M.InNext)]).toBe(0)
  expect(words[memory(M.Notes)]).toBe(NOTES)
  expect(words[map(1) + MapField.Flags]).toBe(WRITER)
  expect(words[map(2) + MapField.Flags]).toBe(WRITER | Flag.LAST)
  expect(file[File.Writers]).toBe(PARTS)
})

inRust("a pending child that never starts drops both writable and downgraded rows", () => {
  const { calls, parent, workers, caller, words, map, part, file, reserve, thread, fork } = scene()
  thread()
  reserve(parent)
  words[map(1) + MapField.Flags] = Flag.FILLED | Flag.MAY_WRITE | Flag.LAST
  const child = fork()
  const first = -workers.of(child, P.Memory)
  expect(first).toBeGreaterThan(PARTS)
  expect(words[map(first) + MapField.Flags]).toBe(Flag.MAY_WRITE | Flag.LAST)
  expect(file[File.Writers]).toBe(2 * PARTS)
  expect(calls.pass_kept(parent, child)).toBe(0)
  const kept = workers.of(child, P.KeptMemory) - 1
  expect(calls.end(caller(child), 0, NOW)).toBe(0)
  expect(file[File.Writers]).toBe(PARTS)
  expect(words[part(1) + Part.Maps]).toBe(1)
  expect(words[map(first) + MapField.Part]).toBe(0)
  expect(words[memoryWord(kept, M.Counts)]).toBe(0)
  expect(workers.of(PARENT, P.Memory)).toBe(1)
})

inRust("a threaded fork rolls back the child and every link on exhaustion", () => {
  const count = MOST_PARTS
  const { calls, parent, words, workers, thread, part, file, map } = scene(count)
  thread()
  expect(calls.fork(parent, NOW)).toBe(-Errno.AGAIN)
  expect(workers.of(2, P.State)).toBe(ProcState.Free)
  expect(file[File.Writers]).toBe(count)
  expect(words[part(1) + Part.Maps]).toBe(1)
  expect(words[map(MAX_MEMORY_MAPS) + MapField.Part]).toBe(0)
})

inRust("an exhausted deferred move kills only the waiting lender", () => {
  const { calls, parent, workers, caller, fork, file, memory, words } = scene(MAX_MEMORY_MAPS)
  const child = fork()
  expect(calls.pass_memory(parent, child)).toBe(0)
  expect(calls.mapping_split(caller(child), PARENT)).toBe(-Errno.AGAIN)
  expect(workers.of(PARENT, P.Kill)).toBe(Signal.KILL)
  expect(workers.of(child, P.Kill)).toBe(0)
  expect(calls.end(parent, THREAD_OVER, NOW)).toBe(0)
  expect(file[File.Writers]).toBe(MOST_PARTS)
  expect(words[memory(M.Maps)]).toBe(1)
})

inRust("fork refuses unfinished snapshots and a move rechecks before adding a writer", () => {
  const { calls, parent, words, map, file, fork } = scene()
  const flags = map(2) + MapField.Flags
  const settled = words[flags]!
  words[flags] = settled | Flag.CHANGING
  expect(calls.fork(parent, NOW)).toBe(-Errno.AGAIN)
  words[flags] = settled
  const child = fork()
  words[flags] = settled & ~Flag.FILLED
  expect(calls.mapping_split(parent, child)).toBe(-Errno.AGAIN)
  expect(file[File.Writers]).toBe(PARTS)
})

inRust("a sibling exit leaves the fork reservation and all mappings until the last thread", () => {
  const { calls, parent, workers, reserve, file, thread, words, memory, original } = scene()
  const other = thread()
  reserve(parent)
  const kept = workers.of(PARENT, P.KeptMemory) - 1
  expect(calls.end(other, THREAD_OVER, NOW)).toBe(0)
  expect(words[memoryWord(kept, M.Counts)]).toBe(PAGES + TABLES)
  expect(file[File.Writers]).toBe(PARTS)
  const wake = words[G.OverWake]
  expect(calls.end(parent, 0, NOW)).toBe(0)
  expect(words[G.OverWake]).not.toBe(wake)
  expect(file[File.Writers]).toBe(0)
  expect(words[memory(M.Maps)]).toBe(0)
  expect(words[memory(M.Counts)]).toBe(PAGES)
  expect(workers.stateOf(original)).toBe(MemoryState.Free)
  expect(words[memoryWord(kept, M.Counts)]).toBe(0)
})

inRust("threaded exec detaches after the leader leaves and keeps the wrapped turn on reuse", () => {
  const { calls, workers, parent, words, memory, file, thread, reserve, original } = scene()
  const other = thread()
  expect(calls.replace(parent, FIRST, Job.Exec, NONE, 0, 0, 0, 0, 0, 0, 0)).toBe(1)
  expect(calls.end(parent, THREAD_OVER, NOW)).toBe(0)
  expect(file[File.Writers]).toBe(PARTS)
  words[memory(M.Turn)] = 0
  words[memory(M.Torn)] = 1
  words[memory(M.In)] = 1
  words[memory(M.InNext)] = 1
  expect(calls.end(other, THREAD_OVER, NOW)).toBe(0)
  expect(file[File.Writers]).toBe(0)
  expect(workers.of(PARENT, P.Job)).toBe(Job.Exec)
  expect(calls.finish_job(parent)).toBe(0)
  reserve(parent)
  expect(calls.use_memory(parent)).toBe(0)
  expect(workers.of(PARENT, P.Memory)).toBe(original + 1)
  for (const field of [M.Maps, M.In, M.InNext, M.Torn, M.Notes, M.Turn])
    expect(words[memory(field)]).toBe(0)
})

inRust("a dead mover hands its pending list to the older lender exactly once", () => {
  const { calls, parent, workers, caller, fork, file, words, map, reserve, use } = scene()
  const child = fork()
  expect(calls.pass_memory(parent, child)).toBe(0)
  const borrower = caller(child)
  reserve(borrower)
  const grandchild = calls.fork(borrower, NOW)
  expect(grandchild).toBeGreaterThan(child)
  expect(calls.pass_memory(borrower, grandchild)).toBe(0)
  expect(calls.mapping_split(caller(grandchild), child)).toBe(0)
  const head = -workers.of(child, P.Memory)
  expect(head).toBeGreaterThan(PARTS)
  expect(calls.pass_memory(borrower, PARENT)).toBe(0)
  expect(calls.pass_kept(borrower, PARENT)).toBe(0)
  expect(calls.end(borrower, 0, NOW)).toBe(0)
  expect(workers.of(PARENT, P.Memory)).toBe(-head)
  expect(file[File.Writers]).toBe(PARTS * 2)
  use(parent)
  expect(words[map(head) + MapField.Memory]).toBe(workers.of(PARENT, P.Memory))
  expect(calls.end(parent, 0, NOW)).toBe(0)
  expect(file[File.Writers]).toBe(PARTS)
  expect(calls.end(caller(grandchild), 0, NOW)).toBe(0)
  expect(file[File.Writers]).toBe(0)
})

inRust("single-threaded exec releases its own copies before reuse and requests a sweep", () => {
  const { calls, parent, words, memory, file, reserve } = scene()
  const wake = words[G.OverWake]
  expect(calls.release_memory(parent)).toBe(0)
  expect(calls.prepare_exec(parent)).toBe(0)
  expect(words[G.OverWake]).not.toBe(wake)
  expect(file[File.Writers]).toBe(0)
  expect(words[memory(M.Maps)]).toBe(0)
  expect(words[memory(M.Notes)]).toBe(0)
  reserve(parent)
  expect(calls.use_memory(parent)).toBe(0)
  expect(words[memory(M.Turn)]).toBe(TURN)
})

inRust(
  "an interrupted split commits both links and writers together or rolls them all back",
  () => {
    const { calls, parent, fork, workers, words, file, part, map } = scene()
    const child = fork()
    const before = workers.save()
    const rows = words.subarray(MEMORY_OBJECT_BASE, map(2 * PARTS + 1))
    const saved = rows.slice()
    let step = 0
    for (; ; step++) {
      workers.restore(before)
      rows.set(saved)
      const stopped = workers.stopAt(step, () => {
        expect(calls.mapping_split(parent, child)).toBe(0)
      })
      workers.repair(FIRST)
      const head = -workers.of(child, P.Memory)
      const copied = head > 0
      expect(file[File.Writers]).toBe(copied ? 2 * PARTS : PARTS)
      for (let id = 1; id <= PARTS; id++) {
        const copy = PARTS + id
        expect(words[part(id) + Part.Maps]).toBe(copied ? copy : id)
        expect(words[map(copy) + MapField.Part]).toBe(copied ? id + 1 : 0)
      }
      if (!stopped) break
    }
    if (core === Core.CHECKED) expect(step).toBeGreaterThan(0)
    expect(workers.of(child, P.Memory)).toBe(-(PARTS + 1))
  },
)

inRust("only the last group member releases a memory's mappings", () => {
  const { calls, parent, workers, words, memory, file, caller, original } = scene()
  expect(calls.open_group(parent)).toBe(0)
  const child = calls.spawn_child(parent, NOW, SpawnHow.SHARES_MEMORY, 0, 0, 0)
  expect(child).toBeGreaterThan(PARENT)
  expect(workers.of(child, P.Memory)).toBe(original + 1)
  expect(calls.end(caller(child), 0, NOW)).toBe(0)
  expect(words[memory(M.Maps)]).toBe(1)
  expect(words[memory(M.Notes)]).toBe(NOTES)
  expect(file[File.Writers]).toBe(PARTS)
  expect(calls.release_memory(parent)).toBe(0)
  expect(words[memory(M.Maps)]).toBe(0)
  expect(words[memory(M.Notes)]).toBe(0)
  expect(file[File.Writers]).toBe(0)
  expect(workers.stateOf(original)).toBe(MemoryState.Free)
})

inRust("losing an unmapped group member leaves the surviving memory usable", () => {
  const { calls, parent, workers, words, memory, original } = scene(0)
  expect(calls.open_group(parent)).toBe(0)
  const child = calls.spawn_child(parent, NOW, SpawnHow.SHARES_MEMORY, 0, 0, 0)
  expect(child).toBeGreaterThan(PARENT)
  workers.put(child, P.Worker, SECOND)
  const [other, caller] = workers.by(child)
  expect(other.learn_memory(caller, original)).toBe(0)
  const [page, owner] = workers.page
  expect(page.condemn(owner, SECOND, NOW)).toBe(0)
  workers.repair(SECOND)
  expect(page.bury(owner, SECOND, NOW)).toBe(0)
  expect(words[memory(M.Torn)]).toBe(0)
  expect(calls.mapping_find(parent, COPY, 4)).toBe(0)
  expect(calls.mapping_next(parent, 0)).toBe(0)
  expect(calls.end(parent, 0, NOW)).toBe(0)
  expect(workers.stateOf(original)).toBe(MemoryState.Free)
})

inRust("loss of a group member keeps the surviving member's maps torn until final exit", () => {
  const { calls, parent, workers, words, memory, file, original } = scene()
  expect(calls.open_group(parent)).toBe(0)
  const child = calls.spawn_child(parent, NOW, SpawnHow.SHARES_MEMORY, 0, 0, 0)
  expect(child).toBeGreaterThan(PARENT)
  workers.put(child, P.Worker, SECOND)
  const [other, caller] = workers.by(child)
  expect(other.learn_memory(caller, original)).toBe(0)
  const [page, owner] = workers.page
  expect(page.condemn(owner, SECOND, NOW)).toBe(0)
  expect(workers.of(child, P.State)).toBe(ProcState.Running)
  expect(words[memory(M.Torn)]).toBe(1)
  workers.repair(SECOND)
  expect(page.bury(owner, SECOND, NOW)).toBe(0)
  expect(workers.of(child, P.Memory)).toBe(0)
  expect(words[memory(M.Torn)]).toBe(1)
  expect(calls.mapping_next(parent, 0)).toBe(-Errno.INTR)
  expect(words[memory(M.Maps)]).toBe(1)
  expect(file[File.Writers]).toBe(PARTS)
  expect(calls.end(parent, 0, NOW)).toBe(0)
  expect(words[memory(M.Torn)]).toBe(0)
  expect(file[File.Writers]).toBe(0)
  expect(workers.stateOf(original)).toBe(MemoryState.Free)
})

inRust("the last group writer holds its maps until the runner is gone", () => {
  const { calls, parent, workers, words, memory, file, original } = scene()
  expect(calls.open_group(parent)).toBe(0)
  const [answer, runner] = halvesOf(calls.new_runner(parent))
  expect(answer).toBe(0)
  expect(runner).toBeGreaterThan(0)
  expect(calls.place_pages(parent, runner, 1)).toBeGreaterThan(0)
  expect(calls.end(parent, 0, NOW)).toBe(0)
  expect(workers.stateOf(original)).toBe(MemoryState.Used)
  expect(file[File.Writers]).toBe(PARTS)
  const [page, owner] = workers.page
  expect(page.runner_gone(owner, runner, NOW)).toBe(0)
  expect(words[memory(M.Maps)]).toBe(0)
  expect(file[File.Writers]).toBe(0)
  expect(workers.stateOf(original)).toBe(MemoryState.Free)
})
