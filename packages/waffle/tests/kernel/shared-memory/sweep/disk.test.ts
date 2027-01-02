import { afterAll, afterEach, expect, spyOn, test } from "bun:test"
import { ENOSPC } from "../../../../core/control/errno.ts"
import { Answer } from "../../../../kernel/core.ts"
import { DiskSweep } from "../../../../kernel/shared-memory/sweep/disk.ts"
import type { MappedStorage } from "../../../../kernel/shared-memory/sweep/worker.ts"
import { mappedStorage } from "../../../../kernel/shared-memory/sweep/worker.ts"
import { pause } from "../../../../kernel/shared-memory/delivery/mail.ts"
import type { Steps } from "../../../../kernel/shared-memory/sweep/steps.ts"
import { Busy } from "../../../../kernel/shared-memory/calls.ts"
import { DISK_OWNER } from "../../../../kernel/tables/layout.ts"
import { Head } from "../../../../kernel/tables/store.ts"
import { chooseForFile } from "../../scene.ts"
import { type Mapping, PAGE, PartState, PIECE, type Scene, STORE_PAGE, until } from "./fixture.ts"
import { OTHER, PATH, Stored } from "./stored.ts"

await chooseForFile(afterAll)
/** More pages than the volume keeps in memory. */
const LARGE = 20 * PAGE
const EIO = 29
const NO_WAIT_MS = 1
/** A part that somebody holds is looked at every 10 ms. */
const SOME_LOOKS_MS = 100
const FEW = 5
/** Whoever waits looks less often whether its limit is over. */
const FEW_LOOKS = 100
/** So many looks bring the limit to its end for whoever goes round in circles, where no timer runs. */
const LIMIT_LOOKS = 1000
let scene: Scene
afterEach(() => scene?.end())
function storedVolume(): Stored {
  const stored = new Stored()
  scene = stored.scene
  return stored
}

/**
 * Calls `work` with a limit that can't be over before it waits, however slow this machine is: no time goes by while it works at a
 * stretch, except a little with each look at the clock. And it has to wait, not to look again and again.
 */
async function limited<T>(limitMs: number, work: (limitMs: number) => Promise<T>): Promise<T> {
  let now = performance.now()
  let looks = 0
  const clock = spyOn(performance, "now").mockImplementation(() => {
    looks++
    return (now += limitMs / LIMIT_LOOKS)
  })
  const timer = setTimeout(() => (now += limitMs), limitMs)
  try {
    const result = await work(limitMs)
    expect(looks).toBeLessThan(FEW_LOOKS)
    return result
  } finally {
    clearTimeout(timer)
    clock.mockRestore()
  }
}

/** Drives `msync` in a program's Worker, while the disk's loop takes a turn at each wait for it. */
async function sync(stored: Stored, storage: MappedStorage, part: number): Promise<number> {
  const steps: Steps<number> = storage.save(scene.caller, part)
  let sleeps = 0
  for (let state = steps.next(); ; state = steps.next()) {
    if (state.done) {
      expect(sleeps).toBeGreaterThan(0)
      return state.value
    }
    const wait = state.value
    if ("seen" in wait) {
      sleeps++
      await stored.commit()
    } else if ("settles" in wait) {
      stored.disk.serveLoads()
      await wait.settles
    } else if (!("turn" in wait)) throw new Error("waits for a buffer that it has")
  }
}

test("a sync has the mapped bytes, and the next mount finds them", async () => {
  const stored = storedVolume()
  const fd = await stored.cold(PAGE)
  const mapping = await scene.map(fd)
  scene.write(mapping.part, 5, 50)
  expect(stored.sweep.isDirty).toBe(true)
  expect(await stored.commit()).toBe(0)
  expect(stored.sweep.isDirty).toBe(false)
  expect(stored.saved(5)).toBe(50)
  // A second one has nothing new, and what comes after it isn't lost either.
  scene.write(mapping.part, 6, 60)
  scene.unmap(mapping)
  mappedStorage(scene.core, scene.program).sweep()
  expect(scene.state(mapping.part)).toBe(PartState.Full)
  expect(stored.sweep.hasUnmapped).toBe(true)
  await stored.sweep.sweep(Infinity)
  await stored.sweep.sweep(Infinity)
  await scene.isBack()
  expect(await stored.commit()).toBe(0)
  expect(stored.saved(6)).toBe(60)
  expect(stored.failures).toEqual([])
})

