/** Giving a system up, step by step, with its disk Worker's part done here. */
import { afterAll, expect, spyOn, test } from "bun:test"
import { Park } from "../../../kernel/page/api/life/options.ts"
import { Parking, Sight } from "../../../kernel/page/api/life/parking.ts"
import { playTime } from "../../store/disk/played-time.ts"
import { Eyes } from "./api/life/tools.ts"
import { fileState, letGo, setFileState } from "../../../store/disk/disk-hold.ts"
import { isDirty } from "../../../kernel/tables/disk.ts"
import { InodeField, fileAt, DiskHold, FileState, Head } from "../../../kernel/tables/store.ts"
import type { PageOwner } from "../../../kernel/core/page-in-rust.ts"
import { ActsAs } from "../core.ts"
import { type KernelLayout, kernelLayout } from "../../../kernel/tables/memory.ts"
import { Errno, ROOT_INO } from "../../../kernel/tables/files.ts"
import { HOME, DISK_OWNER } from "../../../kernel/tables/layout.ts"
import { LockKeeper } from "../lock-keeper.ts"
import { openVolume } from "../../../store/disk/volume.ts"
import { flushedReader } from "../../store/disk/reopens.ts"
import { sizeOf, valueOf } from "../../store/one-value.ts"
import { MemoryFile } from "../../store/memory-file.ts"
import type { PageFiles } from "../../../kernel/page/page-files.ts"
import { Undertaker } from "../../../kernel/page/burial.ts"
import { System } from "../../../kernel/page/system.ts"
import { memoryFor, type TestMemory } from "./api/memory.ts"
import { Beside } from "./beside.ts"
import { pageTables } from "./page-store.ts"
import { mountedDisk, startMounted } from "./disk/quiet-worker.ts"
import type { StuckDisk } from "./stuck-disk.ts"
import { diskSide } from "../disk-side.ts"
import { chooseForFile } from "../scene.ts"

await chooseForFile(afterAll)

/** Too large to be freed in one step. */
const LARGE = 8 * 2 ** 20

/** Long enough for a small save, also on a busy computer. */
const SAVE_LIMIT_MS = 3000

const flushed = flushedReader({ inodes: 256, pages: 256 })
const NOTHING = new Uint8Array()
const ONE = new Uint8Array([1])

/** What a page has of tables that have their files already, before it is a system. */
const pageOn = (tables: TestMemory, at: KernelLayout): ReturnType<typeof pageTables> =>
  pageTables(at, tables)
/** One that has only a volume. Its disk Worker says nothing. */
async function systemWith(
  kernel: PageOwner,
  files: PageFiles,
  own = mountedDisk(),
): Promise<System> {
  return Object.assign(Object.create(System.prototype) as object, {
    kernel,
    files,
    options: { volume: "one", saveLimitMs: SAVE_LIMIT_MS },
    own: await own,
    undertaker: new Undertaker(kernel),
    remotes: new Map(),
    pending: { stop: () => {} },
    ended: new AbortController(),
    keeperEnd: new AbortController(),
    watchEnd: new AbortController(),
    pageLock: { release: () => {} },
  }) as unknown as System
}
/** A system with a volume that is open, whose disk Worker's part is done by the test. */
async function openSystem() {
  const at = kernelLayout()
  const tables = memoryFor(at)
  const { memory } = tables
  const file = new MemoryFile()
  const { make } = diskSide(memory, at)
  const disk = openVolume(memory, at, DISK_OWNER + 1, file, undefined, undefined, make)
  expect(disk.loader.names(ROOT_INO)).toBe(0)
  const { page, files, beside } = pageOn(tables, at)
  const system = await systemWith(page, files)
  return { system, files, disk, file, page, beside }
}
type Opened = Awaited<ReturnType<typeof openSystem>>
function unlink(files: PageFiles, path: string): number {
  const { inRust } = files
  if (inRust) return inRust.sure(inRust.unlink(path, { acts: ActsAs.Itself }))
  files.actFor(0, 0)
  return files.unlink(ROOT_INO, path)
}
/** With the lock uncontended Rust finishes freeing the file in unlink. The TypeScript page defers the remaining steps. */
function removeLarge({ files, beside }: Opened): () => void {
  const { w, at } = files
  const large = beside.root.look("/large")
  expect(large.size).toBe(LARGE)
  const row = beside.world.rowOf(large)
  const mode = at.inode + row * InodeField.WORDS + InodeField.MODE
  const checkFreed = (): void => {
    expect(w[Head.DYING]).toBe(0)
    // A later creation can already have reused the row.
    expect(w[mode] === 0 || fileAt(w, at, row) !== large.ino).toBe(true)
  }
  expect(Math.abs(unlink(files, "/large"))).toBe(0)
  expect(beside.root.stat("/large", false)).toBe(-Errno.NOENT)
  expect(w[Head.DYING] !== 0).toBe(!files.inRust)
  if (files.inRust) expect(w[mode]).toBe(0)
  else expect(w[Head.DYING]).toBe(row)
  return checkFreed
}
const isToldToClose = async (w: Int32Array): Promise<void> => {
  while (Atomics.load(w, Head.DISK_HOLD) === DiskHold.KEEP) await Bun.sleep(1)
}

