import { loseDisk } from "./disk-state.ts"
import type { Layout } from "./layout.ts"
import { holdLock, whenReleased } from "./web-locks.ts"

/** The Web Lock that the disk Worker of a volume holds as long as it lives. */
export const diskLock = (volume: string): string => `disk:${volume}`

/**
 * The disk Worker takes this before it opens the volume and never lets go. The browser does, however the Worker ends:
 * that is the only sign that always comes. It also keeps a second owner out.
 */
export function holdDisk(volume: string): Promise<void> {
  return holdLock(navigator.locks, diskLock(volume))
}

/**
 * For the page, or any Worker that never blocks: wait in line behind disk Worker `disk`. Start it once that Worker is
 * ready, and end it with the signal before stopping the Worker on purpose.
 */
export function watchDisk(volume: string, w: Int32Array, at: Layout, disk: number, signal: AbortSignal): void {
  whenReleased(navigator.locks, diskLock(volume), signal).then(() => loseDisk(w, at, disk), (error: unknown) => {
    if (!signal.aborted) throw error
  })
}
