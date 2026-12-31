/** A page that opens a volume after another one, whose disk Worker is in the same thread. */
import { inRust } from "../../../kernel/core/disk/disk.ts"
import type { SharedDisk } from "../../../store/disk/disk.ts"
import { openVolume } from "../../../store/disk/volume.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import type { MemoryFile } from "../../store/memory-file.ts"
import { Kernel } from "../core.ts"
import { ROOT_INO } from "../../../kernel/tables/files.ts"
import { DISK_OWNER } from "../../../kernel/tables/layout.ts"
import { kernelLayout } from "../../../kernel/tables/memory.ts"
import { type Task } from "../../../kernel/worker/task/task.ts"
import { newTask, newWorker, tablesFor, USERS, WORKER } from "../world.ts"
import { MEMORY_PAGES } from "./beside-disk.ts"
import { Interrupted } from "./disk-volume.ts"
import { bytesOf, close, moved, open, readAt } from "./programs.ts"
import { diskCore } from "./version.ts"

const SIZES = { pages: 256, processes: 64, rows: 1024 } as const

export function reopened(file: MemoryFile): { readonly h: Hand; readonly disk: SharedDisk } {
  const layout = kernelLayout(SIZES)
  const memory = tablesFor(layout)
  const kernel = new Kernel(memory, layout, DISK_OWNER)
  const core = new Interrupted(diskCore(kernel))
  const disk = openVolume(
    memory,
    layout,
    DISK_OWNER + 1,
    file,
    MEMORY_PAGES,
    undefined,
    inRust(core),
  )
  disk.onAnswered = () => core.answered()
  disk.lock.onDropped = kernel.mutex.onDropped
  disk.loader.names(ROOT_INO)
  const tasks: Task[] = []
  const world = newWorker(memory, layout, WORKER, tasks)
  tasks.push(newTask(world, USERS[0]!))
  world.seat.proc = tasks[0]!
  return { h: new Hand(false).with(world).as(0), disk }
}

/** Most that a program here reads at once. */
const MOST = 32_768
export function contentsOf(h: Hand, path: string): Uint8Array {
  // This one can wait for the names, and `look` can't.
  const fd = open(h, path)
  if (fd < 0) throw new Error(`open ${path}: ${fd}`)
  const { size } = h.look(path)
  const bytes = new Uint8Array(size)
  for (let done = 0; done < size; done += moved(h)) {
    const errno = readAt(h, fd, done, Math.min(size - done, MOST))
    if (errno !== 0 || moved(h) === 0) throw new Error(`read at ${done}: ${errno}`)
    bytes.set(bytesOf(h), done)
  }
  close(h, fd)
  return bytes
}
