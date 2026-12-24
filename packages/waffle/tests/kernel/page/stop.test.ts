/** Giving a system up, step by step, with its disk Worker's part done here. */
import { expect, test } from "bun:test"
import { fileState, setFileState } from "../../../store/disk/disk-hold.ts"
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
import type { StuckDisk } from "./stuck-disk.ts"

/** Longer than a system waits for its disk. */
const PATIENT_MS = 20_000

/** One that has only a volume, and maybe the Worker that saves it. */
function systemWith(kernel: Kernel, files: Files, disk?: Worker): System {
  return Object.assign(Object.create(System.prototype) as object, {
    kernel,
    files,
    disk,
    options: { volume: "one" },
    undertaker: {},
    remotes: new Map(),
    pending: { stop: () => {} },
    ended: new AbortController(),
    pageLock: { release: () => {} },
  }) as unknown as System
}

test.each([0, Errno.NOSPC])(
  "a system that is given up says whether its last changes were saved. The last save answers %p",
  async (errno) => {
    const at = kernelLayout()
    const memory = newMemory(at)
    const file = new MemoryFile()
    const disk = openVolume(memory, at, DISK_OWNER + 1, file)
    expect(disk.loader.names(ROOT_INO)).toBe(0)
    const files = new Files(memory, at, PAGE_OWNER + 1)
    const { w } = files
    files.putNow("/kept", new Uint8Array([1]))
    expect(disk.commit()).toBe(0)
    file.isDiskFull = errno !== 0
    // Only a name: contents that could not be written go back into a list.
    files.putNow("/last", new Uint8Array(0))
    const system = systemWith(new Kernel(memory, at, PAGE_OWNER), files)
    const answer = system.stop()
    while (Atomics.load(w, Head.DISK_HOLD) !== DiskHold.LET_GO) await Bun.sleep(1)
    expect(Math.abs(disk.commit())).toBe(errno)
    setFileState(w, FileState.CLOSED)
    // The name has left its list, though it may not be on the disk.
    expect(isDirty(w)).toBe(false)
    expect(await answer).toBe(errno === 0)
  },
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
    const answer = systemWith(new Kernel(memory, at, PAGE_OWNER), files, disk).stop()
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
  PATIENT_MS,
)
