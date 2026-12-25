/// <reference lib="webworker" />
/** The one Worker that touches OPFS. It mounts the volume, then saves changes and brings pages in for everybody. */
import "../core-install.ts"
import { lostSince } from "../../store/disk/disk-hold.ts"
import { holdLife } from "../../store/disk/disk-watch.ts"
import { SiteSign } from "../../store/disk/site-sign.ts"
import { isTaken } from "../../store/disk/web-locks.ts"
import { DISK_OWNER, Kernel } from "../core.ts"
import { eraseVolume } from "./disk-erase.ts"
import type { EraseSetup, FromDisk, GoAhead, OwnDiskSetup, TellStage } from "./disk-messages.ts"
import { mountVolume } from "./disk-mount.ts"
import { openOwn, takeAgain } from "./disk-open.ts"
import { progressTeller, ToldFile } from "./disk-progress.ts"
import { keepSaving } from "./disk-sleep.ts"
import { troubleOf } from "./disk-trouble.ts"

export type { DiskSetup } from "./disk-messages.ts"

const post = (message: FromDisk): void => postMessage(message)
const tellStage: TellStage = (stage, detail) => post({ stage, detail })

const going = Promise.withResolvers<void>()
addEventListener("message", ({ data }: MessageEvent<OwnDiskSetup | EraseSetup | GoAhead>) => {
  if ("goAhead" in data) going.resolve()
  else if ("erase" in data) void erase(data)
  else void serve(data)
})
async function serve(setup: OwnDiskSetup): Promise<void> {
  const { memory, at, name, life, pageLock, checkpointAt, places, patience, programs, bell } = setup
  let kernel: Kernel | undefined
  // First of all, because the browser takes its time for that.
  const finding = SiteSign.find()
  try {
    if (!(await isTaken(navigator.locks, pageLock))) return post({ otherLocks: true })
    const tables = new Kernel(memory, at, DISK_OWNER, bell)
    kernel = tables
    await holdLife(life)
    post({ here: true })
    const { file: opened, giveBack } = await openOwn(finding)(name, patience, tellStage)
    await going.promise
    const w = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
    const file = new ToldFile(
      opened,
      progressTeller(w, () => post({ moved: true })),
    )
    const started = performance.now()
    const disk = await mountVolume(memory, at, file, programs, places)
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
async function erase(setup: EraseSetup): Promise<void> {
  const { name, life, pageLock, handoffTimeoutMs, programs } = setup
  try {
    if (!(await isTaken(navigator.locks, pageLock))) return post({ otherLocks: true })
    await holdLife(life)
    post({ here: true })
    // A page that has given this Worker up may have a runtime on the volume by now.
    await going.promise
    await eraseVolume(name, programs, handoffTimeoutMs)
    post({ erased: true })
  } catch (error) {
    post({ trouble: troubleOf(error) })
  }
}
