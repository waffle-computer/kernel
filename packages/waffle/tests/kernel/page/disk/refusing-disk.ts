/** A disk Worker over a file in memory that refuses to be written for some time. */
import { layoutOf, ROOT_INO, type StoreSizes } from "../../core.ts"
import { type OpenFile, runDisk } from "../../../../store/disk/disk-loop.ts"
import { openVolume } from "../../../../store/disk/volume.ts"
import { MemoryFile } from "../../../store/memory-file.ts"

export const SIZES: StoreSizes = { inodes: 64, dentries: 128, handles: 16, pages: 64 }
const DISK = 9
export interface RefusingDisk {
  readonly memory: SharedArrayBuffer
  /** So many tries in a row fail once the volume is mounted. */
  readonly refusals: number
}
/** Told to whoever started it: that the volume is mounted, and each time that the lock is given back or taken again. */
export const Told = { MOUNTED: "mounted", GIVEN: "given", TAKEN: "taken" } as const
export type Told = (typeof Told)[keyof typeof Told]
const tell = (what: Told): void => postMessage(what)

class RefusingFile extends MemoryFile implements OpenFile {
  readonly isLost = false
  refusals = 0
  override write(from: Uint8Array, options: { at: number }): number {
    if (this.refusals-- > 0) throw new DOMException("no room for now", "QuotaExceededError")
    return super.write(from, options)
  }
  async isCurrent(): Promise<boolean> {
    return true
  }
  async reopen(): Promise<boolean> {
    return true
  }
}

async function serve({ memory, refusals }: RefusingDisk): Promise<void> {
  const at = layoutOf(SIZES)
  const file = new RefusingFile()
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