test("msync answers once the disk has the bytes, also of pages that had left memory", async () => {
  const stored = storedVolume()
  const fd = await stored.cold(PAGE)
  const mapping = await scene.map(fd)
  stored.evict()
  scene.write(mapping.part, PIECE + 1, 70)
  const storage = mappedStorage(scene.core, scene.program)
  expect(await sync(stored, storage, mapping.part)).toBe(0)
  expect(stored.saved(PIECE + 1)).toBe(70)
  expect(stored.saved(PIECE + 2)).toBe(1)
  scene.unmap(mapping)
  storage.sweep()
  await scene.isBack()
})

test("a Worker leaves the last bytes of a stored file to the disk and wakes it", async () => {
  const stored = storedVolume()
  const fd = await stored.cold(PAGE)
  const mapping = await scene.map(fd)
  scene.write(mapping.part, 2, 80)
  scene.unmap(mapping)
  const wake = Atomics.load(stored.words, Head.DISK_WAKE)
  mappedStorage(scene.core, scene.program).sweep()
  expect(Atomics.load(stored.words, Head.DISK_WAKE)).not.toBe(wake)
  expect(scene.isDirty(mapping.part)).toBe(true)
  await stored.sweep.sweep(Infinity)
  await scene.isBack()
  expect(await stored.commit()).toBe(0)
  expect(stored.saved(2)).toBe(80)
})

test("a mapping larger than the memory for pages is saved whole", async () => {
  const stored = storedVolume()
  const fd = await stored.cold(LARGE)
  expect(LARGE / STORE_PAGE).toBeGreaterThan(stored.volume.at.pages)
  const mapping = await scene.map(fd, LARGE)
  stored.writeAll(mapping, 90)
  scene.unmap(mapping)
  await stored.sweep.sweep(Infinity)
  await scene.isBack()
  expect(await stored.commit()).toBe(0)
  const { saved } = stored
  for (let at = 0; at < LARGE; at += PIECE) expect([saved(at), saved(at + 1)]).toEqual([90, 1])
})

test("where the disk may not write, a save says that it isn't done, and loses nothing", async () => {
  const stored = storedVolume()
  const fd = await stored.cold(LARGE)
  const mapping = await scene.map(fd, LARGE)
  stored.writeAll(mapping, 91)
  stored.evict()
  const { want } = stored
  expect(stored.sweep.saveNow(want)).toBeUndefined()
  expect(stored.sweep.isDirty).toBe(true)
  expect(await stored.commit()).toBe(0)
  expect(stored.sweep.saveNow(want)).toEqual({ want, errno: 0 })
  const { saved } = stored
  for (let at = 0; at < LARGE; at += PIECE) expect(saved(at)).toBe(91)
  scene.unmap(mapping)
  mappedStorage(scene.core, scene.program).sweep()
  await scene.isBack()
})

test("a save that takes too long ends without holding the buffer", async () => {
  const stored = storedVolume()
  const fd = await stored.cold(PAGE)
  const mapping = await scene.map(fd)
  const { part } = mapping
  scene.write(part, 0, 92)
  const { want } = stored
  // The page never answers: the disk Worker's own buffer is gone.
  const deaf = { get: () => undefined, request: () => new Promise<number>(() => {}), leaving() {} }
  const core = scene.forWorker(DISK_OWNER)
  const late = new DiskSweep(core, stored.loader, deaf, () => {})
  expect(await limited(NO_WAIT_MS, (ms) => late.save(want, ms))).toBeUndefined()
  expect(scene.isDirty(part)).toBe(true)
  expect(await stored.commit()).toBe(0)
  expect(stored.saved(0)).toBe(92)
  scene.unmap(mapping)
  mappedStorage(scene.core, scene.program).sweep()
  await scene.isBack()
})

