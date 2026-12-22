/// <reference lib="webworker" />
/**
 * The disk Worker of one tab. It gets in line for the volume, and leads once it has both the lock and the open file. It
 * gives the file up and takes it back when the page says so, while programs live on.
 */
import type { DiskSetup } from "../combined/disk-worker.ts"
import { Kernel } from "../combined/kernel/kernel.ts"
import { DISK_OWNER, Doing } from "../combined/kernel/layout.ts"
import type { SharedDisk } from "../files/src/shared/disk.ts"
import { type DiskSleep, runDisk } from "../files/src/shared/disk-loop.ts"
import { loseDisk } from "../files/src/shared/disk-state.ts"
import { diskLock, holdDisk } from "../files/src/shared/disk-watch.ts"
import { Head } from "../files/src/shared/layout.ts"
import { openVolume } from "../files/src/shared/volume.ts"
import { DiskNews, type FromDisk, type LineUp, Order, OrderWord } from "./orders.ts"
import { type Handle, OwnedFile } from "./owned-file.ts"
import { Records, type VolumeRecord } from "./record.ts"

const STORE_OWNER = DISK_OWNER + 1
/** After this long the page is told what it waits for. */
const SAY_SO_MS = 1000
const OPEN_POLL_MS = 2
/** Another handle has the file. WebKit has a name of its own for it. */
const TAKEN = ["NoModificationAllowedError", "InvalidStateError"]

export type ToDisk = { readonly lineUp: LineUp } | { readonly mount: DiskSetup } | { readonly back: true } | { readonly withdraw: true } | { readonly reopen: true }
interface Openable { createSyncAccessHandle(): Promise<Handle> }
interface Mounted {
  readonly setup: DiskSetup
  readonly disk: SharedDisk
  readonly kernel: Kernel
}

let line: LineUp
/** The volume's record as it was when this Worker got the lock. */
let record: VolumeRecord
let letGo = (): void => {}
let waiting = new AbortController()
let handle: Handle
let file: OwnedFile
let mounted: Mounted | undefined
let reopenNow = Promise.withResolvers<void>()

const tell = (news: DiskNews, more: Omit<FromDisk, "news"> = {}): void => postMessage({ news, ...more } satisfies FromDisk)

/** Wait in line behind the leading tab. The browser takes the lock back however this Worker ends. */
function takeLock(volume: string): Promise<void> {
  waiting = new AbortController()
  return new Promise((taken, failed) => {
    navigator.locks.request(diskLock(volume), { signal: waiting.signal }, () => {
      taken()
      return new Promise<void>((resolve) => (letGo = resolve))
    }).catch(failed)
  })
}

/**
 * Always from a new look at the storage root: every older one may be from before a clear or a restart, and WebKit's error for a
 * root that is no good any more is the one for a file that is taken. A tab that just ended may hold the file longer than its
 * lock, in Firefox for seconds on a busy machine. Nobody else can take it now, so wait.
 */
async function openFile(create: boolean): Promise<Handle> {
  let sayAt = performance.now() + SAY_SO_MS
  for (;;) {
    try {
      const root = await navigator.storage.getDirectory()
      const entry = (await root.getFileHandle(line.file, { create })) as unknown as Openable
      return await entry.createSyncAccessHandle()
    } catch (error) {
      if (!TAKEN.includes((error as Error).name)) throw error
    }
    if (performance.now() > sayAt) {
      tell(DiskNews.WAITING)
      sayAt = Infinity
    }
    await new Promise((r) => setTimeout(r, OPEN_POLL_MS))
  }
}

/** The connection may be from before a clear or a restart, which ends it. A new one tells how things are now. */
async function readRecord(records: Records): Promise<VolumeRecord | undefined> {
  try {
    return await records.find(line.volume)
  } catch {
    const again = await Records.open(() => undefined)
    return again.find(line.volume)
  }
}
async function lineUp(): Promise<void> {
  // Opened while there is time: it takes far longer than the look below.
  const records = await Records.open(() => undefined)
  await takeLock(line.volume)
  const lockAt = Date.now()
  const found = await readRecord(records)
  records.close()
  if (found?.file !== line.file) {
    letGo()
    return tell(DiskNews.CLEARED)
  }
  record = found
  handle = await openFile(!found.made)
  file = new OwnedFile(handle)
  tell(DiskNews.MINE, { lockAt, openAt: Date.now() })
}

