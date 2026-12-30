/// <reference lib="webworker" />
/**
 * The one Worker that touches OPFS. It mounts the volume, then saves changes and brings pages in for everybody. Without a
 * volume it does the same with a file in its own memory, and nothing is saved.
 */
import "../../core-install.ts"
import type { FirstLook } from "../../../store/disk/disk-file.ts"
import { isStopped, lostSince } from "../../../store/disk/disk-hold.ts"
import { runDisk } from "../../../store/disk/disk-loop.ts"
import { holdLife } from "../../../store/disk/disk-watch.ts"
import { FileInMemory } from "../../../store/disk/memory-file.ts"
import { openInMemory } from "../../../store/disk/volume.ts"
import { type GiveBack, isTaken } from "../../../store/disk/web-locks.ts"
import { DISK_OWNER, diskFrom, type DiskParts, Kernel, wordsOf } from "../../core.ts"
import { TABLES_VERSION } from "../../tables-version.ts"
import { eraseVolume } from "../disk-erase.ts"
import type {
  DiskDropped,
  DropDisk,
  EraseSetup,
  FromDisk,
  GoAhead,
  MemorySetup,
  OwnDiskSetup,
  PrepareDisk,
  TellStage,
} from "../disk-messages.ts"
import { foundIn, mountVolume } from "../disk-mount.ts"
import { lookFirst, openOwn, openThere, type OwnVolume, takeAgain } from "../disk-open.ts"
import { DiskInbox, type ToDisk as BufferMail } from "../../shared-memory/delivery/disk.ts"
import { workerBuffers } from "../../shared-memory/delivery/worker.ts"
import { partsOf } from "../../core/disk/parts.ts"
import { progressTeller, ToldFile } from "../disk-progress.ts"
import { diskSleep, keepSaving, STORE_OWNER } from "../disk-sleep.ts"
import { troubleOf } from "../disk-trouble.ts"

const post = (message: FromDisk): void => postMessage(message)
const tellStage: TellStage = (stage, detail) => post({ stage, detail })

type Setup = OwnDiskSetup | MemorySetup
const going = Promise.withResolvers<void>()
/** Until go-ahead, no asynchronous wait may keep a copy of these references. */
let pending: Setup | undefined
let first: { readonly kernel: Kernel; readonly begin?: () => DiskParts } | undefined
let taken = false

/** This Worker serves one start. Until go-ahead another Worker may replace it and use the same area. */
function prepare({ version, prepare: core, at, bell }: PrepareDisk): void {
  if (version !== TABLES_VERSION) return
  try {
    const kernel = new Kernel(wordsOf(core), at, DISK_OWNER, bell)
    const begin = diskFrom(core, kernel)
    if (begin) first = { kernel, begin }
  } catch {
    // A failed speculation is retried with the actual setup, where the page can hear the error.
  }
}
const inbox = new DiskInbox()
type ToDisk = BufferMail | Setup | EraseSetup | GoAhead | PrepareDisk | DropDisk
export const receiveDisk = ({ data }: MessageEvent<ToDisk>) => {
  if ("bufferMail" in data) return inbox.receive(data)
  if ("prepare" in data) return prepare(data)
  if ("erase" in data) return void erase(data)
  if ("goAhead" in data) {
    taken = true
    return going.resolve()
  }
  if ("drop" in data) {
    if (taken) return
    first = undefined
    pending = undefined
    postMessage({ dropped: true } satisfies DiskDropped)
    return close()
  }
  if (data.version !== TABLES_VERSION) return post({ otherBuild: true })
  pending = data
  const volume = data.name === undefined ? undefined : { name: data.name, patience: data.patience }
  void serve(data.life, data.pageLock, volume)
}