test("a page that cannot be read is no saved one, and the next try can work", async () => {
  const stored = storedVolume()
  const fd = await stored.cold(PAGE)
  const mapping = await scene.map(fd)
  stored.evict()
  scene.write(mapping.part, 2 * PIECE + 1, 93)
  const core = scene.forWorker(DISK_OWNER)
  const failing = { ...stored.loader, load: () => -EIO }
  const told: unknown[] = []
  const homes = { get: (id: number) => scene.program.get(id), request: async () => 0, leaving() {} }
  const broken = new DiskSweep(core, failing, homes, (error) => told.push(error))
  expect(await broken.save(stored.want)).toEqual({ want: stored.want, errno: EIO })
  // A sync tries again at once, and nobody else does.
  expect([broken.isDirty, broken.isDue]).toEqual([true, false])
  expect(told).toHaveLength(1)
  expect(scene.isDirty(mapping.part)).toBe(true)
  expect(await stored.commit()).toBe(0)
  expect(stored.saved(2 * PIECE + 1)).toBe(93)
  scene.unmap(mapping)
  mappedStorage(scene.core, scene.program).sweep()
  await scene.isBack()
})

test("after the disk is lost the page saves what it can, says what is lost and frees all", async () => {
  const stored = storedVolume()
  const fd = await stored.cold(PAGE)
  const mapping = await scene.map(fd)
  stored.evict()
  const ino = scene.world.rowOf(PATH)
  expect(stored.disk.load(ino, 0, 1)).toBe(0)
  scene.write(mapping.part, 4, 94)
  scene.write(mapping.part, 2 * PIECE, 95)
  scene.unmap(mapping)
  stored.lose()
  scene.sweep.wake()
  await until("the page has told what is lost", () => scene.errors.length > 0)
  await until("the buffer is free", () => scene.reserved === 0)
  await pause()
  expect(scene.state(mapping.part)).toBe(PartState.None)
  // Where the third piece belongs was only on the disk. The first one needs no more than the row of the file.
  expect(scene.errors).toHaveLength(1)
  expect(String(scene.errors[0])).toContain("4 pages")
  expect(scene.read(fd, 4)).toBe(94)
})

/** Its bytes are in the third piece, whose pages only the lost disk had. The file's row is still here. */
async function mappedWithLostPages(stored: Stored, size: number) {
  const fd = await stored.cold(size)
  const mapping = await scene.map(fd, size)
  stored.evict()
  expect(stored.disk.load(scene.world.rowOf(PATH), 0, 1)).toBe(0)
  scene.write(mapping.part, 4, 94)
  scene.write(mapping.part, 2 * PIECE, 95)
  return { fd, mapping }
}

test("a thread that sleeps on a file of a lost disk holds up its end, and not the page", async () => {
  const stored = storedVolume()
  const { fd, mapping } = await mappedWithLostPages(stored, PAGE)
  const wakeUp = scene.sleepOn(mapping)
  scene.unmap(mapping)
  stored.lose()
  scene.sweep.wake()
  await pause()
  expect(scene.errors).toEqual([])
  expect(scene.state(mapping.part)).toBe(PartState.Full)
  // The thread stores something more, and only then goes on.
  scene.write(mapping.part, 5, 96)
  wakeUp()
  await scene.isFree()
  expect(scene.errors.map(String)).toEqual([expect.stringContaining("4 pages")])
  expect([scene.read(fd, 4), scene.read(fd, 5)]).toEqual([94, 96])
})

