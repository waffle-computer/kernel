/**
 * A disk Worker over a file in memory that the browser never finishes closing. It answers its first message once the volume is mounted,
 * and begins its work with the second one.
 */
import { DISK_OWNER } from "../../../kernel/tables/layout.ts"
import type { KernelLayout } from "../../../kernel/tables/memory.ts"
import { ROOT_INO } from "../../../kernel/tables/files.ts"
import { type OpenFile, runDisk } from "../../../store/disk/disk-loop.ts"
import { openVolume } from "../../../store/disk/volume.ts"
import { MemoryFile } from "../../store/memory-file.ts"
import { diskSide, receivedMemory } from "../disk-side.ts"
import type { TestMemory } from "./api/memory.ts"

export interface StuckDisk extends TestMemory {
  readonly at: KernelLayout
  /** The disk takes nothing more once the volume is mounted. */
  readonly isFull: boolean
}
const WORD_BYTES = 4
const LOOK_MS = 50

const nextMessage = (): Promise<unknown> =>
  new Promise((resolve) => addEventListener("message", resolve, { once: true }))

class StuckFile extends MemoryFile implements OpenFile {
  readonly isLost = false
  override close(): void {
    const nobody = new Int32Array(new SharedArrayBuffer(WORD_BYTES))
    for (;;) Atomics.wait(nobody, 0, 0, LOOK_MS)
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

async function serve({ at, isFull, ...tables }: StuckDisk): Promise<void> {
  const memory = receivedMemory(tables)
  const side = diskSide(memory, at)
  const file = new StuckFile()
  const owner = DISK_OWNER + 1
  const disk = side.wakes(openVolume(memory, at, owner, file, undefined, undefined, side.make))
  // All names in memory, because the page can't wait for them.
  disk.loader.names(ROOT_INO)
  disk.commit()
  file.isDiskFull = isFull
  const mayBegin = nextMessage()
  postMessage("mounted")
  await mayBegin
  const w = new Int32Array(memory, at.base * WORD_BYTES)
  const giveLockBack = async (): Promise<void> => {}
  await runDisk({ w, at, owner, disk, file, takeLock: async () => {}, giveLockBack })
}
if (!Bun.isMainThread)
  addEventListener("message", ({ data }: MessageEvent<StuckDisk>) => void serve(data), {
    once: true,
  })
