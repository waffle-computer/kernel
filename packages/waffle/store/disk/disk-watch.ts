import { type Databases, isThere } from "../database.ts"
import { LIMIT_MS, patiently } from "../patience.ts"
import { doubtFile } from "./disk-hold.ts"
import { type FolderLook, SiteCleared } from "./disk-file.ts"
import { isPageLife } from "../page-life.ts"
import { openSign, readSign, type Sign, SITE_SIGN, youthLeft } from "./site-sign.ts"
import { ASK_AGAIN_MS, askForStopped } from "./stopped-lock.ts"
import {
  answered,
  type GiveBack,
  haveSameHolder,
  holdLock,
  insist,
  isTaken,
  type Locks,
  locksBeside,
  pause,
  whenOneReleased,
  whenReleased,
} from "./web-locks.ts"

const volumeLock = (volume: string): string => `volume:${volume}`
const LIFE = "disk:"
/** The Web Lock that a disk Worker holds as long as it lives. `life` is a random text that the page has given it. */
export const lifeLock = (life: string): string => LIFE + life

const OWN = "own:"
/**
 * The disk Worker takes this before anything else and never gives it back. The browser does, however the Worker ends:
 * that is the only sign that always comes.
 *
 * A page that hears nothing of its disk Worker starts another one with the same `life`, and the browser may still have the lock of the
 * first one then. So each takes one more, with a name that nobody has had before. This answers that name. Whoever finds that lock taken
 * has found this Worker, and no other one.
 */
export async function holdLife(life: string): Promise<string> {
  const own = OWN + crypto.randomUUID()
  await Promise.all([lifeLock(life), own].map((name) => holdLock(navigator.locks, name)))
  return own
}

/** Whoever has a volume soon has this too. Pages look at it, and nobody waits for it before it does something. */
const ownerLock = (volume: string): string => `owner:${volume}`
const TURN = "turn:"
/** Between the name of a file and a random text. No file here has it in its name. */
const FILE_END = "/"
const FILE = "file:"
/**
 * A disk Worker takes this once it has opened a volume's file, and has it as long as it lives. So whoever waits for the volume can look
 * whether that file is still there. Another Worker can have opened the same file before, so each has a lock of its own.
 */
export const holdFile = async (
  path: string,
  locks: Pick<LockManager, "request"> = navigator.locks,
): Promise<void> => void (await holdLock(locks, FILE + path + FILE_END + crypto.randomUUID()))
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
/** So long whoever waits lets the browser end the Worker itself. That is as long as a page gives one that it has ended. */
const LEFT_MS = 1000
type AllLocks = Pick<LockManager, "query" | "request">
const eitherOf = (own: AbortSignal, given: AbortSignal | undefined): AbortSignal =>
  given ? AbortSignal.any([own, given]) : own
/**
 * Whoever has a volume's file open holds this. It keeps a second owner out. Only disk Workers may wait for it. The browser gives a
 * lock also to a page that has no time for a while, and then nobody else could have the volume.
 *
 * So each time a disk Worker takes the volume, it has two locks beside it. Pages look at one, and wait for the other, whose name nobody
 * has had before.
 *
 * `unwanted` ends every wait. `late` ends only the one for somebody else who has the volume. Without a `folder` this one never takes the
 * volume from a disk Worker that was left, and doesn't look for one.
 */