async function serve(
  life: string,
  pageLock: string,
  volume: Pick<OwnDiskSetup, "name" | "patience"> | undefined,
): Promise<void> {
  let parts: DiskParts | undefined
  try {
    const look = volume && (await lookFirst())
    if (!pending) return
    if (!(await isTaken(navigator.locks, pageLock))) return post({ otherLocks: true })
    if (!pending) return
    first ??= { kernel: new Kernel(pending.memory, pending.at, DISK_OWNER, pending.bell) }
    await holdLife(life)
    if (!pending) return
    post({ here: true })
    if (look) void tellSign(look)
    const opened = volume && (await openOwn(look)(volume.name, volume.patience, tellStage))
    // A page that has given this Worker up may have another one with the same place in the tables.
    await going.promise
    if (!pending || !first) return
    const setup = pending
    const { kernel, begin } = first
    pending = undefined
    first = undefined
    parts = begin ? begin() : partsOf(setup.core, kernel)
    if (setup.name === undefined) await serveMemory(setup, kernel, parts)
    else await serveVolume(setup, kernel, parts, opened!)
  } catch (error) {
    try {
      parts?.answered()
    } finally {
      // From then on this Worker touches nothing any more.
      post({ trouble: troubleOf(error) })
    }
  }
}
async function tellSign(look: FirstLook): Promise<void> {
  const sign = await look.sign
  if (sign) post({ sign: await sign.found })
}
async function serveVolume(
  setup: OwnDiskSetup,
  kernel: Kernel,
  { make, answered, core }: DiskParts,
  { file: opened, giveBack }: OwnVolume,
): Promise<void> {
  const { memory, at, name, checkpointAt, memoryPages, programs } = setup
  const w = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
  opened.isStopped = () => isStopped(w)
  const tellMoved = progressTeller(w, () => post({ moved: true }))
  const file = new ToldFile(opened, tellMoved)
  const started = performance.now()
  const disk = await mountVolume(memory, at, file, programs, memoryPages, make)
  if (checkpointAt) disk.checkpointAt = checkpointAt
  disk.onAnswered = answered
  disk.lock.onDropped = kernel.mutex.onDropped
  disk.onDoubt = () => post({ inDoubtSince: lostSince(w)! })
  const isInDoubt = disk.loss === undefined
  const [ready, found] = [performance.now() - started, foundIn(disk)]
  post({ ready, lostSince: lostSince(w), isInDoubt, found })
  const take = (signal: AbortSignal): Promise<GiveBack> => takeAgain(name, signal)
  const unmount = core && inbox.mount(name, core)
  try {
    await keepSaving({
      memory,
      at,
      kernel,
      disk,
      file,
      giveBack,
      take,
      mail: core && workerBuffers(core),
    })
  } finally {
    unmount?.()
  }
}
/** The same with a file that is only here. */
async function serveMemory(
  { memory, at, memoryPages }: MemorySetup,
  kernel: Kernel,
  { make, answered }: DiskParts,
): Promise<void> {
  const w = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
  const file = new FileInMemory()
  const disk = openInMemory(memory, at, STORE_OWNER, file, memoryPages, make)
  disk.onAnswered = answered
  disk.lock.onDropped = kernel.mutex.onDropped
  post({ ready: 0, lostSince: undefined })
  // The page gives everything up, and nobody takes the file back. It ends this Worker, which must not sleep then: Chromium
  // would need two seconds for that.
  const giveLockBack = (): Promise<never> => new Promise(() => {})
  const takeLock = (): Promise<void> => Promise.resolve()
  const sleep = diskSleep(w, kernel)
  await runDisk({ w, at, owner: STORE_OWNER, disk, file, sleep, takeLock, giveLockBack })
}
async function erase(setup: EraseSetup): Promise<void> {
  const { name, life, pageLock, handoffTimeoutMs, programs } = setup
  try {
    const look = await lookFirst()
    if (!(await isTaken(navigator.locks, pageLock))) return post({ otherLocks: true })
    await holdLife(life)
    post({ here: true })
    void tellSign(look)
    // A page that has given this Worker up may have a runtime on the volume by now.
    await going.promise
    const moved = progressTeller(undefined, () => post({ moved: true }))
    await eraseVolume(name, programs, handoffTimeoutMs, openThere(look), moved)
    post({ erased: true })
  } catch (error) {
    post({ trouble: troubleOf(error) })
  }
}
