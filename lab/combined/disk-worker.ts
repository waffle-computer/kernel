/// <reference lib="webworker" />
/** The one Worker that touches OPFS. It mounts the volume, then saves changes and brings pages in for everybody. */
import type { SharedDisk } from "../files/src/shared/disk.ts"
import { DiskState, END, Head, type Layout } from "../files/src/shared/layout.ts"
import type { LogFile } from "../files/src/shared/log-file.ts"
import { openVolume } from "../files/src/shared/volume.ts"
import { Kernel } from "./kernel/kernel.ts"
import { DISK_OWNER } from "./kernel/layout.ts"

/** Commit once programs have been quiet this long, and at the latest this long after the first change, as today. */
const QUIET_MS = 40
const LATEST_MS = 5000
const OPEN_LIMIT_MS = 8000

export interface DiskSetup {
  readonly tables: SharedArrayBuffer
  readonly memory: SharedArrayBuffer
  readonly at: Layout
  readonly name: string
  readonly lockName: string
  readonly checkpointAt?: number
}
interface Openable { createSyncAccessHandle(): Promise<LogFile> }

/** A Worker that was just stopped may hold the file a moment longer. */
async function openFile(file: FileSystemFileHandle): Promise<LogFile> {
  const end = performance.now() + OPEN_LIMIT_MS
  for (;;) {
    try {
      return await (file as unknown as Openable).createSyncAccessHandle()
    } catch (error) {
      if (performance.now() > end) throw error
      await new Promise((r) => setTimeout(r, 5))
    }
  }
}

/** The loop of `lab/files`, which also wakes the programs that wait in the kernel's tables. */
class DiskLoop {
  private readonly w: Int32Array
  constructor(memory: SharedArrayBuffer, private readonly disk: SharedDisk, private readonly kernel: Kernel) {
    this.w = new Int32Array(memory)
  }
  run(): never {
    for (;;) {
      this.waitForWork()
      this.waitForQuiet()
      this.disk.commit()
      this.kernel.wakeDiskWaiters()
    }
  }
  private served(): boolean {
    if (!this.disk.serveLoads()) return false
    this.kernel.wakeDiskWaiters()
    return true
  }
  private wanted(): boolean {
    return Atomics.load(this.w, Head.SYNC_WANT) !== Atomics.load(this.w, Head.SYNC_DONE)
  }
  private dirty(): boolean {
    const { w } = this
    return Atomics.load(w, Head.DIRTY_INODES) !== END || Atomics.load(w, Head.DIRTY_DENTRIES) !== END || Atomics.load(w, Head.DIRTY_PAGES) !== END
  }
  private waitForWork(): void {
    const { w } = this
    for (;;) {
      const wake = Atomics.load(w, Head.DISK_WAKE)
      Atomics.store(w, Head.DISK_IDLE, DiskState.IDLE)
      if (this.served()) continue
      if (this.wanted() || this.dirty()) return
      Atomics.wait(w, Head.DISK_WAKE, wake)
    }
  }
  private waitForQuiet(): void {
    const { w } = this
    const latest = performance.now() + LATEST_MS
    for (;;) {
      const wake = Atomics.load(w, Head.DISK_WAKE)
      const changes = Atomics.load(w, Head.CHANGES)
      Atomics.store(w, Head.DISK_IDLE, DiskState.GATHERING)
      if (this.served()) continue
      if (this.wanted()) return
      const woken = Atomics.wait(w, Head.DISK_WAKE, wake, QUIET_MS) !== "timed-out"
      if (woken || Atomics.load(w, Head.CHANGES) === changes || performance.now() > latest) return
    }
  }
}

addEventListener("message", async ({ data }: MessageEvent<DiskSetup>) => {
  const { tables, memory, at, name, lockName, checkpointAt } = data
  try {
    void navigator.locks.request(lockName, () => new Promise(() => {}))
    const root = await navigator.storage.getDirectory()
    const files: LogFile[] = []
    for (const which of ["a", "b"]) files.push(await openFile(await root.getFileHandle(`${name}-${which}`, { create: true })))
    const started = performance.now()
    const disk = openVolume(memory, at, DISK_OWNER + 1, files as [LogFile, LogFile])
    if (checkpointAt) disk.checkpointAt = checkpointAt
    postMessage({ ready: performance.now() - started })
    new DiskLoop(memory, disk, new Kernel(tables, DISK_OWNER)).run()
  } catch (error) {
    postMessage({ error: String((error as Error).stack ?? error) })
  }
})
