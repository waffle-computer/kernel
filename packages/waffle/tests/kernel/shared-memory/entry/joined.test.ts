import { afterAll, expect, test } from "bun:test"
import { LEAVE } from "../../../../kernel/abi/trap.ts"
import { Signal } from "../../../../kernel/abi/wire.ts"
import { ATOMIC_FENCE } from "../../../../kernel/shared-memory/exchange/atomic.ts"
import { StoreNotes } from "../../../../kernel/shared-memory/exchange/contract.ts"
import { MemoryPart } from "../../../../kernel/tables/regions.ts"
import { Busy } from "../../../../kernel/shared-memory/calls.ts"
import { Errno, M, MEMORY_BASE, signaled } from "../../../../kernel/tables/layout.ts"
import { Operation, partAt, PROT } from "../../core/mapping-fixture.ts"
import { CREATE, Volume } from "../../core/disk-volume.ts"
import { fillText, writeAt } from "../../core/programs.ts"
import { chooseForFile } from "../../scene.ts"

import {
  PAGE,
  PAGES,
  OUT,
  DATA,
  COPY,
  TWIN,
  COPY_2,
  TWIN_2,
  PATH,
  PATH_2,
  NOTIFY,
  WAIT32,
  ADD32,
  LOAD32,
  turn,
  rustOf,
  System,
  type Program,
} from "./joined.ts"

await chooseForFile(afterAll)
const ALL_RESERVED = (1n << BigInt(StoreNotes.rooms)) - 1n
for (const hasNotes of [true, false])
  test(`stores arrive with the call that tells of them, ${hasNotes ? "with" : "without"} notes`, async () => {
    const system = new System()
    const a = await system.program(system.world, hasNotes)
    const b = await system.program(system.other)
    expect(system.loads).toBe(0)
    expect(await a.map(a.open())).toBe(0)
    expect(await b.map(b.open())).toBe(0)
    expect(b.load(COPY + 4)).toBe(0x07060504)
    a.store(COPY + 4, 0xabcdef)
    expect(b.load(COPY + 4)).toBe(0x07060504)
    expect(await a.call("sched_yield")).toBe(0)
    expect(b.load(COPY + 4)).toBe(0x07060504)
    expect(await b.call("sched_yield")).toBe(0)
    expect(b.load(COPY + 4)).toBe(0xabcdef)
    b.store(COPY + 40_000, 77)
    await b.end()
    expect(await a.call("sched_yield")).toBe(0)
    expect(a.load(COPY + 40_000)).toBe(77)
    expect(await a.unmap()).toBe(0)
    expect(a.isMapped).toBe(false)
    expect(system.errors).toEqual([])
  })

test("instructions of two programs count together, and one wakes the other", async () => {
  const system = new System()
  const a = await system.program()
  const b = await system.program(system.other)
  for (const each of [a, b]) expect(await each.map(each.open())).toBe(0)
  const at = COPY + 128
  a.store(at, 5)
  expect(await a.atomic(ADD32, at, 2n, 0n)).toBe(5n)
  expect(await b.atomic(ADD32, at, 3n, 0n)).toBe(7n)
  expect(await a.atomic(LOAD32, at, 0n, 0n)).toBe(10n)
  const sleeps = b.sleeps
  const waited = b.atomic(WAIT32, at, 10n, -1n)
  while (b.sleeps === sleeps) await turn()
  expect(b.thread!.isIn).toBe(false)
  a.store(COPY + 64, 99)
  expect(await a.atomic(NOTIFY, at, 1n, 0n)).toBe(1n)
  expect(await waited).toBe(0n)
  expect(b.load(COPY + 64)).toBe(99)
  a.store(COPY + 68, 98)
  await a.atomic(ATOMIC_FENCE, 0, 0n, 0n)
  await b.atomic(ATOMIC_FENCE, 0, 0n, 0n)
  expect(b.load(COPY + 68)).toBe(98)
})

test("an instruction that stores where the program may only read ends it, and nothing changes", async () => {
  const system = new System()
  const a = await system.program()
  const reads = 1
  expect(await a.map(a.open(), reads, 0)).toBe(0)
  await expect(a.atomic(ADD32, COPY, 1n, 0n)).rejects.toBe(LEAVE)
  expect(a.task.over).toBe(Signal.SEGV)
  expect(a.load(COPY)).toBe(0x03020100)
})

