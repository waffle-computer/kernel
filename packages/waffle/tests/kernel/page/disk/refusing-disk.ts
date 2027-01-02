/** A disk Worker over a file in memory that refuses to be written for some time. */
import { DISK_OWNER } from "../../../../kernel/tables/layout.ts"
import { DiskHold, Head } from "../../../../kernel/tables/store.ts"
import { isDirty } from "../../../../kernel/tables/disk.ts"
import type { KernelLayout } from "../../../../kernel/tables/memory.ts"
import { OpenFlag, ROOT_INO } from "../../../../kernel/tables/files.ts"
import { sleep } from "../../../../kernel/tables/sleep.ts"
import { progressTeller, ToldFile } from "../../../../kernel/page/disk-progress.ts"
import { isOnceSaved } from "../../../../store/disk/disk-hold.ts"
import { HandleLost } from "../../../../store/disk/disk-file.ts"
import { MountOver, type OpenFile, runDisk } from "../../../../store/disk/disk-loop.ts"
import { openVolume } from "../../../../store/disk/volume.ts"
import { MemoryFile } from "../../../store/memory-file.ts"
import { mounted } from "../../../store/mounted.ts"
import { put } from "../../../store/one-value.ts"
import { coreFile } from "../../core/files.ts"
import { chooseCore } from "../../core/version.ts"
import { diskSide, receivedMemory } from "../../disk-side.ts"
import type { TestMemory } from "../api/memory.ts"

/** For the volumes that are looked at in here. Nobody waits for it before this Worker listens, or the first message would be lost. */
const chosen = chooseCore(process.env.LAB_CORE, coreFile)

const SIZES = { inodes: 64, pages: 64 }
const DISK = DISK_OWNER + 1
/** When a program deletes a file. A disk that refuses takes that too, unlike a new file. */
export const Moment = {
  /** The disk refuses the last save. */
  REFUSED: "refused",
  /** The save after that is on its way, and has begun without this. */
  SAVING: "saving",
  /** The same, but the page is hidden during that save. */
  HIDDEN: "hidden",
  /** Everything is saved, and the file closes. */
  CLOSING: "closing",
} as const
export type Moment = (typeof Moment)[keyof typeof Moment]
/** What the device does with a write. A broken one takes it, and fails with the flush. */
export const Device = {
  WELL: "well",
  FULL: "full",
  BROKEN: "broken",
  HANGS: "hangs",
  /** The browser ends the open file, and somebody else writes to the volume before it is open again. */
  TAKEN: "taken over",
} as const
export type Device = (typeof Device)[keyof typeof Device]
export interface RefusingDisk extends TestMemory {
  readonly at: KernelLayout
  /** Becomes 1 once the page has written its files. The disk begins after that, because a write would wait for one that refuses. */
  readonly isWritten: Int32Array
  /** What each write finds, once the volume is mounted. */
  readonly writes: readonly Device[]
  /** What any later one finds. */
  readonly rest: Device
  readonly late?: LateFile
  /** The site's data was cleared, which only the answer to a question about the file says. */
  readonly isCleared?: boolean
  /** The browser never answers a question about the file. */
  readonly isSilent?: boolean
}
export interface LateFile {
  readonly moment: Moment
  /** Whether the volume has all changes, as of the last time that its file closed. */
  readonly isSaved: Int32Array
  /** Becomes 1 once the program has deleted its file. Until then the disk goes no further. */
  readonly isDone: Int32Array
}
/** Told to whoever started it. */
export const Told = {
  MOUNTED: "mounted",
  /** The disk has refused a write. */
  REFUSED: "refused",
  /** The save goes on once the page has let go of the file. */
  SLOW: "slow",
  /** The time has come for the program that deletes a file. */
  LATE: "late",
  /** The lock is given back, or taken again. */
  GIVEN: "given",
  TAKEN: "taken",
  /** The device has finished something while the page waits for the file. */
  MOVED: "moved",
  /** This mount can't go on. */
  OVER: "over",
} as const
export type Told = (typeof Told)[keyof typeof Told]
const tell = (what: Told): void => postMessage(what)

