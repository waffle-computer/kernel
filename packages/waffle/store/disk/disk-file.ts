import { Damaged } from "./damage.ts"
import { type Folder, isOlderPlace, refuseOlder } from "../older-workspace.ts"
import { SITE_CLEARED, type SiteSign } from "./site-sign.ts"

/**
 * The only way to a volume's bytes. A `FileSystemSyncAccessHandle` fits as it is, and a test can put its own in place.
 *
 * What the store relies on, and nothing more:
 * - `write` may take fewer bytes than asked without an error, and may throw after it has written some. What it wrote can
 *   be read back at once, also through a file that is opened later.
 * - `read` past the end gives fewer bytes. It throws when the device fails, and never gives fewer for that.
 * - `truncate` to a larger size fills with zeros. It may throw, and then the size is as before.
 * - After `flush` has returned, everything written or truncated before it survives a crash. After it has thrown, nothing
 *   is known about what was written since the last one that returned.
 * - A crash keeps, loses or tears each 512-byte sector written since that flush, in any order. It can lose a `truncate`
 *   and keep a `write` that came after it. The file then ends where the last write that was kept ends.
 * - Any call may throw `HandleLost`. Then the file has to be opened again, and everything above still holds, but for one
 *   thing: a flush covers only what was written through the same open file.
 */
export interface DiskFile {
  /** When known, whether a call on this handle has already reported its loss. */
  readonly isLost?: boolean
  read(into: Uint8Array, options: { at: number }): number
  write(from: Uint8Array, options: { at: number }): number
  flush(): void
  getSize(): number
  truncate(size: number): void
  close(): void
  /** Nothing in the segment at this byte counts any more, until it is written again. */
  vacate?(at: number): void
}

/** The browser has ended this open file, but perhaps not the file itself: WebKit does so when its network process restarts. */
export class HandleLost extends Error {
  constructor(cause: unknown) {
    super(`the open file has ended: ${String(cause)}`)
  }
}
/**
 * The device did not give what is there. That can pass, so it says nothing about the volume. Whoever cannot do without it
 * fails with this, and never says that the volume is damaged: a page may offer to erase one that is.
 */
export class Unreadable extends Error {
  constructor(at: number, cause: unknown) {
    super(`the volume's file cannot be read at byte ${at}: ${String(cause)}`, { cause })
  }
}
/** A device can hesitate and give a block a moment later. So it is asked so often before anybody goes on without that block. */
export const LOOKS_MOST = 3
/** The disk does not have what was written there, or does not give it. Whoever can do without that goes on. */
export const isMissing = (error: unknown): error is Damaged | Unreadable =>
  error instanceof Damaged || error instanceof Unreadable
/** Read, and throw `Unreadable` when the device fails. */
export function readAt(file: DiskFile, into: Uint8Array, at: number): number {
  try {
    return file.read(into, { at })
  } catch (error) {
    throw error instanceof HandleLost ? error : new Unreadable(at, error)
  }
}
const nameOf = (error: unknown): unknown => (error as { name?: unknown } | undefined)?.name
const ENDED = "InvalidStateError"
const NOT_THERE = "NotFoundError"

/** The part of the browser's storage that this needs. */
export interface Directory extends Folder {
  isSameEntry(other: Directory): Promise<boolean>
  getFileHandle(name: string, options?: { create?: boolean }): Promise<unknown>
  removeEntry(name: string): Promise<void>
}
export interface SiteStorage {
  getDirectory(): Promise<Directory>
  estimate(): Promise<{ readonly quota?: number; readonly usage?: number }>
}
interface Openable {
  createSyncAccessHandle(): Promise<DiskFile>
  /** Also while somebody has the file open. */
  getFile(): Promise<{ readonly size: number }>
}
const siteStorage = (): SiteStorage => navigator.storage as unknown as SiteStorage

