/**
 * What the disk Worker does in the tables, for a test in which it shares the thread with everybody. It is in the language that the test
 * file has chosen, see `chooseForFile` of `scene.ts`.
 */
import type { SharedDisk } from "../../store/disk/disk.ts"
import { wordsOf } from "../../kernel/core/source.ts"
import type { KernelLayout } from "../../kernel/tables/memory.ts"
import type { TestMemory } from "./page/api/memory.ts"
import { memories } from "./core/version.ts"
import { diskWorker, type DiskSide } from "./world.ts"

interface Beside extends DiskSide {
  /** From now on this disk wakes whoever has waited for it. */
  readonly wakes: (disk: SharedDisk) => SharedDisk
}
export function diskSide(memory: SharedArrayBuffer, at: KernelLayout): Beside {
  const { kernel, side } = diskWorker(memory, at)
  const wakes = (disk: SharedDisk): SharedDisk => {
    disk.onAnswered = side.answered
    disk.lock.onDropped = kernel.mutex.onDropped
    return disk
  }
  return { ...side, wakes }
}
/**
 * The tables in a Worker that plays the disk and has got them in a message. Their memory has another object there, which has to be the
 * one of its core.
 */
export function receivedMemory({ memory, core }: TestMemory): SharedArrayBuffer {
  if (!core) return memory
  const words = wordsOf(core)
  memories.set(words, core)
  return words
}