/** What two threads of a program store reaches another program, and what that one stores before its end reaches them. */
async function exchange(a: Program, b: Program, c: Program): Promise<void> {
  a.store(COPY + 4, 1)
  b.store(COPY + 40_000, 2)
  expect(await b.call("sched_yield")).toBe(0)
  expect(await a.call("sched_yield")).toBe(0)
  expect(await c.call("sched_yield")).toBe(0)
  expect([c.load(COPY + 4), c.load(COPY + 40_000)]).toEqual([1, 2])
  c.store(COPY + 80, 3)
  await c.end()
  expect(await b.call("sched_yield")).toBe(0)
  expect(a.load(COPY + 80)).toBe(3)
}

test("a thread sees what its sibling maps, and both store there with rooms of their own", async () => {
  const system = new System()
  const a = await system.program()
  const b = await system.thread(a)
  const c = await system.program()
  for (const each of [a, c]) expect(await each.map(each.open())).toBe(0)
  await exchange(a, b, c)
  expect(a.rooms[0]).toBe(3n)
  await b.end()
  await a.end()
  expect(a.rooms[0]).toBe(0n)
  expect(system.errors).toEqual([])
})

/** A program of two threads, where nobody has a reserved room for them any more, and one that has mapped the same file. */
async function crowded() {
  const system = new System()
  const a = await system.program()
  const b = await system.thread(a)
  const c = await system.program()
  expect(await c.map(c.open())).toBe(0)
  a.rooms[0] = ALL_RESERVED
  return { system, a, b, c }
}

test("threads that find all reserved rooms taken share a new page, the first in mmap and the second in another call", async () => {
  const { system, a, b, c } = await crowded()
  expect(await a.map(a.open())).toBe(0)
  expect(a.pages[0]).toBe(PAGES + 1)
  await exchange(a, b, c)
  expect(a.pages[0]).toBe(PAGES + 1)
  await b.end()
  await a.end()
  expect(system.errors).toEqual([])
})

test("the next thread gets the page of one that is over", async () => {
  const { system, a, b, c } = await crowded()
  expect(await a.map(a.open())).toBe(0)
  for (let thread = b, i = 1; i < 6; i++) {
    thread.store(COPY + 4 * i, i)
    expect(await thread.call("sched_yield")).toBe(0)
    await thread.end()
    expect(a.pages[0]).toBe(PAGES + 1)
    thread = await system.thread(a)
  }
  expect(await c.call("sched_yield")).toBe(0)
  expect([1, 2, 3, 4, 5].map((i) => c.load(COPY + 4 * i))).toEqual([1, 2, 3, 4, 5])
  expect(system.errors).toEqual([])
})

test("without memory for a room mmap says so where nothing is mapped, and the program goes on", async () => {
  const { system, a } = await crowded()
  a.supply.isEmpty = true
  const fd = a.open()
  expect(await a.map(fd)).toBe(Errno.NOMEM)
  expect([a.task.over, a.maps, a.pages[0]]).toEqual([undefined, 0, PAGES])
  expect(await a.call("sched_yield")).toBe(0)
  a.supply.isEmpty = false
  expect(await a.map(fd)).toBe(0)
  expect(a.maps).toBe(1)
  expect(system.errors).toEqual([])
})

const { Map: MAP } = Operation
const FIRST_CALLS: readonly [string, (b: Program) => Promise<number>][] = [
  ["a call that maps nothing", (b) => b.call("sched_yield")],
  ["its own mmap", (b) => b.map(b.open(PATH_2), PROT, TWIN_2, COPY_2)],
  [
    "the question how much an mmap takes",
    (b) => b.call("mmap_shared", MAP, b.open(PATH_2), 0n, PAGE, PROT, 0, 0, 0, 0, 0, OUT),
  ],
]
for (const [name, call] of FIRST_CALLS)
  test(`without memory for a room a thread whose sibling has mapped something is killed in ${name}`, async () => {
    const { system, a, b } = await crowded()
    expect(await a.map(a.open())).toBe(0)
    // It gets the other half of the page.
    await system.thread(a)
    a.supply.isEmpty = true
    await expect(call(b)).rejects.toBe(LEAVE)
    expect([b.task.over, b.maps, b.pages[0]]).toEqual([Signal.KILL, 1, PAGES + 1])
  })

test("without memory for a room a thread can't even start where its sibling has mapped something", async () => {
  const { system, a } = await crowded()
  expect(await a.map(a.open())).toBe(0)
  await system.thread(a)
  a.supply.isEmpty = true
  await expect(system.thread(a)).rejects.toThrow("no room for the exchange")
  expect(a.pages[0]).toBe(PAGES + 1)
})