const LIMIT_MS = 8000
const LOOK_AGAIN_MS = 5
/** Until the time is over, or the signal comes. */
export function pause(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const end = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", end)
      resolve()
    }
    const timer = setTimeout(end, ms)
    signal?.addEventListener("abort", end)
  })
}
/** What ends the tries early. */
interface Insisting {
  readonly sign?: SiteSign | undefined
  readonly signal?: AbortSignal | undefined
}
/** Nobody has to ask again: the file is not there, or somebody has found out that the site was cleared. */
const isAnswer = (error: unknown): boolean =>
  error instanceof SiteCleared || nameOf(error) === NOT_THERE
/**
 * Try until it works, for a while. A Worker that was just stopped may hold the file a moment longer, and the browser's
 * process for storage may be starting again. Only a file that is not there is an answer, and a clear of the site's data, after which
 * WebKit has the same error for ever. The signal ends it, but not in a try.
 */
async function insist<T>(work: () => Promise<T>, { sign, signal }: Insisting = {}): Promise<T> {
  const end = performance.now() + LIMIT_MS
  for (;;) {
    signal?.throwIfAborted()
    try {
      return await work()
    } catch (error) {
      if (performance.now() > end || isAnswer(error)) throw error
    }
    await pause(LOOK_AGAIN_MS, signal)
    // Not before the pause: in Chromium 159, 37 of 100 clears broke the site's files then, and 10 of 100 like this.
    await stopIfCleared(sign)
  }
}
const bytesLeft = (file: DiskFile, at: number): number => Math.max(0, file.getSize() - at)
const openHandle = (entry: unknown, how?: Insisting): Promise<DiskFile> =>
  insist(() => (entry as Openable).createSyncAccessHandle(), how)

/**
 * The root as the browser gives it now, if it is still the same one. Only a `false` that comes twice counts: WebKit also gives
 * one for a root from before its network process restarted.
 */
async function sameRoot(storage: SiteStorage, root: Directory): Promise<Directory | undefined> {
  const now = await storage.getDirectory()
  if (await root.isSameEntry(now)) return now
  const again = await storage.getDirectory()
  return (await root.isSameEntry(again)) ? again : undefined
}
const isSameRoot = async (storage: SiteStorage, root: Directory): Promise<boolean> =>
  (await sameRoot(storage, root)) !== undefined

/** The site's files were deleted while this was waiting or at work. Only a new page can start again. */
export class SiteCleared extends Error {
  constructor() {
    super(SITE_CLEARED)
  }
}
/**
 * For whoever goes on with the site's files, right before that. Some versions of Chromium (159 is one) do harm when somebody lists the
 * folder from before a clear, or looks up, makes or opens a file in it. That can delete what a new tab has saved, or make the browser
 * refuse the site's files to everybody until it is started again. The latter also happens when somebody asks for the site's folder
 * while a file from before is still open. The answer takes about 1 ms. A clear between it and the next step isn't noticed, and can
 * still do that harm: in Chromium 159 it did in 3 of 140 clears while a Worker tried every 20 ms, and in 39 of 40 when the Worker
 * didn't ask. When the sign can't tell, this goes on as if nothing was cleared.
 */
export async function stopIfCleared(sign: SiteSign | undefined): Promise<void> {
  if (sign && !(await sign.isKept())) throw new SiteCleared()
}
/** What tells later whether the site's data was cleared. Whoever opens a volume looks for it before the file. */
export interface FirstLook {
  readonly root: Promise<Directory>
  readonly sign: Promise<SiteSign | undefined>
}
/**
 * A clear can come between any two steps while a volume is being opened, and each browser has other errors for that. So whoever opens
 * it asks the sign what an error meant. One that is still young can have been made after the clear, and then the root tells.
 */
