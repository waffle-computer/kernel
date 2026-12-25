/** A disk Worker over a file in memory that refuses to be written for some time. */
import {
  Head,
  isDirty,
  layoutOf,
  OpenFlag,
  PAGE,
  PAGE_OWNER,
  ROOT_INO,
  SharedStore,
  sleep,
  type StoreSizes,
} from "../../core.ts"
import { progressTeller, ToldFile } from "../../../../kernel/page/disk-progress.ts"
import { isOnceSaved } from "../../../../store/disk/disk-hold.ts"
import type { SharedDisk } from "../../../../store/disk/disk.ts"
import { HandleLost } from "../../../../store/disk/disk-file.ts"
import { MountOver, type OpenFile, runDisk } from "../../../../store/disk/disk-loop.ts"
import { openVolume } from "../../../../store/disk/volume.ts"
import { MemoryFile } from "../../../store/memory-file.ts"
import { mounted } from "../../../store/mounted.ts"
import { put } from "../../../store/one-value.ts"

export const SIZES: StoreSizes = { inodes: 64, dentries: 128, handles: 16, pages: 64 }
const DISK = 9
/** Pages for each save while the volume is filled. */
const PIECE = 16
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
export interface RefusingDisk {
  readonly memory: SharedArrayBuffer
  /** What each write finds, once the volume is mounted. */
  readonly writes: readonly Device[]
  /** What any later one finds. */
  readonly rest: Device
  /** There is no room for what programs could still write, and the file can't grow before the disk has refused once. */
  readonly isTight?: boolean
  readonly late?: LateFile
}
export interface LateFile {
  readonly moment: Moment
  /** Whether the volume has all changes, as of the last time that its file closed. */
  readonly isSaved: Int32Array
}
/** Told to whoever started it. */
export const Told = {
  MOUNTED: "mounted",
  /** The disk has refused a write. */
  REFUSED: "refused",
  /** The save goes on once the page has let go of the file. */
  SLOW: "slow",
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
/** Deletes one of them at a moment that the test has chosen. */
class LateProgram {
  private readonly w: Int32Array
  private hasRefused = false
  private isDone = false
  constructor(
    private readonly memory: SharedArrayBuffer,
    private readonly late: LateFile | undefined,
  ) {
    this.w = new Int32Array(memory)
  }
  private isTime(moment: Moment): boolean {
    return !this.isDone && this.late?.moment === moment
  }
  private change(): void {
    this.isDone = true
    // Not before the volume is mounted.
    const store = new SharedStore(this.memory, layoutOf(SIZES), PAGE_OWNER)
    if (store.unlink(ROOT_INO, GONE) !== 0) throw new Error("the program could not delete its file")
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
    while (isOnceSaved(this.w)) sleep(this.w, Head.DISK_HOLD, Atomics.load(this.w, Head.DISK_HOLD))
    this.change()
  }
  closing(file: MemoryFile): void {
    if (!this.late) return
    const { store } = mounted(new MemoryFile(file), SIZES)
    const isThere = (path: string): boolean => store.open(ROOT_INO, path, OpenFlag.READ, 0) >= 0
    Atomics.store(this.late.isSaved, 0, Number(isThere(LAST) && !isThere(GONE)))
    if (this.isTime(Moment.CLOSING)) this.change()
  }
}

class RefusingFile extends MemoryFile implements OpenFile {
  isLost = false
  writes: Device[] = []
  rest: Device = Device.WELL
  constructor(private readonly program: LateProgram) {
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
    this.limit = Infinity
    this.program.refused()
    tell(Told.REFUSED)
    throw new DOMException("no room for now", "QuotaExceededError")
  }
  override write(from: Uint8Array, options: { at: number }): number {
    this.ask()
    return super.write(from, options)
  }
  override flush(): void {
    if (this.rest === Device.BROKEN) throw new Error("the device has failed")
    this.program.flushing()
    super.flush()
  }
  override close(): void {
    this.program.closing(this)
  }
  async isCurrent(): Promise<boolean> {
    return true
  }
  async reopen(): Promise<boolean> {
    const { store } = mounted(this, SIZES)
    put(store, "/theirs", 1)
    if (store.sync() !== 0) throw new Error("nobody else could write to the volume")
    this.isLost = false
    return true
  }
}

/** With a file that is saved, until there is less room than a store promises to its programs. */
function fill(disk: SharedDisk, file: MemoryFile, store: SharedStore): void {
  file.limit = file.getSize()
  const old = store.open(ROOT_INO, "/old", OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
  const bytes = new Uint8Array(PIECE * PAGE).fill(1)
  // A write takes as much as memory has room for just then.
  for (let at = 0; disk.space.free > SIZES.pages;) {
    const wrote = store.write(old, bytes, at)
    if (wrote <= 0 || disk.commit() !== 0)
      throw new Error(`the volume was full before that: ${wrote}`)
    at += wrote
  }
  store.close(old)
}
async function serve({ memory, writes, rest, isTight, late }: RefusingDisk): Promise<void> {
  const at = layoutOf(SIZES)
  const w = new Int32Array(memory)
  const device = new RefusingFile(new LateProgram(memory, late))
  const file = new ToldFile(
    device,
    progressTeller(w, () => tell(Told.MOVED)),
  )
  const disk = openVolume(memory, at, DISK, file)
  // All names in memory, because the page can't wait for them.
  disk.loader.names(ROOT_INO)
  disk.commit()
  if (isTight) fill(disk, device, new SharedStore(memory, at, PAGE_OWNER))
  Object.assign(device, { writes: writes.slice(), rest })
  tell(Told.MOUNTED)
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
