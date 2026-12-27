import { loseDisk, type Layout } from "../../kernel/core.ts"
import { type Databases, isThere } from "../database.ts"
import { LIMIT_MS, patiently } from "../patience.ts"
import { doubtFile } from "./disk-hold.ts"
import { openSign, readSign, type Sign, SITE_SIGN, youthLeft } from "./site-sign.ts"
import {
  answered,
  type GiveBack,
  haveSameHolder,
  holdLock,
  insist,
  isTaken,
  type Locks,
  locksBeside,
  moveLine,
  pause,
  whenOneReleased,
  whenReleased,
} from "./web-locks.ts"

const volumeLock = (volume: string): string => `volume:${volume}`
const LIFE = "disk:"
/** The Web Lock that a disk Worker holds as long as it lives. `life` is a random text that the page has given it. */
export const lifeLock = (life: string): string => LIFE + life

/**
 * The disk Worker takes this before anything else and never gives it back. The browser does, however the Worker ends:
 * that is the only sign that always comes.
 */
export const holdLife = async (life: string): Promise<void> =>
  void (await holdLock(navigator.locks, lifeLock(life)))

/** Whoever has a volume soon has this too. Pages look at it, and nobody waits for it before it does something. */
const ownerLock = (volume: string): string => `owner:${volume}`
const TURN = "turn:"
/**
 * A page has this while it takes a volume's lock away. Nobody can tell the browser from whom, so it can hit whoever has got the volume
 * just then. That one waits for this lock, and then knows whether it still has the volume.
 */
const takingLock = (volume: string): string => `taking:${volume}`
/** A page may have no time for a while after it has looked who has a volume. What it saw longer ago than this doesn't count. */
const LOOK_COUNTS_MS = 500
/** So nobody has to wait longer than this for such a page. */
const TAKING_MS = 1000
/** A page gives back within milliseconds what it has taken, unless the browser has stopped it. */
const STOPPED_MS = 500
type AllLocks = Pick<LockManager, "query" | "request">
const eitherOf = (own: AbortSignal, given: AbortSignal | undefined): AbortSignal =>
  given ? AbortSignal.any([own, given]) : own
/**
 * A page has this while the browser has stopped it, and its disk Worker in the middle of something, so that the volume can't be given back.
 */
const stoppedLock = (volume: string): string => `stopped:${volume}`
/** So often somebody who waits for a volume asks for that lock. */
const ASK_AGAIN_MS = 3000
/**
 * For a page that is about to be stopped with its volume. Chromium keeps such a page for a person who goes back, and nobody else gets the
 * volume meanwhile. But it ends the page as soon as somebody asks for a lock that it has. Whoever waits asks for this one, and so a page
 * that hasn't done its last save yet is safe from that. Gives back what the page calls when it goes on.
 */
export function holdStopped(volume: string, locks: Locks): () => void {
  const { promise, resolve } = Promise.withResolvers<void>()
  // Shared, because Chromium forgets those who wait for a lock when it ends the page that has it, see `moveLine`.
  locks.request(stoppedLock(volume), { mode: "shared" }, () => promise).catch(() => undefined)
  return resolve
}
/** Gives back what ends the asking. When the browser refuses a request, the next one comes soon enough. */
function askForStopped(volume: string, locks: Locks, ms: number): () => void {
  const ask = (): Promise<void> =>
    locks.request(stoppedLock(volume), { ifAvailable: true }, () => undefined)
  const asking = setInterval(() => void ask().catch(() => undefined), ms)
  return () => clearInterval(asking)
}
/** For a disk Worker that has just got in line for a volume, see `moveLine`. */
export const moveVolumeLine = (volume: string, locks: Locks): Promise<void> =>
  moveLine(locks, volumeLock(volume))
/**
 * Whoever has a volume's file open holds this. It keeps a second owner out. Only disk Workers may wait for it. The browser gives a
 * lock also to a page that has no time for a while, and then nobody else could have the volume.
 *
 * So each time a disk Worker takes the volume, it has two locks beside it. Pages look at one, and wait for the other, whose name nobody
 * has had before.
 *
 * `unwanted` ends every wait. `late` ends only the one for somebody else who has the volume.
 */
