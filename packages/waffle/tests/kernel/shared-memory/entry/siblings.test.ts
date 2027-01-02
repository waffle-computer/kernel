/** Suspended calls of the same physical instance, with a real exchange and note turn. */
import { afterAll, expect, test } from "bun:test"
import { Busy } from "../../../../kernel/shared-memory/calls.ts"
import { Signal } from "../../../../kernel/abi/wire.ts"
import { LEAVE } from "../../../../kernel/abi/trap.ts"
import { M, MEMORY_BASE, THREAD_OVER } from "../../../../kernel/tables/layout.ts"
import { endProcess } from "../../processes.ts"
import { PROT } from "../../core/mapping-fixture.ts"
import { chooseForFile } from "../../scene.ts"
import {
  ADD32,
  COPY,
  COPY_2,
  NOTIFY,
  PATH_2,
  type Program,
  System,
  TWIN_2,
  WAIT32,
} from "./joined.ts"

await chooseForFile(afterAll)

async function pair(notes = true) {
  const system = new System()
  const a = await system.program(system.world, notes, true)
  const b = await system.thread(a, true)
  expect(b.place.imports).toBe(a.place.imports)
  expect(b.place.entry).not.toBe(a.place.entry)
  return { system, a, b }
}

/** No exchange on the way back from a quiet call. */
function asleep(program: Program) {
  const { seat, entry } = program.place
  seat.enter?.()
  const paused = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const wait = () => {
    started.resolve()
    return paused.promise
  }
  const done = entry!.outside(program.task, wait, { sleep: wait, isOver: () => false })
  return { started: started.promise, wake: paused.resolve, done }
}

for (const notes of [true, false])
  test(`a store after a quiet wait reaches another process ${notes ? "with" : "without"} notes`, async () => {
    const { a, b, system } = await pair(notes)
    const reader = await system.program(system.other)
    const pages = a.pages[0]!
    for (const caller of [a, reader]) expect(await caller.map(caller.open())).toBe(0)
    const sleeping = asleep(a)
    await sleeping.started
    await b.call("sched_yield")
    const turn = b.notes.note_turn.value
    sleeping.wake()
    await sleeping.done
    a.store(COPY, 77)
    await a.call("sched_yield")
    b.place.seat.enter!()
    expect(b.notes.note_turn.value).toBe(turn)
    await reader.call("sched_yield")
    expect(reader.load(COPY)).toBe(77)
    if (!notes) expect(a.pages[0]).toBe(pages + 1)
    await reader.end()
    await b.end()
    await a.end()
    expect(a.inside).toBe(0)
  })

test("a sibling wakes a wait on the shared mapped word", async () => {
  const { a, b } = await pair()
  expect(await a.map(a.open())).toBe(0)
  a.store(COPY, 7)
  const sleeping = Promise.withResolvers<void>()
  a.onSleep = sleeping.resolve
  const waits = a.atomic(WAIT32, COPY, 7n, -1n)
  await sleeping.promise
  expect(await b.atomic(NOTIFY, COPY, 1n, 0n)).toBe(1n)
  expect(await waits).toBe(0n)
  await b.end()
  await a.end()
})

test("the first mapping arrives while local and remote siblings sleep", async () => {
  const { a, b, system } = await pair()
  const remote = await system.thread(a)
  const localSleep = asleep(b)
  const otherSleep = asleep(remote)
  await Promise.all([localSleep.started, otherSleep.started])
  expect(a.inside).toBe(1)
  expect(await a.map(a.open())).toBe(0)
  a.store(COPY, 99)
  await a.call("sched_yield")
  localSleep.wake()
  otherSleep.wake()
  await Promise.all([localSleep.done, otherSleep.done])
  expect(a.inside).toBe(3)
  expect(await b.atomic(ADD32, COPY, 1n, 0n)).toBe(99n)
  expect(await remote.atomic(ADD32, COPY, 1n, 0n)).toBe(100n)
  await remote.end()
  await b.end()
  await a.end()
})

test("two threads of one instance resume their own mappings of different files", async () => {
  const { system, a, b } = await pair()
  system.holdBack(system.world)
  const first = Promise.withResolvers<void>()
  const second = Promise.withResolvers<void>()
  // The instance uses the same sleep callback for both threads.
  a.onSleep = first.resolve
  const one = a.map(a.open())
  await first.promise
  a.onSleep = second.resolve
  const two = b.map(b.open(PATH_2), PROT, TWIN_2, COPY_2)
  await second.promise
  system.arrive(system.world)
  expect(await Promise.all([one, two])).toEqual([0, 0])
  expect(a.maps).toBe(2)
  await b.end()
  await a.end()
  expect(a.inside).toBe(0)
})

