import { MAX_EXTENT_ID } from "./format.js"
import {
  domErrorName,
  isCurrentOpfsRoot,
  listed,
  requireOpfsRoot,
  resolveForOpen,
} from "./storage-availability.js"
import { settled } from "./storage-calls.js"

/**
 * The `kind` of each request the page posts to the OPFS I/O Worker. The page graph imports this
 * module, so it freezes with the global `Object.freeze` instead of the captured runtime intrinsic;
 * no guest code reaches it.
 */
export const OpfsIoKind = Object.freeze({
  OPEN: "open",
  PROVISION: "provision",
  READ: "read",
  EXTENT_LENGTHS: "extent-lengths",
  READ_BATCH: "read-batch",
  READ_AHEAD: "read-ahead",
  WRITE_RUNS: "write-runs",
  READ_META: "read-meta",
  PUBLISH_ROOT: "publish-root",
  TRUNCATE_EXTENT: "truncate-extent",
  RECLAIM_EXTENT: "reclaim-extent",
  HOLD_RESERVE: "hold-reserve",
  /** Only read `meta` and answer whether the open volume's storage is still its own. */
  CHECK: "check",
  /** Let go of every handle but keep the port: a later `OPEN` attaches the volume again. */
  DETACH: "detach",
  CATALOG_WRITE: "catalog-write",
  CATALOG_FLUSH: "catalog-flush",
} as const)

/**
 * Directory holding diskfs volumes in OPFS (`<root>/<workspace>`). Storage made since the site's
 * data was last cleared adds a random suffix to this and the next name; see `StorageRoot`.
 */
export const DISKFS_OPFS_ROOT = "waffle-disks"

/** Sibling directory holding the two-slot OPFS workspace catalog (`slot-0.bin`, `slot-1.bin`). */
export const WORKSPACE_CATALOG_DIR = "waffle-workspace-catalog"

/** File in a suffixed `DISKFS_OPFS_ROOT` that marks it as elected. No workspace can have its name. */
export const STORAGE_ROOT_MARK = "waffle-storage-root.mark"

/**
 * Name prefix of the scratch file an OPFS I/O Worker creates in the OPFS root to learn how the
 * engine reports sync handle contention. It removes the file before it answers.
 */
export const CONTENTION_PROBE_PREFIX = "waffle-contention-probe-"

const WORKSPACE_CATALOG_SLOTS = Object.freeze(["slot-0.bin", "slot-1.bin"] as const)

export function workspaceCatalogSlotName(slot: 0 | 1): string {
  return WORKSPACE_CATALOG_SLOTS[slot]
}

/** File a diskfs OPFS volume creates first and holds as its ownership lease. */
export const DISKFS_OPFS_META = "meta"

/** File a diskfs OPFS volume holds quota with; see `SpaceReserve`. It never holds data. */
export const DISKFS_OPFS_RESERVE = "reserve"

/** A diskfs OPFS extent file name: `e` and the extent ID in canonical decimal. */
const DISKFS_OPFS_EXTENT = /^e(0|[1-9]\d{0,9})$/

/** Format an extent ID as its canonical OPFS file name (`e<id>`). */
export function opfsExtentFileName(extent: number): string {
  if (!Number.isInteger(extent) || extent < 0 || extent > MAX_EXTENT_ID) {
    throw new RangeError(`Invalid diskfs extent id: ${extent}`)
  }
  return `e${extent}`
}

/** Whether `name` is a canonical diskfs OPFS extent file name (`e<id>` with u32 id). */
export function isDiskfsOpfsExtentName(name: string): boolean {
  const id = DISKFS_OPFS_EXTENT.exec(name)?.[1]
  return id !== undefined && Number(id) <= MAX_EXTENT_ID
}

/** Attempts before a page gives up. Pages that get in each other's way try again at random times. */
const MAX_ATTEMPTS = 100
const ATTEMPT_RETRY_MS = 20

/**
 * What a call fails with when another page removes, or is busy with, the same candidate: Chromium
 * says `NoModificationAllowedError` and Firefox `UnknownError` for some of these.
 */
const RACE_ERRORS: ReadonlySet<string | undefined> = new Set([
  "NotFoundError",
  "NoModificationAllowedError",
  "InvalidModificationError",
  "UnknownError",
])

/**
 * The directories a site's volumes and workspace catalog live in now.
 *
 * In Chromium, clearing the site's data can leave a file's sync handle lock on its path until the
 * browser restarts, with no file or page left. So storage made after a clear never reuses a path:
 * both directories take one random suffix, chosen when the site has no storage. Storage from before
 * the suffix existed has none, and stays where it is.
 */
export class StorageRoot {
  /** Name of the directory that holds every volume, `<disks>/<workspace>`. */
  readonly disks: string
  /** Name of the directory that holds the two catalog slots. */
  readonly catalog: string

