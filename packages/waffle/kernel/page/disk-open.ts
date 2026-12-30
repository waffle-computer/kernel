/** How the disk Worker comes by its volume while somebody else may still have it: first the lock, then the file. */
import {
  type Directory,
  type DiskFile,
  type FirstLook,
  type SiteStorage,
  VolumeFile,
  openUnlessCleared,
  isFileThere,
  stopIfCleared,
} from "../../store/disk/disk-file.ts"
import { MountOver } from "../../store/disk/disk-loop.ts"
import { holdFile, holdVolume, type IsFileThere, isVolumeLeft, isVolumeTaken } from "../../store/disk/disk-watch.ts"
import type { Folder } from "../../store/older-workspace.ts"
import { SiteSign } from "../../store/disk/site-sign.ts"
import { answered, type GiveBack } from "../../store/disk/web-locks.ts"
import { patiently } from "../../store/patience.ts"
import { VfsErrorCode as Code } from "../../vfs/shared/error-code.ts"
import { RuntimeStartupStage as Stage } from "../../vfs/shared/startup-stage.ts"
import { FileState } from "../tables/store.ts"
import { Busy, type Patience, type TellStage } from "./disk-messages.ts"
import {
  DENIED,
  DiskRefusal,
  detailOf,
  explained,
  nameOf,
  notAllowed,
  restartNeeded,
} from "./disk-trouble.ts"

/** A page that comes back waits so long for one that is hidden in the same moment and lets go. */
const RETURN_MS = 1000
const HANDOFF_LOOK_MS = 20
/** Within this whoever waits has taken a volume that nobody needs any more, see `isVolumeLeft`. */
const LEFT_MS = 2000
/** What browsers say of a file that another handle has open. WebKit has only the second one for that. */
const HELD: readonly string[] = ["NoModificationAllowedError", "InvalidStateError"]
/** So long a browser may need when its process for storage is starting again. */
const RESTART_MS = 1000

/** How to ask for the volume's lock. A test plays the browser. */
export interface VolumeLock {
  /** Until this Worker has it. `late` ends the wait for somebody else who has it, and `unwanted` every wait. */
  take(late: AbortSignal, unwanted?: AbortSignal): Promise<GiveBack>
  /** Whether anybody has it. */
  isTaken(): Promise<boolean>
  /** Whether the page of whoever has it is gone, and the file too. */
  isLeft(): Promise<boolean>
  /** Tells the others which file this Worker has opened. */
  tellFile(path: string): Promise<void>
  /** Something that the browser answers after it has given out what was free. */
  answered(): Promise<unknown>
}
/**
 * The browser answers questions about locks in their order. So nobody else has the lock, or this comes first. It asks twice because
 * whoever has got the lock asks once more, see `holdVolume`.
 */
export const lockOf = (
  name: string,
  locks: Pick<LockManager, "query" | "request"> = navigator.locks,
  isThere?: IsFileThere,
): VolumeLock => ({
  take: (late, unwanted) => holdVolume(name, unwanted, locks, late, undefined, isThere),
  isTaken: () => isVolumeTaken(name, locks),
  isLeft: () => isVolumeLeft(name, locks, isThere),
  tellFile: (path) => holdFile(path, locks),
  answered: () => answered(locks).then(() => answered(locks)),
})

/** Waits for the volume as long as `patience` says, or until nobody wants it any more. */
export async function takeVolume(
  lock: VolumeLock,
  patience: Omit<Patience, "handoffTimeoutMs">,
  tellStage: TellStage,
  unwanted?: AbortSignal,
): Promise<GiveBack> {
  const { onBusy, reloadGraceMs } = patience
  const late = new AbortController()
  const taking = lock.take(late.signal, unwanted)
  // It counts once it is waited for.
  taking.catch(() => {})
  const isFree = await Promise.race([taking.then(() => true), lock.answered().then(() => false)])
  if (isFree) return taking
  if (onBusy === Busy.Wait || reloadGraceMs > 0) tellStage(Stage.LockWaiting)
  if (onBusy === Busy.Wait) return taking
  const timer = setTimeout(() => late.abort(), reloadGraceMs)
  try {
    return await taking
  } catch (error) {
    if (!late.signal.aborted) throw error
  } finally {
    clearTimeout(timer)
  }
  // The time is also over when the browser had stopped this page for a while.
  if (!(await lock.isTaken())) return takeVolume(lock, patience, tellStage, unwanted)
  // Nobody has the workspace open any more, and its files are gone.
  if (reloadGraceMs < LEFT_MS && (await lock.isLeft()))
    return takeVolume(lock, { onBusy, reloadGraceMs: LEFT_MS }, tellStage, unwanted)
  throw new DiskRefusal({
    code: Code.WorkspaceBusy,
    message: "Workspace is open in another owner",
  })
}

