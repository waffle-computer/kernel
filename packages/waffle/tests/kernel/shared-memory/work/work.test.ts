import "../../../../kernel/core-install.ts"
import { afterAll, afterEach, expect, test } from "bun:test"
import { clearSeat } from "../../../../kernel/abi/placement.ts"
import { LEAVE } from "../../../../kernel/abi/trap.ts"
import { Access, Signal } from "../../../../kernel/abi/wire.ts"
import { MemoryMap, MemoryPart } from "../../../../kernel/tables/regions.ts"
import { Busy, MapFlag } from "../../../../kernel/shared-memory/calls.ts"
import { loseDisk } from "../../core.ts"
import { DISK_OWNER, Errno, M, signaled } from "../../../../kernel/tables/layout.ts"
import { WaitResult } from "../../../../kernel/tables/process.ts"
import { Head } from "../../../../kernel/tables/store.ts"
import { Core } from "../../core/builds.ts"
import { CREATE, Volume } from "../../core/disk-volume.ts"
import { FREE, Operation, PAGE, partAt, READ } from "../../core/mapping-fixture.ts"
import { fillText, writeAt } from "../../core/programs.ts"
import { endProcess, programTask } from "../../processes.ts"
import { giveMemory } from "../../given-memory.ts"
import { chooseForFile } from "../../scene.ts"
import { makeWorld } from "../../world.ts"
import { type Program, SIZE, System, turn, until } from "./system.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
const PATH = "/open/mapped"
const MODE = 0o666
const BASE = 2 * PAGE
const TWIN = 9 * PAGE
const WIDE = 2 * PAGE
const WIDE_BASE = 4 * PAGE
const WIDE_TWIN = 12 * PAGE
const MARK = 0xa5
const TURNS = 5
/** Far more than any wait here needs. */
const MOST_LOOKS = 1000
/** The bridge tells the program to trap by it. */
const TRAP = -1
const fresh = { copy: BASE, twin: TWIN, capacity: PAGE }
const readOnly = { copy: BASE, capacity: PAGE, prot: READ }
const wide = { length: WIDE, copy: WIDE_BASE, twin: WIDE_TWIN, capacity: WIDE }
const wideReadOnly = { length: WIDE, copy: WIDE_BASE, capacity: WIDE, prot: READ }
const { Filled, Write, MayWrite, Last } = MapFlag

const { now } = performance
let system: System
afterEach(() => {
  performance.now = now
  system.page.leave()(true)
})

/** Two pages without the last bytes, so that the end is inside the second one. */
function contents(length = WIDE - 100): Uint8Array {
  return Uint8Array.from({ length }, (_, i) => (i * 31 + (i >>> 12)) % 251)
}
/** What a mapping has of it, with zeros behind the end. */
function page(first: number, count = 1): Uint8Array {
  const all = new Uint8Array(WIDE)
  all.set(contents())
  return all.slice(first * PAGE, (first + count) * PAGE)
}
function begin(...given: ConstructorParameters<typeof System>): Program {
  system = new System(...given)
  system.world.root.put(PATH, contents(), MODE)
  return system.program()
}
const partOf = (program: Program, map: number): number => program.field(map, MemoryMap.Part)
const flagsOf = (program: Program): number[] =>
  program.maps.map((map) => program.field(map, MemoryMap.Flags))
async function turns(): Promise<void> {
  for (let i = 0; i < TURNS; i++) await turn()
}

