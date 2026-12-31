/** `mremap`, `munmap` and an `mprotect` that takes writing away, while a sibling still stores where it
 * could before. The sibling makes no call after its store, so the call itself has to bring it. */
import "../../../../kernel/core-install.ts"
import { afterAll, afterEach, expect, test } from "bun:test"
import { Signal } from "../../../../kernel/abi/wire.ts"
import { MemoryMap, MemoryObject, MemoryPart } from "../../../../kernel/tables/regions.ts"
import { Busy, MapFlag } from "../../../../kernel/shared-memory/calls.ts"
import { Errno } from "../../../../kernel/tables/layout.ts"
import { Core } from "../../core/builds.ts"
import { CREATE, Volume } from "../../core/disk-volume.ts"
import { Operation, PAGE, partAt, READ } from "../../core/mapping-fixture.ts"
import { fillText, writeAt } from "../../core/programs.ts"
import { chooseForFile } from "../../scene.ts"
import { System, turn, until } from "./system.ts"
import { asleep, BASE, call, FIRST, mapped, run, type Threads, threadsOf, TWIN } from "./threads.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
const PATH = "/open/mapped"
const MOVED = 4 * PAGE
const LAST = 7 * PAGE
/** In the first page of the file. */
const AT = 3000
const MARK = 0xa5
const LATER = 0x5a
/** Where the other program stores. */
const OTHERS = 5000
/** So many exchanges a call makes at most. */
const MOST_EXCHANGES = 8
/** A call that has made so many never ends. */
const MOST_STEPS = 50
const { Filled, Write, MayWrite, Last } = MapFlag

const old = { old: BASE, oldLength: PAGE }
const move = {
  ...old,
  op: Operation.Remap,
  length: 2 * PAGE,
  copy: MOVED,
  twin: 12 * PAGE,
  capacity: 2 * PAGE,
}
const protect = { ...old, ...FIRST, op: Operation.Protect, prot: READ }
const unmap = { ...old, op: Operation.Unmap, length: 0, prot: 0 }
interface Taking {
  readonly request: typeof move | typeof protect | typeof unmap
  /** Where the program finds the first page of the file afterwards. */
  readonly copy: number | undefined
  /** The flags of its row there. */
  readonly flags: number
}
const TAKING: Readonly<Record<string, Taking>> = {
  "a remap to another place": { request: move, copy: MOVED, flags: Filled | Write | MayWrite },
  "a protection against writing": { request: protect, copy: BASE, flags: Filled | MayWrite | Last },
  "an unmap": { request: unmap, copy: undefined, flags: 0 },
}

let system: System
afterEach(() => system.page.leave()(true))

function begin(isOnOther = false): Threads {
  system = new System()
  system.world.root.put(PATH, new Uint8Array(3 * PAGE).fill(1), 0o666)
  return threadsOf(system, isOnOther ? system.other : system.world)
}
const store = ({ sibling }: Threads, value: number, at = AT): void => {
  sibling.program.bytes[BASE + at] = value
}
/** The end of the call for the program, and a call of the other one. The store is in the file for both. */
function arrives({ a, peer }: Threads, { copy, flags }: Taking, value: number, at = AT): void {
  const { program } = a
  run(a.turns.after())
  call(peer)
  expect(peer.program.bytes[BASE + at]).toBe(value)
  const map = program.maps.find((each) => program.field(each, MemoryMap.Address) === copy)
  expect(map === undefined).toBe(copy === undefined)
  if (map === undefined) return
  expect(program.bytes[copy! + at]).toBe(value)
  expect(program.field(map, MemoryMap.Flags)).toBe(flags)
}

