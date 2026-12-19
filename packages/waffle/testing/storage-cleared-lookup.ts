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
import { VfsError } from "../vfs/runtime-error.js"
import { VfsErrorCode } from "../vfs/shared/error-code.js"
import { opfsIoError } from "../vfs/diskfs/opfs-io-errors.js"
import { clearAll, freshPageOpfsError, saveInFreshPage, within } from "./storage-runner-request.js"

const STEP_CAP_MS = 30_000
const CONTEXT = "OPFS test storage"
/** A candidate another page left. */
const CANDIDATE = `${DISKFS_OPFS_ROOT}-candidate`

interface HeldCall {
  readonly reached: Promise<void>
  readonly release: () => void
  readonly stop: () => void
}

/** Runs before a lookup or listing on `directory`, the OPFS root being "". `name` is what it looks up. */
type BeforeCall = (directory: string, name?: string) => Promise<void> | undefined

/** Have `before` run ahead of every lookup and listing this Worker makes, until the result is called. */
function interceptLookups(before: BeforeCall): () => void {
  const prototype = FileSystemDirectoryHandle.prototype
  const { getDirectoryHandle, getFileHandle, values } = prototype
  prototype.getDirectoryHandle = async function (name, options) {
    if (!options?.create) await before(this.name, name)
    return getDirectoryHandle.call(this, name, options)
  }
  prototype.getFileHandle = async function (name, options) {
    if (!options?.create) await before(this.name, name)
    return getFileHandle.call(this, name, options)
  }
  prototype.values = async function* (this: FileSystemDirectoryHandle) {
    await before(this.name)
    yield* values.call(this)
  } as unknown as typeof values
  return () => Object.assign(prototype, { getDirectoryHandle, getFileHandle, values })
}

/** Hold the call number `nth` that `matches`. */
function holdLookup(nth: number, matches: (directory: string, name?: string) => boolean): HeldCall {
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
  if (!response.ok) throw opfsIoError(response)
  return response
}

interface ClearedOutcome {
  /** What the step failed with, if it did. */
  readonly failure: unknown
  /** The browser's error if a page opened afterwards cannot use OPFS. */
  readonly siteError: string | undefined
}

/**
 * Clear every storage type while `step` waits for its lookup. With `newPage`, a page opened after
 * the clear uses OPFS before the step goes on.
 */
async function clearAtLookup(
  step: ClearedLookup,
  volume: string,
  newPage: boolean,
): Promise<ClearedOutcome> {
  const { what, nth, matches, prepare, run } = step
  await clearAll()
  await prepare?.(await navigator.storage.getDirectory())
  const held = holdLookup(nth, matches)
  try {
    const running = run(volume).then(
      () => undefined,
      (error: unknown) => error,
    )
    await within(held.reached, STEP_CAP_MS, `Reaching ${what}`)
    await clearAll()
    if (newPage) {
      const error = await freshPageOpfsError("waffle-new-page")
      if (error !== undefined) throw new Error(`New page before ${what}: ${error}`)
    }
    held.release()
    const failure = await within(running, STEP_CAP_MS, `Going on after ${what}`)
    if (run === openNewVolume && failure === undefined)
      throw new Error("A volume opened in cleared storage")
    return { failure, siteError: await freshPageOpfsError("waffle-probe") }
  } finally {
    held.release()
    held.stop()
  }
}

/** Clear at every lookup in turn, and fail with each step `fault` finds something wrong with. */
async function clearAtEach(
  volume: string,
  newPage: boolean,
  fault: (outcome: ClearedOutcome) => string | undefined,
): Promise<void> {
  const faults: string[] = []
  for (const step of STEPS) {
    const found = fault(await clearAtLookup(step, volume, newPage))
    if (found !== undefined) faults.push(`${step.what}: ${found}`)
  }
  await clearAll()
  if (faults.length > 0) throw new Error(`A clear did harm at ${faults.join("; ")}`)
}

/**
 * Check that a new page can still create a directory after a clear overtakes a lookup.
 * This does not establish file survival. Chromium can delete files and still allow creates.
 */
export function clearAtEveryLookup(volume: string): Promise<void> {
  return clearAtEach(volume, false, ({ siteError }) => siteError)
}

/**
 * Once a new page used OPFS after the clear, Chromium answers a listing through an old root with
 * `InvalidStateError`, as it does in a broken site. The site works, and clearing it again would
 * delete what the new page saved, so nothing may ask for that.
 */
export function clearUnderNewPage(volume: string): Promise<void> {
  return clearAtEach(volume, true, ({ failure, siteError }) => {
    const asksToClear =
      failure instanceof VfsError && failure.code === VfsErrorCode.StorageRestartRequired
    return asksToClear ? String(failure) : siteError
  })
}

