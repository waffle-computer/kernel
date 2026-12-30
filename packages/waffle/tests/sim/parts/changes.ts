/** Where the faults of the parts are planted. */
import { join } from "node:path"
import { coreFile, kernelFile } from "../disk/sources.ts"
import { Source as OfLock } from "../lock/changes.ts"

const kernel = (name: string): string => coreFile("terminals", "kernel", name)
export const Source = {
  KERNEL: OfLock.KERNEL,
  OWNER: OfLock.OWNER,
  SCHEDULER: kernelFile("core", "host", "scheduler.ts"),
  FAST: coreFile("combined", "core", "fast.ts"),
  EPOLL: kernel("epoll.ts"),
  EVENTS: kernel("events.ts"),
  FIFOS: kernel("fifos.ts"),
  FILE_LOCKS: kernel("locks.ts"),
  JOBS: coreFile("combined", "kernel", "jobs.ts"),
  LINE: kernel("line.ts"),
  TTY: kernel("tty.ts"),
  /** The page's side of the terminal. */
  PAGE_SCREEN: kernelFile("terminals", "screen.ts"),
  PAGE_LOOKS: kernelFile("page", "own", "notices.ts"),
  /** Where the programs here sleep. */
  TABLES: join(import.meta.dir, "tables.ts"),
} as const