inRust("a sizing answer loads nothing, and the mapping has the bytes of the file", async () => {
  const a = begin()
  const fd = a.open(PATH)
  expect(await a.request({ fd, offset: PAGE })).toBe(0)
  expect(Array.from(a.output)).toEqual([PAGE, 0, 0, 0, 0])
  expect([a.loads, a.sleeps, system.parts().length]).toEqual([0, 0, 0])
  expect(await a.request({ ...fresh, fd, offset: PAGE })).toBe(0)
  expect(Array.from(a.output)).toEqual([PAGE, 0, BASE, TWIN, 0])
  expect(a.loads).toBe(1)
  expect(a.sleeps).toBeGreaterThan(0)
  expect(a.copyOf(BASE)).toEqual(page(1))
  expect(a.copyOf(TWIN)).toEqual(page(1))
  expect(flagsOf(a)).toEqual([Filled | Write | MayWrite | Last])
  expect(await a.unmap(BASE)).toBe(0)
  expect(a.output[4]).toBe(1)
  expect(a.sweeps).toBe(1)
  await system.isEmpty()
})

inRust("programs on two Workers fill the same new part at once", async () => {
  const a = begin()
  const b = system.program(system.other)
  const asked = [a, b].map((program) => program.request({ ...wide, fd: program.open(PATH) }))
  expect(await Promise.all(asked)).toEqual([0, 0])
  expect(partOf(b, b.maps[0]!)).toBe(partOf(a, a.maps[0]!))
  for (const program of [a, b]) {
    expect(program.sleeps).toBeGreaterThan(0)
    expect(program.copyOf(WIDE_BASE, WIDE)).toEqual(page(0, 2))
    expect(program.copyOf(WIDE_TWIN, WIDE)).toEqual(page(0, 2))
  }
  expect(system.ledger.snapshot().reservedBytes).toBe(2 * SIZE)
  expect(await a.unmap(WIDE_BASE, WIDE)).toBe(0)
  expect(system.parts()).toHaveLength(1)
  expect(await b.unmap(WIDE_BASE, WIDE)).toBe(0)
  await system.isEmpty()
})

inRust("a sibling's duplicate looks again while the first is on its way, then counts", async () => {
  const a = begin()
  const b = system.thread(a)
  const fd = a.open(PATH)
  system.held = []
  const first = a.request({ ...fresh, fd })
  await until(() => a.sleeps > 0)
  expect(await b.request({ ...fresh, fd })).toBe(Errno.AGAIN)
  expect(b.loads).toBe(0)
  system.letGo()
  expect(await first).toBe(0)
  const [map] = a.maps
  a.bytes[BASE] = MARK
  expect(await b.request({ fd, copy: WIDE_BASE, twin: WIDE_TWIN, capacity: PAGE })).toBe(
    Errno.AGAIN,
  )
  expect(await b.request({ fd })).toBe(0)
  expect(Array.from(b.output).slice(2, 4)).toEqual([BASE, TWIN])
  expect(await b.request({ ...fresh, fd })).toBe(0)
  expect(a.maps).toEqual([map!])
  expect(a.field(map!, MemoryMap.Count)).toBe(2)
  // A store that no exchange has taken yet is still there.
  expect(a.bytes[BASE]).toBe(MARK)
  expect(await a.unmap(BASE)).toBe(0)
  expect(a.output[4]).toBe(0)
  expect(await b.unmap(BASE)).toBe(0)
  await system.isEmpty()
})

inRust("a reservation that fails for the second part upgrades neither", async () => {
  const world = makeWorld(true)
  system = new System(world)
  world.root.mount("/open", 36, 0o777)
  world.root.put(PATH, new Uint8Array(0), MODE)
  world.root.put("/open/room", new Uint8Array(8 * 4096).fill(1), MODE)
  const a = system.program()
  const fd = a.open(PATH)
  expect(world.by.truncate(a.seat.proc, fd, WIDE)).toBe(0)
  expect(await a.request({ ...readOnly, fd })).toBe(0)
  expect(await a.request({ ...wideReadOnly, fd })).toBe(0)
  const before = flagsOf(a)
  expect(before).toEqual([Filled | MayWrite, Filled | MayWrite | Last, Filled | MayWrite | Last])
  a.bytes[WIDE_BASE] = MARK
  expect(await a.request({ ...wide, fd })).toBe(Errno.NOSPC)
  expect(flagsOf(a)).toEqual(before)
  expect(a.maps.map((map) => a.field(map, MemoryMap.Twin))).toEqual([0, 0, 0])
  expect(a.maps.map((map) => a.field(map, MemoryMap.Count))).toEqual([1, 1, 1])
  expect(a.bytes[WIDE_BASE]).toBe(MARK)
  expect(a.sweeps).toBe(1)
  expect(world.root.unlink("/open/room")).toBe(0)
  expect(await a.request({ ...wide, fd })).toBe(0)
  expect(flagsOf(a).map((flags) => (flags & Write) !== 0)).toEqual([true, true, false])
  expect(a.copyOf(WIDE_BASE, WIDE)).toEqual(new Uint8Array(WIDE))
})

