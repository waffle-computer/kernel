/**
 * The last close of a deleted file is over before the file is freed, and another Worker can take the lock in between. The page may not
 * wait for that one. So the file stays on the list of those to be freed, for whoever comes next or for the next mount.
 */
import { afterAll, expect, test } from "bun:test"
import { AS_ITSELF } from "../../../kernel/core/page.ts"
import { LastCalls } from "../../../kernel/page/own/last-calls.ts"
import { pageFiles } from "../../../kernel/page/page-files.ts"
import { Undertaker } from "../../../kernel/page/burial.ts"
import { System } from "../../../kernel/page/system.ts"
import { DISK_OWNER, G } from "../../../kernel/tables/layout.ts"
import { LockTaken } from "../../../kernel/tables/lock.ts"
import { type KernelLayout, kernelLayout } from "../../../kernel/tables/memory.ts"
import { Errno, newStat, OpenFlag, ROOT_INO } from "../../../kernel/tables/files.ts"
import {
  DIRECT_PAGES,
  DiskHold,
  Durable,
  FileState,
  Head,
  InodeField,
  PAGE,
  STEP_PAGES,
} from "../../../kernel/tables/store.ts"
import { setFileState } from "../../../store/disk/disk-hold.ts"
import { openVolume, readVolume } from "../../../store/disk/volume.ts"
import { MemoryFile } from "../../store/memory-file.ts"
import type { Mounted } from "../../store/mounted.ts"
import { sizeOf, valueOf } from "../../store/one-value.ts"
import { reopens } from "../../store/disk/reopens.ts"
import { checkDisk } from "../audit/disk.ts"
import { check } from "../audit/store.ts"
import { Core } from "../core/builds.ts"
import { FileRows } from "../core/file-rows.ts"
import { OwnPage } from "../core/own-page.ts"
import { clockOf } from "../core/queued-close.ts"
import { formatFiles } from "../core.ts"
import { diskSide } from "../disk-side.ts"
import { LockKeeper } from "../lock-keeper.ts"
import { chooseForFile } from "../scene.ts"
import { memoryFor, type TestMemory } from "./api/memory.ts"
import { mountedDisk } from "./disk/quiet-worker.ts"
import { pageTables } from "./page-store.ts"

const core = await chooseForFile(afterAll)
// Rust frees such a file inside the call that lets it go. The page in TypeScript did it by itself afterwards.
const inRust = test.skipIf(core === Core.TYPESCRIPT)

/** Three whole steps and a page. */
const LARGE = 3 * STEP_PAGES + 1
/** What is left of it before each step. */
const LEFT = [LARGE, LARGE - STEP_PAGES, LARGE - 2 * STEP_PAGES, LARGE - 3 * STEP_PAGES]
const SIZES = { inodes: 256, pages: 2048 }
const VALUE = 7
const LIMIT_MS = 3000
/** Longer than any limit of a system that ends. What takes this long never comes. */
const HANG_MS = 20_000
/** What the kernel counts when it takes the lock from somebody or takes a change back. */
const REPAIRS = [G.LocksRecovered, G.UpdatesUndone, G.WordsUndone] as const

const filled = (pages: number): Uint8Array => new Uint8Array(pages * PAGE).fill(VALUE)

const layout = (): KernelLayout =>
  kernelLayout({ processes: 64, rows: SIZES.inodes, pages: SIZES.pages })
/** A page and a program on these tables, with two files. `save` is what the disk Worker does, which the test plays. */
function pageOn(tables: TestMemory, at: KernelLayout, save: () => void) {
  // The page's system has this one for its end.
  const { page: owner, beside } = pageTables(at, tables)
  const { world } = beside
  const page = new OwnPage(world)
  const { kernel } = page.core
  const { store: w, root } = world
  root.put("/kept", filled(1))
  root.put("/other", filled(1))
  // Its process comes with its first call.
  expect(page.rust.isThere("/kept")).toBe(0)
  save()
  return {
    page,
    owner,
    world,
    root,
    w,
    kernel,
    save,
    rows: new FileRows(world.files),
    /** The disk Worker comes in when it wants. */
    rival: new LockKeeper(kernel, DISK_OWNER),
    repairs: () => REPAIRS.map((count) => kernel.words[count]!).concat(w[Head.RECOVERIES]!),
  }
}
type OnTables = ReturnType<typeof pageOn>
function mountedPage() {
  const at = layout()
  const tables = memoryFor(at)
  const { memory } = tables
  const file = new MemoryFile()
  const { make } = diskSide(memory, at)
  const disk = openVolume(memory, at, DISK_OWNER + 1, file, undefined, undefined, make)
  expect(disk.loader.names(ROOT_INO)).toBe(0)
  const save = (): void => expect(disk.commit()).toBe(0)
  return { ...pageOn(tables, at, save), disk, file }
}
type Scene = ReturnType<typeof mountedPage>
/** What files take, in memory and on the disk. */
const roomOf = ({ w, disk }: Scene) => ({
  pages: w[Head.PAGES_LEFT],
  blocks: disk.space.contents,
})
type Before = ReturnType<typeof roomOf>

