/** Repeated mounts after power cuts. Only the last mount is live. Use mounted() for tabs that coexist. */
import type { Volume } from "../../../store/disk/disk.ts"
import { showVolume } from "../../../store/disk/volume.ts"
import { begin, DISK_OWNER, Head, isInDoubt, isSaved, kernelLayout } from "../../kernel/core.ts"
import { diskSide } from "../../kernel/disk-side.ts"
import { newProgramMemory, newWorkerWith, tablesFor, WORKER } from "../../kernel/world.ts"
import type { Mounted, Sizes } from "../mounted.ts"
import { Programs } from "../programs.ts"

/** Read between turns, before another save can overwrite the answer to an outstanding request. */
export const isClean = ({ w }: Programs): boolean =>
  isSaved(w) && w[Head.MARKED] !== 0 && !isInDoubt(w)

/** Keep the two Wasm memories across cuts. Start each mount with empty tables, a new disk and a new process. */
export function reopens({ pages, inodes }: Sizes): (volume: Volume) => Mounted {
  const at = kernelLayout({ processes: 32, pipes: 16, blocks: 32, rows: inodes, pages })
  const memory = tablesFor(at)
  const guest = newProgramMemory()
  const bytes = new Uint8Array(memory)
  return (volume) => {
    bytes.fill(0)
    begin(memory)
    new Uint8Array(guest.buffer).fill(0)
    const { make } = diskSide(memory, at)
    const disk = showVolume(memory, at, DISK_OWNER + 1, volume, undefined, make)
    const world = newWorkerWith(guest, memory, at, WORKER, [])
    return { store: new Programs(world, disk), disk }
  }
}
