import { loseDisk, type Layout, SiteState } from "../../kernel/core.ts"
import { answerOf } from "../database.ts"
import { patiently } from "../patience.ts"
import { tellSite } from "./disk-hold.ts"
import {
  type GiveBack,
  haveSameHolder,
  holdLock,
  insist,
  isTaken,
  mayHaveLock,
  whenReleased,
} from "./web-locks.ts"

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
/** Whether the disk Worker with this `life` has the volume. */
export const isVolumeWith = (
  volume: string,
  life: string,
  locks: Pick<LockManager, "query"> = navigator.locks,
): Promise<boolean> => insist(() => haveSameHolder(locks, volumeLock(volume), lifeLock(life)))
/** Whether the disk Worker with this `life` has the volume, or can still get it. Fails when the browser doesn't say. */
export const mayHaveVolume = (
  volume: string,
  life: string,
  locks: Pick<LockManager, "query">,
): Promise<boolean> => mayHaveLock(locks, volumeLock(volume), lifeLock(life))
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
  if (!(await haveSameHolder(locks, volumeLock(volume), lifeLock(life)))) return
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

/** A database of its own with a random text in it. After a clear there is none, or a new one with another text. */
export const SITE_SIGN = "waffle-site-sign"
/** A page whose databases always fail waits this long for its first look, and so does its first sync. */
const FIRST_LOOK_MS = 1000
interface Sign {
  readonly database: IDBDatabase
  readonly text: unknown
}
type Databases = Pick<IDBFactory, "open">
async function findOrMakeSign(databases: Databases): Promise<Sign> {
  const opening = databases.open(SITE_SIGN)
  opening.onupgradeneeded = () =>
    void opening.result.createObjectStore(SITE_SIGN).put(crypto.randomUUID(), SITE_SIGN)
  const database = await answerOf(opening)
  try {
    const text = await answerOf(
      database.transaction(SITE_SIGN).objectStore(SITE_SIGN).get(SITE_SIGN),
    )
    return { database, text }
  } catch (error) {
    database.close()
    throw error
  }
}
/**
 * For the page: no browser wakes the holder of an open file when the site's data is cleared, but all of them end the
 * connections to databases, and tell their holders within milliseconds. They also do so when only their process for storage
 * starts again. So look for the same database, which goes with the files, and tell the disk Worker what became of it.
 *
 * Nobody may ask for the site's folder instead. If somebody does after a clear, whoever it is, and the open file from before is
 * closed only then, some versions of Chromium (159 is one) refuse the site's files to all pages until the browser is started
 * again. Ends with the signal.
 */
export async function watchSite(
  w: Int32Array,
  signal: AbortSignal,
  databases: Databases = indexedDB,
  firstLookMs = FIRST_LOOK_MS,
): Promise<void> {
  const open = async (): Promise<unknown> => {
    const { database, text } = await findOrMakeSign(databases)
    const end = (): void => database.close()
    database.onclose = () => {
      signal.removeEventListener("abort", end)
      // It fails only once the page has ended.
      void lookAgain().catch(() => undefined)
    }
    // An open one keeps all of `w` in memory, and the page can have ended while the browser was opening it.
    if (signal.aborted) end()
    else signal.addEventListener("abort", end)
    return text
  }
  const openAgain = (limitMs: number): Promise<unknown> => {
    tellSite(w, SiteState.UNSURE)
    return patiently(open, { limitMs, isAnswer: () => signal.aborted })
  }
  const lookAgain = async (): Promise<void> => {
    const text = await openAgain(Infinity)
    tellSite(w, text === first ? SiteState.KEPT : SiteState.CLEARED)
  }
  /** A clear ends a look that is under way. Then this page has no text from before, and only the file itself can tell. */
  const firstLookFailed = async (): Promise<unknown> => {
    try {
      return await openAgain(firstLookMs)
    } finally {
      tellSite(w, SiteState.KEPT)
    }
  }
  const first = await open().catch(firstLookFailed)
}