test("a child that has its parent's memory begins with all rooms free, and the parent with its own pages", async () => {
  const system = new System()
  const a = await system.program()
  // As if threads of it had come and gone, and one had been cut off.
  a.rooms[0] = ALL_RESERVED
  expect(await a.map(a.open())).toBe(0)
  expect(a.pages[0]).toBe(PAGES + 1)
  const others = a.rooms[0]! >> BigInt(StoreNotes.rooms)
  await a.lends()
  expect(a.rooms[0]).toBe((others << BigInt(StoreNotes.rooms)) | 1n)
  a.task.over = 0
  expect(await a.isOver()).toBe(0)
  a.rooms[0]! |= ALL_RESERVED
  await a.givesBack()
  expect(a.rooms[0]).toBe((others << BigInt(StoreNotes.rooms)) | 1n)
  expect(a.pages[0]).toBe(PAGES + 1)
  expect(system.errors).toEqual([])
})

test("a program that maps nothing loads nothing", async () => {
  const system = new System()
  const a = await system.program()
  a.store(DATA, 1)
  expect(await a.call("sched_yield")).toBe(0)
  await a.end()
  expect([system.loads, a.isMapped]).toEqual([0, false])
})

test("a wait in a file whose buffer has not arrived sleeps for that first", async () => {
  const system = new System()
  const a = await system.program()
  const b = await system.thread(a)
  expect(await a.map(a.open())).toBe(0)
  // So b has its exchange, but knows nothing of the next file.
  b.store(COPY, 1)
  expect(await b.call("sched_yield")).toBe(0)
  system.holdBack(system.other)
  expect(await a.map(a.open(PATH_2), PROT, TWIN_2, COPY_2)).toBe(0)
  const { sleeps } = b
  let inside: number | undefined
  b.onSleep = () => {
    inside = b.inside
    system.arrive(system.other)
  }
  const changed = 1n
  expect(await b.atomic(WAIT32, COPY_2 + 4, 5n, -1n)).toBe(changed)
  expect(b.sleeps).toBeGreaterThan(sleeps)
  expect(inside).toBe(2)
  const before = b.sleeps
  const waited = b.atomic(WAIT32, COPY_2 + 4, 0x07060504n, -1n)
  while (b.sleeps === before) await turn()
  while ((await a.atomic(NOTIFY, COPY_2 + 4, 1n, 0n)) === 0n) await turn()
  expect(await waited).toBe(0n)
  expect(system.errors).toEqual([])
})

test("what a quiet call writes reaches others also from a thread that has mapped nothing itself", async () => {
  const system = new System()
  const a = await system.program()
  const b = await system.thread(a)
  const c = await system.program()
  for (const each of [a, c]) expect(await each.map(each.open())).toBe(0)
  const [realtime, was] = [0, c.load(COPY + 16)]
  expect(await b.call("clock_time_get", realtime, 0n, COPY + 16)).toBe(0)
  const written = b.load(COPY + 16)
  expect(written).not.toBe(was)
  expect(await b.call("sched_yield")).toBe(0)
  expect(await c.call("sched_yield")).toBe(0)
  expect(c.load(COPY + 16)).toBe(written)
  expect(system.errors).toEqual([])
})

const [EXPECTED, OFFSET, A_WHILE] = [77, 16, 5_000_000n]
test("a direct wait of a program without notes finds its own store, and its Worker gets the buffer first", async () => {
  const system = new System()
  const a = await system.program(system.world, false)
  const b = await system.thread(a)
  system.holdBack(system.other)
  expect(await a.map(a.open())).toBe(0)
  // This is only in the copy, and the file has something else there.
  b.store(COPY + OFFSET, EXPECTED)
  b.onSleep = () => system.arrive(system.other)
  const timedOut = 2
  expect(await b.call("__waffle_wait32", COPY, EXPECTED, A_WHILE, OFFSET)).toBe(timedOut)
  expect(b.task.over).toBeUndefined()
  expect(await b.call("__waffle_wait64", COPY, 1n, A_WHILE, OFFSET)).toBe(1)
  const { sleeps } = b
  const waited = b.call("__waffle_wait32", COPY, EXPECTED, -1n, OFFSET)
  while (b.sleeps === sleeps) await turn()
  expect(b.thread!.isIn).toBe(false)
  a.world.signals.kill(b.task.pid, Signal.KILL)
  await expect(waited).rejects.toBe(LEAVE)
  expect(system.errors).toEqual([])
})