/**
 * Who has the volume now may keep it for as long as a person looks at it. This page's programs would stand still all that time,
 * so the volume is lost for them.
 */
export async function takeAgain(
  name: string,
  unwanted: AbortSignal,
  lock = lockOf(name),
): Promise<GiveBack> {
  try {
    return await takeVolume(
      lock,
      { onBusy: Busy.Error, reloadGraceMs: RETURN_MS },
      () => {},
      unwanted,
    )
  } catch (error) {
    if (!(error instanceof DiskRefusal)) throw error
    throw new MountOver(FileState.CHANGED, "another owner has the volume")
  }
}

interface Entry {
  createSyncAccessHandle(): Promise<DiskFile>
  getFile(): Promise<{ readonly size: number }>
}
/**
 * The site's storage for a volume whose last owner may be ending just now. A browser frees that one's file a moment after its
 * lock, so whoever opens the file tries again for a while.
 */
export class HandoffStorage implements SiteStorage {
  /** Rejects when the file stays taken for too long. `VolumeFile` itself would go on trying. */
  readonly refused: Promise<never>
  private refuse!: (error: DiskRefusal) => void
  private isStarting = true
  private isTold = false
  constructor(
    private readonly storage: SiteStorage,
    private readonly limitMs: number,
    private readonly tellStage: TellStage,
    private readonly sign?: SiteSign,
    private readonly onRetry?: () => void,
  ) {
    this.refused = new Promise((_, reject) => (this.refuse = reject))
    this.refused.catch(() => {})
  }
  async getDirectory(): Promise<HandoffDirectory> {
    return this.within(await this.storage.getDirectory())
  }
  /** The same folder, but its files are waited for. */
  within(root: Directory): HandoffDirectory {
    return new HandoffDirectory(root, this)
  }
  estimate(): ReturnType<SiteStorage["estimate"]> {
    return this.storage.estimate()
  }
  /** From now on `VolumeFile` itself goes on trying, as long as the file is wanted. */
  started(): void {
    this.isStarting = false
  }
  /** `isNew`: this Worker has just made the file, so nobody else can have it open. */
  async open(entry: Entry, file: string, isNew: boolean): Promise<DiskFile> {
    if (!this.isStarting) return entry.createSyncAccessHandle()
    const end = performance.now() + (isNew ? Math.min(RESTART_MS, this.limitMs) : this.limitMs)
    for (;;) {
      try {
        return await entry.createSyncAccessHandle()
      } catch (error) {
        if (isDenied(error)) return this.giveUp(new DiskRefusal(notAllowed(error, file)))
        if (!HELD.includes(nameOf(error))) throw error
        if (performance.now() >= end)
          return this.giveUp(isNew ? restartNeeded(error, file) : stillHeld(error, file))
        if (!isNew) this.tellOnce(error, file)
        this.onRetry?.()
      }
      await new Promise((resolve) => setTimeout(resolve, HANDOFF_LOOK_MS))
      await stopIfCleared(this.sign)
    }
  }
  private tellOnce(error: unknown, file: string): void {
    if (this.isTold) return
    this.isTold = true
    this.tellStage(Stage.StorageHandoff, detailOf(error, file))
  }
  private giveUp(refusal: DiskRefusal): Promise<never> {
    this.refuse(refusal)
    return new Promise(() => {})
  }
}
function stillHeld(error: unknown, file: string): DiskRefusal {
  const detail = detailOf(error, file)
  return new DiskRefusal({
    code: Code.StorageHandoffTimeout,
    message: `OPFS file ${file} is still held by another handle after the handoff budget (${detail.name}: ${detail.message})`,
    detail,
  })
}
class HandoffDirectory implements Directory {
  /** Files that were there before this Worker made any. */
  private readonly old = new Set<string>()
  constructor(
    private readonly directory: Directory,
    private readonly storage: HandoffStorage,
  ) {}
  isSameEntry(other: Directory): Promise<boolean> {
    return this.directory.isSameEntry(other instanceof HandoffDirectory ? other.directory : other)
  }
  async *keys(): AsyncIterable<string> {
    for await (const name of this.directory.keys()) {
      this.old.add(name)
      yield name
    }
  }
  async getFileHandle(name: string, options?: { create?: boolean }): Promise<Entry> {
    const entry = (await this.directory.getFileHandle(name, options)) as Entry
    if (!("createSyncAccessHandle" in entry))
      throw new DiskRefusal(notAllowed("it has no createSyncAccessHandle"))
    const isNew = !this.old.has(name)
    return {
      createSyncAccessHandle: () => this.storage.open(entry, name, isNew),
      getFile: () => entry.getFile(),
    }
  }
  getDirectoryHandle(name: string): Promise<Folder> {
    return this.directory.getDirectoryHandle(name)
  }
  removeEntry(name: string): Promise<void> {
    return this.directory.removeEntry(name)
  }
}

