import { doubtFile } from "./disk-hold.ts"
import { loseDisk } from "./disk-state.ts"
import type { Layout } from "./layout.ts"

const volumeLock = (volume: string): string => `volume:${volume}`
/** The Web Lock that a disk Worker holds as long as it lives. `life` is a random text that the page has given it. */
export const lifeLock = (life: string): string => `disk:${life}`

export type GiveBack = () => Promise<void>
/** Take a Web Lock and keep it until it is given back, or this Worker ends. `signal` ends the wait for it, with an `AbortError`. */
function hold(name: string, signal?: AbortSignal): Promise<GiveBack> {
  return new Promise((held, failed) => {
    const whole: Promise<void> = navigator.locks.request(name, { signal }, () => new Promise<void>((end) => held(() => {
      end()
      // Only then has the browser been told. A Worker that goes to sleep before that keeps the lock.
      return whole
    })))
    whole.catch(failed)
  })
}

/**
 * The disk Worker takes this before anything else and never gives it back. The browser does, however the Worker ends:
 * that is the only sign that always comes.
 */
export const holdLife = async (life: string): Promise<void> => void (await hold(lifeLock(life)))

/** Whoever has a volume's file open holds this. It keeps a second owner out. */
export const holdVolume = (volume: string, signal?: AbortSignal): Promise<GiveBack> => hold(volumeLock(volume), signal)

/**
 * For the page, or any Worker that never blocks: wait in line behind disk Worker `disk`. Start it once that Worker is
 * ready, and end it with the signal before stopping the Worker on purpose.
 */
export function watchDisk(life: string, w: Int32Array, at: Layout, disk: number, signal: AbortSignal): void {
  navigator.locks.request(lifeLock(life), { signal }, () => loseDisk(w, at, disk)).catch((error: unknown) => {
    if (!signal.aborted) throw error
  })
}

/** An empty database. Only its connection is of use. */
const SIGN = "volume-sign"
/**
 * For the page: Chromium says nothing to the holder of an open file when the site's data is cleared, but it ends the
 * connections to databases, and tells their holders within milliseconds. Without this, the disk Worker finds out too,
 * but later. Ends with the signal.
 */
export function watchSite(w: Int32Array, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const opening = indexedDB.open(SIGN)
    opening.onerror = () => reject(opening.error ?? new Error("no database"))
    opening.onsuccess = () => {
      const database = opening.result
      database.onclose = () => doubtFile(w)
      signal.addEventListener("abort", () => database.close())
      resolve()
    }
  })
}
