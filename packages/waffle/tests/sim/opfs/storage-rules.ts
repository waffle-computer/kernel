import { workspaceLockName } from "../../../vfs/diskfs/workspace-lock.ts"
import { WORKSPACE_CATALOG_LOCK_NAME } from "../../../vfs/diskfs/workspace-catalog.ts"
import {
  CONTENTION_PROBE_PREFIX,
  DISKFS_OPFS_META,
  DISKFS_OPFS_ROOT,
  WORKSPACE_CATALOG_DIR,
  isDiskfsOpfsExtentName,
} from "../../../vfs/diskfs/opfs-layout.ts"
import {
  StorageCall,
  type Actor,
  type Browser,
  type StorageStep,
  type World,
} from "../simulator.ts"

/** What every step a client takes on the site's files is checked for. */
export const StorageRule = {
  /** Whoever opens or changes a workspace or the catalog works for the page that holds its lock. */
  SINGLE_WRITER: "opfs.single-writer",
  /** A page keeps the lock of a workspace or the catalog until its own Worker there is gone. */
  WORKER_GONE_FIRST: "opfs.worker-gone-before-handover",
  /** After a clear, nothing is tried again through a handle from before without looking first. */
  NO_STALE_RETRY: "opfs.no-stale-retry",
} as const
export type StorageRule = (typeof StorageRule)[keyof typeof StorageRule]

export const StorageWitness = {
  /** The Firefox order: the Worker is gone and its lock and `meta` are free, but not yet an extent. */
  META_BEFORE_EXTENT: "opfs.meta-opened-before-extent-was-free",
  /** A removal met a file that a Worker which is gone still held. */
  REMOVAL_MET_HELD: "opfs.removal-met-a-held-file",
} as const

/** Where a path below the root of the site's files leads. */
interface Place {
  /** The lock that covers it. */
  readonly lock: string
  /** The directory of the workspace or of the catalog. */
  readonly directory: string
  readonly file: string | undefined
}

/** Undefined for the root's own files and directories, which no lock covers. */
function placeOf(path: string): Place | undefined {
  const [root = "", child, file] = path.split("/")
  if (child === undefined) return undefined
  if (root.startsWith(WORKSPACE_CATALOG_DIR))
    return { lock: WORKSPACE_CATALOG_LOCK_NAME, directory: root, file: child }
  // The mark of an elected root is no workspace.
  if (!root.startsWith(DISKFS_OPFS_ROOT) || child.includes(".")) return undefined
  return { lock: workspaceLockName(child), directory: `${root}/${child}`, file }
}

/** Calls that only the holder of a lock may make. */
const USES: ReadonlySet<StorageCall> = new Set([
  StorageCall.OPEN,
  StorageCall.WRITE,
  StorageCall.TRUNCATE,
  StorageCall.REMOVE,
])

/** Calls that fail, and in Chromium break the site's storage, through a handle from before a clear. */
const REACHES: ReadonlySet<StorageCall> = new Set([StorageCall.OPEN, StorageCall.REMOVE])

/** Calls that tell a client whether its storage is still the site's. */
const LOOKS: ReadonlySet<StorageCall> = new Set([
  StorageCall.ROOT,
  StorageCall.COMPARE,
  StorageCall.SNAPSHOT,
])

/** A client's last try to reach one file. */
interface Attempt {
  readonly clears: number
  readonly looks: number
}

const GIVEN_AWAY = "a live page gave a lock away while its Worker ran"

export class StorageRules {
  private clears = 0
  private readonly looks = new Map<string, number>()
  private readonly attempts = new Map<string, Attempt>()
  /** Pages whose kernel Worker died, and the browser took its locks away. */
  private readonly bereft = new Set<Actor>()

  constructor(
    private readonly world: World,
    private readonly browser: Browser,
  ) {}

  cleared(): void {
    this.clears += 1
  }

  /** The Worker of `page` that held its locks died. Its others go on until the page stops them. */
  kernelDied(page: Actor): void {
    this.bereft.add(page)
  }

  /** `client` is done with `lock`, which another page may get now. */
  lockLetGo(lock: string, client: string): void {
    const page = this.browser.pageOf(client)
    if (!this.mustLock(page)) return
    const held = this.browser
      .heldFiles()
      .find(
        (file) =>
          file.alive &&
          placeOf(file.path)?.lock === lock &&
          this.browser.pageOf(file.client) === page &&
          this.canBeProven(file.client),
      )
    const detail = `${client} gives ${lock} away, and ${held?.client} still holds ${held?.path}`
    this.world.always(StorageRule.WORKER_GONE_FIRST, !held, GIVEN_AWAY, detail)
  }

