/** A disk Worker over a file in memory, whose store another program changes while the last save is being flushed. */
import { layoutOf, OpenFlag, ROOT_INO, SharedStore, type StoreSizes } from "../core.ts"
import { DiskHold, Head, isDirty } from "../../../kernel/core.ts"
import { type OpenFile, runDisk } from "../../../store/disk/disk-loop.ts"
import { openVolume } from "../../../store/disk/volume.ts"
import { MemoryFile } from "../../store/memory-file.ts"

export const SIZES: StoreSizes = { inodes: 64, dentries: 128, handles: 16, pages: 64 }
export const Owner = { DISK: 9, PAGE: 1, PROGRAM: 2 } as const
export interface LastSave {
  readonly memory: SharedArrayBuffer
  /** Whether a program writes during the last flush. */
  readonly writesLate: boolean
}

export function writeFile(memory: SharedArrayBuffer, owner: number, path: string): void {
  const store = new SharedStore(memory, layoutOf(SIZES), owner)
  const handle = store.open(ROOT_INO, path, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
  if (store.write(handle, new Uint8Array([7]), 0) !== 1) throw new Error(`${path} was not written`)
  store.close(handle)
}

class LateFile extends MemoryFile implements OpenFile {
  isLost = false
  private hasWritten = false
  constructor(private readonly save: LastSave) {
    super()
  }
  override flush(): void {
    super.flush()
    const { memory, writesLate } = this.save
    const w = new Int32Array(memory)
    // A save can flush before it takes what has changed.
    const isLast = Atomics.load(w, Head.DISK_HOLD) === DiskHold.LET_GO && !isDirty(w)
    if (!isLast || !writesLate || this.hasWritten) return
    this.hasWritten = true
    writeFile(memory, Owner.PROGRAM, "/late")
  }
  async isSiteKept(): Promise<boolean> {
    return true
  }
  async isCurrent(): Promise<boolean> {
    return true
  }
  async reopen(): Promise<boolean> {
    return true
  }
}

async function serve(save: LastSave): Promise<void> {
  const at = layoutOf(SIZES)
  const file = new LateFile(save)
  const disk = openVolume(save.memory, at, Owner.DISK, file)
  // All names in memory, because the page can't wait for them.
  disk.loader.names(ROOT_INO)
  postMessage("mounted")
  const w = new Int32Array(save.memory)
  const giveLockBack = async (): Promise<void> => {}
  await runDisk({ w, at, owner: Owner.DISK, disk, file, takeLock: async () => {}, giveLockBack })
}
if (!Bun.isMainThread)
  addEventListener("message", ({ data }: MessageEvent<LastSave>) => void serve(data))