/** Trigger Chromium's persistent failure with a create in a deleted bucket. */
export async function breakSite(volume: string): Promise<void> {
  const opfs = await navigator.storage.getDirectory()
  const disks = await opfs.getDirectoryHandle(DISKFS_OPFS_ROOT, { create: true })
  const stale = await disks.getDirectoryHandle(volume, { create: true })
  await clearAll()
  const probe = await stale.getFileHandle("probe", { create: true }).then(
    () => "created",
    (error: unknown) => (error instanceof DOMException ? error.name : String(error)),
  )
  if (probe !== "NotFoundError") throw new Error(`A create into cleared storage gave ${probe}`)
}

const SAVED = "saved after the second clear"

/** Run in the replacement page. Close the writer and check the file by name before resuming. */
export async function saveWorkspace(volume: string): Promise<string> {
  const root = await ensureStorageRoot(CONTEXT)
  const dir = await (await root.openDisks(false)).getDirectoryHandle(volume, { create: true })
  const file = await dir.getFileHandle(DISKFS_OPFS_META, { create: true })
  const writer = await file.createWritable()
  await writer.write(SAVED)
  await writer.close()
  await verifySaved(root.disks, volume)
  return root.disks
}

async function verifySaved(disks: string, volume: string): Promise<void> {
  const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle(disks)
  const mark = await dir.getFileHandle(STORAGE_ROOT_MARK)
  await mark.getFile()
  const workspace = await dir.getDirectoryHandle(volume)
  const meta = await workspace.getFileHandle(DISKFS_OPFS_META)
  if ((await (await meta.getFile()).text()) !== SAVED) throw new Error("Saved bytes changed")
  const found = await ensureStorageRoot(CONTEXT)
  if (found.disks !== disks) throw new Error(`The root changed from ${disks} to ${found.disks}`)
}

/** A clear takes both directories while the opener checks that the first one still exists. */
export async function clearBeforeCleanup(volume: string): Promise<void> {
  const root = await ensureStorageRoot(CONTEXT)
  const prototype = FileSystemDirectoryHandle.prototype
  const { getDirectoryHandle } = prototype
  let saved: string | undefined
  prototype.getDirectoryHandle = async function (name, options) {
    if (options?.create || name !== root.disks) return getDirectoryHandle.call(this, name, options)
    prototype.getDirectoryHandle = getDirectoryHandle
    await clearAll()
    try {
      return await getDirectoryHandle.call(this, name, options)
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "NotFoundError")) throw error
      // Delay the failed reply until a new page has written and closed its file.
      saved = await saveInFreshPage(volume)
      throw error
    }
  }
  try {
    const failure = await root.openCatalog(true).catch((error: unknown) => error)
    if (!(failure instanceof DOMException && failure.name === "NotFoundError"))
      throw new Error(`Expected the other directory to be missing, got ${String(failure)}`)
    if (!saved) throw new Error("The new page never saved its workspace")
    await verifySaved(saved, volume)
  } finally {
    prototype.getDirectoryHandle = getDirectoryHandle
  }
}

/** Let the real listing fail in the broken bucket, but deliver that failure after a repair. */
function holdFailedListing(): HeldCall {
  const prototype = FileSystemDirectoryHandle.prototype
  const { values } = prototype
  const reached = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  prototype.values = async function* (this: FileSystemDirectoryHandle) {
    try {
      yield* values.call(this)
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "InvalidStateError")) throw error
      reached.resolve()
      await released.promise
      throw error
    }
  } as unknown as typeof values
  return {
    reached: reached.promise,
    release: () => released.resolve(),
    stop: () => {
      prototype.values = values
    },
  }
}

/**
 * Hold any diagnostic listing after it has acquired its root. Without one, the open must report
 * the broken site before the repair. Also repair while the first failure is still in flight.
 * In that case the failed root no longer belongs to the site when the open diagnoses it.
 */
export async function clearDuringDiagnosis(volume: string): Promise<void> {
  await repairDuringOpen(
    volume,
    () => holdLookup(2, isListingOfRoot),
    VfsErrorCode.StorageRestartRequired,
  )
  await repairDuringOpen(volume, holdFailedListing, VfsErrorCode.IoError)
}

async function repairDuringOpen(
  volume: string,
  hold: () => HeldCall,
  expected: VfsErrorCode,
): Promise<void> {
  await breakSite(volume)
  const held = hold()
  try {
    const opening = ensureStorageRoot(CONTEXT).catch((error: unknown) => error)
    const paused = await within(
      Promise.race([held.reached.then(() => true), opening.then(() => false)]),
      STEP_CAP_MS,
      "Diagnosing the broken site",
    )
    await clearAll()
    const disks = await saveInFreshPage(volume)
    held.release()
    const failure = await within(opening, STEP_CAP_MS, "Resuming the lookup")
    held.stop()
    await verifySaved(disks, volume)
    if (paused !== (expected === VfsErrorCode.IoError))
      throw new Error(`Unexpected listing sequence during repair, paused: ${paused}`)
    if (!(
      failure instanceof VfsError &&
      failure.code === expected &&
      failure.detail?.name === "InvalidStateError"
    ))
      throw new Error(`Expected ${expected} from the failed listing, got ${String(failure)}`)
  } finally {
    held.release()
    held.stop()
  }
}
