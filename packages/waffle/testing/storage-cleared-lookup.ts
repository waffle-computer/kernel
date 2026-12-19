import { OPEN_INTENT_BYTES } from "../vfs/diskfs/format.js"
import { OpfsIoWorkerEngine, type OpfsIoRequest } from "../vfs/diskfs/opfs-io-worker.js"
import {
  DISKFS_OPFS_META,
  DISKFS_OPFS_ROOT,
  ensureStorageRoot,
  findStorageRoot,
  OpfsIoKind,
  STORAGE_ROOT_MARK,
} from "../vfs/diskfs/opfs-layout.js"
import { MIN_RUNTIME_OPFS_HANDLES } from "../vfs/diskfs/opfs-messages.js"
import { ClearStorageTypes } from "./page-runner/storage-worker.js"
import { clearSiteData, freshPageOpfsError, within } from "./storage-runner-request.js"

const STEP_CAP_MS = 30_000
const CONTEXT = "OPFS test storage"
/** A candidate another page left. */
const CANDIDATE = `${DISKFS_OPFS_ROOT}-candidate`

interface HeldCall {
  readonly reached: Promise<void>
  readonly release: () => void
}

/** Runs before a lookup or listing on `directory`, the OPFS root being "". `name` is what it looks up. */
type BeforeCall = (directory: string, name?: string) => Promise<void> | undefined

/** Have `before` run ahead of every lookup and listing this Worker makes, until the result is called. */
function interceptLookups(before: BeforeCall): () => void {
  const prototype = FileSystemDirectoryHandle.prototype
  const { entries, getDirectoryHandle, getFileHandle } = prototype
  prototype.getDirectoryHandle = async function (name, options) {
    if (!options?.create) await before(this.name, name)
    return getDirectoryHandle.call(this, name, options)
  }
  prototype.getFileHandle = async function (name, options) {
    if (!options?.create) await before(this.name, name)
    return getFileHandle.call(this, name, options)
  }
  prototype.entries = async function* (this: FileSystemDirectoryHandle) {
    await before(this.name)
    yield* entries.call(this)
  } as unknown as typeof entries
  return () => Object.assign(prototype, { entries, getDirectoryHandle, getFileHandle })
}

/** Hold the call number `nth` that `matches`. */
function holdLookup(
  nth: number,
  matches: (directory: string, name?: string) => boolean,
): HeldCall & { readonly stop: () => void } {
  const reached = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  let seen = 0
  const stop = interceptLookups((directory, name) => {
    if (!matches(directory, name)) return undefined
    seen += 1
    if (seen !== nth) return undefined
    reached.resolve()
    return released.promise
  })
  return { reached: reached.promise, release: () => released.resolve(), stop }
}

interface ClearedLookup {
  readonly what: string
  /** Puts in the empty OPFS what the step starts from. */
  prepare?(opfs: FileSystemDirectoryHandle): Promise<void>
  /** Which call the clear overtakes: the number `nth` that matches. */
  readonly nth: number
  matches(directory: string, name?: string): boolean
  run(volume: string): Promise<unknown>
}

const isListingOfRoot = (directory: string, name?: string) => directory === "" && name === undefined

const isListingOfCandidate = (directory: string, name?: string) =>
  directory === CANDIDATE && name === undefined

/** Leave a candidate that holds something but no mark. */
async function leaveDirectory(opfs: FileSystemDirectoryHandle): Promise<void> {
  const left = await opfs.getDirectoryHandle(CANDIDATE, { create: true })
  await left.getDirectoryHandle("volume", { create: true })
}