test("a file of a lost disk that is mapped again meanwhile is left alone until it is unmapped", async () => {
  const stored = storedVolume()
  const { fd, mapping } = await mappedWithLostPages(stored, LARGE)
  scene.unmap(mapping)
  stored.lose()
  // Its pages are more than the page saves in one go.
  scene.sweep.wake()
  const second = await scene.map(fd, LARGE)
  expect(second.part).toBe(mapping.part)
  await pause(SOME_LOOKS_MS)
  const { retires } = scene
  await pause(SOME_LOOKS_MS)
  expect(scene.retires - retires).toBeLessThan(FEW)
  expect(scene.errors).toEqual([])
  expect(scene.state(second.part)).toBe(PartState.Full)
  scene.write(second.part, 5, 96)
  scene.unmap(second)
  mappedStorage(scene.core, scene.program).sweep()
  await scene.isFree()
  expect(scene.errors.map(String)).toEqual([expect.stringContaining("4 pages")])
  expect([scene.read(fd, 4), scene.read(fd, 5)]).toEqual([94, 96])
})

/** Each file has a byte that only its buffer has. */
async function severalFiles(stored: Stored, paths: readonly string[]): Promise<Mapping[]> {
  const files: Mapping[] = []
  for (const path of paths) {
    const mapping = await scene.map(await stored.cold(PAGE, path))
    scene.write(mapping.part, 7, 100 + mapping.part)
    files.push(mapping)
  }
  return files
}

test("parts that are held wait together, and not the one behind them", async () => {
  const stored = storedVolume()
  const [first, second, last] = await severalFiles(stored, [PATH, OTHER, "/open/last"])
  const held = [first!.part, second!.part]
  for (const part of held) scene.busy(part, Busy.Take)
  const { want } = stored
  expect(await limited(SOME_LOOKS_MS, (ms) => stored.sweep.save(want, ms))).toBeUndefined()
  const { part } = last!
  expect(held.concat(part).map((id) => scene.isDirty(id))).toEqual([true, true, false])
  scene.busy(second!.part, Busy.Release)
  await until("the second one is saved", () => {
    expect(stored.sweep.saveNow(want + 1)).toBeUndefined()
    return !scene.isDirty(second!.part)
  })
  scene.busy(first!.part, Busy.Release)
  expect(await stored.sweep.save(want + 1)).toEqual({ want, errno: 0 })
  expect(stored.sweep.isDirty).toBe(false)
})

test("an unmapped file that is held doesn't keep the others in memory", async () => {
  const stored = storedVolume()
  const [first, second] = await severalFiles(stored, [PATH, OTHER])
  scene.unmap(first!)
  scene.unmap(second!)
  scene.busy(first!.part, Busy.Take)
  await limited(SOME_LOOKS_MS, (ms) => stored.sweep.sweep(ms))
  expect(scene.state(first!.part)).toBe(PartState.Full)
  expect(scene.state(second!.part)).not.toBe(PartState.Full)
  scene.busy(first!.part, Busy.Release)
  await stored.sweep.sweep(Infinity)
  await scene.isBack()
  expect(await stored.commit()).toBe(0)
  expect([stored.saved(7), stored.savedIn(OTHER)(7)]).toEqual([
    100 + first!.part,
    100 + second!.part,
  ])
})

test("a save that isn't through has all of the next file in the same row", async () => {
  const stored = storedVolume()
  const mapping = await scene.map(await stored.cold(LARGE), LARGE)
  stored.writeAll(mapping, 91)
  stored.evict()
  expect(stored.sweep.saveNow(stored.want)).toBeUndefined()
  scene.unmap(mapping)
  await stored.sweep.sweep(Infinity)
  await scene.isBack()
  // Only the disk's own save, so that the one of the mapped file stays as it is.
  expect(stored.disk.commit()).toBe(0)
  stored.evict()
  const next = await scene.map(await stored.cold(LARGE, OTHER), LARGE)
  expect(next.part).toBe(mapping.part)
  stored.writeAll(next, 92)
  expect(await stored.commit()).toBe(0)
  const [saved, savedNext] = [stored.saved, stored.savedIn(OTHER)]
  for (let at = 0; at < LARGE; at += PIECE) expect([saved(at), savedNext(at)]).toEqual([91, 92])
})