test.each([0, Errno.NOSPC])(
  "a system that is given up says whether its last changes were saved. The last save answers %p",
  async (errno) => {
    const { system, files, disk, file, beside } = await openSystem()
    const { w } = files
    beside.root.put("/kept", ONE)
    expect(disk.commit()).toBe(0)
    file.isDiskFull = errno !== 0
    // Only a name: contents that could not be written go back into a list.
    beside.root.put("/last", NOTHING)
    const answer = system.stop()
    await isToldToClose(w)
    expect(Math.abs(disk.commit())).toBe(errno)
    setFileState(w, FileState.CLOSED)
    // The name has left its list, though it may not be on the disk.
    expect(isDirty(w)).toBe(false)
    expect(await answer).toBe(errno === 0)
    const after = flushed(file)
    expect(valueOf(after, "/kept")).toBe(1)
    expect(sizeOf(after, "/last")).toBe(errno === 0 ? 0 : -Errno.NOENT)
  },
)
test.each([false, true])(
  "a hidden page still needs the Worker's answer even if its last write reached disk: %p",
  async (reachedDisk) => {
    const { system, files, disk, file, beside } = await openSystem()
    beside.root.put("/kept", ONE)
    expect(disk.commit()).toBe(0)
    beside.root.put("/last", ONE)
    const eyes = new Eyes()
    const parking = new Parking(eyes, Park.Hidden, "one")
    parking.opened({ files })
    parking.end(false)
    using clock = playTime()
    let now = 0
    const elapsed = spyOn(performance, "now").mockImplementation(() => now)
    try {
      const answer = system.stop()
      await clock.pass(0)
      expect(files.w[Head.DISK_HOLD]).toBe(DiskHold.ONCE_SAVED)
      if (reachedDisk) expect(disk.commit()).toBe(0)
      eyes.see(Sight.Hidden)
      eyes.see(Sight.Visible)
      now = SAVE_LIMIT_MS
      await clock.pass(SAVE_LIMIT_MS)
      now += SAVE_LIMIT_MS
      await clock.pass(SAVE_LIMIT_MS)
      expect(await Promise.race([answer, Promise.resolve("no answer")])).toBe(false)
      expect(system.saveFailure).toContain("did not confirm the last save")
      const after = flushed(file)
      expect(valueOf(after, "/kept")).toBe(1)
      expect(valueOf(after, "/last")).toBe(reachedDisk ? 1 : -Errno.NOENT)
    } finally {
      elapsed.mockRestore()
      parking.stop()
    }
  },
)
/** The last save is done, and another tab can have the volume. */
async function awaySystem(errno: number) {
  const opened = await openSystem()
  const { files, disk, file, beside } = opened
  beside.root.put("/kept", ONE)
  beside.root.put("/large", new Uint8Array(LARGE))
  expect(disk.commit()).toBe(0)
  expect(sizeOf(flushed(opened.file), "/large")).toBe(LARGE)
  const checkFreed = removeLarge(opened)
  file.isDiskFull = errno !== 0
  letGo(files.w)
  expect(Math.abs(disk.commit())).toBe(errno)
  expect(isDirty(files.w)).toBe(false)
  setFileState(files.w, FileState.CLOSED)
  const after = flushed(file)
  expect(valueOf(after, "/kept")).toBe(1)
  expect(sizeOf(after, "/large")).toBe(errno === 0 ? -Errno.NOENT : LARGE)
  return { ...opened, checkFreed }
}
test.each([
  { what: "nothing", later: () => {}, errno: 0, isSaved: true },
  {
    what: "a program's new file",
    later: ({ beside }: Opened) => expect(beside.system.write("/late", ONE)).toBe(1),
    errno: 0,
    isSaved: false,
  },
  {
    what: "a program's deletion",
    later: ({ beside }: Opened) => expect(beside.system.unlink("/kept")).toBe(0),
    errno: 0,
    isSaved: false,
  },
  {
    what: "the rest of a file that was deleted before",
    later: ({ files }: Opened) => files.reapLater(),
    errno: 0,
    isSaved: true,
  },
  {
    what: "nothing, but the disk refused that save",
    later: () => {},
    errno: Errno.NOSPC,
    isSaved: false,
  },
])(
  "a system that ends while another tab has its volume knows what came after its last save: $what",
  async ({ later, errno, isSaved }) => {
    const opened = await awaySystem(errno)
    const { system, files } = opened
    await later(opened)
    expect(await system.stop()).toBe(isSaved)
    // Only deferred cleanup or a later program change can dirty the tables again.
    opened.checkFreed()
    const changed = !isSaved && errno === 0
    expect(isDirty(files.w)).toBe(!files.inRust || changed)
  },
)
test("a large file that was just deleted is freed before the last save, not after it", async () => {
  const opened = await openSystem()
  const { system, files, disk, beside } = opened
  const { w } = files
  beside.root.put("/large", new Uint8Array(LARGE))
  expect(disk.commit()).toBe(0)
  expect(sizeOf(flushed(opened.file), "/large")).toBe(LARGE)
  const checkFreed = removeLarge(opened)
  const answer = system.stop()
  await isToldToClose(w)
  checkFreed()
  expect(disk.commit()).toBe(0)
  // The rest of it, if there is any, is a change that nobody saves any more.
  await files.reapLater()
  setFileState(w, FileState.CLOSED)
  expect(await answer).toBe(true)
  expect(sizeOf(flushed(opened.file), "/large")).toBe(-Errno.NOENT)
})

