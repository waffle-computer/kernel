/** Giving a system up, step by step, with its disk Worker's part done here. */
import { expect, test } from "bun:test"
import { fileState, letGo, setFileState } from "../../../store/disk/disk-hold.ts"
import {
  isDirty,
  DiskHold,
  FileState,
  Head,
  StoreErrno as Errno,
  ROOT_INO,
  Files,
  Kernel,
  DISK_OWNER,
  PAGE_OWNER,
  kernelLayout,
  newMemory,
} from "../core.ts"
import { openVolume } from "../../../store/disk/volume.ts"
import { MemoryFile } from "../../store/memory-file.ts"
import { System } from "../../../kernel/page/system.ts"
import { mountedDisk, startMounted } from "./disk/quiet-worker.ts"
import type { StuckDisk } from "./stuck-disk.ts"

/** Too large to be freed in one step. */
const LARGE = 8 * 2 ** 20

/** Long enough for a small save, also on a busy computer. */
const SAVE_LIMIT_MS = 3000
/** For a save that nobody makes. */
const REFUSED_LIMIT_MS = 100

/** One that has only a volume. Its disk Worker says nothing. */
async function systemWith(
  kernel: Kernel,
  files: Files,
  own = mountedDisk(),
  saveLimitMs = SAVE_LIMIT_MS,
): Promise<System> {
  return Object.assign(Object.create(System.prototype) as object, {
    kernel,
    files,
    options: { volume: "one", saveLimitMs },
    own: await own,
    undertaker: {},
    remotes: new Map(),
    pending: { stop: () => {} },
    ended: new AbortController(),
    pageLock: { release: () => {} },
  }) as unknown as System
}
/** A system with a volume that is open, whose disk Worker's part is done by the test. */
async function openSystem(saveLimitMs?: number) {
  const at = kernelLayout()
  const memory = newMemory(at)
  const file = new MemoryFile()
  const disk = openVolume(memory, at, DISK_OWNER + 1, file)
  expect(disk.loader.names(ROOT_INO)).toBe(0)
  const files = new Files(memory, at, PAGE_OWNER + 1)
  files.lock.mayPark = false
  const system = await systemWith(new Kernel(memory, at, PAGE_OWNER), files, undefined, saveLimitMs)
  return { system, files, disk, file }
}
const isToldToClose = async (w: Int32Array): Promise<void> => {
  while (Atomics.load(w, Head.DISK_HOLD) !== DiskHold.LET_GO) await Bun.sleep(1)
}

test.each([0, Errno.NOSPC])(
  "a system that is given up says whether its last changes were saved. The last save answers %p",
  async (errno) => {
    const { system, files, disk, file } = await openSystem(
      errno === 0 ? undefined : REFUSED_LIMIT_MS,
    )
    const { w } = files
    files.putNow("/kept", new Uint8Array([1]))
    expect(disk.commit()).toBe(0)
    file.isDiskFull = errno !== 0
    // Only a name: contents that could not be written go back into a list.
    files.putNow("/last", new Uint8Array(0))
    const answer = system.stop()
    await isToldToClose(w)
    expect(Math.abs(disk.commit())).toBe(errno)
    setFileState(w, FileState.CLOSED)
    // The name has left its list, though it may not be on the disk.
    expect(isDirty(w)).toBe(false)
    expect(await answer).toBe(errno === 0)
  },
)
/** The last save is done, and another tab can have the volume. */
async function awaySystem(errno: number) {
  const opened = await openSystem()
  const { files, disk, file } = opened
  files.actFor(0, 0)
  files.putNow("/kept", new Uint8Array([1]))
  files.putNow("/large", new Uint8Array(LARGE))
  expect(disk.commit()).toBe(0)
  expect(files.unlink(ROOT_INO, "/large")).toBe(0)
  file.isDiskFull = errno !== 0
  letGo(files.w)
  expect(Math.abs(disk.commit())).toBe(errno)
  setFileState(files.w, FileState.CLOSED)
  return opened
}
test.each([
  { what: "nothing", later: () => {}, errno: 0, isSaved: true },
  {
    what: "a program's new file",
    later: (files: Files) => files.putNow("/late", new Uint8Array([1])),
    errno: 0,
    isSaved: false,
  },
  {
    what: "a program's deletion",
    later: (files: Files) => files.unlink(ROOT_INO, "/kept"),
    errno: 0,
    isSaved: false,
  },
  {
    what: "the rest of a file that was deleted before",
    later: (files: Files) => files.reapLater(),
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
    const { system, files } = await awaySystem(errno)
    await later(files)
    expect(await system.stop()).toBe(isSaved)
    // The file is freed by then, and that is a change like any other.
    expect(files.w[Head.DYING]).toBe(0)
    expect(isDirty(files.w)).toBe(true)
  },
)
test("a large file that was just deleted is freed before the last save, not after it", async () => {
  const { system, files, disk } = await openSystem()
  const { w } = files
  files.putNow("/large", new Uint8Array(LARGE))
  expect(disk.commit()).toBe(0)
  files.actFor(0, 0)
  expect(files.unlink(ROOT_INO, "/large")).toBe(0)
  expect(w[Head.DYING]).not.toBe(0)
  const answer = system.stop()
  await isToldToClose(w)
  expect(disk.commit()).toBe(0)
  // The rest of it, if there is any, is a change that nobody saves any more.
  await files.reapLater()
  setFileState(w, FileState.CLOSED)
  expect(await answer).toBe(true)
})

test(
  "a system that gave its disk up is over once others can have the volume, and then says that not all is saved",
  async () => {
    const at = kernelLayout()
    const memory = newMemory(at)
    openVolume(memory, at, DISK_OWNER + 1, new MemoryFile())
    const files = new Files(memory, at, PAGE_OWNER + 1)
    const asked = Promise.withResolvers<void>()
    const freed = Promise.withResolvers<void>()
    const free = (): Promise<void> => (asked.resolve(), freed.promise)
    const own = startMounted({ stuck: { isThere: async () => true, free } })
    const system = await systemWith(new Kernel(memory, at, PAGE_OWNER), files, own)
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
async function stopStuck(isFull: boolean, whileClosing: (files: Files) => void): Promise<boolean> {
  const at = kernelLayout()
  const memory = newMemory(at)
  const disk = new Worker(new URL("stuck-disk.ts", import.meta.url))
  try {
    const mounted = Promise.withResolvers<unknown>()
    disk.onmessage = mounted.resolve
    disk.onerror = mounted.reject
    disk.postMessage({ memory, at, isFull } satisfies StuckDisk)
    await mounted.promise
    const files = new Files(memory, at, PAGE_OWNER + 1)
    files.putNow("/last", new Uint8Array([1]))
    const system = await systemWith(new Kernel(memory, at, PAGE_OWNER), files)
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
      stopStuck(false, (files) => files.putNow("/late", new Uint8Array([2]))),
    ])
    expect(answers).toEqual([true, false, false])
  },
  4 * SAVE_LIMIT_MS,
)