/** The disk says how many places it has, and `turn` is one save of the loop for it. No timer runs between two of them. */
function withPlaces() {
  const given: { places: number | undefined } = { places: Infinity }
  const stored = new Stored({ loader: (own) => ({ ...own, placesForMapped: () => given.places }) })
  scene = stored.scene
  const turn = (places: number | undefined) => {
    given.places = places
    const saved = stored.sweep.saveNow(stored.want, true)
    const changed = stored.words[Head.DIRTY_PAGE_COUNT]!
    expect(stored.disk.commit()).toBe(0)
    return { saved, changed }
  }
  return { stored, turn }
}

test("a last save changes as many pages as the disk has places for", async () => {
  const { stored, turn } = withPlaces()
  const mapping = await scene.map(await stored.cold(PAGE))
  expect(stored.disk.commit()).toBe(0)
  stored.writeAll(mapping, 91)
  expect(turn(FEW)).toEqual({ saved: undefined, changed: FEW })
  // Something else is saved first.
  expect(turn(undefined)).toEqual({ saved: undefined, changed: 0 })
  expect(turn(FEW)).toEqual({ saved: undefined, changed: FEW })
  expect(stored.failures).toEqual([])
  const { want } = stored
  expect(turn(0)).toEqual({ saved: { want, errno: ENOSPC }, changed: 0 })
  expect(stored.failures).toHaveLength(1)
  expect(scene.isDirty(mapping.part)).toBe(true)
  // Any other save has no such limit.
  expect(await stored.commit()).toBe(0)
  for (let at = 0; at < PAGE; at += PIECE) expect(stored.saved(at)).toBe(91)
})

test("the first file gets the places of a last save, unless it is held", async () => {
  const { stored, turn } = withPlaces()
  const [held, first, second] = await severalFiles(stored, [PATH, OTHER, "/open/last"])
  for (const one of [first!, second!]) stored.writeAll(one, 91)
  expect(stored.disk.commit()).toBe(0)
  scene.busy(held!.part, Busy.Take)
  const pages = PAGE / STORE_PAGE
  for (let left = pages; left > 0; left -= FEW) turn(FEW)
  expect([held, first, second].map((one) => scene.isDirty(one!.part))).toEqual([true, false, true])
  scene.busy(held!.part, Busy.Release)
  expect(await stored.commit()).toBe(0)
})

/** Each step that comes further may ask again. One that doesn't would ask 64 times and then give up. */
const ASKS_MOST = 10
test("a step that is refused although there was room waits for the disk's next save", async () => {
  let asks = 0
  const stored = new Stored({
    loader: (own) => ({
      ...own,
      // Programs may take the room at once, so this proves nothing.
      savedRoom: () => {
        asks++
        return Answer.DONE
      },
    }),
  })
  scene = stored.scene
  const mapping = await scene.map(await stored.cold(LARGE), LARGE)
  expect(stored.disk.commit()).toBe(0)
  stored.writeAll(mapping, 91)
  const { want } = stored
  let saved = undefined
  for (let turn = 0; !saved && turn < LARGE / STORE_PAGE; turn++) {
    asks = 0
    saved = stored.sweep.saveNow(want, true)
    expect(asks).toBeLessThanOrEqual(ASKS_MOST)
    expect(stored.disk.commit()).toBe(0)
    stored.evict()
  }
  expect(saved).toEqual({ want, errno: 0 })
  expect(stored.failures).toEqual([])
  for (let at = 0; at < LARGE; at += PIECE) expect(stored.saved(at)).toBe(91)
})