export async function holdVolume(
  volume: string,
  unwanted?: AbortSignal,
  locks: AllLocks = navigator.locks,
  late?: AbortSignal,
  askAgainMs = ASK_AGAIN_MS,
): Promise<GiveBack> {
  const stopAsking = askForStopped(volume, locks, askAgainMs)
  try {
    for (;;) {
      const giveBack = await holdUnlessTaken(volume, unwanted, locks, late)
      if (giveBack) return giveBack
    }
  } finally {
    stopAsking()
  }
}
/** Undefined when a page has taken the volume away again. It meant its own disk Worker, which had the volume before. */
async function holdUnlessTaken(
  volume: string,
  unwanted: AbortSignal | undefined,
  locks: AllLocks,
  late = new AbortController().signal,
): Promise<GiveBack | undefined> {
  // Asked for first, so they are there before anybody sees who has the volume. The turn goes last, because pages look when it is over.
  const over = new AbortController()
  const beside = [ownerLock(volume), TURN + crypto.randomUUID()].map((name) =>
    holdLock(locks, name, over.signal).catch(() => undefined),
  )
  const endBeside = async (): Promise<void> => {
    // The browser may still refuse one, or a page have it that looks. Nobody needs it any more.
    over.abort()
    await Promise.all(beside.map(async (held) => (await held)?.()))
  }
  const waiting = new AbortController()
  // The last owner is gone when this one comes.
  void beside[0]!
    .then(
      (isGiven) => isGiven && freeFromStopped(volume, eitherOf(waiting.signal, unwanted), locks),
    )
    .catch(() => undefined)
  let isMine = true
  const lose = (): void => void (isMine = false)
  let endVolume: GiveBack | undefined
  const giveBack = async (): Promise<void> => {
    await endVolume?.()
    await endBeside()
  }
  try {
    endVolume = await holdLock(locks, volumeLock(volume), eitherOf(late, unwanted), lose).finally(
      () => waiting.abort(),
    )
    // Nobody else has the volume now, so it is never too late for this.
    await whenNobodyTakes(volume, unwanted, locks)
  } catch (error) {
    await giveBack()
    throw error
  }
  if (isMine) return giveBack
  await giveBack()
  return undefined
}
/** Resolves when no page takes the volume away. If one has, this disk Worker has heard of it by then. */
async function whenNobodyTakes(
  volume: string,
  unwanted: AbortSignal | undefined,
  locks: AllLocks,
): Promise<void> {
  const late = new AbortController()
  const timer = setTimeout(() => late.abort(), TAKING_MS)
  const over = eitherOf(late.signal, unwanted)
  try {
    await whenReleased(locks, takingLock(volume), over)
  } catch (error) {
    // The browser may have answered already, or have said meanwhile that the volume was taken away.
    await answered(locks).catch(() => undefined)
    if (!late.signal.aborted) throw error
  } finally {
    clearTimeout(timer)
  }
}
/** Only for a disk Worker. The one who asks can have the volume's lock for a moment. */
export const isVolumeTaken = (volume: string, locks: Locks = navigator.locks): Promise<boolean> =>
  isTaken(locks, volumeLock(volume))
/**
 * The same for a page, which can be busy when it hears the answer. It doesn't ask who has which lock: at that question Chromium ends every
 * page of the site that it keeps for going back and that has a lock.
 */
export const hasVolumeOwner = (volume: string, locks: Locks = navigator.locks): Promise<boolean> =>
  isTaken(locks, ownerLock(volume))
