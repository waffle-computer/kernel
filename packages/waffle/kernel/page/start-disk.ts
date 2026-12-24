/// <reference lib="webworker" />
/** The Worker that owns the volume's file. It opens it, puts the programs' names in, and says so to the first program Worker. */
import { keepSaving, STORE_OWNER } from "./disk-sleep.ts"
import { Files, Kernel, DISK_OWNER, type KernelLayout, MEMORY_PLACES } from "../core.ts"
import { installNow, SystemImage } from "../late/system-image.ts"
import { lostSince } from "../../store/disk/disk-hold.ts"
import { holdLife } from "../../store/disk/disk-watch.ts"
import { openWithRetries } from "../../store/disk/volume.ts"
import { isTaken } from "../../store/disk/web-locks.ts"
import { LateFile } from "../../store/disk/late-file.ts"
import { RuntimeStartupStage } from "../../vfs/shared/startup-stage.ts"
import type { DiskTrouble, Patience } from "./disk-messages.ts"
import { openOwn, type OwnVolume, takeAgain } from "./disk-open.ts"
import { troubleOf } from "./disk-trouble.ts"
import { mark, marks } from "../worker/marks.ts"
import { imageOf, type PackedProgram } from "../worker/programs.ts"

mark("disk: script runs")
/** What else has to be in a volume before the first program. */
export const furnishing: ((files: Files) => Promise<void>)[] = []

export interface DiskSetup {
  readonly memory: SharedArrayBuffer
  readonly at: KernelLayout
  readonly name: string
  /** Web Locks: one that the page has, and one for this Worker to hold as long as it lives. */
  readonly pageLock: string
  readonly life: string
  /** How long to wait for whoever has the volume. */
  readonly patience: Patience
  /** Nobody has used this volume yet, so programs need not wait until its file is open. */
  readonly isNew: boolean
  readonly programs: readonly PackedProgram[]
  /** Where to say that the files are there. */
  readonly ready: readonly MessagePort[]
}
export type FromDisk =
  /** `lostSince`: commits that were saved after this time are missing, in ms since 1970. */
  | { readonly opened: true; readonly lostSince: number | undefined }
  | { readonly trouble: DiskTrouble }
const post = (message: FromDisk): void => postMessage(message)

async function openFile(name: string, patience: Patience): Promise<OwnVolume> {
  const volume = await openOwn(name, patience, (stage) => {
    if (stage === RuntimeStartupStage.LockAcquired) mark("disk: has the lock")
  })
  mark("disk: opened the file")
  return volume
}
async function start({
  memory,
  at,
  name,
  pageLock,
  life,
  patience,
  isNew,
  programs,
  ready,
}: DiskSetup): Promise<void> {
  mark("disk: told what to open")
  let kernel: Kernel | undefined
  try {
    const opening = openFile(name, patience)
    // It counts once it is waited for.
    opening.catch(() => {})
    const [seesPage] = await Promise.all([isTaken(navigator.locks, pageLock), holdLife(life)])
    if (!seesPage) throw new Error("this page has to be loaded again")
    const tables = new Kernel(memory, at, DISK_OWNER)
    kernel = tables
    const late = isNew ? new LateFile() : undefined
    const file = late ?? (await opening).file
    const disk = await openWithRetries(memory, at, STORE_OWNER, file, MEMORY_PLACES)
    disk.onAnswered = () => tables.wakeDiskWaiters()
    disk.lock.onDropped = tables.mutex.onDropped
    mark("disk: read the volume")
    const files = new Files(memory, at, STORE_OWNER)
    // What it needs from the disk is brought in this very Worker.
    files.loader = disk.loader
    installNow(files, new SystemImage(imageOf(programs)))
    for (const furnish of furnishing) await furnish(files)
    mark("disk: put the programs in")
    ready.forEach((port, at) => port.postMessage(at === 0 ? marks : []))
    const { file: opened, giveBack } = await opening
    late?.attach(opened)
    post({ opened: true, lostSince: lostSince(files.w) })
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
addEventListener("message", ({ data }: MessageEvent<DiskSetup>) => void start(data))