export async function openUnlessCleared<T>(
  open: () => Promise<T>,
  look: Partial<FirstLook>,
  storage = siteStorage(),
): Promise<T> {
  try {
    return await open()
  } catch (error) {
    // The sign may give no answer the next time, and then the folder would be asked for.
    if (error instanceof SiteCleared) throw error
    const sign = await look.sign
    await stopIfCleared(sign)
    if (sign?.isOld || (await isKnownRoot(storage, look.root))) throw error
    throw new SiteCleared()
  }
}
/** Where none was found, and where the browser doesn't answer, nothing speaks for a clear. */
async function isKnownRoot(
  storage: SiteStorage,
  looking: Promise<Directory> | undefined,
): Promise<boolean> {
  try {
    const root = await looking
    return root === undefined || (await isSameRoot(storage, root))
  } catch {
    return true
  }
}

/**
 * The open file of a volume, with what it takes to tell whether it is still the site's. Its name has a random part, and
 * nothing ever uses a name from before a clear again: Chromium can block such a path until it is restarted, and with a
 * wrong step deletes the files of the next tab.
 */
export class VolumeFile implements DiskFile {
  /** Its handle has ended, and `reopen` has to come before the next call. */
  isLost = false
  /** See `OpenFile.wasStopped`. */
  wasStopped = false
  /**
   * Whether the page is stopped. Then the file closes instead of being changed. It is asked right before each change, with no other call
   * between: Chromium stops a Worker's script only where a function or the next round of a loop begins. If the page ends then, the
   * script still goes on for a while. Up to version 160 its next write ends the whole process, after it has reached a file that another
   * tab may have by then.
   */
  isStopped: () => boolean = () => false
  private readonly openedAt = Date.now()
  /** The folder was the same once the sign was old, and had the file. Then the sign goes with this file, as one does that was old when it was opened. */
  private isCompared = false
  private constructor(
    private readonly storage: SiteStorage,
    private root: Directory,
    readonly path: string,
    private handle: DiskFile,
    private readonly sign?: SiteSign,
  ) {}

  /** The root of the site's storage. Look it up before asking for the volume's lock, and hand it to `open` after that. */
  static root(storage = siteStorage()): Promise<Directory> {
    return storage.getDirectory()
  }

  /** Open the volume, or make its file. Only with the volume's lock. Without a `sign` only the site's folder tells of a clear. */
  static async open(
    volume: string,
    root: Directory,
    storage = siteStorage(),
    sign?: SiteSign,
  ): Promise<VolumeFile> {
    const look: FolderAsk = { storage, root, sign, since: Date.now() }
    const known = await pathIn(volume, look)
    const path = known ?? `${volume}.${crypto.randomUUID()}`
    // Also when it is known: in Chromium 159 a look for a file that a clear has taken breaks the site's files at another moment.
    const entry = await root.getFileHandle(path, { create: true })
    const file = new VolumeFile(storage, root, path, await openHandle(entry, { sign }), sign)
    try {
      // Chromium 161 also makes a file for a folder from before a clear, beside the one of a new tab. Nobody removes it, because the new
      // tab may have found it and saved its files there. While it is empty, `choosePath` passes over it.
      if (file.getSize() === 0) await stopIfMoved(look)
      return file
    } catch (error) {
      // The mount retries a lost handle by opening the same file again.
      if (error instanceof HandleLost) return file
      // After a clear Chromium can hang in close(). The Worker ends then, but it can retry other errors.
      if (!(error instanceof SiteCleared)) file.close()
      throw error
    }
  }
  /** The same for a volume that is there. Never makes a file. */
  static async find(
    volume: string,
    root: Directory,
    storage = siteStorage(),
    sign?: SiteSign,
  ): Promise<VolumeFile | undefined> {
    const path = await pathIn(volume, { storage, root, sign, since: Date.now() })
    if (path === undefined) return undefined
    const entry = await root.getFileHandle(path)
    return new VolumeFile(storage, root, path, await openHandle(entry, { sign }), sign)
  }