  /** `found` has the name of each of the two directories that existed when the root was found. */
  constructor(
    readonly opfs: FileSystemDirectoryHandle,
    suffix: string,
    private readonly found: ReadonlySet<string>,
  ) {
    this.disks = `${DISKFS_OPFS_ROOT}${suffix}`
    this.catalog = `${WORKSPACE_CATALOG_DIR}${suffix}`
  }

  openDisks(create: boolean): Promise<FileSystemDirectoryHandle> {
    return this.open(this.disks, this.catalog, create)
  }

  openCatalog(create: boolean): Promise<FileSystemDirectoryHandle> {
    return this.open(this.catalog, this.disks, create)
  }

  /**
   * Only a directory that was missing when the root was found is created, and it stays only while
   * the `other` one is still there. Anything else would bring back storage that was cleared
   * meanwhile: no later page finds what is saved there, or it has the paths that may be locked.
   */
  private async open(
    name: string,
    other: string,
    create: boolean,
  ): Promise<FileSystemDirectoryHandle> {
    if (!create || this.found.has(name)) return settled(this.opfs.getDirectoryHandle(name))
    const made = await settled(this.opfs.getDirectoryHandle(name, { create: true }))
    try {
      await settled(this.opfs.getDirectoryHandle(other))
      return made
    } catch (error) {
      await takeBack(this.opfs, name, error)
      throw error
    }
  }
}

/** Rejects an OPFS root its caller must not use. Every handle on storage comes from one it passed. */
export type RootAdmission = (opfs: FileSystemDirectoryHandle) => Promise<void>

async function admittedRoot(
  context: string,
  admit: RootAdmission | undefined,
): Promise<FileSystemDirectoryHandle> {
  const opfs = await requireOpfsRoot(context)
  await admit?.(opfs)
  return opfs
}

/** The site's OPFS root, looked up again after a passing failure as every storage lookup is. */
export function findOpfsRoot(context: string): Promise<FileSystemDirectoryHandle> {
  return pastRaces(async () => ({ value: await requireOpfsRoot(context) }))
}

/** The site's storage root, or undefined while it has none. Creates nothing. */
export function findStorageRoot(
  context: string,
  admit?: RootAdmission,
): Promise<StorageRoot | undefined> {
  return pastRaces(async () => {
    const opfs = await admittedRoot(context, admit)
    return { value: await electedRoot(opfs) }
  })
}

/**
 * The site's storage root, elected if it has none. Pages that elect at the same moment end with the
 * same root, without a lock: after Chromium clears a site's data, old and new pages no longer see
 * each other's Web Locks.
 *
 * A page creates a candidate, removes every other candidate, and only then marks its own with a file
 * in it. The browser refuses to remove a directory that holds a file, and to create a file in one
 * that is gone. Of two candidates, the page that created the later one finds the earlier one in its
 * listing. It can mark its own only after removing the earlier one, which then can never be marked.
 * So no two candidates are ever both marked. A page that finds storage without a suffix in that
 * listing gives up its candidate: a page still running an older Waffle made it, and may save there.
 *
 * Use a fresh root to create a candidate. Chromium can break the site's OPFS on a stale create
 * or removal. Even a lookup or listing overtaken by a clear can delete files saved since then.
 * No handle check is atomic with the following call.
 */
export function ensureStorageRoot(context: string, admit?: RootAdmission): Promise<StorageRoot> {
  return pastRaces(async () => {
    const opfs = await admittedRoot(context, admit)
    const elected = await electedRoot(opfs)
    // A clear during the search looks like a root without a mark, so a new one starts afresh.
    return { value: elected ?? (await proposeRoot(await admittedRoot(context, admit))) }
  })
}

/** Run `attempt` until no other page gets in its way, then answer its value. */
async function pastRaces<T>(attempt: () => Promise<{ readonly value: T }>): Promise<T> {
  let failure: unknown
  for (let count = 0; count < MAX_ATTEMPTS; count++) {
    try {
      return (await resolveForOpen(DISKFS_OPFS_ROOT, attempt())).value
    } catch (error) {
      if (!RACE_ERRORS.has(domErrorName(error))) throw error
      failure = error
    }
    await new Promise((resolve) => setTimeout(resolve, Math.random() * ATTEMPT_RETRY_MS))
  }
  throw failure
}

/** The browser's `kind` of a directory handle. */
const DIRECTORY_HANDLE: FileSystemHandleKind = "directory"

interface FoundRoots {
  /** Name of every directory in the OPFS root. */
  readonly names: ReadonlySet<string>
  /** Whether there is storage from before roots had a suffix. */
  readonly unsuffixed: boolean
  /** Suffix of every candidate and elected root, in name order. */
  readonly suffixes: readonly string[]
}

async function listRoots(opfs: FileSystemDirectoryHandle): Promise<FoundRoots> {
  const names = new Set<string>()
  for await (const { name, kind } of listed(opfs)) {
    if (kind === DIRECTORY_HANDLE) names.add(name)
  }
  return {
    names,
    unsuffixed: names.has(DISKFS_OPFS_ROOT) || names.has(WORKSPACE_CATALOG_DIR),
    suffixes: Array.from(names)
      .filter((name) => name.startsWith(`${DISKFS_OPFS_ROOT}-`))
      .map((name) => name.slice(DISKFS_OPFS_ROOT.length))
      .toSorted(),
  }
}

