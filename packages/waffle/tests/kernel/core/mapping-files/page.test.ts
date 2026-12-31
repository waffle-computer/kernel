import "../../../../kernel/core-install.ts"
import { afterAll, expect, test } from "bun:test"
import { EBADF, EINVAL, EIO } from "../../../../core/control/errno.ts"
import { BLOCK } from "../../../../kernel/abi/calls.ts"
import { Access, Whence } from "../../../../kernel/abi/wire.ts"
import { AREA } from "../../../../kernel/core/area.ts"
import { AS_ITSELF, AT_POSITION, PAGE_ITSELF, type PageCall } from "../../../../kernel/core/page.ts"
import { PageFilesInRust } from "../../../../kernel/core/page-files-in-rust.ts"
import { ActsAs, Answer } from "../../../../kernel/core/shared-numbers.ts"
import { ROOM_TRIES, Head, PAGE_WORDS, STEP_LOOKS } from "../../../../kernel/tables/store.ts"
import { Busy, Pages, PartState } from "../../../../kernel/shared-memory/calls.ts"
import { OpenFlag } from "../../../../kernel/tables/files.ts"
import { LockTaken } from "../../../../kernel/tables/lock.ts"
import { Hand } from "../../../../../../lab/combined/core/cases.ts"
import { chooseForFile } from "../../scene.ts"
import { Core } from "../builds.ts"
import { CREATE, Volume } from "../disk-volume.ts"
import { File, heldOff, PATH } from "../mapping-pages/file.ts"
import { bytesOf, fillText, readAt, resize, writeAt } from "../programs.ts"
import { coldFile, coldPages, evict, HOME, LATER, PAGE, PART, REST, SIZE, tick } from "./shared.ts"
import { never, PageSide } from "./page-side.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
const text = (value: string): number[] => Array.from(new TextEncoder().encode(value))

inRust("the page reads all of a file across the part and its ordinary rest", () => {
  const p = new PageSide()
  const into = new Uint8Array(SIZE + 10)
  expect(p.page.read(p.slot, p.fd, into, 0)).toBe(SIZE)
  expect(into.subarray(0, PART).every((byte) => byte === HOME)).toBe(true)
  expect(Array.from(into.subarray(PART, PART + REST.length))).toEqual(text(REST))
  expect(p.page.read(p.slot, p.fd, into.subarray(0, 6), PART - 2)).toBe(6)
  expect(Array.from(into.subarray(0, 6))).toEqual([HOME, HOME].concat(text(REST).slice(0, 4)))
  p.file.free()
})

inRust("a read of the page that has to wait is made again as a whole", async () => {
  const p = new PageSide()
  p.file.busy(Busy.Take)
  const into = new Uint8Array(4)
  expect(p.page.read(p.slot, p.fd, into, 0)).toBe(BLOCK)
  // What is before the part is an answer of its own.
  setTimeout(() => p.file.busy(Busy.Release), 5)
  expect(await p.turn(() => p.page.read(p.slot, p.fd, into, 0)!)).toBe(4)
  expect(Array.from(into)).toEqual([HOME, HOME, HOME, HOME])
  p.file.free()
})

/** The page has no part of a write that it has not been told of, and no pages that it no longer writes. */
async function writeAll(p: PageSide, bytes: Uint8Array, place: number): Promise<number[]> {
  const counts: number[] = []
  for (let at = 0; at < bytes.length;) {
    const to = place === AT_POSITION ? place : place + at
    const rest = bytes.subarray(at)
    const count = await p.turn(() => p.page.writeLong(p.slot, p.fd, rest, to, AS_ITSELF)!)
    expect(count).toBeGreaterThan(0)
    counts.push(count)
    at += count
    if (place === AT_POSITION) expect(p.position).toBe(at)
  }
  return counts
}

for (const place of [0, AT_POSITION]) {
  const where = place === AT_POSITION ? "at the position" : "at a place"
  inRust(`a long write ${where} goes on behind the part without a gap`, async () => {
    const p = new PageSide()
    const free = p.file.h.head(Head.PAGES_LEFT)
    const bytes = Uint8Array.from({ length: SIZE }, (_, i) => i % 251)
    const counts = await writeAll(p, bytes, place)
    expect(counts.length).toBeGreaterThan(1)
    expect(p.file.home).toEqual(bytes.slice(0, PART))
    expect(p.raised).toBe(PART / AREA.STAGE_BYTES)
    expect(p.file.marks.every((mark) => mark > 0n)).toBe(true)
    const { h, fd } = p.file
    expect(readAt(h, fd, PART, 3 * PAGE)).toBe(0)
    expect(bytesOf(h)).toEqual(bytes.slice(PART))
    expect(h.look(PATH).size).toBe(SIZE)
    // The part keeps its pages for a save, and the rest had some already.
    expect(free - h.head(Head.PAGES_LEFT)).toBeLessThanOrEqual(PART / PAGE + 2)
    p.file.free()
  })
}

