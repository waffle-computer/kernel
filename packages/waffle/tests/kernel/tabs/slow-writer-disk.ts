/** A disk Worker over a file in memory, whose store another program changes while the last save is being flushed. */
import { isLetGo } from "../../../store/disk/disk-hold.ts"
import { type OpenFile, runDisk } from "../../../store/disk/disk-loop.ts"
import { openVolume } from "../../../store/disk/volume.ts"
import { MemoryFile } from "../../store/memory-file.ts"
import type { Programs } from "../../store/programs.ts"
import { coreFile } from "../core/files.ts"
import { chooseCore } from "../core/version.ts"
import { DiskHold, Head } from "../../../kernel/tables/store.ts"
import { isDirty } from "../../../kernel/tables/disk.ts"
import { ROOT_INO } from "../../../kernel/tables/files.ts"
import { diskSide } from "../disk-side.ts"
import { OTHER } from "../world.ts"
import { DISK, memoryOf, openNew, programsOf, type Tables, writeFile } from "./two-threads.ts"

/** What a program does during the last flush. One that never stops writes during every save. */
export const Late = {
  NOTHING: "does nothing",
  WRITES: "writes",
  FREES: "deletes something",
  NEVER_STOPS: "never stops writing",
} as const
export type Late = (typeof Late)[keyof typeof Late]
export interface LastSave extends Tables {
  readonly late: Late
}

class LateFile extends MemoryFile implements OpenFile {
  isLost = false
  /** What a program does during the last flush. */
  late = (_flush: number): void => {}
  private lastFlushes = 0
  constructor(private readonly w: Int32Array) {
    super()
  }
  override flush(): void {
    super.flush()
    const { w } = this
    // A save can flush before it takes what has changed.
    const isLast = isLetGo(w) && !isDirty(w)
    if (isLast) this.late(this.lastFlushes++)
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

/** `nameless` is an open file that has no name any more. */
function lateWork(late: Late, program: Programs, nameless: number): (flush: number) => void {
  return (flush) => {
    if (late === Late.NEVER_STOPS) return writeFile(program, `/late${flush}`)
    if (flush > 0) return
    if (late === Late.WRITES) writeFile(program, "/late")
    if (late === Late.FREES) program.close(nameless)
  }
}
async function serve({ late, ...volume }: LastSave): Promise<void> {
  await chooseCore(process.env.LAB_CORE, coreFile)
  const { at } = volume
  const memory = memoryOf(volume)
  const w = new Int32Array(memory).subarray(at.base)
  const file = new LateFile(w)
  const side = diskSide(memory, at)
  const disk = side.wakes(openVolume(memory, at, file, undefined, undefined, side.make))
  // All names in memory, because the page can't wait for them.
  disk.loader.names(ROOT_INO)
  const program = programsOf(volume, OTHER)
  const nameless = openNew(program, "/gone")
  if (program.unlink("/gone") !== 0) throw new Error("/gone is still there")
  file.late = lateWork(late, program, nameless)
  postMessage("mounted")
  // The first save is the last one, however long the page takes until it is left. An ordinary one before that would leave it nothing to flush.
  Atomics.wait(w, Head.DISK_HOLD, DiskHold.KEEP)
  const giveLockBack = async (): Promise<void> => {}
  await runDisk({ w, at, owner: DISK, disk, file, takeLock: async () => {}, giveLockBack })
}
if (!Bun.isMainThread)
  addEventListener("message", ({ data }: MessageEvent<LastSave>) => void serve(data))
