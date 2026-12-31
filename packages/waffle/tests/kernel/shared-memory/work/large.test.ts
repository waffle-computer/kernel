/** Mappings of 2 GiB and more, which JavaScript gets as a negative i32 from the bridge. The kernel
 * admits them as it does in a program with so much memory. Neither the memory nor the buffers exist. */
import "../../../../kernel/core-install.ts"
import { afterAll, afterEach, expect, test } from "bun:test"
import { MemoryMap, MemoryPart } from "../../../../kernel/tables/regions.ts"
import { MapFlag } from "../../../../kernel/shared-memory/calls.ts"
import { StoreNotes } from "../../../../kernel/shared-memory/exchange/contract.ts"
import { Errno } from "../../../../kernel/tables/layout.ts"
import { Core } from "../../core/builds.ts"
import { FREE, mapAt, Operation, PAGE, partAt, READ } from "../../core/mapping-fixture.ts"
import { chooseForFile } from "../../scene.ts"
import { type Program, System } from "./system.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
const PATH = "/open/large"
/** The most that a program's memory can have. */
const MOST_PAGES = 61_440
const GIB = 2 ** 30
const FIRST = 2 * PAGE
const SECOND = FIRST + GIB
const PIECE = StoreNotes.piece
const LOST = "A mapping has lost some of its parts"
const { Filled, MayWrite, Last } = MapFlag
/** An allocation, by the sizes of its parts. */
const SIZES: readonly (readonly number[])[] = [
  [2 * GIB - PAGE],
  [2 * GIB],
  [GIB, GIB],
  [GIB, GIB + PAGE],
  [3.5 * GIB],
]
const sum = (sizes: readonly number[]): number => sizes.reduce((all, one) => all + one, 0)

let system: System
afterEach(() => system.page.leave()(true))

const partOf = (program: Program, map: number): number => program.field(map, MemoryMap.Part)
const partsOf = (program: Program): number[] => program.maps.map((map) => partOf(program, map))

interface Large {
  readonly a: Program
  readonly fd: number
  /** The copies that were filled, with their sizes. */
  readonly filled: [copy: number, bytes: number][]
  /** What the page says of the parts that wait for it. */
  settle(isRefused?: boolean): void
}
function large(): Large {
  system = new System()
  system.world.root.put(PATH, Uint8Array.of(1), 0o666)
  const a = system.program(system.world, MOST_PAGES)
  const filled: Large["filled"] = []
  const homes = new Map<number, SharedArrayBuffer>()
  const settle = (isRefused = false): void => {
    for (const part of partsOf(a)) {
      if (homes.has(part)) continue
      system.describe(a, part, isRefused)
      homes.set(part, new SharedArrayBuffer(0))
    }
  }
  a.hooks.load = settle
  a.hooks.buffer = (part) => homes.get(part)
  a.hooks.request = () => {
    throw new Error("Nobody has to ask for these buffers")
  }
  a.hooks.fill = ({ copy, twin, bytes }) => {
    expect(twin).toBe(0)
    filled.push([copy, bytes])
  }
  return { a, fd: a.open(PATH), filled, settle }
}
const mapping = (fd: number, length: number, copy: number) => ({
  fd,
  length,
  copy,
  capacity: length,
  prot: READ,
})
/** An allocation with these parts. Of two parts the first one is mapped alone before, or there would be one. */
async function mapped({ a, fd, filled }: Large, sizes: readonly number[]): Promise<number> {
  const [first] = sizes
  expect(await a.request(mapping(fd, first!, FIRST))).toBe(0)
  if (sizes.length === 1) return FIRST
  filled.length = 0
  expect(await a.request(mapping(fd, sum(sizes), SECOND))).toBe(0)
  return SECOND
}
const syncing = (old: number, oldLength: number) => ({
  op: Operation.Sync,
  length: 0,
  prot: 0,
  old,
  oldLength,
})
const isIdle = ({ world, maps }: Program): boolean =>
  maps.every((map) => (world.words[mapAt(map) + MemoryMap.Flags]! & MapFlag.Changing) === 0)

for (const sizes of SIZES) {
  const bytes = sum(sizes)
  inRust(`${bytes} bytes in ${sizes.length} parts are mapped, and saved`, async () => {
    const scene = large()
    const { a, filled } = scene
    const at = await mapped(scene, sizes)
    expect(a.output[0]).toBe(bytes)
    const copies = sizes.map((size, i) => [at + sum(sizes.slice(0, i)), size])
    expect(filled).toEqual(copies as Large["filled"])
    const maps = a.maps.slice(0, sizes.length)
    const flags = maps.map((map) => a.field(map, MemoryMap.Flags))
    const expected = sizes.map(() => Filled | MayWrite)
    expected[sizes.length - 1]! |= Last
    expect(flags).toEqual(expected)
    expect(await a.request(syncing(at, bytes))).toBe(0)
    expect(a.saved).toEqual(maps.map((map) => partOf(a, map)))
    expect(isIdle(a)).toBe(true)
  })
}

inRust("a large mapping is taken back when one of its parts gets no buffer", async () => {
  const scene = large()
  const { a, fd, filled, settle } = scene
  await mapped(scene, [GIB])
  const before = a.maps
  filled.length = 0
  a.hooks.load = () => settle(true)
  expect(await a.request(mapping(fd, 2 * GIB, SECOND))).toBe(Errno.NOMEM)
  expect(filled).toEqual([])
  expect(a.maps).toEqual(before)
  expect(isIdle(a)).toBe(true)
  expect(a.sweeps).toBe(1)
})

inRust("a large mapping stays when one of its parts can't be saved", async () => {
  const scene = large()
  const { a } = scene
  const at = await mapped(scene, [GIB, GIB])
  const { maps } = a
  const [first, second] = partsOf(a)
  a.save = function* (_caller, part) {
    yield { turn: true }
    return part === second ? Errno.IO : 0
  }
  expect(await a.request(syncing(at, 2 * GIB))).toBe(Errno.IO)
  expect(a.saved).toEqual([first!, second!])
  expect(a.maps).toEqual(maps)
  expect(isIdle(a)).toBe(true)
})

/** The size is still compared with the rows, in both directions. */
for (const [what, pieces] of [
  ["less", GIB / PIECE],
  ["more", (2 * GIB + PAGE) / PIECE],
] as const) {
  inRust(`rows with ${what} than the whole size end the program`, async () => {
    const scene = large()
    const { a, fd, filled, settle } = scene
    a.hooks.load = () => {
      settle()
      a.world.words[partAt(partsOf(a)[0]!) + MemoryPart.Pieces] = pieces
    }
    await expect(a.request(mapping(fd, 2 * GIB, FIRST))).rejects.toThrow(LOST)
    expect(filled).toEqual([])
    expect(a.world.words[partAt(partsOf(a)[0]!) + MemoryPart.Busy]).toBe(FREE)
  })
}