for (const [who, wakes] of [
  ["a program", (each: Program) => each.wake],
  ["a fork's copies", (each: Program) => each.wakeInFork],
] as const) {
  test(`${who} without notes: what it stores is in the file when it wakes another program`, async () => {
    const system = new System()
    const a = await system.program(system.world, false)
    const b = await system.program(system.other, false)
    for (const each of [a, b]) expect(await each.map(each.open())).toBe(0)
    b.store(COPY + OFFSET, 0)
    expect(await b.call("sched_yield")).toBe(0)
    const { sleeps } = b
    const waited = b.call("__waffle_wait32", COPY, 0, -1n, OFFSET)
    while (b.sleeps === sleeps) await turn()
    a.store(COPY + OFFSET, EXPECTED)
    expect(await wakes(a)(COPY + OFFSET, 1)).toBe(1)
    expect(await waited).toBe(0)
    expect(b.load(COPY + OFFSET)).toBe(EXPECTED)
    expect(system.errors).toEqual([])
  })
  test(`${who} without notes: a wake just before a sibling counts as a waiter is not lost`, async () => {
    const system = new System()
    const a = await system.program(system.world, false)
    const b = await system.thread(a)
    expect(await a.map(a.open())).toBe(0)
    expect(await b.call("sched_yield")).toBe(0)
    b.store(COPY + OFFSET, EXPECTED)
    let woken: Promise<number> | undefined
    b.onLook = () => {
      a.store(COPY + OFFSET, 0)
      woken = wakes(a)(COPY + OFFSET, 1)
    }
    const [notEqual, aSecond] = [1, 1_000_000_000n]
    expect(await b.call("__waffle_wait32", COPY, EXPECTED, aSecond, OFFSET)).toBe(notEqual)
    expect(await woken).toBe(0)
    expect(system.errors).toEqual([])
  })
}

test("a read that began before its sibling mapped a file sees what another program stored before the byte that it reads", async () => {
  const system = new System()
  const a = await system.program()
  const b = await system.thread(a)
  const c = await system.program()
  expect(await c.map(c.open())).toBe(0)
  const { by } = system.world
  const [from, to] = by.pipe(a.task)
  const { sleeps } = b
  expect(b.isMapped).toBe(false)
  const read = b.move("fd_read", from, DATA)
  while (b.sleeps === sleeps) await turn()
  expect(await a.map(a.open())).toBe(0)
  c.store(COPY + 4, EXPECTED)
  expect(await c.call("sched_yield")).toBe(0)
  expect(b.load(COPY + 4)).not.toBe(EXPECTED)
  expect(by.write(a.task, to, Uint8Array.of(7))).toBe(1)
  expect(await read).toBe(0)
  expect([b.load(DATA) & 0xff, b.load(COPY + 4)]).toEqual([7, EXPECTED])
  expect(system.errors).toEqual([])
})

test("a read that never sleeps, while its sibling maps a file, sees what another program stored before the byte that it reads", async () => {
  const system = new System()
  const a = await system.program()
  const b = await system.thread(a)
  const c = await system.program()
  expect(await c.map(c.open())).toBe(0)
  const { by } = system.world
  const [from, to] = by.pipe(a.task)
  const byte = 7
  b.onRead = async () => {
    expect(await a.map(a.open())).toBe(0)
    c.store(COPY + 4, EXPECTED)
    expect(await c.call("sched_yield")).toBe(0)
    expect(b.load(COPY + 4)).not.toBe(EXPECTED)
    expect(by.write(a.task, to, Uint8Array.of(byte))).toBe(1)
  }
  // The exchange after the read may sleep, and the read may not. A thread that has slept has the news without a look.
  let hasByte = true
  b.onBlock = () => (hasByte = (b.load(DATA) & 0xff) === byte)
  expect(b.isMapped).toBe(false)
  expect(await b.move("fd_read", from, DATA)).toBe(0)
  expect(b.onRead).toBeUndefined()
  expect(hasByte).toBe(true)
  expect([b.load(DATA) & 0xff, b.load(COPY + 4)]).toEqual([byte, EXPECTED])
  expect(system.errors).toEqual([])
})

test("a memory that is torn between the exchange of a call and its sleep ends the thread with a signal", async () => {
  const system = new System()
  const a = await system.program()
  expect(await a.map(a.open())).toBe(0)
  a.onBlock = () => {
    Atomics.store(system.world.words, MEMORY_BASE + a.id * M.WORDS + M.Torn, 1)
  }
  await expect(a.atomic(WAIT32, DATA, 0n, -1n)).rejects.toBe(LEAVE)
  expect(a.task.over).toBe(Signal.KILL)
  expect(a.thread!.isIn).toBe(false)
})

