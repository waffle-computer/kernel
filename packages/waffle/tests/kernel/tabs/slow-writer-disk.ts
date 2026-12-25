/** A disk Worker over a file in memory, whose store another program changes while the last save is being flushed. */
import { layoutOf, OpenFlag, ROOT_INO, SharedStore, type StoreSizes } from "../core.ts"
import { isDirty } from "../../../kernel/core.ts"
import { isLetGo } from "../../../store/disk/disk-hold.ts"
import { type OpenFile, runDisk } from "../../../store/disk/disk-loop.ts"
import { openVolume } from "../../../store/disk/volume.ts"
import { MemoryFile } from "../../store/memory-file.ts"

export const SIZES: StoreSizes = { inodes: 64, dentries: 128, handles: 16, pages: 64 }
export const Owner = { DISK: 9, PAGE: 1, PROGRAM: 2 } as const
/** What a program does during the last flush. One that never stops writes during every save. */
export const Late = {
  NOTHING: "does nothing",
  WRITES: "writes",
  FREES: "deletes something",
  NEVER_STOPS: "never stops writing",
} as const
export type Late = (typeof Late)[keyof typeof Late]
export interface LastSave {
  readonly memory: SharedArrayBuffer
  readonly late: Late
}

const storeOf = (memory: SharedArrayBuffer, owner: number): SharedStore =>
  new SharedStore(memory, layoutOf(SIZES), owner)
function openNew(store: SharedStore, path: string): number {
  const handle = store.open(ROOT_INO, path, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
  if (store.write(handle, new Uint8Array([7]), 0) !== 1) throw new Error(`${path} was not written`)
  return handle
}
export function writeFile(memory: SharedArrayBuffer, owner: number, path: string): void {
  const store = storeOf(memory, owner)
  store.close(openNew(store, path))
}

class LateFile extends MemoryFile implements OpenFile {
  isLost = false
  /** An open file that has no name any more. */
  nameless = 0
  private late = 0
  constructor(private readonly save: LastSave) {
    super()
  }
  override flush(): void {
    super.flush()
    const { memory, late } = this.save
    const w = new Int32Array(memory)
    // A save can flush before it takes what has changed.
    const isLast = isLetGo(w) && !isDirty(w)
    if (!isLast) return
    if (late === Late.NEVER_STOPS) return writeFile(memory, Owner.PROGRAM, `/late${this.late++}`)
    if (this.late++ > 0) return
    if (late === Late.WRITES) writeFile(memory, Owner.PROGRAM, "/late")
    if (late === Late.FREES) storeOf(memory, Owner.PROGRAM).close(this.nameless)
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
  const program = storeOf(save.memory, Owner.PROGRAM)
  file.nameless = openNew(program, "/gone")
  program.unlink(ROOT_INO, "/gone")
  postMessage("mounted")
  const w = new Int32Array(save.memory)
  const giveLockBack = async (): Promise<void> => {}
  await runDisk({ w, at, owner: Owner.DISK, disk, file, takeLock: async () => {}, giveLockBack })
}
if (!Bun.isMainThread)
  addEventListener("message", ({ data }: MessageEvent<LastSave>) => void serve(data))