inRust("a long write that waits for the part gives its pages back and is made once", async () => {
  const p = new PageSide()
  const { h } = p.file
  const bytes = new Uint8Array(3 * PAGE).fill(7)
  p.file.busy(Busy.Take)
  const free = h.head(Head.PAGES_LEFT)
  expect(p.page.writeLong(p.slot, p.fd, bytes, 0, AS_ITSELF)).toBe(BLOCK)
  expect(h.head(Head.PAGES_LEFT)).toBe(free)
  setTimeout(() => p.file.busy(Busy.Release), 5)
  const write = () => p.page.writeLong(p.slot, p.fd, bytes, 0, AS_ITSELF)!
  expect(await p.turn(write)).toBe(AREA.STAGE_BYTES)
  expect(p.raised).toBe(1)
  expect(p.file.home[AREA.STAGE_BYTES]).toBe(HOME)
  p.file.free()
})

/** Somebody takes the lock after each write at the position, before the page can move that back. */
function withLateLock(p: PageSide): { take(isTaken: boolean): void } {
  const core = p.page.needed
  // With a second descriptor the position belongs to both, so moving it needs the lock.
  expect(core.dup(p.slot, p.fd, 0, false, false)).toBeGreaterThan(p.fd)
  const seek = core.kernel.seek as (...given: unknown[]) => bigint
  let isTaken = true
  const kernel = {
    ...core.kernel,
    seek: (...given: unknown[]) =>
      isTaken ? heldOff(p.file.h, () => seek(...given)) : seek(...given),
  }
  Object.assign(core, { kernel })
  const { around } = core
  const awaitLock = around.awaitLock.bind(around)
  around.awaitLock = () => {
    if (isTaken) throw new LockTaken("seek")
    awaitLock()
  }
  return { take: (now) => void (isTaken = now) }
}
inRust("a lock that is taken right after the write doesn't make it a second time", () => {
  const p = new PageSide()
  const bytes = new Uint8Array(3 * PAGE).fill(7)
  const lock = withLateLock(p)
  const write = () => p.page.writeLong(p.slot, p.fd, bytes, AT_POSITION, AS_ITSELF)
  expect(write).toThrow(LockTaken)
  lock.take(false)
  expect(write()).toBe(AREA.STAGE_BYTES)
  expect(p.raised).toBe(1)
  expect(p.position).toBe(AREA.STAGE_BYTES)
  p.file.free()
})

inRust(
  "a write of the page whose publication fails isn't made again, and leaves the part free",
  () => {
    const p = new PageSide()
    const error = new Error("no note")
    p.beforeRaise = () => {
      throw error
    }
    const before = p.file.home.slice()
    const bytes = new Uint8Array(3 * PAGE).fill(7)
    expect(() => p.page.writeLong(p.slot, p.fd, bytes, 0, AS_ITSELF)).toThrow(error)
    expect(p.raised).toBe(0)
    expect(p.file.home).toEqual(before)
    p.file.free()
  },
)

inRust("the next long write is a new one, also when nobody came back for the last", () => {
  const p = new PageSide()
  const lock = withLateLock(p)
  const write = (byte: number) => {
    const bytes = new Uint8Array(3 * PAGE).fill(byte)
    return p.page.writeLong(p.slot, p.fd, bytes, AT_POSITION, AS_ITSELF)
  }
  expect(() => write(7)).toThrow(LockTaken)
  p.page.over()
  lock.take(false)
  const { position } = p
  expect(write(8)).toBe(AREA.STAGE_BYTES)
  expect(p.raised).toBe(2)
  expect(Array.from(p.file.home.subarray(position, position + 2))).toEqual([8, 8])
  p.file.free()
})

inRust("a long write that fails after it has got pages gives them back", async () => {
  const { file, volume } = coldFile()
  const p = new PageSide(file)
  p.serveDisk(volume)
  await p.visit(PART, 1)
  file.h.world.store[Head.DISK_GONE] = 1
  const free = file.h.head(Head.PAGES_LEFT)
  const bytes = new Uint8Array(3 * PAGE)
  expect(p.page.writeLong(p.slot, p.fd, bytes, 0, AS_ITSELF)).toBe(-EIO)
  expect(file.h.head(Head.PAGES_LEFT)).toBe(free)
  file.free()
})