test("mmap that waits for a buffer stays in once, and its sibling goes on meanwhile", async () => {
  const system = new System()
  const a = await system.program()
  const b = await system.thread(a)
  let calls = 0
  system.holdBack(system.world)
  a.onSleep = async () => {
    expect(a.inside).toBe(2)
    for (; calls < 3; calls++) expect(await b.call("sched_yield")).toBe(0)
    system.arrive(system.world)
  }
  expect(await a.map(a.open())).toBe(0)
  expect(calls).toBe(3)
  expect(a.inside).toBe(2)
  await a.end()
  expect(b.inside).toBe(1)
  await b.end()
  expect(b.inside).toBe(0)
})

test("a handler waits until mmap is done, and sees what it has mapped", async () => {
  const system = new System()
  const a = await system.program()
  const said: string[] = []
  system.holdBack(system.world)
  a.onSleep = async () => {
    a.raise(Signal.INT, () => void said.push(`handler ${a.load(COPY)}`))
    for (let i = 0; i < 3; i++) await turn()
    said.push("arrives")
    system.arrive(system.world)
  }
  expect(await a.map(a.open())).toBe(0)
  expect(said).toEqual(["arrives", `handler ${0x03020100}`])
  expect(a.inside).toBe(1)
})

test("a program that is killed while mmap waits has gone in only once", async () => {
  const system = new System()
  const a = await system.program()
  system.holdBack(system.world)
  a.onSleep = () => {
    expect(a.inside).toBe(1)
    system.world.signals.kill(a.task.pid, Signal.KILL)
  }
  await expect(a.map(a.open())).rejects.toBe(LEAVE)
  system.arrive(system.world)
  expect(a.inside).toBe(1)
  await a.end()
  expect(a.inside).toBe(0)
})

test("mmap that breaks while it fills ends the program with a signal", async () => {
  const system = new System()
  const a = await system.program()
  system.breaks = true
  await expect(a.map(a.open())).rejects.toBe(LEAVE)
  expect(a.task.over).toBe(Signal.KILL)
  // The host hears of it once more when it brings the last stores, and ends it with the same signal.
  await expect(a.end()).rejects.toThrow("shared mappings")
})

test("a thread that gives way is out, its sibling's turns go on, and it takes the news before it returns", async () => {
  const system = new System()
  const a = await system.program()
  const b = await system.thread(a)
  const c = await system.program()
  for (const each of [a, c]) expect(await each.map(each.open())).toBe(0)
  const turnOf = () => a.notes.note_turn.value
  let turns = 0
  // It gets its exchange first, or its next sleep would be for that.
  expect(await b.call("sched_yield")).toBe(0)
  system.endTurn()
  b.onSleep = async () => {
    expect([b.thread!.isIn, a.inside]).toEqual([false, 1])
    const had = turnOf()
    for (let i = 0; i < 4; i++) expect(await a.call("sched_yield")).toBe(0)
    turns = turnOf() - had
    c.store(COPY + 8, 77)
    expect(await c.call("sched_yield")).toBe(0)
  }
  expect(await b.call("sched_yield")).toBe(0)
  expect(turns).toBeGreaterThan(1)
  expect([b.thread!.isIn, a.inside]).toEqual([true, 2])
  expect(b.load(COPY + 8)).toBe(77)
  await b.end()
  await a.end()
  expect(a.inside).toBe(0)
})

test("a thread that waits for a buffer ends when its memory is torn", async () => {
  const system = new System()
  const a = await system.program()
  const b = await system.thread(a)
  system.holdBack(system.other)
  expect(await a.map(a.open())).toBe(0)
  b.onSleep = () => {
    Atomics.store(system.world.words, MEMORY_BASE + a.id * M.WORDS + M.Torn, 1)
  }
  await expect(b.atomic(WAIT32, COPY, 0n, -1n)).rejects.toBe(LEAVE)
  expect(b.task.over).toBe(Signal.KILL)
})

/** From the first work of the next call on, the exchange of `a` needs a buffer that its Worker doesn't have. */
async function missesBuffer(system: System, a: Program, b: Program): Promise<void> {
  system.holdBack(system.world)
  expect(await b.map(b.open(PATH_2), PROT, TWIN_2, COPY_2)).toBe(0)
  // Until its sibling stores there, nothing is due and nobody needs it.
  a.atWork(() => b.store(COPY_2 + 8, 5))
}