  private call<T>(work: () => T): T {
    try {
      return work()
    } catch (error) {
      if (nameOf(error) !== ENDED || this.answers()) throw error
      this.isLost = true
      throw new HandleLost(error)
    }
  }
  /** Chromium and WebKit have the same error for a device that fails and for a handle that has ended. Only the first still has a size. */
  private answers(): boolean {
    try {
      this.handle.getSize()
      return true
    } catch {
      return false
    }
  }
  read(into: Uint8Array, options: { at: number }): number {
    return this.call(() => {
      const count = this.handle.read(into, options)
      // Firefox has no error for a device that fails. It returns a number that means nothing, and `into` is as it was.
      if (count !== into.length && count !== bytesLeft(this.handle, options.at))
        throw new Error(`the device cannot read byte ${options.at}`)
      return count
    })
  }
  write(from: Uint8Array, options: { at: number }): number {
    return this.call(() => {
      if (this.isStopped()) this.closeStopped()
      return this.handle.write(from, options)
    })
  }
  flush(): void {
    this.call(() => this.handle.flush())
  }
  getSize(): number {
    return this.call(() => this.handle.getSize())
  }
  truncate(size: number): void {
    this.call(() => {
      if (this.isStopped()) this.closeStopped()
      this.handle.truncate(size)
    })
  }
  private closeStopped(): never {
    this.close()
    this.isLost = this.wasStopped = true
    throw new HandleLost("the browser stops the page")
  }
  /** Nothing is left to close of one whose handle has ended. */
  close(): void {
    if (!this.isLost) this.handle.close()
  }

  /** See `OpenFile.looking`. */
  get looking(): Promise<void> | undefined {
    return this.sign?.looking
  }
  /** See `OpenFile.signComing`. */
  get signComing(): Promise<void> | undefined {
    return this.sign?.coming
  }
  /** False when the site's sign says that its data was cleared, as of some moment after the call. Asks for no file and no folder. */
  async isSiteKept(): Promise<boolean> {
    return this.sign?.isKept() ?? true
  }

  /**
   * True when what is written here is still the site's, as of some moment after the call. After a clear in Chromium
   * and WebKit, writes and flushes go on without an error, into a file that is deleted. The site's sign says whether that can
   * have happened. If something has, but no clear, or if there is no sign, the root has to be compared before
   * the file is looked up by its name: in Chromium a look into the old root would delete the next tab's files. The root alone is not
   * enough, because Chromium can also delete the files and leave the root as it was. Firefox waits for this file to be closed before it
   * finishes the clear.
   *
   * The file can be opened again before the answer comes: its handle ended, or a hidden page is back. Then the browser has
   * just said that the file is still there, and what the answer says is only about the handle from before.
   */
  async isCurrent(): Promise<boolean> {
    const { handle, sign } = this
    const isSure = this.isCompared || sign?.wasOldAt(this.openedAt)
    if (isSure && (await sign?.isUnbroken())) return true
    const isOld = sign?.isOld ?? false
    if (!(await this.isSiteKept())) return false
    let isSame: boolean
    try {
      isSame = await this.isThere()
    } catch {
      return this.askClosed(handle)
    }
    if (this.handle !== handle) return true
    // The handle has ended: that is a restart of the browser's storage, or a clear. `reopen` finds out. The handle has to be asked
    // also when the root is the same: in Firefox it is after a clear too.
    try {
      this.getSize()
    } catch (error) {
      if (!(error instanceof HandleLost)) throw error
      return false
    }
    if (isSame) this.isCompared = isOld
    return isSame
  }

  /** The root is still the same one, and has this file. Only whoever has the volume's lock makes files, and none gets this name again. */
  private async isThere(): Promise<boolean> {
    const root = await sameRoot(this.storage, this.root)
    // A clear can come after that answer.
    if (!root || !(await this.isSiteKept())) return false
    try {
      await root.getFileHandle(this.path)
      return true
    } catch (error) {
      if (nameOf(error) === NOT_THERE) return false
      throw error
    }
  }