inRust("a part that gets no buffer is given back, and the other one stays as it was", async () => {
  const a = begin(undefined, SIZE)
  const fd = a.open(PATH)
  expect(await a.request({ ...fresh, fd })).toBe(0)
  const [map] = a.maps
  a.bytes[BASE] = MARK
  expect(await a.request({ ...wide, fd })).toBe(Errno.NOMEM)
  expect(a.maps).toEqual([map!])
  expect(a.bytes[BASE]).toBe(MARK)
  expect(a.sweeps).toBe(1)
  expect(system.parts()).toEqual([partOf(a, map!)])
  expect(await a.unmap(BASE)).toBe(0)
  await system.isEmpty()
})

inRust("a remap fills the larger copy before the smaller one goes", async () => {
  const a = begin()
  const fd = a.open(PATH)
  expect(await a.request({ ...fresh, fd })).toBe(0)
  const grow = { ...wide, op: Operation.Remap, old: BASE, oldLength: PAGE }
  let kept = 0
  a.hooks.sleep = () => (kept = a.field(a.maps.at(-1)!, MemoryMap.Address))
  a.sleeps = 0
  expect(await a.request(grow)).toBe(0)
  expect(a.sleeps).toBeGreaterThan(0)
  expect(kept).toBe(BASE)
  expect(Array.from(a.output)).toEqual([WIDE, 0, WIDE_BASE, WIDE_TWIN, 1])
  expect(a.copyOf(WIDE_BASE, WIDE)).toEqual(page(0, 2))
  expect(a.copyOf(WIDE_TWIN, WIDE)).toEqual(page(0, 2))
  expect(a.maps).toHaveLength(2)
  expect(await a.unmap(WIDE_BASE, WIDE)).toBe(0)
  await system.isEmpty()
})

inRust("protection fills a copy to write to, and leaves one to read alone", async () => {
  const a = begin()
  const fd = a.open(PATH)
  expect(await a.request({ ...readOnly, fd })).toBe(0)
  const protect = { op: Operation.Protect, old: BASE, oldLength: PAGE }
  expect(await a.request({ ...protect, ...fresh })).toBe(0)
  expect(flagsOf(a)).toEqual([Filled | Write | MayWrite | Last])
  expect(a.copyOf(TWIN)).toEqual(page(0))
  a.bytes[BASE] = MARK
  expect(await a.request({ ...protect, ...fresh, prot: READ })).toBe(0)
  expect(flagsOf(a)).toEqual([Filled | MayWrite | Last])
  expect(a.bytes[BASE]).toBe(MARK)
  expect(await a.request({ ...protect, ...fresh })).toBe(0)
  expect(a.copyOf(BASE)).toEqual(page(0))
  expect(await a.unmap(BASE)).toBe(0)
  await system.isEmpty()
})

inRust("a file that may only be read has no copy to write to", async () => {
  const a = begin()
  const fd = a.open(PATH, Access.READ)
  expect(await a.request({ ...fresh, fd })).toBe(Errno.ACCES)
  expect(await a.request({ ...readOnly, fd })).toBe(0)
  expect(flagsOf(a)).toEqual([Filled | Last])
  expect(a.copyOf(BASE)).toEqual(page(0))
  const protect = { op: Operation.Protect, old: BASE, oldLength: PAGE }
  expect(await a.request({ ...protect, ...fresh })).toBe(Errno.ACCES)
  expect(await a.unmap(BASE)).toBe(0)
  await system.isEmpty()
})