inRust("a turn that ends without its long write gives the pages back", () => {
  const p = new PageSide()
  const { h } = p.file
  const free = h.head(Head.PAGES_LEFT)
  const { mutex } = h.other.kernel
  // Somebody has the lock when the page has its pages and looks for the part.
  p.beforeGet = () => void mutex.tryTake()
  const bytes = new Uint8Array(3 * PAGE)
  const write = () => p.page.writeLong(p.slot, p.fd, bytes, 0, AS_ITSELF)
  expect(write).toThrow(LockTaken)
  p.beforeGet = () => {}
  p.page.over()
  expect(h.head(Head.PAGES_LEFT)).toBeLessThan(free)
  mutex.drop()
  p.page.over()
  expect(h.head(Head.PAGES_LEFT)).toBe(free)
  expect(p.raised).toBe(0)
  p.file.free()
})

for (const isShared of [false, true]) {
  const whose = isShared ? "that others can move" : "of its own"
  inRust(`a short write of the page over the end of a part, at a position ${whose}`, () => {
    const p = new PageSide()
    const { h } = p.file
    const files = new PageFilesInRust(p.page)
    const how = { acts: ActsAs.Itself }
    const handle = files.open(PATH, OpenFlag.READ | OpenFlag.WRITE, 0, how)!
    expect(handle).toBeGreaterThan(0)
    const { fd } = files.descriptorOf(handle)!
    const dup: PageCall = (_, core, slot) => core.dup(slot, fd, 0, false, false)!
    if (isShared) expect(p.page.make(PAGE_ITSELF, dup)).toBeGreaterThan(fd)
    const position = (): number => files.seek(handle, 0, Whence.CUR)!
    expect(files.seek(handle, PART - 4, Whence.SET)).toBe(PART - 4)
    const bytes = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8])
    // One step for each answer. So a lock or a wait that comes in between is before a new call.
    expect(files.write(handle, bytes)).toBe(4)
    expect(position()).toBe(PART)
    expect(() => heldOff(h, () => files.write(handle, bytes.subarray(4)))).toThrow(LockTaken)
    expect(position()).toBe(PART)
    expect(files.write(handle, bytes.subarray(4))).toBe(4)
    expect(position()).toBe(PART + 4)
    expect(Array.from(p.file.home.subarray(PART - 5))).toEqual([HOME, 1, 2, 3, 4])
    expect(readAt(h, p.file.fd, PART, 6)).toBe(0)
    expect(Array.from(bytesOf(h))).toEqual([5, 6, 7, 8].concat(text(REST).slice(4, 6)))
    expect(p.raised).toBe(1)

    expect(files.seek(handle, PART - 4, Whence.SET)).toBe(PART - 4)
    p.file.busy(Busy.Take)
    expect(files.write(handle, bytes)).toBe(BLOCK)
    expect(position()).toBe(PART - 4)
    p.file.busy(Busy.Release)
    expect(files.write(handle, bytes, PART - 4)).toBe(4)
    expect(position()).toBe(PART - 4)
    expect(files.write(handle, bytes.subarray(0, 0))).toBe(0)
    p.file.free()
  })
}

inRust("the page empties a long mapped file at once", () => {
  const h = new Hand(false)
  const fd = h.open(PATH, CREATE)
  // More places than one step looks at, with a page in each map of them.
  const size = 2 * STEP_LOOKS * PAGE
  expect(resize(h, fd, size)).toBe(0)
  for (let at = size - PAGE; at > 0; at -= PAGE_WORDS * PAGE)
    expect(writeAt(h, fd, at, fillText(h, "far"))).toBe(0)
  const file = new File(h, fd)
  file.run(Pages.Load)
  file.home.fill(HOME)
  const p = new PageSide(file)
  const core = p.page.needed
  const { kernel } = core
  const { truncate } = kernel as unknown as Record<string, (...words: unknown[]) => bigint>
  let calls = 0
  const counted = (...words: unknown[]): bigint => {
    calls++
    return truncate!(...words)
  }
  Object.assign(core, { kernel: { ...kernel, truncate: counted } })
  expect(p.page.truncate(p.slot, p.fd, 0, AS_ITSELF)).toBe(0)
  Object.assign(core, { kernel })
  // The first one only asks for the part. The page takes all steps in one hold of the lock.
  expect(calls).toBe(2)
  expect(h.look(PATH).size).toBe(0)
  expect(file.home.every((byte) => byte === 0)).toBe(true)
  file.free()
})

