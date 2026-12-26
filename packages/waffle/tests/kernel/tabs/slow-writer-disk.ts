/** A disk Worker over a file in memory, whose store another program changes while the last save is being flushed. */
import { newTables } from "../../../kernel/core/tables.ts"
import { isLetGo } from "../../../store/disk/disk-hold.ts"
import { type OpenFile, runDisk } from "../../../store/disk/disk-loop.ts"
import { openVolume } from "../../../store/disk/volume.ts"
import { MemoryFile } from "../../store/memory-file.ts"
import { Programs } from "../../store/programs.ts"
import { coreFile } from "../core/files.ts"
import { chooseCore, memories } from "../core/version.ts"
import {
  DISK_OWNER,
  isDirty,
  type KernelLayout,
  kernelLayout,
  OpenFlag,
  ROOT_INO,
} from "../core.ts"
import { newWorker, OTHER } from "../world.ts"

/** The lock knows each Worker by a number that is one more than its own. */
const DISK = DISK_OWNER + 1
/** So few that new tables take little time. */
const SIZES = { rows: 64, pages: 64, processes: 32, pipes: 16, blocks: 32 }
/** What a program does during the last flush. */
export const Late = { NOTHING: "nothing", WRITES: "writes", FREES: "frees" } as const
export type Late = (typeof Late)[keyof typeof Late]
/** The same tables for both threads. */
export interface Tables {
  readonly tables: WebAssembly.Memory
  readonly at: KernelLayout
}
export interface LastSave extends Tables {
  readonly late: Late
}
export function newVolume(): Tables {
  const at = kernelLayout(SIZES)
  return { tables: newTables(at), at }
}
/** The programs of a Worker in the thread that asks. It has chosen its core. */
export function programsOf({ tables, at }: Tables, worker: number): Programs {
  const memory = tables.buffer as unknown as SharedArrayBuffer
  memories.set(memory, tables)
  return new Programs(newWorker(memory, at, worker, []), undefined, worker)
}

function openNew(store: Programs, path: string): number {
  const handle = store.open(path, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
  if (store.write(handle, new Uint8Array([7]), 0) !== 1) throw new Error(`${path} was not written`)
  return handle
}
export function writeFile(store: Programs, path: string): void {
  store.close(openNew(store, path))
}

class LateFile extends MemoryFile implements OpenFile {
  isLost = false
  /** What a program does during the last flush. */
  late = (): void => {}
  private wasLate = false
  constructor(private readonly w: Int32Array) {
    super()
  }
  override flush(): void {
    super.flush()
    const { w } = this
    // A save can flush before it takes what has changed.
    const isLast = isLetGo(w) && !isDirty(w)
    if (!isLast || this.wasLate) return
    this.wasLate = true
    this.late()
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
function lateWork(late: Late, program: Programs, nameless: number): () => void {
  if (late === Late.WRITES) return () => writeFile(program, "/late")
  if (late === Late.FREES) return () => void program.close(nameless)
  return () => {}
}
async function serve({ late, ...volume }: LastSave): Promise<void> {
  await chooseCore(process.env.LAB_CORE, coreFile)
  const { tables, at } = volume
  const w = new Int32Array(tables.buffer).subarray(at.base)
  const file = new LateFile(w)
  const disk = openVolume(tables.buffer as unknown as SharedArrayBuffer, at, DISK, file)
  // All names in memory, because the page can't wait for them.
  disk.loader.names(ROOT_INO)
  const program = programsOf(volume, OTHER)
  const nameless = openNew(program, "/gone")
  if (program.unlink("/gone") !== 0) throw new Error("/gone is still there")
  file.late = lateWork(late, program, nameless)
  postMessage("mounted")
  const giveLockBack = async (): Promise<void> => {}
  await runDisk({ w, at, owner: DISK, disk, file, takeLock: async () => {}, giveLockBack })
}
if (!Bun.isMainThread)
  addEventListener("message", ({ data }: MessageEvent<LastSave>) => void serve(data))
