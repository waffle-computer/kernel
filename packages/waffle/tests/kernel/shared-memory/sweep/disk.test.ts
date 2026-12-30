import { afterAll, afterEach, expect, test } from "bun:test"
import { DiskSweep } from "../../../../kernel/shared-memory/sweep/disk.ts"
import type { MappedStorage } from "../../../../kernel/shared-memory/sweep/worker.ts"
import { mappedStorage } from "../../../../kernel/shared-memory/sweep/worker.ts"
import { pause, type Steps } from "../../../../kernel/shared-memory/sweep/steps.ts"
import { openVolume } from "../../../../store/disk/volume.ts"
import type { SharedDisk } from "../../../../store/disk/disk.ts"
import { DISK_OWNER, Head, layoutOf, OpenFlag, ROOT_INO, SharedStore } from "../../core.ts"
import { Core } from "../../core/builds.ts"
import { Volume } from "../../core/disk-volume.ts"
import type { MemoryFile } from "../../../store/memory-file.ts"
import { chooseForFile } from "../../scene.ts"
import { type Mapping, PAGE, PartState, PIECE, Scene, STORE_PAGE, until } from "./fixture.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
const PATH = "/open/mapped"
/** Five times the pages that the volume keeps in memory. */
const LARGE = 20 * PAGE
const EIO = 29
const NO_WAIT_MS = 1
let scene: Scene
afterEach(() => scene?.end())

/** A stored volume in memory, with the disk Worker's loop as short as it can be. */
class Stored {
  readonly volume = new Volume()
  readonly failures: unknown[] = []
  readonly sweep: DiskSweep
  readonly disk: SharedDisk
  constructor() {
    scene = new Scene({ world: this.volume.h.world, serve: () => this.disk.serveLoads() })
    this.disk = this.volume.disk
    const core = scene.forWorker(DISK_OWNER)
    const homes = scene.join(core)
    this.sweep = new DiskSweep(core, this.disk.loader, homes, (error) => this.failures.push(error))
  }
  /** As the loop does it for whoever waits for a sync. */
  async commit(): Promise<number> {
    const want = Atomics.load(this.words, Head.SYNC_WANT)
    const errno = await this.sweep.save()
    expect(errno).toBe(0)
    this.disk.save(true)
    return this.disk.answer(want)
  }
  get words(): Int32Array {
    return scene.world.store
  }
  /** Everything that is saved leaves memory. */
  evict(): void {
    const { core, at } = this.volume
    for (let i = 0; i < 3; i++) core.letPagesGo(0, at.pages, at.pages)
  }
  /** What the next mount finds. */
  get saved(): (at: number) => number {
    return readerOf(this.volume.file.crashed(() => false))
  }
  async cold(size: number): Promise<number> {
    const fd = scene.open(PATH)
    scene.resize(fd, size)
    for (let at = 0; at < size; at += PIECE) fillPage(fd, at)
    expect(this.disk.commit()).toBe(0)
    this.evict()
    return fd
  }
}

function fillPage(fd: number, at: number): void {
  const { by, seat } = scene.world
  expect(by.seek(seat.proc, fd, at, 0)).toBe(at)
  expect(by.write(seat.proc, fd, new Uint8Array(STORE_PAGE).fill(1))).toBe(STORE_PAGE)
}

function readerOf(file: MemoryFile): (at: number) => number {
  const at = layoutOf({ inodes: 4096, dentries: 8192, handles: 32, pages: 1024 })
  const memory = new SharedArrayBuffer(at.bytes)
  const disk = openVolume(memory, at, DISK_OWNER + 1, file)
  const store = new SharedStore(memory, at, 1)
  store.loader = disk.loader
  store.actFor(0, 0)
  const handle = store.open(ROOT_INO, PATH, OpenFlag.READ, 0)
  expect(handle).toBeGreaterThanOrEqual(0)
  return (position) => {
    const into = new Uint8Array(1)
    if (store.read(handle, into, position) < 0) disk.serveLoads()
    expect(store.read(handle, into, position)).toBe(1)
    return into[0]!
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

function writeAll({ part, length }: Mapping, value: number): void {
  for (let at = 0; at < length; at += PIECE) scene.write(part, at, value)
}

inRust("a sync has the mapped bytes, and the next mount finds them", async () => {
  const stored = new Stored()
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
    const stored = new Stored()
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
  const stored = new Stored()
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
  const stored = new Stored()
  const fd = await stored.cold(LARGE)
  expect(LARGE / STORE_PAGE).toBeGreaterThan(stored.volume.at.pages)
  const mapping = await scene.map(fd, LARGE)
  writeAll(mapping, 90)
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
    const stored = new Stored()
    const fd = await stored.cold(LARGE)
    const mapping = await scene.map(fd, LARGE)
    writeAll(mapping, 91)
    stored.evict()
    expect(stored.sweep.saveNow()).toBeUndefined()
    expect(stored.sweep.isDirty).toBe(true)
    expect(await stored.commit()).toBe(0)
    expect(stored.sweep.saveNow()).toBe(0)
    const { saved } = stored
    for (let at = 0; at < LARGE; at += PIECE) expect(saved(at)).toBe(91)
    scene.unmap(mapping)
    mappedStorage(scene.core, scene.program).sweep()
    await scene.isBack()
  },
)

inRust("a save that takes too long ends without holding the buffer", async () => {
  const stored = new Stored()
  const fd = await stored.cold(PAGE)
  const mapping = await scene.map(fd)
  const { part } = mapping
  scene.write(part, 0, 92)
  // The page never answers: the disk Worker's own buffer is gone.
  const deaf = { get: () => undefined, request: () => new Promise<number>(() => {}), leaving() {} }
  const core = scene.forWorker(DISK_OWNER)
  const late = new DiskSweep(core, stored.disk.loader, deaf, () => {})
  expect(await late.save(NO_WAIT_MS)).toBeUndefined()
  expect(scene.isDirty(part)).toBe(true)
  expect(await stored.commit()).toBe(0)
  expect(stored.saved(0)).toBe(92)
  scene.unmap(mapping)
  mappedStorage(scene.core, scene.program).sweep()
  await scene.isBack()
})

inRust("a page that cannot be read is no saved one, and the next try can work", async () => {
  const stored = new Stored()
  const fd = await stored.cold(PAGE)
  const mapping = await scene.map(fd)
  stored.evict()
  scene.write(mapping.part, 2 * PIECE + 1, 93)
  const core = scene.forWorker(DISK_OWNER)
  const { loader } = stored.disk
  const failing = { ...loader, load: () => -EIO }
  const told: unknown[] = []
  const homes = { get: (id: number) => scene.program.get(id), request: async () => 0, leaving() {} }
  const broken = new DiskSweep(core, failing, homes, (error) => told.push(error))
  expect(await broken.save()).toBe(EIO)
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
    const stored = new Stored()
    const fd = await stored.cold(PAGE)
    const mapping = await scene.map(fd)
    stored.evict()
    const ino = scene.world.rowOf(PATH)
    expect(stored.disk.load(ino, 0, 1)).toBe(0)
    scene.write(mapping.part, 4, 94)
    scene.write(mapping.part, 2 * PIECE, 95)
    scene.unmap(mapping)
    scene.recipients.delete(DISK_OWNER)
    scene.agent.takeOver(DISK_OWNER)
    stored.words[Head.DISK_GONE] = 1
    expect(scene.agent.loseDisk()).toBe(true)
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