for (const [name, taking] of Object.entries(TAKING)) {
  if (taking.request !== unmap)
    inRust(`${name} brings a store from while it waits for a buffer`, async () => {
      const threads = begin()
      const { a, peer, sibling } = threads
      // The sibling's Worker has the buffer, and the message for the other Worker is on its way.
      system.held = []
      system.heldFor = a.program.world
      for (const { program } of [sibling, peer])
        expect(await program.request({ ...FIRST, fd: program.open(PATH) })).toBe(0)
      const { asked } = await asleep(a.program, () => a.program.request(taking.request))
      store(threads, MARK)
      await turn()
      system.letGo()
      expect(await asked).toBe(0)
      arrives(threads, taking, MARK)
    })

  inRust(`${name} brings a store from just before it`, async () => {
    const threads = begin()
    const { a } = threads
    await mapped(threads, PATH)
    store(threads, MARK)
    run(a.turns.before())
    expect(await a.program.request(taking.request)).toBe(0)
    arrives(threads, taking, MARK)
  })

  inRust(`${name} exchanges again when its end has to wait`, async () => {
    const threads = begin()
    const { a, peer } = threads
    await mapped(threads, PATH)
    const part = a.program.field(a.program.maps[0]!, MemoryMap.Part)
    let exchanges = 0
    a.program.before = function* () {
      yield* a.turns.before()
      if (++exchanges === 1) peer.program.busy(part, Busy.Take)
    }
    store(threads, MARK)
    const asked = a.program.request(taking.request)
    await until(() => exchanges === 1)
    store(threads, LATER)
    store(threads, MARK, AT + 1)
    await turn()
    peer.program.busy(part, Busy.Release)
    expect(await asked).toBe(0)
    expect(exchanges).toBe(2)
    arrives(threads, taking, LATER)
    arrives(threads, taking, MARK, AT + 1)
  })

  inRust(`${name} exchanges again when a later part has kept it waiting`, async () => {
    const threads = begin()
    const { a, peer } = threads
    const last = { offset: 2 * PAGE, copy: LAST, twin: 16 * PAGE, capacity: PAGE }
    for (const { program } of [a, peer])
      expect(await program.request({ ...last, fd: program.open(PATH) })).toBe(0)
    const part = a.program.field(a.program.maps[0]!, MemoryMap.Part)
    await mapped(threads, PATH)
    peer.program.busy(part, Busy.Take)
    let hasBegun = false
    a.program.before = function* () {
      hasBegun = true
      yield* a.turns.before()
    }
    const asked = a.program.request(taking.request)
    await until(() => hasBegun)
    // Its own part has been exchanged by now.
    store(threads, MARK)
    await turn()
    peer.program.busy(part, Busy.Release)
    expect(await asked).toBe(0)
    arrives(threads, taking, MARK)
  })

  inRust(`${name} changes nothing when its exchange fails`, async () => {
    const threads = begin()
    const { a } = threads
    const { program } = a
    await mapped(threads, PATH)
    const { maps } = program
    const rowOf = (map: number): number[] => {
      const { Address, Twin, Count, Flags } = MemoryMap
      return [Address, Twin, Count, Flags].map((field) => program.field(map, field))
    }
    const before = maps.map(rowOf)
    const { words } = system.world
    /** Counted for the file. The part leads there. */
    const writersOf = (part: number): number =>
      words[partAt(words[partAt(part) + MemoryPart.OfFile]!) + MemoryObject.Writers]!
    expect(before).toEqual([[BASE, TWIN, 1, Filled | Write | MayWrite | Last]])
    const parts = system.parts()
    const writers = parts.map(writersOf)
    let exchanges = 0
    program.before = function* () {
      exchanges++
      for (;;) yield { part: parts[0]! }
    }
    // The part that is mapped already. Those that the preparation asks for come as always.
    program.hooks.request = (part) => (part === parts[0] ? Promise.resolve(Errno.IO) : undefined)
    store(threads, MARK)
    expect(await program.request(taking.request)).toBe(Errno.IO)
    expect(exchanges).toBe(1)
    expect(program.maps).toEqual(maps)
    expect(maps.map(rowOf)).toEqual(before)
    expect(system.parts()).toEqual(parts)
    expect(parts.map(writersOf)).toEqual(writers)
    expect(program.sweeps).toBe(1)
    delete program.hooks.request
    program.before = () => a.turns.before()
    expect(await program.request(taking.request)).toBe(0)
    arrives(threads, taking, MARK)
  })
}