/** The page has the only use of a large file whose name is gone. */
function withDeleted(scene: OnTables, path = "/large", pages = LARGE, isSaved = true) {
  const { root, page, save, world, rows } = scene
  root.put(path, filled(pages))
  const row = world.rowOf(path)
  const handle = page.rust.open(path, OpenFlag.READ, 0, AS_ITSELF)!
  expect(handle).toBeGreaterThan(0)
  save()
  expect(root.unlink(path)).toBe(0)
  if (isSaved) save()
  const seen = (): ReturnType<typeof newStat> => {
    const stat = newStat()
    rows.fill(row, stat)
    return stat
  }
  const { ino } = seen()
  expect(seen()).toMatchObject({ nlink: 0, size: pages * PAGE })
  return {
    row,
    handle,
    ino,
    seen,
    /** Not this file any more. Another one may have the row by now. */
    isGone: () => rows.inode(row, InodeField.MODE) === 0 || seen().ino !== ino,
  }
}
type Deleted = ReturnType<typeof withDeleted>

/** The last close, and the disk Worker has the lock from before step `step` on. */
function closeInterrupted({ page, rival, kernel, w }: OnTables, file: Deleted, step: number): void {
  const clock = clockOf(page)
  let steps = 0
  clock.beforeTime = () => {
    if (steps++ === step) rival.take()
  }
  try {
    expect(page.rust.close(file.handle)).toBe(0)
  } finally {
    clock.beforeTime = undefined
  }
  expect(steps).toBe(step + 1)
  expect(kernel.mutex.holder).toBe(DISK_OWNER + 1)
  // It keeps its place on the list, with what is left of it.
  expect(w[Head.DYING]).toBe(file.row)
  expect(file.seen()).toMatchObject({ ino: file.ino, nlink: 0, size: LEFT[step]! * PAGE })
}

/** Saves some changes, and does the rest of the disk's work that nobody waits for. */
function settle({ disk }: Pick<Mounted, "disk">, change: () => number): void {
  // Blocks that are given up wait for some more flushes.
  for (let i = 0; i < 6; i++) {
    expect(change()).toBe(0)
    expect(disk.commit()).toBe(0)
    while (disk.step()) if (disk.isGathering) expect(disk.commit()).toBe(0)
  }
}
/** Nothing is left of deleted files, in memory or on the disk, and they were freed once. */
function expectAllFree(scene: Scene, before: Before, file: Deleted): void {
  const { w, world, disk } = scene
  expect(w[Head.DYING]).toBe(0)
  expect(file.isGone()).toBe(true)
  settle(scene, () => scene.root.chmod("/kept", 0o600))
  expect(roomOf(scene)).toEqual(before)
  expect(disk.index.orphans()).toEqual([])
  expect(disk.index.problems()).toEqual([])
  expect(checkDisk(world.files, disk)).toEqual([])
  expect(check(world.files)).toEqual([])
}

inRust("the last close frees a long file in steps, and others change files between them", () => {
  const scene = mountedPage()
  const { page, root, kernel } = scene
  const before = roomOf(scene)
  const repairs = scene.repairs()
  const file = withDeleted(scene)
  const clock = clockOf(page)
  const left: number[] = []
  clock.beforeTime = () => {
    expect(kernel.mutex.holder).toBe(0)
    left.push(file.seen().size / PAGE)
    // A program has a core of its own.
    expect(root.chmod("/other", 0o600 + left.length)).toBe(0)
  }
  expect(page.rust.close(file.handle)).toBe(0)
  clock.beforeTime = undefined
  expect(left).toEqual(LEFT)
  expect(root.look("/other").mode).toBe(0o600 + LEFT.length)
  expectAllFree(scene, before, file)
  expect(scene.repairs()).toEqual(repairs)
})