inRust(
  "a visit shows home under Busy, ordinary pages, and never more than was asked for",
  async () => {
    const p = new PageSide()
    p.file.home.set([1, 2, 3, 4], 100)
    expect(await p.visit(100, 4)).toEqual({ size: SIZE, shown: [[1, 2, 3, 4]] })
    const long = await p.visit(PART - 5, 256 * 1024)
    expect(long.shown).toEqual([Array.from({ length: 5 }, () => HOME)])
    expect((await p.visit(PART, 6)).shown).toEqual([text(REST).slice(0, 6)])
    expect((await p.visit(PART + 10, 2 * PAGE)).shown[0]!.length).toBe(PAGE - 10)
    expect((await p.visit(SIZE - 3, 100)).shown[0]!.length).toBe(3)
    for (const [offset, length] of [
      [SIZE, 1],
      [SIZE + 5, 100],
      [0, 0],
      [PART, 0],
    ] as const)
      expect(await p.visit(offset, length)).toEqual({ size: SIZE, shown: [] })
    expect(p.turns).toBe(0)
    p.file.free()
  },
)

inRust("a visit refuses what is no place, no length and no file to read", async () => {
  const p = new PageSide()
  for (const [offset, length] of [
    [-1, 1],
    [0.5, 1],
    [2 ** 53, 1],
    [0, -1],
    [0, 256 * 1024 + 1],
  ] as const)
    expect((await p.visit(offset, length)).size).toBe(-EINVAL)
  const copy = (): never => {
    throw new Error("nothing to show")
  }
  const { slot } = p
  expect(await p.visits.visit({ slot, fd: 999 }, 0, 1, never, copy)).toBe(-EBADF)
  const fd = p.opened(PATH, Access.WRITE)
  expect(await p.visits.visit({ slot, fd }, 0, 1, never, copy)).toBe(-EBADF)
})

inRust(
  "a visit needs contents that are in the store, but tells the size without them",
  async () => {
    const p = new PageSide()
    const { slot } = p
    const fd = p.opened(LATER, Access.READ)
    const { size } = p.file.h.look(LATER)
    const shown: number[] = []
    const visit = (length: number): Promise<number> =>
      p.visits.visit({ slot, fd }, 0, length, never, (bytes) => void shown.push(bytes.length))
    expect(await visit(0)).toBe(size)
    expect(await visit(8)).toBe(-EIO)
    expect(shown).toEqual([])
  },
)

inRust("a copy that throws ends the visit with that error and leaves the part free", async () => {
  const p = new PageSide()
  const error = new Error("no texture")
  let copies = 0
  const copy = (): never => {
    copies++
    throw error
  }
  for (const offset of [0, PART]) {
    const visit = p.visits.visit(p, offset, 10, never, copy)
    await expect(visit).rejects.toBe(error)
    p.file.free()
  }
  expect(copies).toBe(2)
})

inRust("two visits wait for Busy at once, and other calls of the page go on", async () => {
  const p = new PageSide()
  p.file.busy(Busy.Take)
  const both = Promise.all([p.visit(0, 1), p.visit(PART - 1, 1)])
  await tick()
  const into = new Uint8Array(REST.length)
  expect(await p.turn(() => p.page.read(p.slot, p.fd, into, PART)!)).toBe(REST.length)
  expect(p.turns).toBe(1)
  p.file.home[0] = 9
  p.file.busy(Busy.Release)
  const [first, second] = await both
  expect(first.shown).toEqual([[9]])
  expect(second.shown).toEqual([[HOME]])
  p.file.free()
})

inRust(
  "a visit that waits goes on after a while in which somebody has the kernel lock",
  async () => {
    const p = new PageSide()
    const { mutex } = p.file.h.other.kernel
    p.isHere = false
    let looks = 0
    p.beforeGet = () => {
      looks++
      // The visit knows that it has to wait, and looks for how long.
      if (looks === 1) expect(mutex.tryTake()).toBe(true)
    }
    const visit = p.visit(0, 1)
    for (let i = 0; i < 5; i++) await tick()
    p.isHere = true
    mutex.drop()
    expect((await visit).shown).toEqual([[HOME]])
    expect(p.turns).toBe(0)
    p.file.free()
  },
)