/** Whether the disk Worker with this `life` has the volume. */
export const isVolumeWith = (
  volume: string,
  life: string,
  locks: Pick<LockManager, "query"> = navigator.locks,
): Promise<boolean> => insist(() => haveSameHolder(locks, volumeLock(volume), lifeLock(life)))
/** Where a page waits until a disk Worker doesn't have the volume any more. */
export class VolumeLine {
  /** What the Worker with this `life` had beside the volume. Nobody else ever has a lock with that name, so an old one misleads nobody. */
  private turn: { readonly life: string; readonly name: string } | undefined
  constructor(
    private readonly volume: string,
    private readonly locks: AllLocks = navigator.locks,
    private readonly askAgainMs = ASK_AGAIN_MS,
  ) {}
  async whenLeft(life: string, signal: AbortSignal): Promise<void> {
    const stopAsking = askForStopped(this.volume, this.locks, this.askAgainMs)
    try {
      await this.whenNotWith(life, signal)
    } finally {
      stopAsking()
    }
  }
  /**
   * That Worker can have the volume once more by the time a busy page hears that its turn is over, and then the page waits on. It asks
   * who has the volume only when it has to, see `hasVolumeOwner`.
   */
  private async whenNotWith(life: string, signal: AbortSignal): Promise<void> {
    const { volume, locks } = this
    for (;;) {
      if (this.turn?.life === life) {
        // The turn alone isn't enough: the browser can stop a page that has just taken it from the Worker.
        await whenOneReleased(locks, [this.turn.name, lifeLock(life)], signal)
        if (!(await hasVolumeOwner(volume, locks))) return
      }
      const names = await insist(() => locksBeside(locks, volumeLock(volume)), signal)
      if (!names.includes(lifeLock(life))) return
      const name = names.find((held) => held.startsWith(TURN))
      this.turn = name === undefined ? undefined : { life, name }
      if (name === undefined) await pause()
      signal.throwIfAborted()
    }
  }
}

/**
 * Takes the volume's lock away from the disk Worker with this `life`, for one that the browser doesn't end. That one may end all the
 * same between the look and the request. Whoever has got the volume by then loses it, notices that, and gets in line again.
 */
export async function freeVolume(
  volume: string,
  life: string,
  locks: AllLocks = navigator.locks,
): Promise<void> {
  const isMeant = (names: readonly string[]): boolean => names.includes(lifeLock(life))
  await locks.request(takingLock(volume), {}, () => takeFrom(volume, isMeant, locks))
}
/**
 * For a disk Worker that has the lock beside the volume, but not the volume. The browser may have stopped a page just as it had taken the
 * volume from its own disk Worker. That page then keeps it until somebody looks at it. It is told from an owner by its missing life lock.
 */