interface Finisher {
  readonly what: string
  /** Something else that goes, and what lets it go once the lock is free again. */
  prepare(scene: OnTables): () => number
}
const EXTRA = "/extra"
const FINISHERS: readonly Finisher[] = [
  {
    what: "a program deletes another file",
    prepare: ({ root }) => (root.put(EXTRA, filled(1)), () => root.unlink(EXTRA)),
  },
  {
    what: "the page deletes another file",
    prepare({ root, page }) {
      root.put(EXTRA, filled(1))
      return () => page.rust.unlink(EXTRA, AS_ITSELF)!
    },
  },
  {
    what: "the page closes another deleted file",
    prepare(scene) {
      const { handle } = withDeleted(scene, EXTRA, 1)
      return () => scene.page.rust.close(handle)!
    },
  },
]
inRust.each(FINISHERS)(
  "a close that has lost the lock is over, and the rest of its file goes when $what",
  ({ prepare }) => {
    for (const step of LEFT.keys()) {
      const scene = mountedPage()
      const { page, w, root, rival, world, rows } = scene
      const before = roomOf(scene)
      const repairs = scene.repairs()
      const finish = prepare(scene)
      const file = withDeleted(scene)
      const pages = w[Head.PAGES_LEFT]!
      closeInterrupted(scene, file, step)
      // The page of its map goes as soon as nothing that is left needs it.
      const map = LEFT[step]! > DIRECT_PAGES ? 0 : 1
      expect(w[Head.PAGES_LEFT]! - pages).toBe(step * STEP_PAGES + map)
      // The close was made once. The page has no such file any more.
      expect(page.rust.close(file.handle)).toBeUndefined()
      rival.drop()
      expect(file.isGone()).toBe(false)
      expect(Math.abs(finish())).toBe(0)
      expectAllFree(scene, before, file)
      expect(scene.repairs()).toEqual(repairs)
      // Another file gets the row, and it isn't this one.
      const next = [1, 2, 3].map((i) => {
        root.put(`/next${i}`, filled(1))
        return world.rowOf(`/next${i}`)
      })
      expect(next).toContain(file.row)
      expect(rows.inode(file.row, InodeField.MODE)).not.toBe(0)
      expect(file.isGone()).toBe(true)
    }
  },
)

inRust("without a disk its pages and its row are free as soon as somebody goes on with it", () => {
  for (const step of LEFT.keys()) {
    const at = layout()
    const tables = memoryFor(at)
    formatFiles(tables.memory, at, Durable.NO)
    const scene = pageOn(tables, at, () => {})
    const { w, root, rival, world } = scene
    const before = w[Head.PAGES_LEFT]
    const repairs = scene.repairs()
    root.put(EXTRA, filled(1))
    const file = withDeleted(scene)
    closeInterrupted(scene, file, step)
    rival.drop()
    expect(root.unlink(EXTRA)).toBe(0)
    expect(w[Head.DYING]).toBe(0)
    expect(file.isGone()).toBe(true)
    expect(w[Head.PAGES_LEFT]).toBe(before)
    expect(check(world.files)).toEqual([])
    expect(scene.repairs()).toEqual(repairs)
    // The row that was freed last is the first to go to somebody else.
    root.put("/next", filled(1))
    expect(world.rowOf("/next")).toBe(file.row)
    expect(file.isGone()).toBe(true)
  }
})

/**
 * The page's system at its end. Its files end their open calls with it. It frees what is left of a deleted file before its last save.
 * When it never gets the lock for that, the next mount has the file on its list, and the first save there takes it off the disk.
 */
async function systemOn({ page, owner }: Scene) {
  const ended = new AbortController()
  const { memory, at } = owner
  const files = pageFiles(memory, at, new LastCalls(LIMIT_MS, ended.signal), page.rust)
  const over = (): AbortController => new AbortController()
  const system = Object.assign(Object.create(System.prototype) as object, {
    kernel: owner,
    files,
    ended,
    options: { volume: "one", saveLimitMs: LIMIT_MS },
    own: await mountedDisk(),
    undertaker: new Undertaker(owner),
    remotes: new Map(),
    pending: { stop() {} },
    pageLock: { release() {} },
    keeperEnd: over(),
    watchEnd: over(),
  }) as unknown as System
  return { system, files }
}
interface Watched {
  isOver: boolean
}
/** Whether it has an answer or an error by now. */
function watched(work: Promise<unknown>): Watched {
  const seen = { isOver: false }
  const over = (): void => void (seen.isOver = true)
  work.then(over, over)
  return seen
}
/** Looks until `isSo`. False when `work` is over without it, or when it never comes. */
async function happens(isSo: () => boolean, work: Watched): Promise<boolean> {
  const end = performance.now() + HANG_MS
  while (!isSo()) {
    if (work.isOver || performance.now() > end) return false
    await Bun.sleep(1)
  }
  return true
}
/** The disk Worker hears that the system ends, saves for the last time and closes the volume. The system waits for all of that. */
async function saveLast({ w, disk }: Scene, stopping: Promise<boolean>): Promise<void> {
  const stop = watched(stopping)
  const isAsked = (): boolean => Atomics.load(w, Head.DISK_HOLD) !== DiskHold.KEEP
  expect(await happens(isAsked, stop)).toBe(true)
  expect(stop.isOver).toBe(false)
  expect(disk.commit()).toBe(0)
  setFileState(w, FileState.CLOSED)
}
const blocksOfFiles = ({ disk }: Pick<Mounted, "disk">): Map<number, number> => {
  const blocks = new Map<number, number>()
  disk.index.eachBlock((file) => blocks.set(file, (blocks.get(file) ?? 0) + 1))
  return blocks
}
/**
 * The next page has the files that are left. When the deleted one `isLeft` on the disk, the first save drops it with all its blocks.
 * Other files can have those some flushes later.
 */