test("starting and ending siblings leave the suspended mapping work in its turn", async () => {
  const { system, a, b } = await pair()
  system.holdBack(system.world)
  const sleeping = Promise.withResolvers<void>()
  a.onSleep = sleeping.resolve
  const mapped = a.map(a.open())
  await sleeping.promise
  expect(a.inside).toBe(2)
  const c = await system.thread(a, true)
  await b.end()
  expect(a.inside).toBe(2)
  system.arrive(system.world)
  expect(await mapped).toBe(0)
  await c.end()
  await a.end()
  expect(a.inside).toBe(0)
})

test("two atomic instructions resume with their own results", async () => {
  const { a, b, system } = await pair()
  const other = await system.program(system.other)
  for (const p of [a, other]) expect(await p.map(p.open())).toBe(0)
  await b.call("sched_yield")
  a.store(COPY, 17)
  a.store(COPY + 4, 21)
  await a.call("sched_yield")
  const { part } = other
  other.busy(part, Busy.Take)
  const first = Promise.withResolvers<void>()
  const second = Promise.withResolvers<void>()
  a.onSleep = first.resolve
  const one = a.atomic(ADD32, COPY, 1n, 0n)
  await first.promise
  a.onSleep = second.resolve
  const two = b.atomic(ADD32, COPY + 4, 1n, 0n)
  await second.promise
  other.busy(part, Busy.Release)
  expect(await Promise.all([one, two])).toEqual([17n, 21n])
  await other.call("sched_yield")
  expect([other.load(COPY), other.load(COPY + 4)]).toEqual([18, 22])
  await other.end()
  await b.end()
  await a.end()
})

test("an exchange that tears during a sleep marks its own task", async () => {
  const { a, b, system } = await pair()
  expect(await a.map(a.open())).toBe(0)
  const sleeping = asleep(b)
  await sleeping.started
  a.place.seat.enter!()
  Atomics.store(system.world.words, MEMORY_BASE + a.id * M.WORDS + M.Torn, 1)
  sleeping.wake()
  queueMicrotask(() => a.place.seat.enter!())
  await expect(sleeping.done).rejects.toBe(LEAVE)
  expect(b.task.over).toBe(Signal.KILL)
  expect(a.task.over).toBeUndefined()
})

/** End the sleeping thread while its sibling has the instance. */
async function endInSleep(thread: Program, sibling: Program): Promise<void> {
  thread.place.seat.enter!()
  await thread.place.entry!.outside(
    thread.task,
    async () => {
      sibling.place.seat.enter!()
    },
    {
      sleep: async () => {},
      isOver: () => true,
    },
  )
}

test("a thread ended in its sleep gives its room back exactly once", async () => {
  const { a, b, system } = await pair()
  expect(await a.map(a.open())).toBe(0)
  const onlyA = a.rooms[0]
  expect(onlyA).not.toBe(0n)
  expect(await b.call("sched_yield")).toBe(0)
  await b.place.entry!.readyToFill()
  const both = a.rooms[0]
  expect(both).not.toBe(onlyA)

  await endInSleep(b, a)
  expect(a.rooms[0]).toBe(onlyA)
  const next = await system.thread(a, true)
  await next.place.entry!.readyToFill()
  expect(a.rooms[0]).toBe(both)
  await b.end()
  expect(a.rooms[0]).toBe(both)
  await next.end()
  expect(a.rooms[0]).toBe(onlyA)
  await a.end()
  expect(a.rooms[0]).toBe(0n)
})

test("after a waiting thread leaves, a replacement in its slot starts with clean state", async () => {
  const { a, b, system } = await pair()
  expect(await a.map(a.open())).toBe(0)
  await endInSleep(b, a)
  await b.end()
  endProcess(system.world.kernel, b.task.slot, THREAD_OVER)
  const next = await system.thread(a, true)
  expect(next.task.slot).toBe(b.task.slot)
  expect(await next.call("sched_yield")).toBe(0)
  expect(a.inside).toBe(2)
  await next.end()
  await a.end()
})

test("a handler sleeps in a call during a mapped wait and a sibling changes the word", async () => {
  const { a, b } = await pair()
  expect(await a.map(a.open())).toBe(0)
  a.store(COPY, 12)
  await a.call("sched_yield")
  await b.call("sched_yield")
  const inside: number[] = []
  a.raiseAsleep(Signal.INT, () => {
    inside.push(a.inside)
    b.store(COPY, 13)
  })
  const woken = 0n
  expect(await a.atomic(WAIT32, COPY, 12n, -1n)).toBe(woken)
  expect(a.load(COPY)).toBe(13)
  expect(inside).toEqual([1])
  await b.end()
  await a.end()
})