export async function holdVolume(
  volume: string,
  unwanted?: AbortSignal,
  locks: AllLocks = navigator.locks,
  late?: AbortSignal,
  askAgainMs = ASK_AGAIN_MS,
  folder?: FolderLook,
): Promise<GiveBack> {
  const stopAsking = askForStopped(volume, locks, askAgainMs)
  try {
    for (;;) {
      const giveBack = await holdUnlessTaken(volume, unwanted, locks, late, folder)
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
  folder?: FolderLook,
): Promise<GiveBack | undefined> {
  // Asked for first, so they are there before anybody sees who has the volume. The turn goes last, because pages look when it is over.
  // The first request may end a page that Chromium keeps for going back. Whoever has waited longer gets that page's other locks then, but
  // not the one in question. So that one must not be the volume's. Nothing else may be asked for right before it either: then Chromium
  // comes to the volume before it has ended the page, and the volume's lock is in question too.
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
  const inVain = new AbortController()
  if (folder)
    void freeFromLeft({ volume, locks, folder }, eitherOf(waiting.signal, unwanted)).catch(
      (error: unknown) => {
        // This Worker is from before a clear, so it has no use for the volume. Nothing else ends its wait.
        if (error instanceof SiteCleared) inVain.abort(error)
      },
    )
  let isMine = true
  const lose = (): void => void (isMine = false)
  let endVolume: GiveBack | undefined
  const giveBack = async (): Promise<void> => {
    await endVolume?.()
    await endBeside()
  }
  try {
    endVolume = await holdLock(
      locks,
      volumeLock(volume),
      eitherOf(eitherOf(late, unwanted), inVain.signal),
      lose,
    ).finally(() => waiting.abort())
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
/** The volume that somebody waits for, and how that one asks. */
interface Left {
  readonly volume: string
  readonly locks: AllLocks
  readonly folder: FolderLook
}
/** What a disk Worker's locks say of it. */
interface Owner {
  /** Its page has a lock with this name. */
  readonly page: string
  readonly life: string
  readonly turn: string
  /** The volume's file that it has opened, and its lock for that. */
  readonly path: string
  readonly file: string
}
async function ownerOf({ volume, locks }: Omit<Left, "folder">): Promise<Owner | undefined> {
  const names = await locksBeside(locks, volumeLock(volume))
  const life = names.find((name) => name.startsWith(LIFE))
  const turn = names.find((name) => name.startsWith(TURN))
  const file = names.find((name) => name.startsWith(`${FILE + volume}.`))
  const page = life?.slice(LIFE.length)
  if (!life || !turn || !file || !page || !isPageLife(page)) return undefined
  return { page, life, turn, file, path: file.slice(FILE.length, file.lastIndexOf(FILE_END)) }
}
/**
 * For a disk Worker in line. A page takes the volume from its own disk Worker when the browser doesn't end that one, see `freeVolume`.
 * One that was closed or loaded again can't, and after a clear its Worker can have all its locks for good. So whoever waits does it.
 *
 * It asks who has the volume only once the site has no file of this volume. That question ends every page that Chromium keeps for going
 * back and that has a lock, see `hasVolumeOwner`, and it cuts off the last save of an owner that is just being left. As long as there is
 * a file nobody was left over, and nobody has to be asked.
 *
 * An empty file counts as well, and hides no such Worker. Only whoever has the volume's lock makes a file (`VolumeFile.open`), and this
 * Worker has had it since before the clear. So nobody who shares its locks can have made one since then. A tab that Chromium gives other
 * locks after the clear can. Then this one waits until its page is loaded again, and gets those other locks too.
 */
async function freeFromLeft(left: Left, over: AbortSignal): Promise<void> {
  await pause(STOPPED_MS)
  while (!over.aborted) {
    if (!(await left.folder.hasAny())) await takeFromLeft(left, over)
    await pause(ASK_AGAIN_MS)
  }
}
/**
 * Only the owner's own file decides. When that is gone the site was cleared or the volume erased, and its name never comes back. So what
 * the owner still writes was lost before, and never reaches the next file. While the file is there the owner may be in its last save, with
 * or without a page.
 *
 * The page's lock only says when to look. As long as that page lives it frees the volume itself. It proves nothing: WebKit takes the locks
 * of a page that it suspends.
 */
async function takeFromLeft(left: Left, over: AbortSignal): Promise<void> {
  if (over.aborted) return
  const { volume, locks, folder } = left
  const owner = await insist(() => ownerOf(left), over)
  // One that is starting has no file yet.
  if (!owner) return
  await whenOneReleased(locks, [owner.turn, owner.life, owner.page], over)
  await pause(LEFT_MS)
  if (over.aborted || (await folder.has(owner.path))) return
  const isMeant = (names: readonly string[]): boolean =>
    names.includes(owner.life) && names.includes(owner.file)
  const take = (): Promise<void> => takeFrom(volume, isMeant, locks)
  await insist(() => locks.request(takingLock(volume), { signal: over }, take), over)
}
/**
 * Whether whoever has the volume has a file from before a clear. Then others get it in a moment, also when no person closes anything. Asks
 * for the owner only once the site has no file of this volume, as `freeFromLeft` does.
 */
export async function isVolumeLeft(
  volume: string,
  locks: AllLocks = navigator.locks,
  folder?: FolderLook,
): Promise<boolean> {
  if (!folder || (await folder.hasAny())) return false
  const owner = await insist(() => ownerOf({ volume, locks }))
  return owner !== undefined && !(await folder.has(owner.path))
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
 * `known` is the sign that the disk Worker has found, which can come later. When a clear ends the page's first look, the next one makes
 * a new sign, and only the Worker still knows the one before.
 *
 * Nobody may ask for the site's folder here. Fails if databases fail. Ends with the signal.
 */
export async function watchSite(
  w: Int32Array,
  signal: AbortSignal,
  databases: Databases = indexedDB,
  onCleared = (): void => {},
  known?: Promise<Sign>,
): Promise<void> {
  const sign = await watchSign({ doubt: () => doubtFile(w), onCleared }, signal, databases, known)
  const stop = doubtUntilOld(w, sign)
  if (signal.aborted) stop()
  else signal.addEventListener("abort", stop)
}
/** The same for whoever has no volume in its tables. Resolves with the first sign, from which on it watches. */
export async function watchSign(
  { doubt, onCleared }: SignNews,
  signal: AbortSignal,
  databases: Databases = indexedDB,
  known?: Promise<Sign>,
): Promise<Sign> {
  /**
   * Firefox can hold the answer until a clear ends, and the clear until the disk Worker wakes up.
   * A slow open can outlast the first wake. The Worker may be asleep again when the clear starts.
   */
  const wakingDisk = <T>(answer: Promise<T>): Promise<T> => {
    if (signal.aborted) return answer
    const late = setInterval(doubt, LATE_MS)
    const stop = (): void => {
      clearInterval(late)
      signal.removeEventListener("abort", stop)
    }
    signal.addEventListener("abort", stop)
    return answer.finally(stop)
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
  const sign = await open().catch(() => openAgain())
  void known?.then(async ({ text }) => {
    if (text === sign.text) return
    // The site was cleared between the two looks, whoever has looked first.
    doubt()
    await pause(SURE_MS)
    if (!signal.aborted) onCleared()
  })
  return sign
}