const STEPS: readonly ClearedLookup[] = [
  {
    what: "the first listing of an election",
    nth: 1,
    matches: isListingOfRoot,
    run: () => ensureStorageRoot(CONTEXT),
  },
  {
    what: "the mark of the elected root",
    prepare: async () => void (await ensureStorageRoot(CONTEXT)),
    nth: 1,
    matches: (_, name) => name === STORAGE_ROOT_MARK,
    run: () => ensureStorageRoot(CONTEXT),
  },
  {
    what: "the listing of other candidates",
    nth: 2,
    matches: isListingOfRoot,
    run: () => ensureStorageRoot(CONTEXT),
  },
  {
    what: "the lookup of a candidate that could not be removed",
    prepare: leaveDirectory,
    nth: 2,
    matches: (_, name) => name === CANDIDATE,
    run: () => ensureStorageRoot(CONTEXT),
  },
  {
    what: "the listing of a candidate that could not be removed",
    prepare: leaveDirectory,
    nth: 1,
    matches: isListingOfCandidate,
    run: () => ensureStorageRoot(CONTEXT),
  },
  {
    what: "the listing of such a candidate beside storage without a suffix",
    prepare: async (opfs) => {
      await opfs.getDirectoryHandle(DISKFS_OPFS_ROOT, { create: true })
      await leaveDirectory(opfs)
    },
    nth: 1,
    matches: isListingOfCandidate,
    run: async () => (await ensureStorageRoot(CONTEXT)).openCatalog(true),
  },
  {
    what: "the mark of a candidate beside storage without a suffix",
    prepare: async (opfs) => {
      await opfs.getDirectoryHandle(DISKFS_OPFS_ROOT, { create: true })
      await opfs.getDirectoryHandle(CANDIDATE, { create: true })
    },
    nth: 1,
    matches: (_, name) => name === CANDIDATE,
    run: () => findStorageRoot(CONTEXT),
  },
  {
    what: "the volumes' directory after the catalog's was made",
    prepare: async () => void (await ensureStorageRoot(CONTEXT)),
    // Finding the root looks it up first.
    nth: 2,
    matches: (_, name) => name?.startsWith(`${DISKFS_OPFS_ROOT}-`) === true,
    run: async () => (await ensureStorageRoot(CONTEXT)).openCatalog(true),
  },
  {
    what: "a new volume's meta",
    nth: 1,
    matches: (_, name) => name === DISKFS_OPFS_META,
    run: openNewVolume,
  },
]

async function openNewVolume(volume: string): Promise<unknown> {
  const { response } = await new OpfsIoWorkerEngine().handle({
    id: 1,
    incarnation: 1,
    kind: OpfsIoKind.OPEN,
    dirName: volume,
    create: true,
    readOnly: false,
    maxHandles: MIN_RUNTIME_OPFS_HANDLES,
    handoffMs: STEP_CAP_MS,
    openToken: new Uint8Array(OPEN_INTENT_BYTES).fill(1).buffer,
  } as OpfsIoRequest)
  if (response.ok) throw new Error("A volume opened in cleared storage")
  return undefined
}

/** Clear every storage type while `step` waits for its lookup; the browser's error if OPFS broke. */
async function clearAtLookup(step: ClearedLookup, volume: string): Promise<string | undefined> {
  const { what, nth, matches, prepare, run } = step
  await clearSiteData(ClearStorageTypes.All)
  await prepare?.(await navigator.storage.getDirectory())
  const held = holdLookup(nth, matches)
  try {
    const running = run(volume).catch((error: unknown) => error)
    await within(held.reached, STEP_CAP_MS, `Reaching ${what}`)
    await clearSiteData(ClearStorageTypes.All)
    held.release()
    await within(running, STEP_CAP_MS, `Going on after ${what}`)
    return await freshPageOpfsError("waffle-probe")
  } finally {
    held.release()
    held.stop()
  }
}

/**
 * Chromium breaks the site's OPFS when something is created or removed through a handle from before
 * every storage type was cleared; a lookup or listing only fails. So after each lookup a clear can
 * overtake, a page opened next must still be able to use OPFS.
 */
export async function clearAtEveryLookup(volume: string): Promise<void> {
  // Engines whose runner cannot clear have nothing to check.
  if (!(await clearSiteData(ClearStorageTypes.All))) return
  const broken: string[] = []
  for (const step of STEPS) {
    const error = await clearAtLookup(step, volume)
    if (error !== undefined) broken.push(`${step.what}: ${error}`)
  }
  await clearSiteData(ClearStorageTypes.All)
  if (broken.length > 0) throw new Error(`A clear broke the site's OPFS at ${broken.join("; ")}`)
}