/**
 * The marked root. One with a suffix wins over one without: only a page still running an older
 * Waffle makes the latter beside it. Before settling on one without, every candidate is removed, so
 * that no page can mark one later and hide what is saved here. A candidate that is not listed yet
 * is made after this storage, and its page finds it and gives up.
 */
async function electedRoot(opfs: FileSystemDirectoryHandle): Promise<StorageRoot | undefined> {
  const { names, unsuffixed, suffixes } = await resolveForOpen(
    DISKFS_OPFS_ROOT,
    settled(listRoots(opfs)),
    opfs,
  )
  for (const suffix of suffixes) {
    if (await isMarked(opfs, suffix)) return new StorageRoot(opfs, suffix, names)
  }
  if (!unsuffixed) return undefined
  const kept = names.has(DISKFS_OPFS_ROOT) ? DISKFS_OPFS_ROOT : WORKSPACE_CATALOG_DIR
  for (const suffix of suffixes) await removeCandidate(opfs, suffix, kept)
  return new StorageRoot(opfs, "", names)
}

async function isMarked(opfs: FileSystemDirectoryHandle, suffix: string): Promise<boolean> {
  try {
    const name = `${DISKFS_OPFS_ROOT}${suffix}`
    const dir = await settled(opfs.getDirectoryHandle(name, { create: false }))
    await settled(dir.getFileHandle(STORAGE_ROOT_MARK, { create: false }))
    return true
  } catch (error) {
    if (domErrorName(error) === "NotFoundError") return false
    throw error
  }
}

/** Elect a new root. Fails with one of `RACE_ERRORS` when another page's candidate got in the way. */
async function proposeRoot(opfs: FileSystemDirectoryHandle): Promise<StorageRoot> {
  const suffix = `-${crypto.randomUUID()}`
  const proposed = new StorageRoot(opfs, suffix, new Set([`${DISKFS_OPFS_ROOT}${suffix}`]))
  const dir = await settled(opfs.getDirectoryHandle(proposed.disks, { create: true }))
  try {
    const { unsuffixed, suffixes } = await settled(listRoots(opfs))
    if (unsuffixed)
      throw new DOMException("Another page made storage meanwhile", "InvalidModificationError")
    for (const other of suffixes)
      if (other !== suffix) await removeCandidate(opfs, other, proposed.disks)
    await settled(dir.getFileHandle(STORAGE_ROOT_MARK, { create: true }))
    if (await isMarked(opfs, suffix)) return proposed
    throw new DOMException("Another page removed this candidate", "NotFoundError")
  } catch (error) {
    await takeBack(opfs, proposed.disks, error)
    throw error
  }
}

/**
 * A clear can surface as NotFoundError too. A lookup through the old root can delete files a
 * new page has saved. Leave an unverified candidate for the next election.
 */
async function takeBack(
  opfs: FileSystemDirectoryHandle,
  name: string,
  error: unknown,
): Promise<void> {
  if (domErrorName(error) === "InvalidStateError") return
  try {
    if (!(await isCurrentOpfsRoot(opfs))) return
    // removeEntry can delete a file too. Verify the directory, then account for a clear
    // while the browser was returning it.
    await settled(opfs.getDirectoryHandle(name))
    if (await isCurrentOpfsRoot(opfs)) await settled(opfs.removeEntry(name))
  } catch {
    // It is gone, or holds something and stays.
  }
}

/**
 * Remove another page's candidate, if the directory `kept` is still there. Fails when the candidate
 * is marked, or its page is busy with it. One that lost its mark is ignored.
 */
async function removeCandidate(
  opfs: FileSystemDirectoryHandle,
  suffix: string,
  kept: string,
): Promise<void> {
  await settled(opfs.getDirectoryHandle(kept))
  const name = `${DISKFS_OPFS_ROOT}${suffix}`
  try {
    await settled(opfs.removeEntry(name))
  } catch (error) {
    if (domErrorName(error) === "NotFoundError") return
    if (domErrorName(error) === "InvalidStateError" || !(await settled(lostMark(opfs, name))))
      throw error
  }
}

/**
 * Whether the directory `name` holds something, but no mark. A page saves in a root only after its
 * mark was made, and a root is marked once. So a clear took this one's mark, and a page from before
 * the clear wrote there since, and may still have the file open. It can never be marked again.
 *
 * This fails when the directory is gone, so a clear that came first is not missed.
 */
async function lostMark(opfs: FileSystemDirectoryHandle, name: string): Promise<boolean> {
  let holdsSomething = false
  for await (const child of listed(await settled(opfs.getDirectoryHandle(name)))) {
    if (child.name === STORAGE_ROOT_MARK) return false
    holdsSomething = true
  }
  return holdsSomething
}
