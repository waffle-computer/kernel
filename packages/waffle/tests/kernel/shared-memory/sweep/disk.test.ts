import { afterAll, afterEach, expect, test } from "bun:test"
import { DiskSweep } from "../../../../kernel/shared-memory/sweep/disk.ts"
import type { MappedStorage } from "../../../../kernel/shared-memory/sweep/worker.ts"
import { mappedStorage } from "../../../../kernel/shared-memory/sweep/worker.ts"
import { pause, type Steps } from "../../../../kernel/shared-memory/sweep/steps.ts"
import { DISK_OWNER, Head } from "../../core.ts"
import { Core } from "../../core/builds.ts"
import { chooseForFile } from "../../scene.ts"
import { PAGE, PartState, PIECE, type Scene, STORE_PAGE, until } from "./fixture.ts"
import { PATH, Stored } from "./stored.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
/** More pages than the volume keeps in memory. */
const LARGE = 20 * PAGE
const EIO = 29
const NO_WAIT_MS = 1
/** The page looks again after 250 ms. Whoever goes round in circles gets round many times in this time. */
const SOME_LOOKS_MS = 100
const FEW = 5
let scene: Scene
afterEach(() => scene?.end())
function storedVolume(): Stored {
  const stored = new Stored()
  scene = stored.scene
  return stored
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

inRust("a sync has the mapped bytes, and the next mount finds them", async () => {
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

inRust(
  "msync answers once the disk has the bytes, also of pages that had left memory",
  async () => {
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
  },
)

inRust("a Worker leaves the last bytes of a stored file to the disk and wakes it", async () => {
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

inRust("a mapping larger than the memory for pages is saved whole", async () => {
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

inRust(
  "where the disk may not write, a save says that it isn't done, and loses nothing",
  async () => {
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
  },
)

inRust("a save that takes too long ends without holding the buffer", async () => {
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
  expect(await late.save(want, NO_WAIT_MS)).toBeUndefined()
  expect(scene.isDirty(part)).toBe(true)
  expect(await stored.commit()).toBe(0)
  expect(stored.saved(0)).toBe(92)
  scene.unmap(mapping)
  mappedStorage(scene.core, scene.program).sweep()
  await scene.isBack()
})

inRust("a page that cannot be read is no saved one, and the next try can work", async () => {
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

inRust(
  "after the disk is lost the page saves what it can, says what is lost and frees all",
  async () => {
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
  },
)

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

inRust(
  "a thread that sleeps on a file of a lost disk holds up its end, and not the page",
  async () => {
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
  },
)

inRust(
  "a file of a lost disk that is mapped again meanwhile is left alone until it is unmapped",
  async () => {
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
  },
)
