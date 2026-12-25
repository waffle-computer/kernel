import { doubtFile } from "./disk-hold.ts"
import { loseDisk, type Layout } from "../../kernel/core.ts"
import { type GiveBack, holdLock, isTaken, whenReleased } from "./web-locks.ts"

const volumeLock = (volume: string): string => `volume:${volume}`
/** The Web Lock that a disk Worker holds as long as it lives. `life` is a random text that the page has given it. */
export const lifeLock = (life: string): string => `disk:${life}`

/**
 * The disk Worker takes this before anything else and never gives it back. The browser does, however the Worker ends:
 * that is the only sign that always comes.
 */
export const holdLife = async (life: string): Promise<void> =>
  void (await holdLock(navigator.locks, lifeLock(life)))

/** Whoever has a volume's file open holds this. It keeps a second owner out. */
export const holdVolume = (volume: string, signal?: AbortSignal): Promise<GiveBack> =>
  holdLock(navigator.locks, volumeLock(volume), signal)
export const isVolumeTaken = (volume: string): Promise<boolean> =>
  isTaken(navigator.locks, volumeLock(volume))
/** Resolves when nobody has the volume. Whoever waits stands in line for it, and holds up those behind while its page is frozen. */
export const whenVolumeFree = (volume: string, signal: AbortSignal): Promise<void> =>
  whenReleased(navigator.locks, volumeLock(volume), signal)

/**
 * Takes the volume's lock away from the disk Worker with this `life`, for one that the browser doesn't end. Nobody can tell the
 * browser whom to take a lock from. So whoever gets it just between the look and the request loses it too, but still has the
 * only open file.
 */
export async function freeVolume(
  volume: string,
  life: string,
  locks: Pick<LockManager, "query" | "request"> = navigator.locks,
): Promise<void> {
  const { held = [] } = await locks.query()
  const holderOf = (name: string): string | undefined =>
    held.find((lock) => lock.name === name)?.clientId
  const holder = holderOf(volumeLock(volume))
  if (holder === undefined || holder !== holderOf(lifeLock(life))) return
  await locks.request(volumeLock(volume), { steal: true }, () => undefined)
}

/**
 * For the page, or any Worker that never blocks: wait in line behind disk Worker `disk`. Start it once that Worker is
 * ready, and end it with the signal before stopping the Worker on purpose.
 */
export function watchDisk(
  life: string,
  w: Int32Array,
  at: Layout,
  disk: number,
  signal: AbortSignal,
): void {
  whenReleased(navigator.locks, lifeLock(life), signal).then(
    () => loseDisk(w, at, disk),
    (error: unknown) => {
      if (!signal.aborted) throw error
    },
  )
}

/** What pages of a site keep beside the volumes. */
export const SITE = "waffle-site"
/**
 * For the page: no browser wakes the holder of an open file when the site's data is cleared, but all of them end the
 * connections to databases, and tell their holders within milliseconds. Without this, the disk Worker finds out with its
 * next commit, and Firefox does not finish the clear before that. Ends with the signal.
 *
 * `fill` makes what a new database has. Answers the database, which this keeps open.
 */
export async function watchSite(
  w: Int32Array,
  signal: AbortSignal,
  fill: (site: IDBDatabase) => void,
  databases: Pick<IDBFactory, "open"> = indexedDB,
): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const opening = databases.open(SITE)
    opening.onupgradeneeded = () => fill(opening.result)
    opening.onerror = () => reject(opening.error ?? new Error("no database"))
    opening.onsuccess = () => {
      const database = opening.result
      database.onclose = () => doubtFile(w)
      // An open one keeps all of `w` in memory, and the page can have ended while the browser was opening it.
      if (signal.aborted) database.close()
      else signal.addEventListener("abort", () => database.close())
      resolve(database)
    }
  })
}
