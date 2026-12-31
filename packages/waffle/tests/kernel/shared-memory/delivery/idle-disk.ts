/// <reference lib="webworker" />
/** The disk Worker of a stored volume in a thread of its own, as `receive-disk.ts` runs it, over a file in memory. */
import { type DiskMail, type OpenFile, runDisk } from "../../../../store/disk/disk-loop.ts"
import type { SharedDisk } from "../../../../store/disk/disk.ts"
import { openVolume } from "../../../../store/disk/volume.ts"
import { DiskCore } from "../../../../kernel/core/disk/disk.ts"
import type { Tables } from "../../../../kernel/core/tables.ts"
import { diskSleep, STORE_OWNER } from "../../../../kernel/page/disk-sleep.ts"
import { DiskInbox, type ToDisk } from "../../../../kernel/shared-memory/delivery/disk.ts"
import { workerBuffers } from "../../../../kernel/shared-memory/delivery/worker.ts"
import { MemoryFile } from "../../../store/memory-file.ts"
import type { RustCore } from "../../../../kernel/core.ts"
import { ROOT_INO } from "../../../../kernel/tables/files.ts"
import { type KernelLayout } from "../../../../kernel/tables/memory.ts"
import { Head } from "../../../../kernel/tables/store.ts"
import { coreFile } from "../../core/files.ts"
import { chooseCore, diskCore, diskWorker, memories } from "../../core/version.ts"

export const VOLUME = "idle"
export const MOUNTED = "mounted"
/** What this Worker and the test tell each other in shared words. */
export enum Told {
  /** So many sleeps have begun. */
  NAPS,
  /** 1 while it keeps itself awake for a message. */
  IS_DUE,
  /** So many messages were heard. */
  HEARD,
  /** 1: the next sleep has to wait before it begins. */
  HOLDS,
  /** 1 while it does that. By then it has looked for messages. */
  IS_HELD,
  /** What keeps it busy until it hears the next message, one of `Rush`. */
  RUSH,
  /** 1: the next flush fails, and with it the store for good. */
  FAILS,
  /** 1 while another tab has the volume's lock. */
  LOCKED,
  WORDS,
}
/** What programs do so fast that there is more to do each time the disk Worker looks. */
export enum Rush {
  NONE,
  /** They read what is not in memory. */
  READS,
  SYNCS,
  /** They change so many pages that these have to be written before anybody asks. */
  WRITES,
  /** They sync again as soon as they hear that the store has failed. */
  FAILED_SYNCS,
}
export interface IdleDisk {
  readonly tables: Tables
  readonly at: KernelLayout
  readonly told: Int32Array
  /** The browser loses every wake-up of `Atomics.waitAsync`. */
  readonly losesWakes: boolean
}

class QuietFile extends MemoryFile implements OpenFile {
  readonly isLost = false
  constructor(private readonly told: Int32Array) {
    super()
  }
  override flush(): void {
    if (Atomics.exchange(this.told, Told.FAILS, 0) !== 0)
      throw new DOMException("the device fails", "UnknownError")
    super.flush()
  }
  async isSiteKept(): Promise<boolean> {
    return true
  }
  async isCurrent(): Promise<boolean> {
    return true
  }
  async reopen(): Promise<boolean> {
    return true
  }
}

const inbox = new DiskInbox()
function loseWakes(): void {
  const never = { async: true, value: new Promise<"ok">(() => {}) } as const
  Object.assign(Atomics, { waitAsync: () => never })
}
const isRush = (told: Int32Array, rush: Rush): boolean => Atomics.load(told, Told.RUSH) === rush
/** The same answers, which the test sees too. */
function watched(mail: DiskMail, told: Int32Array, w: Int32Array): DiskMail {
  const isDue = (): boolean => {
    const answer = mail.isDue()
    Atomics.store(told, Told.IS_DUE, Number(answer))
    // The next page is wanted before this Worker sleeps.
    if (answer && isRush(told, Rush.READS)) Atomics.add(w, Head.DISK_WAKE, 1)
    return answer
  }
  return { isDue, heard: () => mail.heard() }
}
/** Each time before the disk Worker looks what is to be saved. */
function rush(disk: SharedDisk, told: Int32Array, w: Int32Array): void {
  const serveLoads = disk.serveLoads.bind(disk)
  disk.serveLoads = (mayCommit) => {
    if (isRush(told, Rush.SYNCS)) Atomics.add(w, Head.SYNC_WANT, 1)
    // Only the count: as many are changed again as soon as these are written.
    if (isRush(told, Rush.WRITES)) w[Head.DIRTY_PAGE_COUNT] = disk.at.pages
    else if (w[Head.DIRTY_PAGE_COUNT] === disk.at.pages) w[Head.DIRTY_PAGE_COUNT] = 0
    return serveLoads(mayCommit)
  }
}
async function serve({ tables, at, told, losesWakes }: IdleDisk): Promise<void> {
  if (losesWakes) loseWakes()
  await chooseCore(process.env.LAB_CORE, coreFile)
  const memory = tables.tables.buffer as unknown as SharedArrayBuffer
  memories.set(memory, tables)
  let core: RustCore | undefined
  const { kernel, side } = diskWorker(memory, at, (owner) => {
    core = diskCore(owner)
    return new DiskCore(core)
  })
  if (!core) throw new Error("only a disk Worker in Rust gets buffers")
  const file = new QuietFile(told)
  const disk = openVolume(memory, at, STORE_OWNER, file, undefined, undefined, side.make)
  disk.lock.onDropped = kernel.mutex.onDropped
  disk.loader.names(ROOT_INO)
  disk.commit()
  const w = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
  disk.onAnswered = () => {
    side.answered()
    if (!isRush(told, Rush.FAILED_SYNCS)) return
    Atomics.add(w, Head.SYNC_WANT, 1)
    Atomics.add(w, Head.DISK_WAKE, 1)
  }
  const rest = diskSleep(w, kernel)
  const sleep = (wake: number, limitMs: number): void => {
    if (Atomics.load(told, Told.HOLDS) !== 0) {
      Atomics.store(told, Told.IS_HELD, 1)
      Atomics.wait(told, Told.HOLDS, 1)
      Atomics.store(told, Told.IS_HELD, 0)
    }
    Atomics.add(told, Told.NAPS, 1)
    rest(wake, limitMs)
  }
  rush(disk, told, w)
  inbox.mount(VOLUME, core)
  postMessage(MOUNTED)
  await runDisk({
    w,
    at,
    owner: STORE_OWNER,
    disk,
    file,
    sleep,
    mail: watched(workerBuffers(core), told, w),
    takeLock: async () => void (await Atomics.waitAsync(told, Told.LOCKED, 1).value),
    giveLockBack: async () => {},
  })
}
if (!Bun.isMainThread) {
  let heard: Int32Array
  addEventListener("message", ({ data }: MessageEvent<IdleDisk | ToDisk>) => {
    if ("tables" in data) {
      heard = data.told
      return void serve(data)
    }
    Atomics.store(heard, Told.RUSH, Rush.NONE)
    inbox.receive(data)
    Atomics.add(heard, Told.HEARD, 1)
  })
}
