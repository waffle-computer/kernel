/** One volume in memory, for a disk Worker on one thread and programs on others. */
import { newTables, type Tables as CoreTables } from "../../../kernel/core/tables.ts"
import { DISK_OWNER } from "../../../kernel/tables/layout.ts"
import { OpenFlag } from "../../../kernel/tables/files.ts"
import { type KernelLayout, kernelLayout } from "../../../kernel/tables/memory.ts"
import { Programs } from "../../store/programs.ts"
import { AREAS } from "../core/builds.ts"
import { memories } from "../core/version.ts"
import { newWorker } from "../world.ts"

/** The lock knows each Worker by a number that is one more than its own. */
export const DISK = DISK_OWNER + 1
/** So few that new tables take little time. */
const SIZES = { rows: 64, pages: 64, processes: 32, pipes: 16, blocks: 32 }
/** The same tables for all threads. */
export interface Tables extends CoreTables {
  readonly at: KernelLayout
}
export function newVolume(): Tables {
  const at = kernelLayout(SIZES)
  return { ...newTables(at, AREAS), at }
}
/** The words of the tables, which the core of this thread uses from now on. */
export function memoryOf(volume: Tables): SharedArrayBuffer {
  const memory = volume.tables.buffer as unknown as SharedArrayBuffer
  memories.set(memory, volume)
  return memory
}
/** The programs of a Worker in the thread that asks. It has chosen its core. `step` runs around every change that they make. */
export function programsOf(volume: Tables, worker: number, step?: () => void): Programs {
  return new Programs(newWorker(memoryOf(volume), volume.at, worker, [], step))
}

export function openNew(store: Programs, path: string): number {
  const handle = store.open(path, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
  if (store.write(handle, new Uint8Array([7]), 0) !== 1) throw new Error(`${path} was not written`)
  return handle
}
export function writeFile(store: Programs, path: string): void {
  store.close(openNew(store, path))
}