  /** The thread of `client` ends now, and the browser starts to free the file at `path` it held. */
  workerGone(client: string, path: string): void {
    const place = placeOf(path)
    const page = this.browser.pageOf(client)
    if (!place || !this.mustLock(page) || !this.canBeProven(client)) return
    const kept = this.holdsFor(client, place.lock)
    const detail = `${client} held ${path}, and ${page.name} no longer ${place.lock}`
    this.world.always(StorageRule.WORKER_GONE_FIRST, kept, GIVEN_AWAY, detail)
  }

  asked(step: StorageStep): void {
    const place = placeOf(step.path)
    if (LOOKS.has(step.call)) this.looks.set(step.client, this.looksOf(step.client) + 1)
    if (REACHES.has(step.call)) this.checkRetry(step)
    if (step.call === StorageCall.REMOVE) this.watchRemoval(step)
    if (!place) return
    if (USES.has(step.call) || step.creates) this.checkWriter(step, place)
    if (step.call === StorageCall.OPEN) this.checkHandover(step, place)
    if (step.call === StorageCall.SIZE && place.file === DISKFS_OPFS_META) this.watchOrder(place)
  }

  private looksOf(client: string): number {
    return this.looks.get(client) ?? 0
  }

  private checkRetry({ client, call, path }: StorageStep): void {
    // The probe opens a file of its own twice, to hear how the engine refuses the second time.
    if (path.startsWith(CONTENTION_PROBE_PREFIX)) return
    const key = `${client} ${call} ${path}`
    const last = this.attempts.get(key)
    const looks = this.looksOf(client)
    this.attempts.set(key, { clears: this.clears, looks })
    if (!last) return
    const blind = last.clears !== this.clears && last.looks === looks
    const cause = `a second ${call} after the site's data was cleared, without a look at it`
    this.world.always(StorageRule.NO_STALE_RETRY, !blind, cause, `${client} at ${path}`)
  }

  /** A page that is gone gave its locks up without its Workers, which the browser is stopping. */
  private mustLock(page: Actor): boolean {
    return page.alive && !this.bereft.has(page)
  }

  /**
   * Whether the page of `client` can tell when that Worker is gone. It asks for a lock the Worker
   * holds, and gets it at once if the two have different lock managers.
   */
  private canBeProven(client: string): boolean {
    return this.browser.sharesLocks(client)
  }

  private checkWriter({ client, call, path }: StorageStep, { lock }: Place): void {
    if (!this.mustLock(this.browser.pageOf(client))) return
    const holder = this.browser.holderOf(lock, client) ?? "nobody"
    const detail = `${client} at ${path}, while ${holder} holds ${lock}`
    const owns = this.holdsFor(client, lock)
    this.world.always(StorageRule.SINGLE_WRITER, owns, `a ${call} without the lock`, detail)
  }

  /**
   * Whether the page of `client`, or one of its Workers, holds `lock`. In Chromium those from after
   * a clear hold their locks apart from those from before.
   */
  private holdsFor(client: string, lock: string): boolean {
    const page = this.browser.pageOf(client)
    const all = [page].concat(this.browser.workersOf(page))
    return all.some(({ name }) => this.browser.holderOf(lock, name) === name)
  }

  /**
   * After Chromium split the site, a page of the old half can have files in the new storage, and still
   * hold its lock. Then nobody gave a lock away, and only the browser keeps the other page out.
   */
  private checkHandover({ client }: StorageStep, { directory, lock }: Place): void {
    const other = this.heldIn(directory).find(
      (held) =>
        held.client !== client &&
        held.alive &&
        this.mustLock(this.browser.pageOf(held.client)) &&
        this.canBeProven(held.client) &&
        !this.holdsFor(held.client, lock),
    )
    const detail = `${client} opens ${directory}, where ${other?.client} still holds ${other?.path}`
    const cause = "a workspace is opened while the Worker of a live page has it"
    this.world.always(StorageRule.WORKER_GONE_FIRST, !other, cause, detail)
  }

  private watchRemoval({ path }: StorageStep): void {
    const held = this.browser.heldFiles().some((file) => file.path === path && !file.alive)
    if (held) this.world.sometimes(StorageWitness.REMOVAL_MET_HELD)
  }

  private watchOrder({ directory }: Place): void {
    const lingers = this.heldIn(directory).some(
      ({ path, alive }) => !alive && isDiskfsOpfsExtentName(path.slice(path.lastIndexOf("/") + 1)),
    )
    if (lingers) this.world.sometimes(StorageWitness.META_BEFORE_EXTENT)
  }

  private heldIn(directory: string) {
    return this.browser.heldFiles().filter(({ path }) => path.startsWith(`${directory}/`))
  }
}