async function mount(setup: DiskSetup): Promise<void> {
  // The page learns by this one, which no other tab wants, that this Worker is gone.
  await holdDisk(setup.name)
  const kernel = new Kernel(setup.tables, DISK_OWNER)
  const started = performance.now()
  const disk = openVolume(setup.memory, setup.at, STORE_OWNER, file)
  if (setup.checkpointAt) disk.checkpointAt = setup.checkpointAt
  disk.onAnswered = () => kernel.wakeDiskWaiters()
  const mountMs = performance.now() - started
  mounted = { setup, disk, kernel }
  await markMade()
  tell(DiskNews.MOUNTED, { mountMs })
  await work(mounted)
}

/** From now on a missing or broken file is damage, and not a volume that was never finished. */
async function markMade(): Promise<void> {
  if (record.made) return
  file.flush()
  const records = await Records.open(() => undefined)
  await records.markMade(line.volume, record)
  records.close()
  record = { ...record, made: true }
}

/** Save and answer until the page wants something else. */
async function work({ setup, disk, kernel }: Mounted): Promise<void> {
  const w = new Int32Array(setup.memory)
  const orders = new Int32Array(line.orders)
  for (;;) {
    runDisk(w, setup.at, STORE_OWNER, disk, sleeper(w, kernel, setup.napMs || Infinity), () => Atomics.load(orders, OrderWord.ORDER) !== Order.NONE)
    const order = Atomics.exchange(orders, OrderWord.ORDER, Order.NONE)
    if (order === Order.PAUSE && (await reopen())) continue
    if (order === Order.AWAY || order === Order.END) giveUp(disk, orders, order === Order.END ? DiskNews.ENDED : DiskNews.AWAY)
    return
  }
}

/** Closed before the lock goes, so that whoever gets the lock finds the file free. It may be stopped between any two steps. */
function giveUp(disk: SharedDisk, orders: Int32Array, news: DiskNews): void {
  disk.commit()
  Atomics.store(orders, OrderWord.SAVED, 1)
  handle.close()
  letGo()
  tell(news)
}

/** Once the page knows that the volume is still there. The lock is still ours, so usually nobody else has written. */
async function reopen(): Promise<boolean> {
  await reopenNow.promise
  reopenNow = Promise.withResolvers()
  try {
    handle.close()
  } catch {
    // It was dead already.
  }
  return goOn()
}

async function back(): Promise<void> {
  try {
    await takeLock(line.volume)
  } catch (error) {
    if ((error as Error).name !== "AbortError") throw error
    // Hidden again before its turn came.
    return tell(DiskNews.AWAY)
  }
  if (await goOn()) await work(mounted!)
}

/**
 * Open the file again and go on, unless another tab has written: then what this one has in memory is worth nothing. The record
 * comes first. After a clear, a look for the old file would make some versions of Chromium delete a new tab's files.
 */
async function goOn(): Promise<boolean> {
  const records = await Records.open(() => undefined)
  const found = await records.find(line.volume)
  records.close()
  if (found?.file !== line.file) {
    letGo()
    tell(DiskNews.CLEARED)
    return false
  }
  handle = await openFile(false)
  if (file.goOnWith(handle)) {
    tell(DiskNews.BACK)
    return true
  }
  const { setup, kernel } = mounted!
  loseDisk(new Int32Array(setup.memory), setup.at, STORE_OWNER)
  kernel.wakeDiskWaiters()
  file = new OwnedFile(handle)
  tell(DiskNews.SUPERSEDED, { lockAt: Date.now(), openAt: Date.now() })
  return false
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

addEventListener("message", ({ data }: MessageEvent<ToDisk>) => {
  const fail = (error: unknown): void => tell(DiskNews.FAILED, { error: String((error as Error).stack ?? error) })
  if ("lineUp" in data) {
    line = data.lineUp
    lineUp().catch(fail)
  } else if ("mount" in data) mount(data.mount).catch(fail)
  else if ("withdraw" in data) waiting.abort()
  else if ("reopen" in data) reopenNow.resolve()
  else back().catch(fail)
})