function expectCleanMount(
  { file }: Scene,
  blocks: Map<number, number>,
  deleted: Deleted,
  isLeft: boolean,
): void {
  const next = reopens(SIZES)(readVolume(file.crashed(() => false)))
  const { store, disk } = next
  expect(valueOf(store, "/kept")).toBe(VALUE)
  expect(sizeOf(store, "/large")).toBe(-Errno.NOENT)
  expect(disk.index.orphans()).toEqual(isLeft ? [deleted.ino] : [])
  expect(blocksOfFiles(next).has(deleted.ino)).toBe(isLeft)
  expect(store.chmod("/kept", 0o640)).toBe(0)
  expect(disk.commit()).toBe(0)
  expect(disk.index.orphans()).toEqual([])
  expect(blocksOfFiles(next)).toEqual(blocks)
  settle(next, () => store.chmod("/kept", 0o600))
  expect(blocksOfFiles(next)).toEqual(blocks)
  expect(disk.index.orphans()).toEqual([])
  expect(disk.index.problems()).toEqual([])
  expect(checkDisk(store, disk)).toEqual([])
  expect(check(store)).toEqual([])
}

inRust.each([true, false])(
  "a system that ends right after such a close frees the rest before its last save (deletion saved before: %p)",
  async (isSaved) => {
    for (const step of LEFT.keys()) {
      const scene = mountedPage()
      const blocks = blocksOfFiles(scene)
      const repairs = scene.repairs()
      const file = withDeleted(scene, "/large", LARGE, isSaved)
      closeInterrupted(scene, file, step)
      const { system } = await systemOn(scene)
      const answer = system.stop()
      scene.rival.drop()
      await saveLast(scene, answer)
      expect(await answer).toBe(true)
      expect(scene.w[Head.DYING]).toBe(0)
      expect(file.isGone()).toBe(true)
      expect(scene.repairs()).toEqual(repairs)
      expectCleanMount(scene, blocks, file, false)
    }
  },
)
inRust(
  "a close that waits for the lock when the system ends is made, and frees the file",
  async () => {
    const scene = mountedPage()
    const { w, rival, page } = scene
    const blocks = blocksOfFiles(scene)
    const repairs = scene.repairs()
    const file = withDeleted(scene)
    const { system, files } = await systemOn(scene)
    rival.take()
    let isRefused = false
    const closing = files.patient(() => {
      try {
        return files.close(file.handle)
      } catch (error) {
        isRefused ||= error instanceof LockTaken
        throw error
      }
    })
    const close = watched(closing)
    // The system asks for the same lock. So only the close itself can say that it waits, and the end begins after that.
    const isWaiting = await happens(() => isRefused, close)
    const answer = system.stop()
    const seen = { isWaiting, isOver: close.isOver, dying: w[Head.DYING], isGone: file.isGone() }
    rival.drop()
    expect(seen).toEqual({ isWaiting: true, isOver: false, dying: 0, isGone: false })
    expect(await closing).toBe(0)
    expect(page.rust.close(file.handle)).toBeUndefined()
    expect(w[Head.DYING]).toBe(0)
    expect(file.isGone()).toBe(true)
    await saveLast(scene, answer)
    expect(await answer).toBe(true)
    expect(scene.repairs()).toEqual(repairs)
    expectCleanMount(scene, blocks, file, false)
  },
)
inRust("the first save of the next mount drops it when the lock never came back", async () => {
  const scene = mountedPage()
  const blocks = blocksOfFiles(scene)
  const file = withDeleted(scene)
  closeInterrupted(scene, file, 1)
  const { system } = await systemOn(scene)
  expect(await system.stop()).toBe(false)
  expect(scene.w[Head.DYING]).toBe(file.row)
  expectCleanMount(scene, blocks, file, true)
})