for (const [name, taking] of Object.entries(TAKING)) {
  inRust(`${name} is over before a stop in its last exchange puts it to sleep`, async () => {
    const threads = begin(true)
    const { a } = threads
    const { program } = a
    const { kernel, signals } = system.other
    const { pid, slot } = program.seat.proc
    await mapped(threads, PATH)
    const oldFlags = (): number | undefined => {
      const map = program.maps.find((each) => program.field(each, MemoryMap.Address) === BASE)
      return map && program.field(map, MemoryMap.Flags)
    }
    program.before = function* () {
      yield* a.turns.before()
      signals.kill(pid, Signal.STOP)
    }
    const inSleep: (number | undefined)[] = []
    program.hooks.sleep = () => {
      if (!kernel.isStopped(slot)) return
      inSleep.push(oldFlags())
      signals.kill(pid, Signal.CONT)
    }
    store(threads, MARK)
    expect(await program.request(taking.request)).toBe(0)
    // The next call makes up for it.
    expect(await program.nextCall()).toBe(0)
    expect(inSleep).toEqual([taking.copy === BASE ? taking.flags : undefined])
    arrives(threads, taking, MARK)
  })

  for (const place of ["its exchange", "its exchange and its end by turns"])
    inRust(`${name} ends although others always keep ${place} waiting`, async () => {
      const threads = begin()
      const { a, peer } = threads
      const { program } = a
      await mapped(threads, PATH)
      const part = program.field(program.maps[0]!, MemoryMap.Part)
      let exchanges = 0
      let isHeld = false
      const hold = (): void => {
        peer.program.busy(part, Busy.Take)
        isHeld = true
      }
      program.before = function* () {
        if (++exchanges > MOST_STEPS) throw new Error("It exchanges for ever")
        const isAtEnd = place !== "its exchange" && exchanges % 2 === 0
        if (!isAtEnd) hold()
        yield* a.turns.before()
        if (isAtEnd) hold()
      }
      // The other program lets go when this one sleeps, and has something new in its next call.
      program.hooks.sleep = () => {
        if (!isHeld) return
        peer.program.busy(part, Busy.Release)
        isHeld = false
        peer.program.bytes[BASE + OTHERS]!++
        call(peer)
      }
      store(threads, MARK)
      expect(await program.request(taking.request)).toBe(0)
      expect(exchanges).toBe(MOST_EXCHANGES)
      arrives(threads, taking, MARK)
    })
}

/** Only this one can wait for the disk. The others change parts that are full already. */
inRust("a remap to another place brings a store from while it waits for the disk", async () => {
  const volume = new Volume()
  const { h, disk, core, at } = volume
  const fd = h.open(PATH, CREATE)
  for (const from of [0, PAGE]) expect(writeAt(h, fd, from, fillText(h, "cold"))).toBe(0)
  expect(disk.commit()).toBe(0)
  for (let i = 0; i < 3; i++) core.letPagesGo(0, at.pages, at.pages)
  const served = async <T>(asked: Promise<T>): Promise<T> => {
    let isOver = false
    void asked.finally(() => (isOver = true)).catch(() => {})
    while (!isOver) {
      disk.serveLoads()
      await turn()
    }
    return asked
  }
  system = new System(h.world)
  const threads = threadsOf(system)
  const { program } = threads.a
  await served(mapped(threads, PATH))
  const { asked } = await asleep(program, () => program.request(move))
  store(threads, MARK)
  await turn()
  expect(await served(asked)).toBe(0)
  arrives(threads, TAKING["a remap to another place"]!, MARK)
  expect(Array.from(program.copyOf(MOVED + PAGE, 4))).toEqual(Array.from(Buffer.from("cold")))
})

/** The range is in the same parts as before, so the mapping stays and nobody has to do anything. */
inRust("a remap in place drops no copy, and does not wait", async () => {
  const threads = begin()
  const { a } = threads
  const { program } = a
  await mapped(threads, PATH)
  const { maps, sleeps, loads } = program
  store(threads, MARK)
  const inPlace = { ...old, ...FIRST, op: Operation.Remap }
  expect(await program.request(inPlace)).toBe(0)
  expect(program.output[4]).toBe(0)
  expect([program.maps, program.sleeps, program.loads]).toEqual([maps, sleeps, loads])
  expect(program.bytes[BASE + AT]).toBe(MARK)
  call(a)
  const flags = Filled | Write | MayWrite | Last
  arrives(threads, { request: move, copy: BASE, flags }, MARK)
})
