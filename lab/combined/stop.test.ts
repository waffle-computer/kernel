/** Giving a system up, step by step, with its disk Worker's part done here. */
import { expect, test } from "bun:test"
import { setFileState } from "../files/src/shared/disk-hold.ts"
import { isDirty } from "../files/src/shared/disk-state.ts"
import { DiskHold, FileState, Head } from "../files/src/shared/layout.ts"
import { openVolume } from "../files/src/shared/volume.ts"
import { Errno, ROOT_INO } from "../files/src/store.ts"
import { MemoryFile } from "../files/test/memory-file.ts"
import { Files } from "./files.ts"
import { Kernel } from "./kernel/kernel.ts"
import { DISK_OWNER, PAGE_OWNER } from "./kernel/layout.ts"
import { kernelLayout, newMemory } from "./kernel/memory.ts"
import { System } from "./page.ts"

test.each([0, Errno.NOSPC])("a system that is given up says whether its last changes were saved. The last save answers %p", async (errno) => {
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
  const system = Object.assign(Object.create(System.prototype) as object, {
    kernel: new Kernel(memory, at, PAGE_OWNER), files, options: { volume: "one" }, undertaker: {}, remotes: new Map(),
    pending: { stop: () => {} }, ended: new AbortController(), pageLock: { release: () => {} },
  }) as unknown as System
  const answer = system.stop()
  while (Atomics.load(w, Head.DISK_HOLD) !== DiskHold.LET_GO) await Bun.sleep(1)
  expect(Math.abs(disk.commit())).toBe(errno)
  setFileState(w, FileState.CLOSED)
  // The name has left its list, though it may not be on the disk.
  expect(isDirty(w)).toBe(false)
  expect(await answer).toBe(errno === 0)
})