export interface OwnVolume<File = VolumeFile> {
  readonly file: File
  readonly giveBack: GiveBack
}
const siteStorage = (): SiteStorage => navigator.storage as unknown as SiteStorage

interface OpenPatience extends Patience {
  /** A refused handle is an answer. The page may be waiting for proof that the Worker is still working. */
  readonly onRetry?: () => void
}
type OpenVolume<File> = (
  name: string,
  patience: OpenPatience,
  tellStage: TellStage,
  lock?: VolumeLock,
  site?: SiteStorage,
) => Promise<OwnVolume<File>>
/**
 * For a disk Worker, before anything else. Resolves when the root is there, or has failed. That has to be before this Worker asks for
 * its first Web Lock. After a clear Chromium gives new pages other locks under the same names, and whoever has used the old ones keeps
 * them. A volume is opened only in the root from before the locks, so nobody opens a new one with old locks, which would keep nobody
 * else out.
 */
export async function lookFirst(site = siteStorage()): Promise<FirstLook> {
  const look = { root: rootOf(site), sign: SiteSign.find() }
  // Whoever opens the volume hears why it failed.
  await look.root.catch(() => {})
  return look
}
type OpenFile<File> = (
  name: string,
  root: Directory,
  storage: SiteStorage,
  sign?: SiteSign,
) => Promise<File>
/**
 * The volume's lock and its open file. Rejects with a `DiskRefusal` that says who or what is in the way, or with `SiteCleared`.
 * The file is opened only once the sign was found, or a clear in between would never be noticed.
 */
const opens =
  <File extends VolumeFile | undefined>(open: OpenFile<File>) =>
  (look: Partial<FirstLook> = {}): OpenVolume<File> =>
  (name, patience, tellStage, lock, site) =>
    openUnlessCleared(() => openWith(open, look, name, patience, tellStage, lock, site), look, site)
export const openOwn = opens(VolumeFile.open)
/** The same, but it never makes a file. */
export const openThere = opens<VolumeFile | undefined>(VolumeFile.find)

async function openWith<File extends VolumeFile | undefined>(
  open: OpenFile<File>,
  look: Partial<FirstLook>,
  name: string,
  patience: OpenPatience,
  tellStage: TellStage,
  given?: VolumeLock,
  site = siteStorage(),
): Promise<OwnVolume<File>> {
  // The root from before the wait for the lock: a clear meanwhile has made it another one.
  const before = await (look.root ?? rootOf(site))
  const first: FirstLook = {
    root: Promise.resolve(before),
    sign: look.sign ?? Promise.resolve(undefined),
  }
  const lock = given ?? lockOf(name, navigator.locks, (path) => isFileThere(path, first, site))
  let hasWaited = false
  const giveBack = await takeVolume(lock, patience, (stage, detail) => {
    hasWaited ||= stage === Stage.LockWaiting
    tellStage(stage, detail)
  })
  tellStage(Stage.LockAcquired)
  const sign = await look.sign
  // The one before may still have the file open. A wait that nobody is told of, as in an erasure, is over in a moment.
  if (hasWaited) await stopIfCleared(sign)
  const storage = new HandoffStorage(
    site,
    patience.handoffTimeoutMs,
    tellStage,
    sign,
    patience.onRetry,
  )
  const opening = open(name, storage.within(before), storage, sign)
  const file = await Promise.race([opening, storage.refused]).catch((error: unknown) => {
    throw explained(error, name)
  })
  storage.started()
  if (file) await lock.tellFile(file.path)
  return { file, giveBack }
}
/** Firefox breaks this off when a clear begins. Nothing was read yet, so the volume can as well be the one after that. */
const BROKEN_OFF = "AbortError"
/** A private window of WebKit has another word for it, and a browser without this storage lacks the function. */
const NO_ROOT: readonly string[] = ["UnknownError", "TypeError"]
const isDenied = (error: unknown): boolean => DENIED.includes(nameOf(error))
async function rootOf(site: SiteStorage): Promise<Directory> {
  try {
    return await patiently(() => VolumeFile.root(site), {
      isAnswer: (error) => nameOf(error) !== BROKEN_OFF,
    })
  } catch (error) {
    if (!isDenied(error) && !NO_ROOT.includes(nameOf(error))) throw error
    throw new DiskRefusal(notAllowed(error, "/"))
  }
}
