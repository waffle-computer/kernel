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
  DiskWaiting,
  EraseSetup,
  FromDisk,
  GoAhead,
  LookForDisk,
  MemorySetup,
  OwnDiskSetup,
  PrepareDisk,
  TellStage,
} from "../disk-messages.ts"
import { foundIn, mountVolume } from "../disk-mount.ts"
import { lookFirst, openOwn, openThere, takeAgain } from "../disk-open.ts"
import { partsOf } from "../../core/disk/parts.ts"
import { progressTeller, ToldFile } from "../disk-progress.ts"
import { diskSleep, keepSaving, STORE_OWNER } from "../disk-sleep.ts"
import { troubleOf } from "../disk-trouble.ts"

const post = (message: FromDisk): void => postMessage(message)
const tellStage: TellStage = (stage, detail) => post({ stage, detail })

type Setup = OwnDiskSetup | MemorySetup
/** Once the page has said go ahead. */
type Begin = () => Promise<DiskParts>
const going = Promise.withResolvers<void>()
let looking: Promise<FirstLook> | undefined

/** Get the root before this Worker's first Web Lock. Setup reuses both. */
async function lookAndHold(life: string): Promise<FirstLook> {
  const look = await lookFirst()
  await holdLife(life)
  postMessage({ waiting: true } satisfies DiskWaiting)
  return look
}
let first: { readonly kernel: Kernel; readonly begin: () => DiskParts } | undefined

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
type ToDisk = Setup | EraseSetup | GoAhead | LookForDisk | PrepareDisk
export const receiveDisk = ({ data }: MessageEvent<ToDisk>) => {
  if ("look" in data) {
    if (data.version !== TABLES_VERSION) return post({ otherBuild: true })
    looking = lookAndHold(data.look)
    looking.catch((error: unknown) => post({ trouble: troubleOf(error) }))
    return
  }
  if ("prepare" in data) prepare(data)
  else if ("goAhead" in data) going.resolve()
  else if ("erase" in data) void erase(data)
  else void serve(data)
}
async function serve(setup: Setup): Promise<void> {
  const { version, memory, at, life, pageLock, bell, core } = setup
  if (version !== TABLES_VERSION) return post({ otherBuild: true })
  let parts: DiskParts | undefined
  try {
    const look = setup.name === undefined ? undefined : await (looking ?? lookFirst())
    if (!(await isTaken(navigator.locks, pageLock))) return post({ otherLocks: true })
    const linked = first
    first = undefined
    const kernel = linked?.kernel ?? new Kernel(memory, at, DISK_OWNER, bell)
    // A page that has given this Worker up may have another one with the same place in the tables.
    const begin = async (): Promise<DiskParts> => {
      await going.promise
      return (parts = linked ? linked.begin() : partsOf(core, kernel))
    }
    if (!looking) await holdLife(life)
    post({ here: true })
    if (look) void tellSign(look)
    if (setup.name === undefined) await serveMemory(setup, kernel, begin)
    else await serveVolume(setup, kernel, begin, look)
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
  begin: Begin,
  look: FirstLook | undefined,
): Promise<void> {
  const { memory, at, name, checkpointAt, memoryPages, patience, programs } = setup
  const { file: opened, giveBack } = await openOwn(look)(name, patience, tellStage)
  const { make, answered } = await begin()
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
  await keepSaving({ memory, at, kernel, disk, file, giveBack, take })
}
/** The same with a file that is only here. */
async function serveMemory(
  { memory, at, memoryPages }: MemorySetup,
  kernel: Kernel,
  begin: Begin,
): Promise<void> {
  const { make, answered } = await begin()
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
