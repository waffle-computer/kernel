/// <reference lib="webworker" />
/** The one Worker that touches OPFS. It mounts the volume, then saves changes and brings pages in for everybody. */
import { MountOver } from "../../store/disk/disk-loop.ts"
import { lostSince } from "../../store/disk/disk-hold.ts"
import { holdLife } from "../../store/disk/disk-watch.ts"
import { openVolume } from "../../store/disk/volume.ts"
import { type GiveBack, isTaken } from "../../store/disk/web-locks.ts"
import { DISK_OWNER, FileState, Kernel } from "../core.ts"
import { Busy, type FromDisk, type OwnDiskSetup, type TellStage } from "./disk-messages.ts"
import { lockOf, openOwn, takeVolume } from "./disk-open.ts"
import { progressTeller, ToldFile } from "./disk-progress.ts"
import { keepSaving, STORE_OWNER } from "./disk-sleep.ts"
import { DiskRefusal, troubleOf } from "./disk-trouble.ts"

export type { DiskSetup } from "./disk-messages.ts"

/** A page that comes back waits so long for one that is hidden in the same moment and lets go. */
const RETURN_MS = 1000

const post = (message: FromDisk): void => postMessage(message)
const tellStage: TellStage = (stage, detail) => post({ stage, detail })

/**
 * Who has the volume now may keep it for as long as a person looks at it. This page's programs would stand still all that time,
 * so the volume is lost for them, as on today's kernel.
 */
async function takeAgain(name: string): Promise<GiveBack> {
  try {
    return await takeVolume(
      lockOf(name),
      { onBusy: Busy.Error, reloadGraceMs: RETURN_MS },
      () => {},
    )
  } catch (error) {
    if (!(error instanceof DiskRefusal)) throw error
    throw new MountOver(FileState.CHANGED, "another owner has the volume")
  }
}

addEventListener("message", ({ data }: MessageEvent<OwnDiskSetup>) => void serve(data))
async function serve(setup: OwnDiskSetup): Promise<void> {
  const { memory, at, name, life, pageLock, checkpointAt, places, patience, bell } = setup
  let kernel: Kernel | undefined
  try {
    if (!(await isTaken(navigator.locks, pageLock))) return post({ otherLocks: true })
    const tables = new Kernel(memory, at, DISK_OWNER, bell)
    kernel = tables
    await holdLife(life)
    const { file: opened, giveBack } = await openOwn(name, patience, tellStage)
    const w = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
    const file = new ToldFile(
      opened,
      progressTeller(w, () => post({ moved: true })),
    )
    const started = performance.now()
    const disk = openVolume(memory, at, STORE_OWNER, file, places)
    if (checkpointAt) disk.checkpointAt = checkpointAt
    disk.onAnswered = () => tables.wakeDiskWaiters()
    disk.lock.onDropped = tables.mutex.onDropped
    post({ ready: performance.now() - started, lostSince: lostSince(w) })
    await keepSaving({
      memory,
      at,
      kernel: tables,
      disk,
      file,
      giveBack,
      take: () => takeAgain(name),
    })
  } catch (error) {
    kernel?.wakeDiskWaiters()
    post({ trouble: troubleOf(error) })
  }
}