test("munmap whose last exchange finds no buffer answers why, changes nothing and can be made again", async () => {
  const system = new System()
  const a = await system.program()
  const b = await system.thread(a)
  const c = await system.program(system.other)
  expect(await a.map(a.open())).toBe(0)
  await missesBuffer(system, a, b)
  expect(await c.map(c.open(PATH_2), PROT, TWIN_2, COPY_2)).toBe(0)
  system.refuses = true
  expect(await a.unmap()).toBe(Errno.NOMEM)
  expect(a.task.over).toBeUndefined()
  expect([a.maps, a.inside]).toEqual([2, 2])
  system.refuses = false
  system.arrive(system.world)
  expect(await a.unmap()).toBe(0)
  expect(a.maps).toBe(1)
  expect(await c.call("sched_yield")).toBe(0)
  expect(c.load(COPY_2 + 8)).toBe(5)
  expect(system.errors).toEqual([])
})

test("a handler that sleeps in its first call at the end of munmap is out meanwhile", async () => {
  const system = new System()
  const a = await system.program()
  expect(await a.map(a.open())).toBe(0)
  const asleep: unknown[] = []
  a.atWork(() => a.raiseAsleep(Signal.INT, () => void asleep.push([a.isMapped, a.inside])))
  expect(await a.unmap()).toBe(0)
  expect(asleep).toEqual([[false, 0]])
  expect(a.inside).toBe(1)
  await a.end()
  expect(a.inside).toBe(0)
})

test("a stop in the last exchange of munmap comes after its end, and the thread is out meanwhile", async () => {
  const system = new System()
  const a = await system.program(system.other)
  expect(await a.map(a.open())).toBe(0)
  const { kernel, signals } = system.other
  const asleep: unknown[] = []
  a.atWork(() => {
    signals.kill(a.task.pid, Signal.STOP)
    a.onSleep = () => {
      asleep.push([kernel.isStopped(a.task.slot), a.isMapped, a.inside])
      signals.kill(a.task.pid, Signal.CONT)
    }
  })
  expect(await a.unmap()).toBe(0)
  expect(await a.call("sched_yield")).toBe(0)
  expect(asleep).toEqual([[true, false, 0]])
  expect(a.inside).toBe(1)
})

const KILLED = signaled(Signal.KILL)
/** So often a thread brings its stores while another one sleeps. */
const ROUNDS = 4
async function untilAsleep(
  a: Program,
  ask: () => Promise<number>,
): Promise<{ readonly asked: Promise<number> }> {
  const { sleeps } = a
  const asked = ask()
  asked.catch(() => {})
  while (a.sleeps === sleeps) await turn()
  return { asked }
}
const second = (a: Program): Promise<number> => a.map(a.open(PATH_2), PROT, TWIN_2, COPY_2)
/** How far the turns of the memory go while this thread comes and goes. */
async function turnsBy(b: Program): Promise<number> {
  const before = b.turns
  for (let round = 0; round < ROUNDS; round++) await b.thread!.before()
  return b.turns - before
}

interface Waiting {
  readonly system: System
  readonly a: Program
  /** Another thread of it, where the wait needs one. A program with threads lends nobody its memory. */
  readonly b?: Program
  /** The sibling would have to wait for the same part. */
  readonly holdsAll?: boolean
  /** The call that will sleep. */
  ask(): Promise<number>
  /** What it has waited for comes after all. */
  comes(): void
}
/** Each has mapped the first file already. */
const WAITS: Readonly<Record<string, () => Promise<Waiting>>> = {
  "Busy of a part": async () => {
    const system = new System()
    const a = await system.program()
    const c = await system.program(system.other)
    expect(await a.map(a.open())).toBe(0)
    expect(await c.map(c.open(PATH_2))).toBe(0)
    const { part } = c
    c.busy(part, Busy.Take)
    return { system, a, ask: () => second(a), comes: () => c.busy(part, Busy.Release) }
  },
  "Busy of a part in its exchange": async () => {
    const system = new System()
    const a = await system.program()
    const c = await system.program(system.other)
    expect(await a.map(a.open())).toBe(0)
    expect(await c.map(c.open())).toBe(0)
    const { part } = c
    const ask = (): Promise<number> => {
      a.atWork(() => {
        a.store(COPY + 8, 5)
        c.busy(part, Busy.Take)
      })
      return a.unmap()
    }
    return { system, a, ask, comes: () => c.busy(part, Busy.Release), holdsAll: true }
  },
  "a buffer in its exchange": async () => {
    const system = new System()
    const a = await system.program()
    const b = await system.thread(a)
    expect(await a.map(a.open())).toBe(0)
    await missesBuffer(system, a, b)
    return { system, a, b, ask: () => a.unmap(), comes: () => system.arrive(system.world) }
  },
  "the page": async () => {
    const system = new System()
    const a = await system.program()
    expect(await a.map(a.open())).toBe(0)
    const ask = (): Promise<number> => {
      system.holdBack(system.world)
      return second(a)
    }
    return { system, a, ask, comes: () => system.arrive(system.world) }
  },
  "the disk": async () => {
    const { h, disk, core, at } = new Volume()
    for (const path of [PATH, PATH_2]) {
      const fd = h.open(path, CREATE)
      for (const from of [0, PAGE / 2, PAGE - 4])
        expect(writeAt(h, fd, from, fillText(h, "cold"))).toBe(0)
    }
    expect(disk.commit()).toBe(0)
    for (let i = 0; i < 3; i++) core.letPagesGo(0, at.pages, at.pages)
    const system = new System(h.world, true)
    const a = await system.program()
    let isMapped = false
    const mapped = a.map(a.open()).finally(() => (isMapped = true))
    while (!isMapped) {
      disk.serveLoads()
      await turn()
    }
    expect(await mapped).toBe(0)
    return { system, a, ask: () => second(a), comes: () => disk.serveLoads() }
  },
}

