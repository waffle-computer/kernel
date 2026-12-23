/** Giving a system up, step by step, with its disk Worker's part done here. */
import { expect, test } from "bun:test"
import { setFileState } from "../../../store/disk/disk-hold.ts"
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
import { mountedDisk } from "./disk/quiet-worker.ts"

/** Too large to be freed in one step. */
const LARGE = 8 * 2 ** 20

/** A system with a volume that is open, whose disk Worker's part is done by the test. */
async function openSystem() {
  const at = kernelLayout()
  const memory = newMemory(at)
  const file = new MemoryFile()
  const disk = openVolume(memory, at, DISK_OWNER + 1, file)
  expect(disk.loader.names(ROOT_INO)).toBe(0)
  const files = new Files(memory, at, PAGE_OWNER + 1)
  files.lock.mayPark = false
  const system = Object.assign(Object.create(System.prototype) as object, {
    kernel: new Kernel(memory, at, PAGE_OWNER),
    files,
    options: { volume: "one" },
    own: await mountedDisk(),
    undertaker: {},
    remotes: new Map(),
    pending: { stop: () => {} },
    ended: new AbortController(),
    pageLock: { release: () => {} },
  }) as unknown as System
  return { system, files, disk, file }
}
const isToldToClose = async (w: Int32Array): Promise<void> => {
  while (Atomics.load(w, Head.DISK_HOLD) !== DiskHold.LET_GO) await Bun.sleep(1)
}

test.each([0, Errno.NOSPC])(
  "a system that is given up says whether its last changes were saved. The last save answers %p",
  async (errno) => {
    const { system, files, disk, file } = await openSystem()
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
