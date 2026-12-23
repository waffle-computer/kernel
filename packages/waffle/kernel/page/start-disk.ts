/// <reference lib="webworker" />
/** The Worker that owns the volume's file. It opens it, puts the programs' names in, and says so to the first program Worker. */
import { diskSleep } from "./disk-sleep.ts"
import { Files, Kernel, DISK_OWNER, type KernelLayout, MEMORY_PLACES } from "../core.ts"
import { installNow, SystemImage } from "../late/system-image.ts"
import { VolumeFile } from "../../store/disk/disk-file.ts"
import { runDisk } from "../../store/disk/disk-loop.ts"
import { holdLife, holdVolume } from "../../store/disk/disk-watch.ts"
import { openVolume } from "../../store/disk/volume.ts"
import { type GiveBack, isTaken } from "../../store/disk/web-locks.ts"
import { LateFile } from "../../store/disk/late-file.ts"
import { mark, marks } from "../worker/marks.ts"
import { imageOf, type PackedProgram } from "../worker/programs.ts"

mark("disk: script runs")
/** What else has to be in a volume before the first program. */
export const furnishing: ((files: Files) => Promise<void>)[] = []
const STORE_OWNER = DISK_OWNER + 1

export interface DiskSetup {
  readonly memory: SharedArrayBuffer
  readonly at: KernelLayout
  readonly name: string
  /** Web Locks: one that the page has, and one for this Worker to hold as long as it lives. */
  readonly pageLock: string
  readonly life: string
  /** Nobody has used this volume yet, so programs need not wait until its file is open. */
  readonly isNew: boolean
  readonly programs: readonly PackedProgram[]
  /** Where to say that the files are there. */
  readonly ready: readonly MessagePort[]
}
export type FromDisk = { readonly opened: true } | { readonly error: string }
const post = (message: FromDisk): void => postMessage(message)
let giveBack: GiveBack

async function openFile(name: string): Promise<VolumeFile> {
  // The root from before the wait for the lock: a clear meanwhile has made it another one.
  const root = await VolumeFile.root()
  giveBack = await holdVolume(name)
  mark("disk: has the lock")
  const file = await VolumeFile.open(name, root)
  mark("disk: opened the file")
  return file
}
async function start({
  memory,
  at,
  name,
  pageLock,
  life,
  isNew,
  programs,
  ready,
}: DiskSetup): Promise<void> {
  mark("disk: told what to open")
  let kernel: Kernel | undefined
  try {
    const opening = openFile(name)
    // It counts once it is waited for.
    opening.catch(() => {})
    const [seesPage] = await Promise.all([isTaken(navigator.locks, pageLock), holdLife(life)])
    if (!seesPage) throw new Error("this page has to be loaded again")
    const tables = new Kernel(memory, at, DISK_OWNER)
    kernel = tables
    const late = isNew ? new LateFile() : undefined
    const file = late ?? (await opening)
    const disk = openVolume(memory, at, STORE_OWNER, file, MEMORY_PLACES)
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
    late?.attach(await opening)
    post({ opened: true })
    const w = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
    await runDisk({
      w,
      at,
      owner: STORE_OWNER,
      disk,
      file,
      sleep: diskSleep(w, tables),
      takeLock: async () => void (giveBack = await holdVolume(name)),
      giveLockBack: () => giveBack(),
    })
  } catch (error) {
    kernel?.wakeDiskWaiters()
    post({ error: String((error as Error).stack ?? error) })
  }
}
addEventListener("message", ({ data }: MessageEvent<DiskSetup>) => void start(data))
