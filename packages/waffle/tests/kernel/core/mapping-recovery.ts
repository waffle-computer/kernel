/** Worker death, a failed exchange and a lender that survives it. */
import { notStrictEqual as different, strictEqual as equal, ok } from "node:assert"
import {
  MAX_MEMORY_OBJECTS,
  MemoryMap,
  MemoryObjectKind,
  MemoryPart,
} from "../../../kernel/tables/regions.ts"
import { Answer } from "../../../kernel/core/shared-numbers.ts"
import { Errno, M, P, PAGE_OWNER, ProcState } from "../../../kernel/tables/layout.ts"
import {
  actor,
  BIG,
  busy,
  Busy,
  copy,
  COPY,
  fixture,
  Flags,
  INITIAL,
  known,
  makeProcess,
  OWNER,
  PAGE,
  PART,
  partBase,
  RECIPIENTS,
  rights,
  startSibling,
  Turn,
  HOME,
  OTHER,
} from "./mapping-table.ts"
import { memoryWord } from "./memory-groups/table.ts"
import { FIRST, NOW, SECOND } from "./memory-groups/workers.ts"
import { watch } from "./version.ts"

const HANG_CAP_MS = 30_000
const THIRD = 2

/** The checked build calls this before every store. Observing just the final
 * values would also pass if the Worker had released Busy before setting Torn. */
function ordered(code: WebAssembly.Module, worker: number) {
  const observe: { check?: () => void } = {}
  const { stores } = watch
  watch.stores = (tables, by) => {
    const next = stores?.(tables, by)
    return (site, address) => {
      if (by.kernel.worker === worker) observe.check?.()
      next?.(site, address)
    }
  }
  try {
    return { ...fixture(code), observe }
  } finally {
    watch.stores = stores
  }
}

async function buried(code: WebAssembly.Module, checked: boolean): Promise<void> {
  const { workers, words, memory, base, calls, caller, observe } = ordered(code, PAGE_OWNER)
  const survivor = startSibling(workers, memory)
  makeProcess(workers, THIRD, FIRST)
  const other = workers.giveMemory(THIRD, 1)
  ok(other >= 0 && other !== memory)
  equal(survivor.turn(Turn.In), INITIAL)
  equal(calls.mapping_busy(caller, PART, Busy.Take), 0)
  const [page, agent] = workers.page
  equal(page.condemn(agent, FIRST, NOW), 0)
  equal(words[busy], OWNER)
  equal(words[base + M.Torn], 0)
  equal(words[base + M.Lost], 1 << FIRST)
  equal(workers.of(HOME, P.FirstLeft), 0)
  equal(workers.of(THIRD, P.State), ProcState.Running)
  equal(calls.mapping_busy(caller, PART, Busy.Release), Answer.BUSY)
  equal(words[busy], OWNER)
  workers.repair(FIRST)
  const wait = Atomics.waitAsync(words, busy, OWNER, HANG_CAP_MS)
  ok(wait.async)
  let released = false
  observe.check = () => {
    if (words[busy] !== 0 || released) return
    equal(words[base + M.Torn], 1)
    equal(words[memoryWord(other, M.Torn)], 1)
    equal(workers.of(THIRD, P.State), ProcState.Running)
    released = true
  }
  equal(page.bury(agent, FIRST, NOW), 0)
  equal(await wait.value, "ok")
  equal(released, checked)
  equal(words[busy], 0)
  equal(words[known], 1 << SECOND)
  equal(words[base + M.Lost], 0)
  equal(words[base + M.Torn], 1)
  equal(workers.of(HOME, P.FirstLeft), 1)
  different(workers.of(THIRD, P.State), ProcState.Running)
  equal(workers.of(OTHER, P.State), ProcState.Running)
  different(workers.of(OTHER, P.Kill), 0)
  equal(words[base + M.Maps], COPY)
  equal(words[copy + MemoryMap.Count], 2)
  equal(words[base + M.In], 1)
  const { calls: live, caller: next } = survivor
  equal(live.mapping_turn(next, Turn.Renew, 0), -Errno.INTR)
  equal(live.mapping_next(next, 0), -Errno.INTR)
  equal(live.mapping_busy(next, PART, Busy.Take), -Errno.INTR)
  equal(words[busy], 0)
  equal(page.revive(agent, FIRST), 0)
  equal(words[known], 1 << SECOND)
}