const Moment = {
  BEFORE: "before the end",
  REAPING: "before files are freed",
  SAVE: "before the last save",
} as const
test.each(Object.values(Moment))(
  "a Worker that was told to stop keeps the lock %s: all is saved, and an open call of the page is answered",
  async (moment) => {
    const opened = await openSystem()
    const { system, files, disk, page, beside } = opened
    const { w } = files
    beside.root.put("/large", new Uint8Array(LARGE))
    expect(disk.commit()).toBe(0)
    expect(sizeOf(flushed(opened.file), "/large")).toBe(LARGE)
    const checkFreed = removeLarge(opened)
    beside.root.put("/last", ONE)
    // It is cut off before it gives the lock back, and does nothing after that.
    const worker = new LockKeeper(page, HOME)
    let call: Promise<number> | undefined
    const stopNow = (): void => {
      expect(worker.winOnceMore()).toBe(true)
      // A page's call can't take the lock from a Worker, so somebody else has to.
      call = files.patient(() => unlink(files, "/none"))
    }
    if (moment === Moment.BEFORE) {
      if (page.core) expect(page.core.condemn(HOME)).toBe(true)
      else page.condemn(HOME)
      expect(worker.tryTake()).toBe(false)
      stopNow()
    }
    const answer = system.stop()
    if (moment === Moment.REAPING) stopNow()
    await isToldToClose(w)
    checkFreed()
    if (moment === Moment.SAVE) stopNow()
    expect(disk.commit()).toBe(0)
    setFileState(w, FileState.CLOSED)
    expect(await answer).toBe(true)
    expect(await call).toBe(-Errno.NOENT)
    const after = flushed(opened.file)
    expect(sizeOf(after, "/large")).toBe(-Errno.NOENT)
    expect(valueOf(after, "/last")).toBe(1)
    expect(w[Head.LOCK]).toBe(0)
  },
)

test(
  "a system that gave its disk up is over once others can have the volume, and then says that not all is saved",
  async () => {
    const at = kernelLayout()
    const tables = memoryFor(at)
    const { make } = diskSide(tables.memory, at)
    openVolume(tables.memory, at, DISK_OWNER + 1, new MemoryFile(), undefined, undefined, make)
    const { page, files } = pageOn(tables, at)
    const asked = Promise.withResolvers<void>()
    const freed = Promise.withResolvers<void>()
    const free = (): Promise<void> => (asked.resolve(), freed.promise)
    const own = startMounted({
      stuck: { isThere: async () => true, free },
    })
    const system = await systemWith(page, files, own)
    let isOver = false
    const answer = system.stop().finally(() => (isOver = true))
    await asked.promise
    await Bun.sleep(1)
    expect(isOver).toBe(false)
    freed.resolve()
    expect(await answer).toBe(false)
  },
  4 * SAVE_LIMIT_MS,
)

/** Gives up a system whose file the browser never finishes closing. `whileClosing` runs in between. */
async function stopStuck(
  isFull: boolean,
  whileClosing: (files: PageFiles) => void,
): Promise<boolean> {
  const at = kernelLayout()
  const tables = memoryFor(at)
  const { memory } = tables
  const disk = new Worker(new URL("stuck-disk.ts", import.meta.url))
  try {
    const mounted = Promise.withResolvers<unknown>()
    disk.onmessage = mounted.resolve
    disk.onerror = mounted.reject
    disk.postMessage({ ...tables, at, isFull } satisfies StuckDisk)
    await mounted.promise
    const beside = new Beside(memory, at)
    beside.root.put("/last", ONE)
    const { page, files } = pageOn(tables, at)
    const system = await systemWith(page, files)
    // Not before. The disk Worker takes the lock, and what this thread writes can't wait for it.
    disk.postMessage("begin")
    const answer = system.stop()
    while (fileState(files.w) !== FileState.CLOSING) await Bun.sleep(1)
    whileClosing(files)
    return await answer
  } finally {
    disk.terminate()
  }
}
test(
  "when the browser doesn't finish closing the file, only what isn't saved counts",
  async () => {
    const answers = await Promise.all([
      stopStuck(false, () => {}),
      stopStuck(true, () => {}),
      // No Worker may change anything by then.
      stopStuck(false, (files) => {
        const places = files.inRust ? files.inRust.placesOf(files) : files
        expect(places.makeDirs("/late")).toBe(0)
      }),
    ])
    expect(answers).toEqual([true, false, false])
  },
  4 * SAVE_LIMIT_MS,
)
