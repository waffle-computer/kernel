/// <reference lib="webworker" />
/**
 * The disk Worker of one tab. It gets in line for the volume, and the tab leads once it has both the lock and the open file.
 * From then on it saves for one system after the other, gives the file up and takes it back when the page says so.
 */
import "../core-install.ts"
import { DiskSweep } from "../shared-memory/sweep/disk.ts"
import { DiskInbox, type ToDisk as BufferMail } from "../shared-memory/delivery/disk.ts"
import { workerBuffers } from "../shared-memory/delivery/worker.ts"
import { diskStart } from "../core/disk/parts.ts"
import { diskSleep, STORE_OWNER } from "../page/disk-sleep.ts"
import type { DiskSetup } from "../page/disk-messages.ts"
import { openForStart } from "../page/disk-mount.ts"
import { OtherBuild } from "../page/needs-reload.ts"
import { TABLES_VERSION } from "../tables-version.ts"
import { SiteCleared, type VolumeFile } from "../../store/disk/disk-file.ts"
import { lostSince } from "../../store/disk/disk-hold.ts"
import { MountOver, runDisk } from "../../store/disk/disk-loop.ts"
import { holdLife } from "../../store/disk/disk-watch.ts"
import type { SharedDisk } from "../../store/disk/disk.ts"
import { isTaken } from "../../store/disk/web-locks.ts"
import { Line } from "./line.ts"
import { DiskNews, type FromDisk, type LineUp, type Lost, type ToDisk } from "./news.ts"

/** After this long the page is told what it waits for. */
const SAY_SO_MS = 1000

const inbox = new DiskInbox()
let line: Line
let file: VolumeFile

const tell = (news: DiskNews, more: Omit<FromDisk, "news"> = {}): void =>
  postMessage({ news, ...more } satisfies FromDisk)

async function lineUp(at: LineUp): Promise<void> {
  line = Line.at(at)
  await holdLife(at.life)
  tell(DiskNews.HERE)
  let late: ReturnType<typeof setTimeout> | undefined
  try {
    const opened = await line.open(() => {
      late = setTimeout(() => tell(DiskNews.WAITING), SAY_SO_MS)
    })
    file = opened.file
    tell(DiskNews.MINE, { lockAt: opened.lockAt, openAt: opened.openAt })
  } finally {
    clearTimeout(late)
  }
}

function lostIn(w: Int32Array, { loss }: SharedDisk): Lost | undefined {
  const since = lostSince(w)
  return since === undefined ? undefined : { since, isInDoubt: loss === undefined }
}

/** One system's whole life. How it stands with the file is in `Head.FILE_STATE`, also when the mount is over. */
async function mount(setup: DiskSetup): Promise<void> {
  if (setup.version !== TABLES_VERSION) throw new OtherBuild("the disk Worker")
  if (!(await isTaken(navigator.locks, setup.pageLock)))
    throw new Error("this Worker and its page do not have the same locks")
  await holdLife(setup.life)
  const { kernel, begin } = diskStart(setup)
  const w = new Int32Array(setup.memory, setup.at.base * Int32Array.BYTES_PER_ELEMENT)
  const started = performance.now()
  const { make, answered, core } = begin()
  const disk = await openForStart(setup, file, { make })
  if (setup.checkpointAt) disk.checkpointAt = setup.checkpointAt
  disk.onAnswered = answered
  disk.lock.onDropped = kernel.mutex.onDropped
  disk.onDoubt = () => tell(DiskNews.IN_DOUBT, { lost: lostIn(w, disk) })
  const mountMs = performance.now() - started
  tell(DiskNews.MOUNTED, { mountMs, lost: lostIn(w, disk) })
  const unmount = core && inbox.mount(setup.name, core)
  // After the mount, which is how its messages reach the page.
  const mapped = core && new DiskSweep(core, disk.loader)
  try {
    await runDisk({
      mail: core && workerBuffers(core),
      mapped,
      w,
      at: setup.at,
      owner: STORE_OWNER,
      disk,
      file,
      sleep: diskSleep(w, kernel),
      takeLock: (signal) => line.takeTurn(undefined, signal),
      giveLockBack: () => line.giveBack(),
      onUnsaved: (refusal) =>
        refusal === undefined ? tell(DiskNews.SAVES) : tell(DiskNews.UNSAVED, { refusal }),
    })
  } catch (error) {
    answered()
    if (!(error instanceof MountOver)) throw error
  } finally {
    unmount?.()
  }
}

function fail(error: unknown): void {
  if (error instanceof SiteCleared) return tell(DiskNews.CLEARED)
  // The person gets the error, and whoever looks for the reason also where it came from.
  console.error(error)
  tell(DiskNews.FAILED, { error: String(error) })
}
addEventListener("message", ({ data }: MessageEvent<ToDisk | BufferMail>) => {
  if ("bufferMail" in data) return inbox.receive(data)
  if ("lineUp" in data) lineUp(data.lineUp).catch(fail)
  else mount(data.mount).catch(fail)
})