function heldAtCondemn(code: WebAssembly.Module): void {
  const { workers, words, base } = fixture(code)
  const [page, caller] = workers.page
  words[copy + MemoryMap.Flags] = Flags.Changing
  makeProcess(workers, OTHER, FIRST)
  equal(page.condemn(caller, FIRST, NOW), 0)
  equal(workers.of(HOME, P.State), ProcState.Running)
  equal(workers.of(OTHER, P.State), ProcState.Running)
  equal(words[known], RECIPIENTS)
  equal(words[base + M.Maps], COPY)
}

function moving(code: WebAssembly.Module): void {
  const { workers, words, base } = fixture(code)
  const [page, caller] = workers.page
  words[base + M.Maps] = 0
  workers.put(HOME, P.Memory, -COPY)
  words[copy + MemoryMap.Memory] = 0
  equal(page.condemn(caller, FIRST, NOW), 0)
  equal(workers.of(HOME, P.State), ProcState.Running)
  equal(workers.of(HOME, P.Memory), -COPY)
  equal(words[base + M.Torn], 0)
}

function ordinaryExit(code: WebAssembly.Module): void {
  const { workers, words, base } = fixture(code)
  words[base + M.Maps] = 0
  words[copy + MemoryMap.Part] = 0
  const [page, caller] = workers.page
  equal(page.condemn(caller, FIRST, NOW), 0)
  different(workers.of(HOME, P.State), ProcState.Running)
  equal(workers.of(HOME, P.HeldBy), OWNER)
  equal(words[known], RECIPIENTS)
  equal(page.bury(caller, FIRST, NOW), 0)
  equal(workers.of(HOME, P.HeldBy), 0)
  equal(words[known], 1 << SECOND)
}

/** No mapping of its own, but the Worker already has permission to write
 * somebody else's mapped file. Its parent must still wait. */
function writer(code: WebAssembly.Module): void {
  const { workers, words, base, calls, caller } = fixture(code)
  const [page, agent] = workers.page
  makeProcess(workers, OTHER, SECOND)
  const memory = workers.giveMemory(OTHER, 16)
  ok(memory >= 0)
  words[base + M.Maps] = 0
  words[memoryWord(memory, M.Maps)] = COPY
  words[copy + MemoryMap.Memory] = memory + 1
  equal(calls.mapping_busy(caller, PART, Busy.Take), 0)
  equal(page.condemn(agent, FIRST, NOW), 0)
  equal(workers.of(HOME, P.State), ProcState.Running)
  equal(words[busy], OWNER)
  equal(page.bury(agent, FIRST, NOW), 0)
  different(workers.of(HOME, P.State), ProcState.Running)
  equal(words[busy], 0)
  equal(words[memoryWord(memory, M.Torn)], 0)
  equal(words[memoryWord(memory, M.Maps)], COPY)
}

function anotherHolder(code: WebAssembly.Module): void {
  const { workers, words, base, calls, caller } = fixture(code)
  const peer = startSibling(workers, workers.of(HOME, P.Memory) - 1)
  equal(calls.mapping_busy(caller, PART, Busy.Take), 0)
  const [page, agent] = workers.page
  equal(page.condemn(agent, SECOND, NOW), 0)
  equal(workers.of(OTHER, P.State), ProcState.Running)
  equal(page.bury(agent, SECOND, NOW), 0)
  equal(words[base + M.Torn], 1)
  equal(words[busy], OWNER)
  equal(words[known], 1 << FIRST)
  equal(calls.mapping_busy(caller, PART, Busy.Check), -Errno.INTR)
  equal(calls.mapping_exchange(caller, COPY, BIG, INITIAL, 1), -Errno.INTR)
  equal(calls.mapping_busy(caller, PART, Busy.Release), 0)
  equal(words[busy], 0)
  equal(peer.calls.mapping_turn(peer.caller, Turn.In, 0), Answer.BUSY)
}

