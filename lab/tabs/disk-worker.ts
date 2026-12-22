/// <reference lib="webworker" />
/**
 * The disk Worker of one tab. It gets in line for the volume, and the tab leads once it has both the lock and the open file.
 * From then on it saves for one system after the other, gives the file up and takes it back when the page says so.
 */
import type { DiskSetup } from "../combined/disk-worker.ts"
import { Kernel } from "../combined/kernel/kernel.ts"
import { DISK_OWNER, Doing } from "../combined/kernel/layout.ts"
import { bufferOf } from "../combined/kernel/memory.ts"
import { SiteCleared, VolumeFile } from "../files/src/shared/disk-file.ts"
import { type DiskSleep, MountOver, runDisk } from "../files/src/shared/disk-loop.ts"
import { holdLife, holdVolume } from "../files/src/shared/disk-watch.ts"
import { Head } from "../files/src/shared/layout.ts"
import { openVolume } from "../files/src/shared/volume.ts"
import { type GiveBack, isTaken } from "../files/src/shared/web-locks.ts"
import { DiskNews, type FromDisk, type LineUp, type ToDisk } from "./news.ts"
import { Records } from "./record.ts"

const STORE_OWNER = DISK_OWNER + 1
/** After this long the page is told what it waits for. */
const SAY_SO_MS = 1000
/** Another handle has the file. WebKit has a name of its own for it. */
const TAKEN = ["NoModificationAllowedError", "InvalidStateError"]

let line: LineUp
let file: VolumeFile
let giveBack: GiveBack
/** Whether this tab is in line, and what a tab that left it waits for. */
let isWanted = true
let wanted = Promise.withResolvers<void>()
let waiting = new AbortController()

const tell = (news: DiskNews, more: Omit<FromDisk, "news"> = {}): void => postMessage({ news, ...more } satisfies FromDisk)

/** The browser takes the lock back however this Worker ends. */
async function holdLock(): Promise<GiveBack> {
  for (;;) {
    while (!isWanted) await wanted.promise
    waiting = new AbortController()
    try {
      return await holdVolume(line.volume, waiting.signal)
    } catch (error) {
      if ((error as Error).name !== "AbortError") throw error
    }
  }
}
/**
 * Wait behind the leading tab. The record comes before the file: after a clear, a look for the old file would make some versions
 * of Chromium delete a new tab's files.
 */
async function takeTurn(known?: Records): Promise<void> {
  giveBack = await holdLock()
  if ((await readRecord(known))?.file === line.file) return
  await giveBack()
  throw new SiteCleared()
}
/** A connection from before a clear or a restart has ended. A new one tells how things are now. */
async function readRecord(known?: Records): ReturnType<Records["find"]> {
  try {
    if (known) return await known.find(line.volume)
  } catch {
    // Ask again below.
  }
  const records = await Records.open(() => undefined)
  const found = await records.find(line.volume)
  records.close()
  return found
}

/** A tab that just ended may hold the file longer than its lock, in Firefox for seconds on a busy machine. Nobody else can take it now. */
async function openFile(): Promise<VolumeFile> {
  const late = setTimeout(() => tell(DiskNews.WAITING), SAY_SO_MS)
  for (;;) {
    try {
      const opened = await VolumeFile.open(line.file, await VolumeFile.root())
      clearTimeout(late)
      return opened
    } catch (error) {
      if (!TAKEN.includes((error as Error).name)) throw error
    }
  }
}
async function lineUp(): Promise<void> {
  // Opened while there is time: it takes far longer than the look.
  const records = await Records.open(() => undefined)
  await takeTurn(records)
  const lockAt = Date.now()
  records.close()
  file = await openFile()
  tell(DiskNews.MINE, { lockAt, openAt: Date.now() })
}

/** One system's whole life. How it stands with the file is in `Head.FILE_STATE`, also when the mount is over. */
async function mount(setup: DiskSetup): Promise<void> {
  if (!(await isTaken(navigator.locks, setup.pageLock))) throw new Error("this Worker and its page do not have the same locks")
  await holdLife(setup.life)
  const kernel = new Kernel(setup.memory, setup.at, DISK_OWNER, setup.bell)
  const shared = bufferOf(setup.memory)
  const w = new Int32Array(shared, setup.at.base * Int32Array.BYTES_PER_ELEMENT)
  const started = performance.now()
  const disk = openVolume(shared, setup.at, STORE_OWNER, file)
  if (setup.checkpointAt) disk.checkpointAt = setup.checkpointAt
  disk.onAnswered = () => kernel.wakeDiskWaiters()
  disk.lock.onDropped = kernel.mutex.onDropped
  tell(DiskNews.MOUNTED, { mountMs: performance.now() - started })
  try {
    await runDisk({ w, at: setup.at, owner: STORE_OWNER, disk, file, sleep: sleeper(w, kernel, setup.napMs || Infinity), takeLock: takeTurn, giveLockBack: () => giveBack() })
  } catch (error) {
    kernel.wakeDiskWaiters()
    if (!(error instanceof MountOver)) throw error
  }
}

/** WebKit may wait for this Worker before it lets another one go on, and gets it only between two sleeps. */
function sleeper(w: Int32Array, kernel: Kernel, step: number): DiskSleep {
  return (wake, limitMs) => {
    kernel.doing(Doing.Sleep)
    for (let left = limitMs; left > 0; left -= step) {
      if (Atomics.wait(w, Head.DISK_WAKE, wake, Math.min(step, left)) !== "timed-out") break
      kernel.breathe()
    }
    kernel.doing(Doing.Commit)
  }
}

function withdraw(): void {
  isWanted = false
  wanted = Promise.withResolvers()
  waiting.abort()
}
function back(): void {
  isWanted = true
  wanted.resolve()
}
function fail(error: unknown): void {
  if (error instanceof SiteCleared) return tell(DiskNews.CLEARED)
  tell(DiskNews.FAILED, { error: `${String(error)} ${(error as Error).stack ?? ""}` })
}
addEventListener("message", ({ data }: MessageEvent<ToDisk>) => {
  if ("lineUp" in data) {
    line = data.lineUp
    lineUp().catch(fail)
  } else if ("mount" in data) mount(data.mount).catch(fail)
  else if ("withdraw" in data) withdraw()
  else back()
})