inRust("an unmap waits for a sibling that has won Busy after the last exchange", async () => {
  const a = begin()
  const b = system.thread(a)
  expect(await a.request({ ...fresh, fd: a.open(PATH) })).toBe(0)
  const [map] = a.maps
  const part = partOf(a, map!)
  let hasMissed = false
  a.before = function* () {
    if (hasMissed) return
    yield { turn: true }
    hasMissed = true
    b.busy(part, Busy.Take)
  }
  a.sleeps = 0
  let looks = 0
  a.hooks.words = () => {
    if (++looks > MOST_LOOKS)
      throw new Error("It looks at Busy again and again instead of sleeping")
  }
  const unmapped = a.unmap(BASE)
  await until(() => a.sleeps > 0)
  await turns()
  expect(a.maps).toEqual([map!])
  expect(a.sweeps).toBe(0)
  b.busy(part, Busy.Check)
  b.busy(part, Busy.Release)
  expect(await unmapped).toBe(0)
  expect(a.output[4]).toBe(1)
  expect(a.maps).toEqual([])
  expect(a.sweeps).toBe(1)
  await system.isEmpty()
})

/** Each is a moment at which nobody has noted the wait yet. With the clock at rest, only the release
 * itself can end it. */
for (const gap of ["words", "proc", "parked", "sleep"] as const) {
  inRust(`a release is not lost between the look at Busy and the sleep (${gap})`, async () => {
    const a = begin()
    const b = system.program(system.other)
    expect(await b.request({ ...fresh, fd: b.open(PATH) })).toBe(0)
    const part = partOf(b, b.maps[0]!)
    const fd = a.open(PATH)
    const stopped = performance.now()
    performance.now = () => stopped
    let hasMissed = false
    a.hooks.stack = () => {
      if (hasMissed) return
      b.busy(part, Busy.Take)
      a.hooks[gap] = () => {
        delete a.hooks[gap]
        b.busy(part, Busy.Release)
      }
      hasMissed = true
    }
    expect(await a.request({ ...fresh, fd })).toBe(0)
    expect(hasMissed).toBe(true)
    expect(a.hooks[gap]).toBeUndefined()
    expect(a.copyOf(BASE)).toEqual(page(0))
  })
}

inRust("a program that ends in its wait leaves nothing for the next one on its seat", async () => {
  const a = begin()
  const { kernel } = a.world
  const old = a.seat.proc
  system.held = []
  const left = a.request({ ...fresh, fd: a.open(PATH) }).catch((error: unknown) => error)
  await until(() => a.sleeps > 0)
  a.world.signals.kill(old.pid, Signal.KILL)
  expect(await left).toBe(LEAVE)
  clearSeat(a.seat)
  endProcess(kernel, old.slot, signaled(Signal.KILL))
  system.sweep(a.world)
  const next = programTask(kernel)
  a.world.tasks.push(next)
  a.core.setMemoryPages(giveMemory(kernel, next.slot, 24, 24), 24)
  a.enter(next)
  a.bytes.fill(0)
  system.letGo()
  await turns()
  expect(a.bytes.subarray(PAGE).every((byte) => byte === 0)).toBe(true)
  // With the first page mapped elsewhere the next request has two parts, and the one left behind had one.
  const b = system.program(system.other)
  expect(await b.request({ ...fresh, fd: b.open(PATH) })).toBe(0)
  expect(await a.request({ ...wide, fd: a.open(PATH) })).toBe(0)
  expect(a.copyOf(WIDE_BASE, WIDE)).toEqual(page(0, 2))
  expect(a.maps).toHaveLength(2)
  expect(a.copyOf(BASE)).toEqual(new Uint8Array(PAGE))
  expect(await a.unmap(WIDE_BASE, WIDE)).toBe(0)
  expect(await b.unmap(BASE)).toBe(0)
  await system.isEmpty()
})