async function lender(code: WebAssembly.Module, checked: boolean): Promise<void> {
  const { workers, words, base, memory, calls, caller, turn, observe } = ordered(code, FIRST)
  makeProcess(workers, OTHER, FIRST)
  const parent = actor(workers, OTHER, FIRST)
  const notes = PAGE * 2
  equal(turn(Turn.Start, notes), INITIAL)
  equal(turn(Turn.In), INITIAL)
  equal(calls.mapping_busy(caller, PART, Busy.Take), 0)
  const wait = Atomics.waitAsync(words, busy, OWNER, HANG_CAP_MS)
  ok(wait.async)
  let saw = false
  observe.check = () => {
    if (words[busy] !== 0) return
    equal(words[base + M.Torn], 1)
    saw = true
  }
  equal(turn(Turn.Torn), INITIAL)
  delete observe.check
  equal(saw, checked)
  equal(await wait.value, "ok")
  equal(words[known], RECIPIENTS)
  equal(words[busy], 0)
  equal(calls.mapping_find(caller, PAGE, 4), -Errno.INTR)
  equal(calls.mapping_turn(caller, Turn.Start, 0), -Errno.INTR)
  equal(calls.pass_memory(caller, OTHER), 0)
  equal(workers.of(OTHER, P.Memory), memory + 1)
  equal(words[base + M.Torn], 0)
  equal(words[base + M.Notes], notes)
  equal(words[base + M.In], 0)
  equal(words[base + M.Turn], INITIAL)
  equal(words[copy + MemoryMap.Flags], rights & ~Flags.Filled)
  equal(words[copy + MemoryMap.Count], 2)
  equal(words[copy + MemoryMap.Twin], PAGE)
  equal(parent.calls.mapping_next(parent.caller, 0), 0)
  equal(parent.calls.mapping_copy(parent.caller, 0), COPY)
}

async function missedNotify(code: WebAssembly.Module): Promise<void> {
  const { workers, words, memory, calls, caller } = fixture(code)
  startSibling(workers, memory)
  const [page, agent] = workers.page
  equal(calls.mapping_busy(caller, PART, Busy.Take), 0)
  const wait = Atomics.waitAsync(words, busy, OWNER, HANG_CAP_MS)
  ok(wait.async)
  // Model the cut after the successful compareExchange, before notify.
  equal(Atomics.compareExchange(words, busy, OWNER, 0), OWNER)
  equal(page.bury(agent, FIRST, NOW), 0)
  equal(await wait.value, "ok")
  equal(words[known], 1 << SECOND)
}

function knownWords(code: WebAssembly.Module): void {
  const { workers, words } = fixture(code)
  const [page, agent] = workers.page
  const gone = 37
  const last = partBase(MAX_MEMORY_OBJECTS)
  const membership = last + MemoryPart.Known
  words[last + MemoryPart.Kind] = MemoryObjectKind.Part
  words[last + MemoryPart.Busy] = gone + 1
  words[membership] = -1
  words[membership + 1] = -1
  words[membership + 2] = 2
  equal(page.bury(agent, gone, NOW), 0)
  equal(words[last + MemoryPart.Busy], 0)
  equal(words[membership], -1)
  equal(words[membership + 1], ~(1 << (gone % 32)))
  equal(words[membership + 2], 2)
  equal(words[known], RECIPIENTS)
}

export async function recoveryCases(code: WebAssembly.Module, checked: boolean): Promise<number> {
  const cases = [
    buried,
    heldAtCondemn,
    moving,
    ordinaryExit,
    writer,
    anotherHolder,
    lender,
    missedNotify,
    knownWords,
  ]
  for (const check of cases) await check(code, checked)
  return cases.length
}