async function freeFromStopped(volume: string, over: AbortSignal, locks: AllLocks): Promise<void> {
  await pause(STOPPED_MS)
  if (over.aborted) return
  const isPage = (names: readonly string[]): boolean =>
    names.length > 0 && !names.some((name) => name.startsWith(LIFE))
  if (!isPage(await locksBeside(locks, volumeLock(volume))) || over.aborted) return
  // The stopped page has this one too.
  await locks.request(takingLock(volume), { steal: true }, () => takeFrom(volume, isPage, locks))
}
/** `isMeant` hears which locks the volume's holder has. */
async function takeFrom(
  volume: string,
  isMeant: (names: readonly string[]) => boolean,
  locks: AllLocks,
): Promise<void> {
  for (;;) {
    const askedAt = performance.now()
    const names = await locksBeside(locks, volumeLock(volume))
    if (!isMeant(names)) return
    if (performance.now() - askedAt > LOOK_COUNTS_MS) continue
    // Pages look when that Worker's turn is over, so it goes last. The lock that they look at stays with the Worker. So whoever gets
    // that one knows that the Worker is gone.
    const taking = [volumeLock(volume)].concat(names.filter((name) => name.startsWith(TURN)))
    await Promise.all(taking.map((name) => locks.request(name, { steal: true }, () => undefined)))
    return
  }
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

/**
 * Has the disk Worker look now, and once more when a clear that may have been under way as the site's sign was made is over. Gives back
 * what ends the wait for that.
 */
export function doubtUntilOld(w: Int32Array, sign: Pick<Sign, "madeAt">): () => void {
  doubtFile(w)
  const ms = youthLeft(sign)
  const later = ms > 0 ? setTimeout(doubtFile, ms, w) : undefined
  return () => clearTimeout(later)
}
/** The page has its sign within milliseconds, unless a clear is under way. */
const LATE_MS = 500
/** A disk Worker that hears of a clear needs far less for its own look. */
const SURE_MS = 1000
/** What a page hears of its watch over the site's sign. */
export interface SignNews {
  /** The site's data may have been cleared, just now. */
  doubt(): void
  /**
   * It was cleared for certain: the first sign was gone, or another one in its place, and `SURE_MS` later that is still so. It may come
   * more than once.
   */
  onCleared(): void
}
/**
 * For the page: tell the disk Worker when the site's data may have been cleared. The browser ends the connections to databases
 * then, and their holders hear of it within milliseconds. The disk Worker has a connection too, but hears nothing while it sleeps.
 * What the sign meant it finds out itself, see `SiteSign`. Firefox doesn't even finish a clear before that Worker has woken up.
 * The page begins with this only once the volume is open. What came before that, nobody has told the Worker, so it looks once then,
 * and once more when the sign is old enough to be trusted, see `youthLeft`.
 *
 * Nobody may ask for the site's folder here. Fails if databases fail. Ends with the signal.
 */
export async function watchSite(
  w: Int32Array,
  signal: AbortSignal,
  databases: Databases = indexedDB,
  onCleared = (): void => {},
): Promise<void> {
  const sign = await watchSign({ doubt: () => doubtFile(w), onCleared }, signal, databases)
  const stop = doubtUntilOld(w, sign)
  if (signal.aborted) stop()
  else signal.addEventListener("abort", stop)
}
/** The same for whoever has no volume in its tables. Resolves with the first sign, from which on it watches. */
export async function watchSign(
  { doubt, onCleared }: SignNews,
  signal: AbortSignal,
  databases: Databases = indexedDB,
): Promise<Sign> {
  /** Firefox answers nothing of this while it clears, and goes on with that only once the disk Worker has woken up. */
  const wakingDisk = <T>(answer: Promise<T>): Promise<T> => {
    const late = setTimeout(doubt, LATE_MS)
    return answer.finally(() => clearTimeout(late))
  }
  const isAnswer = (): boolean => signal.aborted
  let first: Sign | undefined
  /** What the open connection has said. */
  let current: Sign | undefined
  const open = async (): Promise<Sign> => {
    const database = await wakingDisk(openSign(databases))
    const end = (): void => database.close()
    // If this connection ends already now, that is a sign like any other.
    const sign = await readSign(database).catch((error: unknown) => {
      end()
      doubt()
      throw error
    })
    first ??= sign
    current = sign
    database.onclose = () => {
      signal.removeEventListener("abort", end)
      current = undefined
      doubt()
      // It fails only once the page has ended.
      void lookAgain().catch(() => undefined)
    }
    // An open one keeps all of the page's tables in memory, and the page can have ended while the browser was opening it.
    if (signal.aborted) end()
    else signal.addEventListener("abort", end)
    return sign
  }
  const isGone = async (): Promise<boolean> => {
    if (!current && !(await wakingDisk(isThere(SITE_SIGN, LIMIT_MS, databases)))) return true
    const { text } = current ?? (await open())
    return text !== first?.text
  }
  const lookAgain = async (): Promise<void> => {
    const isCleared = (): Promise<boolean> => patiently(isGone, { limitMs: Infinity, isAnswer })
    if (!(await isCleared())) return
    await pause(SURE_MS)
    if (!signal.aborted && (await isCleared()) && !signal.aborted) onCleared()
  }
  const openAgain = (): Promise<Sign> => {
    doubt()
    return patiently(open, { isAnswer })
  }
  // A clear ends a look that is under way.
  return open().catch(() => openAgain())
}
