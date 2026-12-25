/** A disk Worker over a file in memory that refuses to be written for some time. */
import {
  DiskHold,
  Head,
  isDirty,
  layoutOf,
  OpenFlag,
  PAGE,
  PAGE_OWNER,
  ROOT_INO,
  SharedStore,
  type StoreSizes,
} from "../../core.ts"
import { letGo, takeBack } from "../../../../store/disk/disk-hold.ts"
import { type OpenFile, runDisk } from "../../../../store/disk/disk-loop.ts"
import { openVolume } from "../../../../store/disk/volume.ts"
import { MemoryFile } from "../../../store/memory-file.ts"
import { mounted } from "../../../store/mounted.ts"

export const SIZES: StoreSizes = { inodes: 64, dentries: 128, handles: 16, pages: 64 }
const DISK = 9
/** When a program makes one more file. */
export const Moment = {
  /** The first last save is refused. The page has just been seen again, and lets go once more after that. */
  REFUSED: "refused",
  /** The page has asked for its file once more, and it is about to open. */
  RETURNING: "returning",
  /** The next save is on its way, and has begun without this. */
  SAVING: "saving",
  /** The same, but the page's time is over by then, and it lets go of the file during this save. */
  TOO_SLOW: "too slow",
  /** Everything is saved, and the file closes once more. */
  CLOSING: "closing",
} as const
export type Moment = (typeof Moment)[keyof typeof Moment]
export interface RefusingDisk {
  readonly memory: SharedArrayBuffer
  /** So many tries in a row fail once the volume is mounted. */
  readonly refusals: number
  readonly late?: LateFile
}
export interface LateFile {
  readonly moment: Moment
  /** Whether the file on the disk has it, as of the last time that it closed. */
  readonly isSaved: Int32Array
}
/**
 * Told to whoever started it: that the volume is mounted, each time that the lock is given back or taken again, and that a save
 * goes on until the page lets go.
 */
export const Told = { MOUNTED: "mounted", GIVEN: "given", TAKEN: "taken", SLOW: "slow" } as const
export type Told = (typeof Told)[keyof typeof Told]
const tell = (what: Told): void => postMessage(what)

const LATE = "/late"
/** A program writes at a moment that the test has chosen, once. */
class LateProgram {
  private readonly w: Int32Array
  private readonly store: SharedStore
  private isBack = false
  private isDone = false
  constructor(
    memory: SharedArrayBuffer,
    private readonly late: LateFile | undefined,
  ) {
    this.w = new Int32Array(memory)
    this.store = new SharedStore(memory, layoutOf(SIZES), PAGE_OWNER)
  }
  private isTime(moment: Moment): boolean {
    return !this.isDone && this.late?.moment === moment
  }
  private write(): void {
    this.isDone = true
    const handle = this.store.open(ROOT_INO, LATE, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
    this.store.write(handle, new Uint8Array(PAGE).fill(1), 0)
    this.store.close(handle)
  }
  refused(): void {
    if (!this.isTime(Moment.REFUSED)) return
    takeBack(this.w)
    this.write()
    letGo(this.w)
  }
  returning(): void {
    this.isBack = true
    if (this.isTime(Moment.RETURNING)) this.write()
  }
  flushing(): void {
    // Until a save has taken what there is, it would take this too.
    if (!this.isBack || isDirty(this.w)) return
    if (this.isTime(Moment.SAVING)) this.write()
    if (!this.isTime(Moment.TOO_SLOW)) return
    tell(Told.SLOW)
    Atomics.wait(this.w, Head.DISK_HOLD, DiskHold.KEEP)
    this.write()
  }
  closing(file: MemoryFile): void {
    if (!this.late) return
    const { store } = mounted(new MemoryFile(file), SIZES)
    Atomics.store(this.late.isSaved, 0, Number(store.open(ROOT_INO, LATE, OpenFlag.READ, 0) >= 0))
    if (this.isBack && this.isTime(Moment.CLOSING)) this.write()
  }
}

class RefusingFile extends MemoryFile implements OpenFile {
  readonly isLost = false
  refusals = 0
  constructor(private readonly program: LateProgram) {
    super()
  }
  override write(from: Uint8Array, options: { at: number }): number {
    if (this.refusals-- <= 0) return super.write(from, options)
    this.program.refused()
    throw new DOMException("no room for now", "QuotaExceededError")
  }
  override flush(): void {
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
    this.program.returning()
    return true
  }
}

async function serve({ memory, refusals, late }: RefusingDisk): Promise<void> {
  const at = layoutOf(SIZES)
  const file = new RefusingFile(new LateProgram(memory, late))
  const disk = openVolume(memory, at, DISK, file)
  // All names in memory, because the page can't wait for them.
  disk.loader.names(ROOT_INO)
  disk.commit()
  file.refusals = refusals
  tell(Told.MOUNTED)
  const takeLock = async (): Promise<void> => tell(Told.TAKEN)
  const giveLockBack = async (): Promise<void> => tell(Told.GIVEN)
  await runDisk({
    w: new Int32Array(memory),
    at,
    owner: DISK,
    disk,
    file,
    takeLock,
    giveLockBack,
  })
}
if (!Bun.isMainThread)
  addEventListener("message", ({ data }: MessageEvent<RefusingDisk>) => void serve(data))