inRust("a visit ends with the reason of its signal, whatever it waits for", async () => {
  const reason = new Error("not needed")
  const waits: readonly ((p: PageSide) => void)[] = [
    (p) => p.file.busy(Busy.Take),
    (p) => (p.isHere = false),
  ]
  for (const wait of waits) {
    const p = new PageSide()
    wait(p)
    const stop = new AbortController()
    const visit = p.visit(0, 1, stop.signal)
    await tick()
    stop.abort(reason)
    await expect(visit).rejects.toBe(reason)
    expect(p.turns).toBe(0)
  }
  const { file, volume } = coldFile()
  const p = new PageSide(file)
  const stop = new AbortController()
  p.between = () => stop.abort(reason)
  await expect(p.visit(0, 1, stop.signal)).rejects.toBe(reason)
  await expect(p.visit(0, 1, stop.signal)).rejects.toBe(reason)
  file.free()
  // The row of the page's disk calls goes on.
  p.serveDisk(volume)
  expect((await p.visit(5 * PAGE, 4)).shown).toEqual([text("cold")])
})

inRust("a visit fills the part and brings ordinary pages from the disk, in turns", async () => {
  const { file, volume } = coldFile()
  const p = new PageSide(file)
  p.serveDisk(volume)
  expect((await p.visit(PART, REST.length)).shown).toEqual([text(REST)])
  expect(file.snapshot(PartState.Ready).filled).toBe(0)
  expect((await p.visit(5 * PAGE, 4)).shown).toEqual([text("cold")])
  expect(file.snapshot().filled).toBe(4)
  expect(p.turns).toBeGreaterThan(1)
  // From now on it needs neither.
  const { turns } = p
  await p.visit(0, 1)
  await p.visit(PART, 1)
  expect(p.turns).toBe(turns)
  file.free()
})

inRust("one visit can bring more pages from the disk than one call may ask for", async () => {
  const bytes = 10 * PART
  expect(bytes / (2 * PAGE)).toBeGreaterThan(ROOM_TRIES)
  const { file, volume } = coldPages(bytes)
  const p = new PageSide(file)
  p.serveDisk(volume)
  const { size, shown } = await p.visit(bytes - 2 * PAGE, 4)
  expect(size).toBe(bytes)
  expect(shown).toEqual([text("cold")])
  file.free()
})

inRust(
  "visits of a long cold file ask the disk once for each run of pages that lie together there",
  async () => {
    const volume = new Volume()
    const { h } = volume
    const fd = h.open(PATH, CREATE)
    const last = 5 * PART - PAGE
    for (let at = 0; at <= last; at += PAGE) expect(writeAt(h, fd, at, fillText(h, "cold"))).toBe(0)
    expect(volume.disk.commit()).toBe(0)
    evict(volume)
    const p = new PageSide(new File(h, fd))
    p.serveDisk(volume)
    const size = last + "cold".length
    for (let at = PART; at < size; at += PAGE) {
      const seen = await p.visit(at, size - at)
      expect(seen.size).toBe(size)
      expect(seen.shown[0]!.slice(0, 4)).toEqual(text("cold"))
    }
    // This one lies in two runs. Without that, each of the 64 pages would be a question of its own.
    expect(p.turns).toBeLessThanOrEqual(2)
    p.file.free()
  },
)

inRust("a lost disk fails only the visits that need it", async () => {
  const { file, volume } = coldFile()
  const p = new PageSide(file)
  p.serveDisk(volume)
  await p.visit(PART, 1)
  file.h.world.store[Head.DISK_GONE] = 1
  expect((await p.visit(PART, 4)).shown).toEqual([text(REST).slice(0, 4)])
  expect(await p.visit(0, 0)).toEqual({ size: SIZE, shown: [] })
  expect(await p.visit(0, 1)).toEqual({ size: -EIO, shown: [] })
  file.free()
})

inRust("a visit sees a cut that came while it waited", async () => {
  const p = new PageSide()
  p.file.busy(Busy.Take)
  const visit = p.visit(PART, 4)
  const held = p.visit(100, 4)
  await tick()
  const { h, fd, program } = p.file
  const truncate = program.core.kernel.truncate as (...given: (number | bigint)[]) => bigint
  expect(Number(truncate(program.caller, fd, 50n, 1) >> 32n)).not.toBe(Answer.BUSY)
  expect(h.look(PATH).size).toBe(50)
  p.file.busy(Busy.Release)
  expect((await visit).size).toBe(SIZE)
  expect(await held).toEqual({ size: 50, shown: [] })
  p.file.free()
})