inRust(
  "a memory that is torn during a wait gets its error, and the change is taken back",
  async () => {
    const a = begin()
    system.held = []
    const asked = a.request({ ...fresh, fd: a.open(PATH) })
    await until(() => a.sleeps > 0)
    Atomics.store(a.world.words, a.memoryWord(M.Torn), 1)
    system.letGo()
    expect(await asked).toBe(Errno.INTR)
    expect(a.maps).toEqual([])
    expect(a.sweeps).toBe(1)
    await system.isEmpty()
  },
)

for (const letsGo of [true, false]) {
  inRust(`a fill that breaks off ends the thread and keeps nothing (${letsGo})`, async () => {
    const a = begin()
    const { proc } = a.seat
    const cause = new Error("The fill has broken off")
    a.hooks.fill = () => {
      const part = partOf(a, a.maps[0]!)
      a.busy(part, Busy.Check)
      if (letsGo) a.busy(part, Busy.Release)
      throw cause
    }
    const ended = a.request({ ...fresh, fd: a.open(PATH) }).catch((error: unknown) => error)
    expect(await ended).toBe(cause)
    const [part] = system.parts()
    expect(a.world.words[partAt(part!) + MemoryPart.Busy]).toBe(FREE)
    expect(a.sweeps).toBe(0)
    endProcess(a.world.kernel, proc.slot, signaled(Signal.KILL))
    system.sweep(a.world)
    await system.isEmpty()
  })
}

inRust("others get their turn between parts, and nothing is held meanwhile", async () => {
  begin()
  const b = system.program(system.other)
  const fd = b.open(PATH)
  expect(await b.request({ ...readOnly, fd })).toBe(0)
  system.givesWay = true
  const { kernel } = b.world
  // Nothing but a turn can come between two fills, because all parts are ready by then.
  const filled = new Set<string>()
  b.hooks.sleep = () => {
    filled.add(
      flagsOf(b)
        .map((flags) => flags & Filled)
        .join(),
    )
    kernel.wakeProcess(b.seat.proc.slot)
  }
  expect(await b.request({ ...wideReadOnly, fd })).toBe(0)
  expect(filled).toContain([Filled, 0, Filled].join())
  expect(b.copyOf(WIDE_BASE, WIDE)).toEqual(page(0, 2))
})

const COLD = 4096
function cold(): { readonly volume: Volume; readonly a: Program } {
  const volume = new Volume()
  const { h, disk, core, at } = volume
  const fd = h.open(PATH, CREATE)
  expect(writeAt(h, fd, COLD, fillText(h, "cold"))).toBe(0)
  expect(disk.commit()).toBe(0)
  for (let i = 0; i < 3; i++) core.letPagesGo(0, at.pages, at.pages)
  system = new System(h.world)
  return { volume, a: system.program() }
}

inRust("a page that is on the disk comes while the program sleeps", async () => {
  const { volume, a } = cold()
  const asked = a.request({ ...fresh, fd: a.open(PATH) })
  let isOver = false
  void asked.finally(() => (isOver = true))
  await turns()
  expect(isOver).toBe(false)
  while (!isOver) {
    volume.disk.serveLoads()
    await turn()
  }
  expect(await asked).toBe(0)
  const expected = new Uint8Array(PAGE)
  expected.set(new TextEncoder().encode("cold"), COLD)
  expect(a.copyOf(BASE)).toEqual(expected)
  expect(a.copyOf(TWIN)).toEqual(expected)
})

inRust("a page that never comes takes the mapping back", async () => {
  const { a } = cold()
  const fd = a.open(PATH)
  a.world.store[Head.DISK_GONE] = 1
  expect(await a.request({ ...fresh, fd })).toBe(Errno.IO)
  expect(a.maps).toEqual([])
  expect(a.sweeps).toBe(1)
})