for (const [name, begin] of Object.entries(WAITS)) {
  test(`a thread that is killed while mmap waits for ${name} counts no more, and its sibling does`, async () => {
    const { system, a, ask, comes, holdsAll, b = await system.thread(a) } = await begin()
    const { asked } = await untilAsleep(a, ask)
    expect(a.inside).toBe(2)
    if (!holdsAll) expect(await turnsBy(b)).toBeLessThanOrEqual(1)
    system.world.signals.kill(a.task.pid, Signal.KILL)
    await expect(asked).rejects.toBe(LEAVE)
    // Its last stores can need the same buffer.
    comes()
    expect(await a.isOver()).toBe(KILLED)
    expect(a.inside).toBe(1)
    expect(await turnsBy(b)).toBeGreaterThanOrEqual(ROUNDS - 1)
    for (let i = 0; i < 3; i++) await turn()
    expect(b.inside).toBe(1)
    await b.end()
    expect(b.inside).toBe(0)
    expect(system.errors).toEqual([])
  })

  if (name !== "a buffer in its exchange")
    test(`a borrower that is killed while mmap waits for ${name} leaves its lender alone in the memory`, async () => {
      const { system, a, ask, comes } = await begin()
      const parent = a.task
      await a.lends()
      expect(a.task).not.toBe(parent)
      const { asked } = await untilAsleep(a, ask)
      expect(a.inside).toBe(1)
      system.world.signals.kill(a.task.pid, Signal.KILL)
      await expect(asked).rejects.toBe(LEAVE)
      comes()
      expect(await a.isOver()).toBe(KILLED)
      expect(a.inside).toBe(0)
      await a.givesBack()
      expect(a.task).toBe(parent)
      expect([a.inside, a.isMapped]).toEqual([1, true])
      expect(await turnsBy(a)).toBeGreaterThanOrEqual(ROUNDS - 1)
      a.store(COPY + 64, 99)
      expect(await a.call("sched_yield")).toBe(0)
      expect(a.load(COPY + 64)).toBe(99)
      expect(parent.over).toBeUndefined()
      await a.end()
      expect(a.inside).toBe(0)
      expect(system.errors).toEqual([])
    })
}

test("a thread that sleeps in mmap ends as SIGKILL does when the Worker of its sibling is lost", async () => {
  const system = new System()
  const a = await system.program()
  await system.thread(a)
  expect(await a.map(a.open())).toBe(0)
  system.holdBack(system.world)
  const { asked } = await untilAsleep(a, () => second(a))
  const gone = rustOf(system.other.kernel).worker
  system.forPage.condemn(gone)
  for (let i = 0; i < 3; i++) await turn()
  // The lost one may still store until it has stopped, so it counts.
  expect(a.inside).toBe(2)
  await system.forPage.recover(gone)
  await expect(asked).rejects.toBe(LEAVE)
  expect(await a.isOver()).toBe(KILLED)
})

const [LONG, OTHER_FILE] = ["/open/long", "/open/other"]
const [AHEAD, COUNT, STORED, OTHERS] = [100, 200, 0x55, 0xee]
/** So many bytes in front of the border between two parts of a file. Only the second part is mapped. */
const START = PAGE - AHEAD
const FROM_START = 0
const BEFORE = Array.from({ length: COUNT }, (_, i) => (START + i) % 251)
const all = (byte: number): number[] => Array<number>(COUNT).fill(byte)