  /** How much more the browser would let this site store, or `undefined` when it does not say. */
  async bytesLeft(): Promise<number | undefined> {
    try {
      const { quota, usage } = await this.storage.estimate()
      return quota === undefined || usage === undefined ? undefined : Math.max(0, quota - usage)
    } catch {
      return undefined
    }
  }

  /**
   * The browser refuses to answer. Firefox does so while it clears the site's data and waits for this file to be closed. So
   * close it, and ask until there is an answer. If the root is the same, `reopen` finds out whether the file is still there,
   * and also if the old root has ended for good, as in WebKit when its network process has restarted.
   */
  private async askClosed(handle: DiskFile): Promise<boolean> {
    handle.close()
    const { root } = this
    const isLost = await insist(async () => {
      try {
        return await isSameRoot(this.storage, root)
      } catch (error) {
        if (nameOf(error) === ENDED) return true
        throw error
      }
    })
    if (this.handle !== handle) return true
    this.isLost = isLost
    return false
  }

  /**
   * Delete the file, once it is closed. The root is compared before each try and the sign asked, because in Chromium a step in one from
   * before a clear can delete the files of the next tab. So the file is looked up in the root that was compared, never in the old one.
   */
  async remove(): Promise<void> {
    const isRemoved = await insist(async () => {
      const root = await sameRoot(this.storage, this.root)
      // A clear can come after that answer.
      await stopIfCleared(this.sign)
      await root?.removeEntry(this.path)
      return root !== undefined
    }).catch((error: unknown) => {
      if (nameOf(error) === NOT_THERE) return true
      throw error
    })
    if (!isRemoved) throw new SiteCleared()
  }

  /**
   * Open the same file again. False when it is not there any more. Never makes one. After the signal it is open, or this rejects as
   * soon as the browser has answered.
   */
  async reopen(signal?: AbortSignal): Promise<boolean> {
    if (!(await this.isSiteKept())) return false
    const how = { sign: this.sign, signal }
    try {
      await insist(() => this.openSame(how), how)
      return true
    } catch (error) {
      if (isAnswer(error)) return false
      throw error
    }
  }
  private async openSame(how: Insisting): Promise<void> {
    const root = await this.storage.getDirectory()
    this.handle = await openHandle(await root.getFileHandle(this.path), how)
    this.root = root
    this.isLost = this.wasStopped = false
  }
}

/** Whether the site has a file for this volume now. Nobody else may be making one, so ask only with the volume's lock. */
export const isVolumeThere = async (volume: string, storage = siteStorage()): Promise<boolean> =>
  namesOf(volume, await listed(await storage.getDirectory())).own.length > 0

/** So long whoever looks into the site's folder waits for the browser. */
const FOLDER_LOOK_MS = 2000
/**
 * The site's folder, for whoever waits for a volume that somebody else has open. As long as the browser doesn't answer, or not in time, a
 * file counts as there. Both reject with `SiteCleared` when the site of the one who looks was cleared, and with nothing else.
 */
export interface FolderLook {
  /** Whether the site has any file of this volume. */
  hasAny(): Promise<boolean>
  /** Whether it has the one with this name. Only a clear of the site's data or an erasure takes a volume's file from its owner. */
  has(path: string): Promise<boolean>
}
export function folderLook(volume: string, first: FirstLook, storage = siteStorage()): FolderLook {
  const look = (isMeant: (names: readonly string[]) => boolean): Promise<boolean> => {
    const looking = namesFirst(first, storage)
      .then(isMeant)
      .catch((error: unknown) => {
        if (error instanceof SiteCleared) throw error
        return true
      })
    const over = new AbortController()
    const late = pause(FOLDER_LOOK_MS, over.signal).then(() => true)
    return Promise.race([looking, late]).finally(() => over.abort())
  }
  return {
    hasAny: () => look((names) => namesOf(volume, names).own.length > 0),
    has: (path) => look((names) => names.includes(path)),
  }
}
/** Asks the sign before the folder: somebody else can have a file from before a clear open, see `stopIfCleared`. */
async function namesFirst(first: FirstLook, storage: SiteStorage): Promise<readonly string[]> {
  const [root, sign] = await Promise.all([first.root, first.sign])
  await stopIfCleared(foundOf(sign))
  return namesNow({ storage, root, sign, since: Date.now() })
}