/** The page has written both before it ends. */
export const LAST = "/last"
export const GONE = "/gone"
/** The program that deletes one of them at a moment that the test has chosen. It runs beside the page, which hears when that is. */
class LateProgram {
  private hasRefused = false
  private isDone = false
  constructor(
    private readonly w: Int32Array,
    private readonly late: LateFile | undefined,
  ) {}
  private isTime(moment: Moment): boolean {
    return !this.isDone && this.late?.moment === moment
  }
  private change(): void {
    this.isDone = true
    tell(Told.LATE)
    Atomics.wait(this.late!.isDone, 0, 0)
  }
  refused(): void {
    this.hasRefused = true
    if (this.isTime(Moment.REFUSED)) this.change()
  }
  flushing(): void {
    // Until a save has taken what there is, it would take this too.
    if (!this.hasRefused || isDirty(this.w)) return
    if (this.isTime(Moment.SAVING)) this.change()
    if (!this.isTime(Moment.HIDDEN)) return
    tell(Told.SLOW)
    // The page can let go right after the check, and only once. Nobody would wake a disk that sleeps on that value.
    while (isOnceSaved(this.w)) sleep(this.w, Head.DISK_HOLD, DiskHold.ONCE_SAVED)
    this.change()
  }
  closing(file: MemoryFile): void {
    if (!this.late) return
    const { store } = mounted(new MemoryFile(file), SIZES)
    const isThere = (path: string): boolean => store.open(path, OpenFlag.READ, 0) >= 0
    Atomics.store(this.late.isSaved, 0, Number(isThere(LAST) && !isThere(GONE)))
    if (this.isTime(Moment.CLOSING)) this.change()
  }
}

class RefusingFile extends MemoryFile implements OpenFile {
  isLost = false
  writes: Device[] = []
  rest: Device = Device.WELL
  constructor(
    private readonly program: LateProgram,
    private readonly isCleared: boolean,
    private readonly isSilent: boolean,
  ) {
    super()
  }
  private ask(): void {
    const device = this.writes.shift() ?? this.rest
    if (device === Device.HANGS) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
    if (device === Device.TAKEN) {
      this.isLost = true
      throw new HandleLost("the browser has ended it")
    }
    if (device !== Device.FULL) return
    this.program.refused()
    tell(Told.REFUSED)
    throw new DOMException("no room for now", "QuotaExceededError")
  }
  override write(from: Uint8Array, options: { at: number }): number {
    this.ask()
    return super.write(from, options)
  }
  override flush(): void {
    this.program.flushing()
    if (this.rest === Device.BROKEN) throw new Error("the device has failed")
    super.flush()
  }
  override close(): void {
    this.program.closing(this)
  }
  async isSiteKept(): Promise<boolean> {
    return !this.isCleared
  }
  async isCurrent(): Promise<boolean> {
    if (this.isSilent) await new Promise(() => {})
    return !this.isCleared
  }
  async reopen(): Promise<boolean> {
    const { store } = mounted(this, SIZES)
    put(store, "/theirs", 1)
    if (store.sync() !== 0) throw new Error("nobody else could write to the volume")
    this.isLost = false
    return true
  }
}

async function serve(refusing: RefusingDisk): Promise<void> {
  await chosen
  const { at, isWritten, writes, rest, late, isCleared = false, isSilent = false } = refusing
  const memory = receivedMemory(refusing)
  const w = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
  const device = new RefusingFile(new LateProgram(w, late), isCleared, isSilent)
  const file = new ToldFile(
    device,
    progressTeller(w, () => tell(Told.MOVED)),
  )
  const side = diskSide(memory, at)
  const disk = side.wakes(openVolume(memory, at, file, undefined, undefined, side.make))
  // All names in memory, because the page can't wait for them.
  disk.loader.names(ROOT_INO)
  disk.commit()
  Object.assign(device, { writes: writes.slice(), rest })
  tell(Told.MOUNTED)
  Atomics.wait(isWritten, 0, 0)
  const takeLock = async (): Promise<void> => tell(Told.TAKEN)
  const giveLockBack = async (): Promise<void> => tell(Told.GIVEN)
  try {
    await runDisk({ w, at, owner: DISK, disk, file, takeLock, giveLockBack })
  } catch (error) {
    if (!(error instanceof MountOver)) throw error
    tell(Told.OVER)
  }
}
if (!Bun.isMainThread)
  addEventListener("message", ({ data }: MessageEvent<RefusingDisk>) => void serve(data))