/** A program with one thread, and another one that uses the mapped part until `comes`. */
async function overBorder() {
  const system = new System()
  const { by, root } = system.world
  root.put(
    LONG,
    Uint8Array.from({ length: 2 * PAGE }, (_, i) => i % 251),
    0o666,
  )
  root.put(OTHER_FILE, new Uint8Array(2 * PAGE).fill(OTHERS), 0o666)
  const a = await system.program()
  const c = await system.program(system.other)
  expect(await c.map(c.open(LONG), PROT, TWIN, COPY, BigInt(PAGE))).toBe(0)
  const { part } = c
  c.busy(part, Busy.Take)
  const [fd, own, other] = [a.open(LONG), a.open(LONG), a.open(OTHER_FILE)]
  const bytes = new Uint8Array(a.memory.buffer, DATA, COUNT)
  const said: string[] = []
  a.raise(Signal.INT, () => {
    said.push("handler")
    expect(by.dup(a.task, other, fd, true, false)).toBe(fd)
  })
  const seen = async (file: number): Promise<number[]> => {
    expect(await a.moveAt("fd_pread", file, START, COUNT)).toBe(0)
    return Array.from(bytes)
  }
  const seek = (): void => void expect(by.seek(a.task, fd, START, FROM_START)).toBe(START)
  return {
    system,
    a,
    c,
    fd,
    own,
    other,
    bytes,
    said,
    seen,
    seek,
    comes: () => c.busy(part, Busy.Release),
  }
}
type Border = Awaited<ReturnType<typeof overBorder>>
const MOVES: Readonly<
  Record<string, { readonly isWrite: boolean; make(at: Border): Promise<number> }>
> = {
  read: {
    isWrite: false,
    make({ a, fd, seek }) {
      seek()
      return a.move("fd_read", fd, DATA, COUNT)
    },
  },
  pread: { isWrite: false, make: ({ a, fd }) => a.moveAt("fd_pread", fd, START, COUNT) },
  write: {
    isWrite: true,
    make({ a, fd, seek }) {
      seek()
      return a.move("fd_write", fd, DATA, COUNT)
    },
  },
  pwrite: { isWrite: true, make: ({ a, fd }) => a.moveAt("fd_pwrite", fd, START, COUNT) },
}
for (const [way, { isWrite, make }] of Object.entries(MOVES)) {
  test(`a handler that puts another file at the descriptor of a ${way} runs after all its bytes are in one file`, async () => {
    const border = await overBorder()
    const { system, a, fd, own, other, bytes, said, seen, comes } = border
    bytes.fill(STORED)
    let hasSlept = false
    a.onSleep = () => {
      hasSlept = true
      expect(said).toEqual([])
      comes()
    }
    expect(await make(border)).toBe(0)
    expect([hasSlept, a.load(OUT)]).toEqual([true, COUNT])
    // It has run by the time the call answers, and only once.
    expect(said).toEqual(["handler"])
    if (!isWrite) expect(Array.from(bytes)).toEqual(BEFORE)
    expect(await seen(own)).toEqual(isWrite ? all(STORED) : BEFORE)
    expect(await seen(other)).toEqual(all(OTHERS))
    expect(await seen(fd)).toEqual(all(OTHERS))
    expect(system.errors).toEqual([])
  })
  test(`a kill ends a ${way} that waits for a part, also when a handler is due`, async () => {
    const border = await overBorder()
    const { system, a, c, bytes, said, comes } = border
    bytes.fill(STORED)
    const before = c.load(COPY)
    a.onSleep = () => void system.world.signals.kill(a.task.pid, Signal.KILL)
    await expect(make(border)).rejects.toBe(LEAVE)
    expect(await a.isOver()).toBe(KILLED)
    expect(said).toEqual([])
    comes()
    expect(await c.call("sched_yield")).toBe(0)
    expect(c.load(COPY)).toBe(before)
    expect(system.errors).toEqual([])
  })
}

test("mmap that breaks in its fill lets go of the part, and another program writes to the file", async () => {
  const system = new System()
  const a = await system.program()
  const c = await system.program(system.other)
  const fd = c.open()
  expect(await c.map(fd)).toBe(0)
  const { part } = c
  system.breaks = true
  await expect(a.map(a.open())).rejects.toBe(LEAVE)
  system.breaks = false
  expect(await a.isOver()).toBe(KILLED)
  expect(system.world.words[partAt(part) + MemoryPart.Busy]).toBe(0)
  c.store(DATA, 0x11223344)
  expect(await c.move("fd_write", fd, DATA, 4)).toBe(0)
  expect(c.load(COPY)).toBe(0x11223344)
  expect(c.task.over).toBeUndefined()
})