/** What tells whoever works in the site's folder of a clear. */
interface FolderAsk {
  readonly storage: SiteStorage
  readonly root: Directory
  readonly sign: SiteSign | undefined
  /** `Date.now()` before the root was compared for the first time. */
  readonly since: number
}
/** No start waits for a sign that is late. */
const foundOf = (sign: SiteSign | undefined): SiteSign | undefined =>
  sign?.isFound ? sign : undefined
/**
 * Before the folder is listed, before a file is looked up, made or opened, and before an empty one counts. The folder tells while there is
 * no sign, and beside one that was young when this began: that can be from the middle of a clear which takes the files of this root, and
 * it doesn't tell of that however old it gets meanwhile.
 */
async function stopIfMoved({ storage, root, sign, since }: FolderAsk): Promise<void> {
  await stopIfCleared(foundOf(sign))
  if (sign?.wasOldAt(since)) return
  if (!(await isSameRoot(storage, root))) throw new SiteCleared()
  // A clear can come after that answer, and then a sign from before it tells. It may have been found only now.
  await stopIfCleared(foundOf(sign))
}
async function listed(root: Directory): Promise<string[]> {
  const names: string[] = []
  for await (const name of root.keys()) names.push(name)
  return names
}
async function namesNow(look: FolderAsk): Promise<readonly string[]> {
  if (!(await isSameRoot(look.storage, look.root))) throw new SiteCleared()
  // A clear can come after that answer, and again while the folder is being listed. In the middle of one, Chromium 159 still says that the
  // folder is the same, and a listing right after that breaks the site's files. It answers the next question only when the clear is over.
  await stopIfMoved(look)
  return listed(look.root)
}
/**
 * Whoever waited for the lock through a clear may hold another lock than a new tab does. Rejects when an older version has saved a
 * workspace of this name and there is no volume.
 */
async function pathIn(volume: string, look: FolderAsk): Promise<string | undefined> {
  const { own, older } = namesOf(volume, await namesNow(look))
  const path = await choosePath(own, look)
  // The next step makes or opens the file. A sign from the middle of a clear is still there when the files go.
  await stopIfMoved(look)
  if (path === undefined) await refuseOlder(volume, look.root, older, () => stopIfMoved(look))
  return path
}
interface Names {
  /** Files of this volume. */
  readonly own: readonly string[]
  /** Folders in which an older version has saved workspaces. */
  readonly older: readonly string[]
}
const namesOf = (volume: string, names: readonly string[]): Names => ({
  own: names.filter((name) => name.startsWith(`${volume}.`)),
  older: names.filter(isOlderPlace),
})
async function sizeOf(name: string, root: Directory): Promise<number> {
  const entry = (await root.getFileHandle(name)) as Openable
  return (await entry.getFile()).size
}
/**
 * A start that went on after a clear can have left an empty file beside the volume's own. Two that have something in them can both be
 * somebody's work, so this says so and chooses none.
 */
async function choosePath(names: readonly string[], look: FolderAsk): Promise<string | undefined> {
  if (names.length < 2) return names[0]
  await stopIfMoved(look)
  const sizes = await Promise.all(names.map((name) => sizeOf(name, look.root)))
  const filled = names.filter((_, i) => sizes[i]! > 0)
  if (filled.length > 1)
    throw new Error(`this volume has more than one file with data: ${filled.join(", ")}`)
  return filled[0] ?? names[0]
}