inRust("a disk that goes while a program waits for it takes the mapping back", async () => {
  const { a } = cold()
  const { files, kernel } = a.world
  const asked = a.request({ ...fresh, fd: a.open(PATH) })
  await turns()
  loseDisk(files.w, files.at, DISK_OWNER + 1)
  await kernel.endDiskWaits()
  expect(await asked).toBe(Errno.IO)
  expect(a.maps).toEqual([])
  expect(a.sweeps).toBe(1)
})

inRust("msync publishes first and saves each part until one fails", async () => {
  const a = begin()
  const fd = a.open(PATH)
  expect(await a.request({ ...fresh, fd })).toBe(0)
  expect(await a.request({ ...wide, fd })).toBe(0)
  const parts = a.maps.slice(0, 2).map((map) => partOf(a, map))
  const sync = { op: Operation.Sync, length: 0, prot: 0, old: WIDE_BASE, oldLength: WIDE }
  let published = 0
  a.before = function* () {
    expect(a.saved).toEqual([])
    yield { turn: true }
    published++
  }
  expect(await a.request(sync)).toBe(0)
  expect(a.saved).toEqual(parts)
  expect(published).toBe(1)
  a.saved.length = 0
  a.save = function* () {
    yield { turn: true }
    return Errno.IO
  }
  expect(await a.request(sync)).toBe(Errno.IO)
  expect(a.saved).toEqual(parts.slice(0, 1))
  expect(flagsOf(a).every((flags) => (flags & MapFlag.Changing) === 0)).toBe(true)
  a.before = function* () {}
  expect(await a.unmap(WIDE_BASE, WIDE)).toBe(0)
  expect(await a.unmap(BASE)).toBe(0)
  await system.isEmpty()
})

inRust("an unmap that is made does not fail for want of a stack", async () => {
  const a = begin()
  expect(await a.request({ ...fresh, fd: a.open(PATH) })).toBe(0)
  a.hooks.stack = () => {
    throw new RangeError("Maximum call stack size exceeded")
  }
  expect(await a.unmap(BASE)).toBe(0)
  await system.isEmpty()
  expect(a.sweeps).toBe(1)
})

const WAITS = [
  { name: "__waffle_wait32", expected: 7, bytes: 4 },
  { name: "__waffle_wait64", expected: 7n, bytes: 8 },
] as const
for (const { name, expected, bytes } of WAITS) {
  inRust(`${name} reads the file's word after it counts as waiting`, async () => {
    const a = begin()
    const b = system.program(system.other)
    system.world.root.put(PATH, Uint8Array.of(7, 0, 0, 0, 0, 0, 0, 0), MODE)
    expect(await a.request({ ...fresh, fd: a.open(PATH) })).toBe(0)
    expect(await b.request({ ...fresh, fd: b.open(PATH) })).toBe(0)
    const part = partOf(a, a.maps[0]!)
    expect(a.wait(name, BASE, expected, 0n, 0)).toBe(WaitResult.Late)
    const wake = b.core.kernel as unknown as { wake_at(...args: number[]): number }
    let woken = 0
    a.hooks.buffer = () => {
      delete a.hooks.buffer
      const home = system.page.get(part)!
      Atomics.store(new Int32Array(home), 0, 8)
      woken = wake.wake_at(b.caller, BASE, 1)
    }
    // The copy still has what the program expects.
    expect(a.bytes[BASE]).toBe(7)
    expect(a.wait(name, BASE, expected, -1n, 0)).toBe(WaitResult.Woken)
    expect(woken).toBe(1)
    expect(a.wait(name, BASE, expected, -1n, 0)).toBe(WaitResult.Changed)
    expect(a.wait(name, BASE + bytes / 2, expected, 0n, 0)).toBe(TRAP)
  })
}
