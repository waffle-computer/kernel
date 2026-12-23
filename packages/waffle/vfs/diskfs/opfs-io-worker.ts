import { ReserveGrowthError, sizeReserve, type ReserveSize } from "./reserve-file.js"
import {
  reportWorkerLifetime,
  WorkerLifetimeType,
  type HoldWorkerLifetime,
} from "../../core/worker-exit-lock.js"
import {
  MAX_RUNTIME_OPFS_HANDLES,
  META_ONLY_OPFS_HANDLES,
  MIN_RUNTIME_OPFS_HANDLES,
  OpfsMessage,
  type OpfsDiskSignal,
  type OpfsTrim,
  type OpfsTrimReply,
  type OpfsNotice,
} from "./opfs-messages.js"
import { bytesEqual } from "../bytes.js"
import { Errno, VfsErrnoError } from "../errno.js"
import { BLOCK_SIZE } from "../types.js"
import {
  BLOCKS_PER_EXTENT,
  CorruptDiskError,
  decodeSuperblockSlot,
  FirstFormat,
  firstFormatOf,
  isAllZeroBytes,
  OPEN_INTENT_BYTES,
  OPEN_INTENT_OFFSET,
  unfinishedFormatRecord,
} from "./format.js"
import {
  DISKFS_OPFS_META,
  DISKFS_OPFS_RESERVE,
  ensureStorageRoot,
  findStorageRoot,
  type RootAdmission,
  type StorageRoot,
  OpfsIoKind,
  opfsExtentFileName,
  workspaceCatalogSlotName,
} from "./opfs-layout.js"
import { admitOnly } from "./lock-root.js"
import { closedByBrowser, fileGone, MetaImage } from "./opfs-identity.js"
import { hasExtentFile } from "./opfs-probe.js"
import { OpfsIoErrorCode, type OpfsIoFailure } from "./opfs-io-errors.js"
import {
  classifyOpenFailure,
  OpenFailure,
  probeContentionName,
  type ContentionName,
} from "./opfs-contention.js"
import { retryHandoff, type HandoffAttempt } from "./opfs-handoff.js"
import {
  classifySyncAccessHandleError,
  domErrorName,
  isCurrentOpfsRoot,
  isStorageUnavailableError,
  OpfsRootCheckError,
  requireSyncAccessHandleCapable,
  resolveForOpen,
  storageErrorDetail,
  type ListedDirectory,
} from "./storage-availability.js"
import {
  CountedHandle,
  countStorageCalls,
  settled,
  type OpfsSyncAccessHandle,
} from "./storage-calls.js"
import { VfsError, type StorageErrorDetail } from "../runtime-error.js"
import { VfsErrorCode } from "../shared/error-code.js"
import { VfsOwnerLostError } from "../shared/owner-lost.js"

/**
 * Protocol messages between OpfsExtentDisk (Kernel Worker) and the sibling OPFS I/O Worker.
 * All synchronous FileSystemSyncAccessHandle operations execute strictly on the I/O Worker.
 */
export type OpfsIoRequest =
  | {
      readonly id: number
      readonly incarnation: number
      readonly kind: typeof OpfsIoKind.OPEN
      readonly dirName: string
      /** The root the volume must open in, noted before the kernel's first Web Lock. */
      readonly lockRoot?: FileSystemDirectoryHandle
      readonly create: boolean
      readonly readOnly: boolean
      readonly maxHandles: number
      /** How long each sync handle open of this volume waits for another handle to let go. */
      readonly handoffMs: number
      /** This incarnation's open-intent token, written before its first change to the volume. */
      readonly openToken: ArrayBuffer
    }
  | {
      readonly id: number
      readonly incarnation: number
      readonly kind: typeof OpfsIoKind.PROVISION
      readonly extent: number
    }
  | {
      readonly id: number
      readonly incarnation: number
      readonly kind: typeof OpfsIoKind.READ
      readonly extent: number
      readonly block: number
    }
  | {
      readonly id: number
      readonly incarnation: number
      readonly kind: typeof OpfsIoKind.EXTENT_LENGTHS
      readonly extents: readonly number[]
    }
  | {
      readonly id: number
      readonly incarnation: number
      readonly kind: typeof OpfsIoKind.READ_BATCH
      readonly addresses: readonly { readonly extent: number; readonly block: number }[]
    }
  | {
      readonly id: number
      readonly incarnation: number
      readonly kind: typeof OpfsIoKind.READ_AHEAD
      readonly extent: number
      readonly startBlock: number
      readonly maxBlocks: number
    }
  | {
      readonly id: number
      readonly incarnation: number
      readonly kind: typeof OpfsIoKind.WRITE_RUNS
      readonly runs: readonly {
        readonly extent: number
        readonly startBlock: number
        readonly bytes: ArrayBuffer
      }[]
      /** New extents to create on first write instead of a separate zero-block provision flush. */
      readonly createExtents?: readonly number[]
    }
  | {
      readonly id: number
      readonly incarnation: number
      readonly kind: typeof OpfsIoKind.READ_META
      readonly slot: 0 | 1
    }
  | {
      readonly id: number
      readonly incarnation: number
      readonly kind: typeof OpfsIoKind.PUBLISH_ROOT
      readonly expectedSequence: string // decimal bigint
      readonly slot: 0 | 1
      readonly bytes: ArrayBuffer
    }
  | {
      readonly id: number
      readonly incarnation: number
      readonly kind: typeof OpfsIoKind.TRUNCATE_EXTENT
      readonly extent: number
      readonly blockCount: number
    }
  | {
      readonly id: number
      readonly incarnation: number
      readonly kind: typeof OpfsIoKind.RECLAIM_EXTENT
      readonly extent: number
    }
  | {
      readonly id: number
      readonly incarnation: number
      readonly kind: typeof OpfsIoKind.HOLD_RESERVE
      /** Left out, the reserve stays as it is. */
      readonly bytes: ReserveSize | undefined
    }
  | {
      readonly id: number
      readonly incarnation: number
      readonly kind: typeof OpfsIoKind.CHECK
    }
  | {
      readonly id: number
      readonly incarnation: number
      readonly kind: typeof OpfsIoKind.DETACH
      /** Write this incarnation's open-intent token first, unless it already did. */
      readonly stamp: boolean
    }
  | {
      readonly id: number
      readonly incarnation: number
      readonly kind: typeof OpfsIoKind.CATALOG_WRITE
      readonly slot: 0 | 1
      readonly bytes: ArrayBuffer
      readonly handoffMs: number
    }
  | {
      readonly id: number
      readonly incarnation: number
      readonly kind: typeof OpfsIoKind.CATALOG_FLUSH
      readonly slot: 0 | 1
      readonly expectedBytes: ArrayBuffer
      readonly handoffMs: number
    }

export type OpfsIoResponse =
  | {
      readonly id: number
      readonly ok: true
      readonly bytes?: ArrayBuffer
      readonly slots?: readonly [ArrayBuffer, ArrayBuffer]
      /** `OPEN` and `DETACH`: the open-intent token `meta` holds, absent when it ends before one. */
      readonly openToken?: ArrayBuffer
      /** `HOLD_RESERVE`: the prior length for a minimum request, the resulting length otherwise. */
      readonly reserved?: number
      readonly lengths?: readonly number[]
    }
  | (OpfsIoFailure & {
      readonly id: number
      readonly ok: false
      readonly fatalFault?: boolean
      readonly uncertainClose?: true
      readonly reserveBefore?: number
    })

interface OpfsSyncFileHandle {
  createSyncAccessHandle(): Promise<OpfsSyncAccessHandle>
  getFile(): Promise<unknown>
}

/** Requests that change the volume: its incarnation writes the open-intent token before the first. */
const MUTATING_KINDS: ReadonlySet<OpfsIoRequest["kind"]> = new Set([
  OpfsIoKind.PROVISION,
  OpfsIoKind.WRITE_RUNS,
  OpfsIoKind.PUBLISH_ROOT,
  OpfsIoKind.TRUNCATE_EXTENT,
  OpfsIoKind.RECLAIM_EXTENT,
  OpfsIoKind.HOLD_RESERVE,
])

/** Requests a volume still answers once its storage is lost: neither touches the volume. */
const ANSWERED_AFTER_LOSS: ReadonlySet<OpfsIoRequest["kind"]> = new Set([
  OpfsIoKind.OPEN,
  OpfsIoKind.CATALOG_WRITE,
  OpfsIoKind.CATALOG_FLUSH,
])

/** What a sync handle open that could not wait out another handle reports. */
type HandleOpenCode =
  | typeof OpfsIoErrorCode.STORAGE_HANDOFF_TIMEOUT
  | typeof OpfsIoErrorCode.ECANCELED
  | typeof OpfsIoErrorCode.EIO

const HANDLE_OPEN_MESSAGES: Readonly<
  Record<HandleOpenCode, (detail: StorageErrorDetail, reason: string) => string>
> = Object.freeze({
  [OpfsIoErrorCode.STORAGE_HANDOFF_TIMEOUT]: (detail, reason) =>
    `OPFS file ${detail.file} is still held by another handle after the handoff budget (${reason})`,
  [OpfsIoErrorCode.ECANCELED]: (detail, reason) =>
    `Stopped waiting for another handle to release OPFS file ${detail.file} (${reason})`,
  [OpfsIoErrorCode.EIO]: (detail, reason) =>
    `OPFS file ${detail.file} could not be opened (${reason})`,
})

/**
 * Storage a request depends on is gone: the open volume's `meta` path no longer leads to the file
 * it holds open, or a file an open waits for vanished, as Clear site data leaves it.
 */
class OpfsStorageLostError extends Error {
  constructor(path: string, reason = `its ${DISKFS_OPFS_META} is no longer the file held open`) {
    super(`OPFS ${path} is gone: ${reason}`)
  }
}

/** The site's storage root. Without `create`, a site that has none fails `NotFoundError`. */
async function storageRoot(
  create: boolean,
  context: string,
  admit?: RootAdmission,
): Promise<StorageRoot> {
  if (create) return ensureStorageRoot(context, admit)
  const root = await findStorageRoot(context, admit)
  if (!root) throw new DOMException("The site has no Waffle storage", "NotFoundError")
  return root
}

/** Meta and catalog opens have no volume lease to check. Reading the file takes no lock. */
async function requireFilePresent(
  root: StorageRoot,
  file: OpfsSyncFileHandle,
  path: string,
): Promise<void> {
  if ((await isCurrentOpfsRoot(root.opfs)) && !(await fileGone(file, path))) return
  throw new OpfsStorageLostError(path, "the file vanished before it could be opened")
}

/** What an open of `path` that failed reports: its storage's loss, once the site has a root other than `root`. */
async function rootLostInstead(root: StorageRoot, path: string, error: unknown): Promise<unknown> {
  if (error instanceof OpfsStorageLostError || error instanceof OpfsRootCheckError) return error
  if (await isCurrentOpfsRoot(root.opfs).catch(() => true)) return error
  return new OpfsStorageLostError(path, "the site's data was cleared while it opened")
}

/** One `createSyncAccessHandle()` attempt: the handle, or the browser's error. */
async function attemptSyncHandle(
  file: OpfsSyncFileHandle,
): Promise<HandoffAttempt<OpfsSyncAccessHandle>> {
  try {
    return { value: new CountedHandle(await settled(file.createSyncAccessHandle())) }
  } catch (error) {
    return { error }
  }
}

/** A sync handle open that failed, ran out of its budget, or was told to stop waiting. */
class OpfsHandleOpenError extends Error {
  constructor(
    readonly code: HandleOpenCode,
    readonly detail: StorageErrorDetail,
  ) {
    super(HANDLE_OPEN_MESSAGES[code](detail, `${detail.name}: ${detail.message}`))
  }
}

/** Firefox can report its native no-space error when truncate tries to extend a file. */
const NO_SPACE_ERRORS: ReadonlySet<string | undefined> = new Set([
  "QuotaExceededError",
  "NS_ERROR_FILE_NO_DEVICE_SPACE",
])

function workerFailure(
  kind: OpfsIoRequest["kind"],
  error: unknown,
): Pick<OpfsIoFailure, "code" | "detail"> {
  if (error instanceof OpfsStorageLostError || error instanceof VfsOwnerLostError)
    return { code: OpfsIoErrorCode.STORAGE_LOST }
  if (isStorageUnavailableError(error)) return { code: OpfsIoErrorCode.STORAGE_UNAVAILABLE }
  if (error instanceof OpfsHandleOpenError) return { code: error.code, detail: error.detail }
  if (error instanceof VfsError) {
    const code =
      error.code === VfsErrorCode.StorageRestartRequired
        ? OpfsIoErrorCode.STORAGE_RESTART_REQUIRED
        : OpfsIoErrorCode.EIO
    return { code, detail: error.detail }
  }
  if (error instanceof CorruptDiskError && error.code === VfsErrorCode.CorruptDisk) {
    return { code: OpfsIoErrorCode.CORRUPT_DISK }
  }
  if (error instanceof VfsErrnoError && error.errno === Errno.ESTALE) {
    return { code: OpfsIoErrorCode.ESTALE }
  }
  if (error instanceof VfsErrnoError && error.errno === Errno.ENOSPC) {
    return { code: OpfsIoErrorCode.ENOSPC }
  }
  const name = domErrorName(error)
  if (kind === OpfsIoKind.OPEN && name === "NotFoundError") return { code: OpfsIoErrorCode.ENOENT }
  if (NO_SPACE_ERRORS.has(name)) return { code: OpfsIoErrorCode.ENOSPC }
  return { code: OpfsIoErrorCode.EIO }
}

function resizeReserve(handle: OpfsSyncAccessHandle, bytes: number): void {
  handle.truncate(bytes)
  const held = handle.getSize()
  if (held !== bytes) throw shortWrite(held, bytes)
}

/** Firefox writes less than asked, often nothing, where others throw `QuotaExceededError`. */
function shortWrite(written: number, asked: number): VfsErrnoError {
  return new VfsErrnoError(
    Errno.ENOSPC,
    `No space left: the browser wrote ${written} of ${asked} bytes`,
  )
}

/** A committed block the extent file is too short to hold. */
function shortBlockRead(bytes: number, extent: number, block: number): CorruptDiskError {
  return new CorruptDiskError(
    VfsErrorCode.CorruptDisk,
    `Short block read (${bytes}) at e${extent}:${block}`,
  )
}

/**
 * Fill `into`, whole blocks, from `startBlock` on. Firefox throws nothing when the device fails a
 * read: it answers a count that no read can have and leaves the buffer as it was. So only a count
 * that ends where the file ends shows a file that is too short. Any other is a failed read, which
 * says nothing about the volume.
 */
function readBlocks(
  { extent, handle }: Pick<ExtentHandleSlot, "extent" | "handle">,
  startBlock: number,
  into: Uint8Array,
): void {
  const at = startBlock * BLOCK_SIZE
  const read = handle.read(into, { at })
  if (read === into.byteLength) return
  const held = Math.max(0, handle.getSize() - at)
  if (read === Math.min(held, into.byteLength)) throw shortBlockRead(read, extent, startBlock)
  throw new VfsErrnoError(
    Errno.EIO,
    `Failed block read at e${extent}:${startBlock}: the browser answered ${read} for ${into.byteLength} bytes`,
  )
}

function maxMetaSequence(slot0: ArrayBuffer, slot1: ArrayBuffer): bigint {
  const s0 = decodeSuperblockSlot(new Uint8Array(slot0))
  const s1 = decodeSuperblockSlot(new Uint8Array(slot1))
  if (s0 && s1) {
    return s0.commitSequence >= s1.commitSequence ? s0.commitSequence : s1.commitSequence
  }
  if (s0) return s0.commitSequence
  if (s1) return s1.commitSequence
  return 0n
}

function checkHandoffBudget(handoffMs: number): void {
  if (!Number.isFinite(handoffMs) || handoffMs < 0) {
    throw new Error("OPFS handoff budget out of bounds")
  }
}

interface ExtentHandleSlot {
  readonly extent: number
  readonly handle: OpfsSyncAccessHandle
  dirty: boolean
  lastUsed: number
}

/**
 * Stateful OPFS I/O Worker engine (Spec Sections 6.2 & 7.1):
 * - Reserving a handle permit BEFORE opening an extent (never opening first and evicting later).
 * - Meta sync handle acquired first and closed last.
 * - Flushing dirty extents before eviction close and before meta slot publication.
 * - No request ends a volume: its owner retires the Worker, whose exit releases every handle at
 *   once. Firefox spends a durable storage round trip on each sync handle `close()`.
 */
export class OpfsIoWorkerEngine {
  private volumeRoot: FileSystemDirectoryHandle | null = null
  private dirHandle: FileSystemDirectoryHandle | null = null
  /** The open volume's OPFS path, for error reports. */
  private volumePath = ""
  /** The `meta` entry `metaHandle` was opened on, read through again at each identity check. */
  private metaFile: FileSystemFileHandle | null = null
  private metaHandle: OpfsSyncAccessHandle | null = null
  /** What the open volume's `meta` holds, as it read and wrote it. */
  private metaImage: MetaImage | null = null
  /** The open volume's `meta` is gone or another file now: every volume request fails. */
  private storageLost = false
  private readonly extentHandles = new Map<number, ExtentHandleSlot>()
  /** Still charged to the handle cap, but neither reusable nor safe to close until verified. */
  private pendingExtentClose?: ExtentHandleSlot
  private readonly touchedExtents = new Set<number>()
  private incarnation = 0
  private readOnly = false
  private faulted = false
  private cap = MAX_RUNTIME_OPFS_HANDLES
  private uncertainClose = false
  private pendingOpens = 0
  private useClock = 0
  /** Each sync handle open of the open volume waits this long for another handle to let go. */
  private handoffMs = 0
  /** Set by `abortHandoff()`: no handoff wait starts or goes on, for the engine's life. */
  private handoffAborted = false
  /** How this engine reports contention, once a probe has shown it. A failed probe is dropped. */
  private contentionName: Promise<ContentionName> | undefined
  private lastPublishedSequence = 0n
  /** The open incarnation's open-intent token, and whether `meta` holds it yet. */
  private openToken = new Uint8Array(OPEN_INTENT_BYTES)
  private openTokenWritten = false
  /** The volume's first format has not finished: no superblock is published yet. */
  private formatting = false

  constructor(private readonly notify?: (notice: OpfsNotice) => void) {}

  /**
   * Fail every handoff wait, now and later, with `ECANCELED`: the disk no longer waits for this
   * Worker's answers. Arrives outside the request FIFO, so it reaches a wait the FIFO is blocked on.
   */
  abortHandoff(): void {
    this.handoffAborted = true
  }

  /** The ceiling survives OPEN, including a trim delivered before the first OPEN. */
  async trim(newCap: number): Promise<OpfsTrimReply | typeof OpfsMessage.FAULTED> {
    if (
      !Number.isInteger(newCap) ||
      newCap < MIN_RUNTIME_OPFS_HANDLES ||
      newCap > MAX_RUNTIME_OPFS_HANDLES
    )
      return false
    if (this.faulted || this.uncertainClose || this.storageLost) return false
    try {
      if (this.pendingExtentClose) await this.discardExtent(this.pendingExtentClose)
      while (this.extentHandles.size >= newCap) this.evictOldest()
      this.cap = Math.min(this.cap, newCap)
      return true
    } catch (error) {
      if (this.storageLost) return false
      // A failed comparison left the slot charged. No flush or close was attempted.
      if (this.pendingExtentClose) return OpfsMessage.TRIM_DEFERRED
      this.faulted = true
      this.notify?.({ type: OpfsMessage.FAULTED, message: String(error) })
      // Only a newly failed flush needs the disk's receipt before admission can fail.
      return this.dirHandle && !this.uncertainClose ? OpfsMessage.FAULTED : false
    }
  }

  async handle(
    req: OpfsIoRequest,
  ): Promise<{ readonly response: OpfsIoResponse; readonly transfer: Transferable[] }> {
    if (
      req.kind !== OpfsIoKind.OPEN &&
      req.kind !== OpfsIoKind.CATALOG_WRITE &&
      req.kind !== OpfsIoKind.CATALOG_FLUSH &&
      req.incarnation !== this.incarnation
    ) {
      return {
        response: {
          id: req.id,
          ok: false,
          code: OpfsIoErrorCode.ESTALE,
          message: "I/O worker incarnation mismatch",
        },
        transfer: [],
      }
    }
    try {
      return await this.dispatch(req)
    } catch (failure) {
      const growth = failure instanceof ReserveGrowthError ? failure : undefined
      const error = await this.storageLostInstead(req.kind, growth ? growth.cause : failure)
      const err = error as { message?: string }
      return {
        response: {
          id: req.id,
          ok: false,
          ...workerFailure(req.kind, error),
          ...(growth && { reserveBefore: growth.before }),
          message: String(err?.message ?? error),
          ...(this.uncertainClose ? { uncertainClose: true as const } : {}),
          ...(this.faulted ? { fatalFault: true } : {}),
        },
        transfer: [],
      }
    }
  }

  /**
   * A volume request that failed may have failed because the volume's storage went away under its
   * open handles, as Chromium's off-the-record writes do after Clear site data: answer that
   * instead. When `meta` is still the volume's own, or the check cannot read it for any reason
   * but a missing entry, the request keeps its own error.
   */
  private async storageLostInstead(kind: OpfsIoRequest["kind"], error: unknown): Promise<unknown> {
    if (this.storageLost || ANSWERED_AFTER_LOSS.has(kind)) return error
    if (!this.metaImage) return error
    // Do not retry a failed identity check. A lease closed during it still proves loss.
    if (error instanceof OpfsRootCheckError || this.pendingExtentClose)
      return this.leaseClosed ? this.loseStorage() : error
    try {
      await this.verifyVolumeOpen()
    } catch (failure) {
      if (failure instanceof OpfsStorageLostError) return failure
      if (this.leaseClosed) return this.loseStorage()
    }
    return error
  }

  /** The browser closed the open volume's `meta` handle, and with it ended the volume. */
  get leaseClosed(): boolean {
    return this.metaHandle !== null && closedByBrowser(this.metaHandle)
  }

  /** Whether the open volume's `meta` is gone, or is a file other than the one it holds. */
  private async storageMoved(): Promise<boolean> {
    if (!this.metaFile || !this.metaImage) throw new Error("Meta handle not open")
    return this.leaseClosed || this.metaImage.movedFrom(this.metaFile)
  }

  /**
   * Fail with `STORAGE_LOST` only when `meta` is known to be gone or another file. A read that
   * fails for any other reason proves nothing, and the caller carries on.
   */
  private async loseIfMoved(): Promise<void> {
    if (await this.storageMoved().catch(() => false)) throw this.loseStorage()
  }

  /**
   * Fail with `STORAGE_LOST` unless the open volume's `meta` is still the file it holds open.
   * Runs for a storage check, before every checkpoint and before any request resolves a name in the
   * volume directory, so nothing is written, created or removed under a directory that replaced it.
   */
  private async verifyStorage(): Promise<void> {
    if (await this.storageMoved()) throw this.loseStorage()
  }

  /** Even reading meta through a stale bucket can delete a new bucket's files in Chromium. */
  private async verifyVolumeOpen(): Promise<void> {
    if (this.storageLost || this.leaseClosed || !(await isCurrentOpfsRoot(this.volumeRoot!)))
      throw this.loseStorage()
    await this.verifyStorage()
  }

  /** Latch the loss: from now on the volume answers every request with it. */
  private loseStorage(): OpfsStorageLostError {
    this.storageLost = true
    return new OpfsStorageLostError(`volume ${this.volumePath}`)
  }

  private async dispatch(
    req: OpfsIoRequest,
  ): Promise<{ readonly response: OpfsIoResponse; readonly transfer: Transferable[] }> {
    if (this.storageLost && !ANSWERED_AFTER_LOSS.has(req.kind)) {
      throw new OpfsStorageLostError(`volume ${this.volumePath}`)
    }
    if (this.pendingExtentClose && req.kind !== OpfsIoKind.CHECK)
      await this.discardExtent(this.pendingExtentClose)
    if (MUTATING_KINDS.has(req.kind)) this.stampOpenToken()
    switch (req.kind) {
      case OpfsIoKind.OPEN: {
        const slots = await this.openVolume(req)
        return withOpenToken(req.id, { slots }, this.metaImage!.openToken(), [slots[0], slots[1]])
      }
      case OpfsIoKind.PROVISION:
        await this.provisionExtent(req.extent)
        return { response: { id: req.id, ok: true }, transfer: [] }
      case OpfsIoKind.READ: {
        const buf = await this.readBlock(req.extent, req.block)
        return { response: { id: req.id, ok: true, bytes: buf }, transfer: [buf] }
      }
      case OpfsIoKind.EXTENT_LENGTHS: {
        const lengths = await this.extentLengths(req.extents)
        return { response: { id: req.id, ok: true, lengths }, transfer: [] }
      }
      case OpfsIoKind.READ_BATCH: {
        const buf = await this.readBatch(req.addresses)
        return { response: { id: req.id, ok: true, bytes: buf }, transfer: [buf] }
      }
      case OpfsIoKind.READ_AHEAD: {
        const buf = await this.readAhead(req.extent, req.startBlock, req.maxBlocks)
        return { response: { id: req.id, ok: true, bytes: buf }, transfer: [buf] }
      }
      case OpfsIoKind.WRITE_RUNS:
        await this.writeRuns(req.runs, req.createExtents)
        return { response: { id: req.id, ok: true }, transfer: [] }
      case OpfsIoKind.READ_META: {
        if (!this.metaHandle) throw new Error("Meta handle not open")
        const buf = this.publishedSlots(MetaImage.read(this.metaHandle))[req.slot]
        return { response: { id: req.id, ok: true, bytes: buf }, transfer: [buf] }
      }
      case OpfsIoKind.PUBLISH_ROOT:
        await this.publishRoot(BigInt(req.expectedSequence), req.slot, new Uint8Array(req.bytes))
        return { response: { id: req.id, ok: true }, transfer: [] }
      case OpfsIoKind.TRUNCATE_EXTENT:
        await this.truncateExtent(req.extent, req.blockCount)
        return { response: { id: req.id, ok: true }, transfer: [] }
      case OpfsIoKind.RECLAIM_EXTENT:
        await this.reclaimExtent(req.extent)
        return { response: { id: req.id, ok: true }, transfer: [] }
      case OpfsIoKind.HOLD_RESERVE:
        return {
          response: { id: req.id, ok: true, reserved: await this.holdReserve(req.bytes) },
          transfer: [],
        }
      case OpfsIoKind.CHECK:
        if (this.pendingExtentClose) await this.verifyVolumeOpen()
        else await this.verifyStorage()
        return { response: { id: req.id, ok: true }, transfer: [] }
      case OpfsIoKind.DETACH:
        return withOpenToken(req.id, {}, await this.detachVolume(req.stamp), [])
      case OpfsIoKind.CATALOG_WRITE:
        await this.catalogWrite(req.slot, new Uint8Array(req.bytes), req.handoffMs)
        return { response: { id: req.id, ok: true }, transfer: [] }
      case OpfsIoKind.CATALOG_FLUSH:
        await this.catalogFlush(req.slot, new Uint8Array(req.expectedBytes), req.handoffMs)
        return { response: { id: req.id, ok: true }, transfer: [] }
    }
  }

  private async openMetaFile(
    dir: FileSystemDirectoryHandle,
    dirName: string,
    create: boolean,
  ): Promise<FileSystemFileHandle> {
    try {
      return await settled(dir.getFileHandle(DISKFS_OPFS_META, { create: false }))
    } catch (error) {
      if (!(error instanceof DOMException) || error.name !== "NotFoundError") throw error
      if (await settled(hasExtentFile(dir as unknown as ListedDirectory))) {
        throw new CorruptDiskError(
          VfsErrorCode.CorruptDisk,
          `OPFS diskfs volume "${dirName}" has extent files but no "${DISKFS_OPFS_META}" file`,
        )
      }
      if (!create) throw error
    }
    return settled(dir.getFileHandle(DISKFS_OPFS_META, { create: true }))
  }

  private async openVolume(
    req: Extract<OpfsIoRequest, { readonly kind: typeof OpfsIoKind.OPEN }>,
  ): Promise<readonly [ArrayBuffer, ArrayBuffer]> {
    const { lockRoot, create, readOnly, maxHandles } = req
    const minHandles = readOnly ? META_ONLY_OPFS_HANDLES : MIN_RUNTIME_OPFS_HANDLES
    if (
      !Number.isInteger(maxHandles) ||
      maxHandles < minHandles ||
      maxHandles > MAX_RUNTIME_OPFS_HANDLES
    ) {
      throw new Error("OPFS maxHandles out of bounds")
    }
    checkHandoffBudget(req.handoffMs)
    if (req.openToken.byteLength !== OPEN_INTENT_BYTES) {
      throw new Error("OPFS open-intent token out of bounds")
    }
    if (readOnly && create) {
      throw new Error("Cannot open read-only OPFS volume with create: true")
    }
    this.closeAll()
    // Every handle below, and each file the volume opens later, comes from this one root.
    const root = await storageRoot(
      create,
      "OPFS storage is unavailable",
      lockRoot && admitOnly(lockRoot),
    )
    const volumePath = `${root.disks}/${req.dirName}`
    try {
      return await this.openVolumeIn(root, volumePath, req)
    } catch (error) {
      throw await rootLostInstead(root, volumePath, error)
    }
  }

  private async openVolumeIn(
    root: StorageRoot,
    volumePath: string,
    req: Extract<OpfsIoRequest, { readonly kind: typeof OpfsIoKind.OPEN }>,
  ): Promise<readonly [ArrayBuffer, ArrayBuffer]> {
    const { dirName, create, readOnly, maxHandles, handoffMs } = req
    const disksDir = await resolveForOpen(root.disks, root.openDisks(create))
    const dir = await resolveForOpen(
      volumePath,
      settled(disksDir.getDirectoryHandle(dirName, { create })),
    )
    // Acquire meta sync handle FIRST (acts as exclusive physical ownership lease, §6.2).
    const metaFile = await resolveForOpen(
      `${volumePath}/${DISKFS_OPFS_META}`,
      this.openMetaFile(dir, dirName, create),
    )
    requireSyncAccessHandleCapable(metaFile)
    const meta = await this.openSyncHandle(
      metaFile,
      `${volumePath}/${DISKFS_OPFS_META}`,
      handoffMs,
      OpfsIoErrorCode.STORAGE_HANDOFF_TIMEOUT,
      () => requireFilePresent(root, metaFile, `${volumePath}/${DISKFS_OPFS_META}`),
    ).catch((error: unknown) => {
      throw (
        classifySyncAccessHandleError(error, "OPFS FileSystemSyncAccessHandle is unavailable") ??
        error
      )
    })
    this.handoffMs = handoffMs
    this.volumePath = volumePath
    this.volumeRoot = root.opfs
    this.dirHandle = dir
    this.metaFile = metaFile
    this.metaHandle = meta
    const image = MetaImage.read(meta)
    this.metaImage = image
    this.storageLost = false
    this.incarnation = req.incarnation
    this.openToken = new Uint8Array(req.openToken.slice(0))
    this.openTokenWritten = false
    this.readOnly = readOnly
    this.faulted = false
    this.cap = Math.min(this.cap, maxHandles)
    this.formatting = await this.neverFormatted(image, volumePath, dir)
    const slots = this.publishedSlots(image)
    this.lastPublishedSequence = maxMetaSequence(slots[0], slots[1])
    return slots
  }

  /**
   * Open `file`'s sync handle, waiting up to `budgetMs` while another handle holds it, and
   * announce the first contention as `HANDOFF_WAIT`. A failure that is not the open's own is
   * rethrown as is. Every other failure carries the browser's last error and `path`: `EIO` when
   * the file cannot be opened, `ECANCELED` once the wait is aborted, and, when the budget runs out,
   * `onContention` if every attempt met contention or `EIO` otherwise. A successful file lookup
   * can arrive after a clear. Check before the first attempt as well as every retry, since a
   * stale sync open can break the site's OPFS in Chromium. The check and open are not atomic.
   */
  private async openSyncHandle(
    file: OpfsSyncFileHandle,
    path: string,
    budgetMs: number,
    onContention: HandleOpenCode,
    beforeAttempt: () => Promise<void>,
  ): Promise<OpfsSyncAccessHandle> {
    await beforeAttempt()
    let contendedOnly = true
    let announced = false
    return retryHandoff(() => attemptSyncHandle(file), {
      deadline: performance.now() + budgetMs,
      aborted: () => this.handoffAborted,
      retry: async (error) => {
        const failure = await classifyOpenFailure(file, error, () => this.contention())
        if (failure === OpenFailure.FATAL) throw error
        const detail = storageErrorDetail(error, path)
        if (failure === OpenFailure.FAILED) {
          throw new OpfsHandleOpenError(OpfsIoErrorCode.EIO, detail)
        }
        contendedOnly &&= failure === OpenFailure.CONTENDED
        if (failure === OpenFailure.CONTENDED && !announced) {
          announced = true
          this.notify?.({ type: OpfsMessage.HANDOFF_WAIT, detail })
        }
      },
      expired: (error) =>
        new OpfsHandleOpenError(
          this.handoffEnd(contendedOnly, onContention),
          storageErrorDetail(error, path),
        ),
      beforeRetry: beforeAttempt,
    })
  }

  /** The probe's answer, probing once per engine. A failed probe answers undefined, kept for none. */
  private contention(): Promise<ContentionName> {
    const probe = (this.contentionName ??= probeContentionName())
    return probe.catch(() => {
      if (this.contentionName === probe) this.contentionName = undefined
      return undefined
    })
  }

  private handoffEnd(contendedOnly: boolean, onContention: HandleOpenCode): HandleOpenCode {
    if (this.handoffAborted) return OpfsIoErrorCode.ECANCELED
    return contendedOnly ? onContention : OpfsIoErrorCode.EIO
  }

  private async reserveAndAcquireExtent(
    extent: number,
    create: boolean,
  ): Promise<ExtentHandleSlot> {
    if (this.uncertainClose) throw new Error("Uncertain OPFS handle close")
    const existing = this.extentHandles.get(extent)
    if (existing) {
      existing.lastUsed = ++this.useClock
      return existing
    }
    return this.withVolumeFile(opfsExtentFileName(extent), create, (handle) => {
      const slot: ExtentHandleSlot = { extent, handle, dirty: false, lastUsed: ++this.useClock }
      this.extentHandles.set(extent, slot)
      return slot
    })
  }

  /** Open a file of the volume within the handle cap, which counts the handle until `use` returns. */
  private async withVolumeFile<T>(
    fileName: string,
    create: boolean,
    use: (handle: OpfsSyncAccessHandle) => T,
  ): Promise<T> {
    if (!this.dirHandle) throw new Error("OPFS volume is not open")
    if (this.cap <= META_ONLY_OPFS_HANDLES) {
      throw new VfsErrnoError(Errno.EMFILE, "OPFS handle cap 1 permits metadata access only")
    }
    if (this.leaseClosed) throw this.loseStorage()
    // Creating a file or evicting a handle must not run against cleared or replaced storage.
    // Existing-file lookups without eviction mutate nothing before `verifyVolumeOpen()`.
    if (create || this.extentHandles.size + this.pendingOpens >= this.cap - 1) {
      await this.verifyStorage()
    }
    // Reserve permit strictly BEFORE opening a new sync handle (Spec Section 5.1 & 6.2).
    while (this.extentHandles.size + this.pendingOpens >= this.cap - 1) {
      this.evictOldest()
    }
    this.pendingOpens++
    try {
      const fh = await settled(this.dirHandle.getFileHandle(fileName, { create }))
      requireSyncAccessHandleCapable(fh)
      const path = `${this.volumePath}/${fileName}`
      const handle = await this.openSyncHandle(
        fh,
        path,
        this.handoffMs,
        OpfsIoErrorCode.STORAGE_HANDOFF_TIMEOUT,
        () => this.verifyVolumeOpen(),
      )
      return use(handle)
    } finally {
      this.pendingOpens--
    }
  }

  /**
   * Every engine counts the reserve length against quota, even without writes. Chromium gives
   * the room back only once the handle is closed too.
   */
  private async holdReserve(bytes: ReserveSize | undefined): Promise<number> {
    this.assertWritableVolume()
    if (this.uncertainClose) throw new Error("Uncertain OPFS handle close")
    const held = await this.withVolumeFile(DISKFS_OPFS_RESERVE, true, (handle) => {
      try {
        return sizeReserve(handle.getSize(), bytes, (size) => resizeReserve(handle, size))
      } finally {
        this.tryClose(handle)
      }
    })
    if (this.uncertainClose) throw new Error("OPFS reserve close failed")
    return held
  }

  private evictOldest(): void {
    let oldest: ExtentHandleSlot | null = null
    for (const slot of this.extentHandles.values()) {
      if (!oldest || slot.lastUsed < oldest.lastUsed) oldest = slot
    }
    if (!oldest) throw new Error("Handle pool exhausted")
    // Keep handle tracked in extentHandles & touchedExtents through flush; a flush error
    // faults the volume while ensuring closeAll() still closes the handle cleanly.
    if (oldest.dirty) {
      try {
        oldest.handle.flush()
      } catch (err) {
        this.faulted = true
        throw err
      }
      oldest.dirty = false
      this.touchedExtents.delete(oldest.extent)
    }
    this.closeExtent(oldest)
  }

  private assertWritableVolume(): void {
    if (this.faulted) throw new Error("OPFS volume faulted after flush failure; reopen required")
    if (this.readOnly || !this.dirHandle) throw new Error("Read-only or closed volume")
  }

  private async extentLengths(extents: readonly number[]): Promise<number[]> {
    const lengths: number[] = []
    for (const extent of extents) {
      const slot = await this.reserveAndAcquireExtent(extent, false)
      lengths.push(Math.floor(slot.handle.getSize() / BLOCK_SIZE))
    }
    return lengths
  }

  private async provisionExtent(extent: number): Promise<void> {
    this.assertWritableVolume()
    const slot = await this.reserveAndAcquireExtent(extent, true)
    if (slot.handle.getSize() < BLOCK_SIZE) {
      const prefix = new Uint8Array(BLOCK_SIZE)
      const written = slot.handle.write(prefix, { at: 0 })
      if (written !== BLOCK_SIZE) throw shortWrite(written, BLOCK_SIZE)
      if (slot.handle.getSize() < BLOCK_SIZE) throw new Error("Short extent size after init")
      try {
        slot.handle.flush()
      } catch (err) {
        this.faulted = true
        throw err
      }
    }
    // Verify directory name resolves to the provisioned file (§6.2).
    await settled(this.dirHandle!.getFileHandle(opfsExtentFileName(extent), { create: false }))
  }

  /**
   * The extent a block read targets. Diskfs reads only blocks it committed, so a missing file is
   * damage; a failure to open one that exists keeps its own error.
   */
  private async readableExtent(extent: number): Promise<ExtentHandleSlot> {
    try {
      return await this.reserveAndAcquireExtent(extent, false)
    } catch (error) {
      if (domErrorName(error) !== "NotFoundError") throw error
      throw new CorruptDiskError(
        VfsErrorCode.CorruptDisk,
        `OPFS extent ${this.volumePath}/${opfsExtentFileName(extent)} is missing`,
      )
    }
  }

  private async readBlock(extent: number, block: number): Promise<ArrayBuffer> {
    if (block < 0 || block >= BLOCKS_PER_EXTENT) throw new Error("Block out of range")
    const slot = await this.readableExtent(extent)
    const buf = new Uint8Array(BLOCK_SIZE)
    readBlocks(slot, block, buf)
    return buf.buffer
  }

  private async readBatch(
    addresses: readonly { readonly extent: number; readonly block: number }[],
  ): Promise<ArrayBuffer> {
    const out = new Uint8Array(addresses.length * BLOCK_SIZE)
    for (let i = 0; i < addresses.length; i++) {
      const addr = addresses[i]!
      if (addr.block < 0 || addr.block >= BLOCKS_PER_EXTENT) throw new Error("Block out of range")
      const slot = await this.readableExtent(addr.extent)
      readBlocks(slot, addr.block, out.subarray(i * BLOCK_SIZE, (i + 1) * BLOCK_SIZE))
    }
    return out.buffer
  }

  /** Read `startBlock`, and as many of the `maxBlocks` that begin with it as come along. */
  private async readAhead(
    extent: number,
    startBlock: number,
    maxBlocks: number,
  ): Promise<ArrayBuffer> {
    if (startBlock < 0 || startBlock >= BLOCKS_PER_EXTENT) throw new Error("Block out of range")
    const slot = await this.readableExtent(extent)
    const totalBlocks = Math.floor(slot.handle.getSize() / BLOCK_SIZE)
    const avail = totalBlocks - startBlock
    if (avail <= 0) throw shortBlockRead(0, extent, startBlock)
    const count = Math.min(Math.max(1, maxBlocks), BLOCKS_PER_EXTENT - startBlock, avail)
    const out = new Uint8Array(count * BLOCK_SIZE)
    const read = slot.handle.read(out, { at: startBlock * BLOCK_SIZE })
    if (read === out.byteLength) return out.buffer
    // Only the first block was asked for. Another one that can't be read must not keep it back, and
    // nothing says which bytes of this answer are right.
    const asked = new Uint8Array(BLOCK_SIZE)
    readBlocks(slot, startBlock, asked)
    return asked.buffer
  }

  private async writeRuns(
    runs: readonly {
      readonly extent: number
      readonly startBlock: number
      readonly bytes: ArrayBuffer
    }[],
    createExtents?: readonly number[],
  ): Promise<void> {
    this.assertWritableVolume()
    const toCreate = createExtents?.length ? new Set(createExtents) : undefined
    const verifiedCreated = toCreate ? new Set<number>() : undefined
    for (const run of runs) {
      const creating = toCreate?.has(run.extent) ?? false
      const slot = await this.reserveAndAcquireExtent(run.extent, creating)
      const view = new Uint8Array(run.bytes)
      const n = slot.handle.write(view, { at: run.startBlock * BLOCK_SIZE })
      if (n !== view.byteLength) throw shortWrite(n, view.byteLength)
      slot.dirty = true
      this.touchedExtents.add(run.extent)
      if (creating && !verifiedCreated!.has(run.extent)) {
        await this.verifyCreatedExtent(slot)
        verifiedCreated!.add(run.extent)
      }
    }
  }

  private async verifyCreatedExtent(slot: ExtentHandleSlot): Promise<void> {
    try {
      // Verify directory name resolves to the newly created extent file (§6.2).
      await settled(
        this.dirHandle!.getFileHandle(opfsExtentFileName(slot.extent), { create: false }),
      )
    } catch (err) {
      this.pendingExtentClose = slot
      await this.discardExtent(slot)
      throw err
    }
  }

  /**
   * Chromium can block forever closing a cleared file. A lost volume leaves its handles for
   * Worker retirement. If identity is uncertain, the next request must verify it before use.
   */
  private async discardExtent(slot: ExtentHandleSlot): Promise<void> {
    await this.verifyVolumeOpen()
    this.pendingExtentClose = undefined
    this.closeExtent(slot)
  }

  /**
   * The slots of `meta` as `ExtentDisk.readMeta` promises them. A first format that did not finish
   * published nothing, whatever it left in the first slot. A finished one always filled that slot,
   * so finding both empty is damage.
   */
  private publishedSlots(meta: MetaImage): readonly [ArrayBuffer, ArrayBuffer] {
    if (this.formatting) return [new ArrayBuffer(BLOCK_SIZE), new ArrayBuffer(BLOCK_SIZE)]
    const slot0 = meta.slot(0)
    const slot1 = meta.slot(1)
    if (isAllZeroBytes(slot0) && isAllZeroBytes(slot1)) slot0.fill(0xff)
    return [slot0.buffer, slot1.buffer]
  }

  /** Whether the volume's first format never finished, so the volume never held anything. */
  private async neverFormatted(
    meta: MetaImage,
    path: string,
    dir: FileSystemDirectoryHandle,
  ): Promise<boolean> {
    const format = firstFormatOf(meta.slot(0), meta.slot(1), meta.openRecord())
    if (format !== FirstFormat.NOT_STARTED) return format === FirstFormat.UNFINISHED
    const files = dir as unknown as ListedDirectory
    return !(await resolveForOpen(path, settled(hasExtentFile(files))))
  }

  /**
   * Before this incarnation's first change to the volume, write and flush its open-intent token.
   * `OPEN` and reads write nothing, so a refused or read-only mount leaves `meta` as it found it.
   * A first format says that it is not finished instead, and `publishRoot` writes the token.
   */
  private stampOpenToken(): void {
    this.assertWritableVolume()
    if (this.openTokenWritten) return
    this.writeOpenRecord(this.formatting ? unfinishedFormatRecord(this.openToken) : this.openToken)
    this.openTokenWritten = true
  }

  private writeOpenRecord(record: Uint8Array): void {
    try {
      const written = this.metaHandle!.write(record, { at: OPEN_INTENT_OFFSET })
      this.metaImage!.wrote(record, OPEN_INTENT_OFFSET, written)
      if (written !== OPEN_INTENT_BYTES) throw shortWrite(written, OPEN_INTENT_BYTES)
      this.metaHandle!.flush()
    } catch (err) {
      this.faulted = true
      throw err
    }
  }

  /**
   * Let go of the volume without ending it: check that its storage is still its own, stamp the
   * token when asked, flush every touched extent, then close every handle, meta last. The check
   * comes first because in a Chromium profile on disk, closing a handle on cleared storage blocks
   * this Worker for good; storage that is gone loses the volume, whose Worker is then terminated.
   * A check that cannot read `meta` proves nothing, and the detach goes on as it did before the
   * check. The port stays for a later `OPEN`. Answers the token `meta` holds.
   */
  private async detachVolume(stamp: boolean): Promise<ArrayBuffer | undefined> {
    if (!this.metaHandle) throw new Error("Meta handle not open")
    await this.loseIfMoved()
    if (stamp) this.stampOpenToken()
    this.flushTouchedExtents()
    const token = this.metaImage!.openToken()
    this.closeAll()
    return token
  }

  private flushTouchedExtents(): void {
    const touched = Array.from(this.touchedExtents)
    touched.sort((a, b) => a - b)
    for (const extId of touched) {
      const existing = this.extentHandles.get(extId)
      if (!existing || !existing.dirty) continue
      try {
        existing.handle.flush()
      } catch (err) {
        this.faulted = true
        throw err
      }
      existing.dirty = false
    }
    this.touchedExtents.clear()
  }

  private async publishRoot(
    expectedSequence: bigint,
    slot: 0 | 1,
    bytes: Uint8Array,
  ): Promise<void> {
    this.assertWritableVolume()
    if (!this.metaHandle) throw new Error("Meta handle not open")

    // Verify expected predecessor sequence against cached post-flush watermark
    if (this.lastPublishedSequence !== expectedSequence) {
      throw new VfsErrnoError(
        Errno.ESTALE,
        `Root CAS mismatch: expected ${expectedSequence}, current ${this.lastPublishedSequence}`,
      )
    }
    const decoded = decodeSuperblockSlot(bytes)
    const nextSequence = decoded ? decoded.commitSequence : expectedSequence + 1n

    // 0. The checkpoint lands only in the volume's own storage.
    await this.verifyStorage()

    // 1. Flush every touched extent before touching meta (§7.1)
    this.flushTouchedExtents()

    // 2. Write complete inactive 4 KiB meta slot, check length, and flush meta (§5.1, §7.1)
    try {
      const written = this.metaHandle.write(bytes, { at: slot * BLOCK_SIZE })
      this.metaImage!.wrote(bytes, slot * BLOCK_SIZE, written)
      if (written !== BLOCK_SIZE) throw shortWrite(written, BLOCK_SIZE)
      this.metaHandle.flush()
    } catch (err) {
      this.faulted = true
      throw err
    }
    this.lastPublishedSequence = nextSequence
    if (!this.formatting) return

    // 3. Only now is the first format finished, and the volume one that may hold data.
    this.writeOpenRecord(this.openToken)
    this.formatting = false
  }

  private async openCatalogHandle(
    slot: 0 | 1,
    create: boolean,
    handoffMs: number,
  ): Promise<OpfsSyncAccessHandle> {
    checkHandoffBudget(handoffMs)
    const root = await storageRoot(create, "OPFS workspace catalog is unavailable")
    const dir = await resolveForOpen(root.catalog, root.openCatalog(create))
    const name = workspaceCatalogSlotName(slot)
    const path = `${root.catalog}/${name}`
    const file = await resolveForOpen(path, settled(dir.getFileHandle(name, { create })))
    requireSyncAccessHandleCapable(file)
    // The catalog is shared by every workspace, so its contention is never a workspace handoff.
    return this.openSyncHandle(file, path, handoffMs, OpfsIoErrorCode.EIO, () =>
      requireFilePresent(root, file, path),
    ).catch((error: unknown) => {
      throw (
        classifySyncAccessHandleError(
          error,
          "OPFS workspace catalog SyncAccessHandle is unavailable",
        ) ?? error
      )
    })
  }

  private async catalogWrite(slot: 0 | 1, bytes: Uint8Array, handoffMs: number): Promise<void> {
    const handle = await this.openCatalogHandle(slot, true, handoffMs)
    let failed = false
    let closed = false
    try {
      const written = handle.write(bytes, { at: 0 })
      if (written !== bytes.byteLength) throw shortWrite(written, bytes.byteLength)
      handle.truncate(bytes.byteLength)
      handle.flush()
    } catch (error) {
      failed = true
      throw error
    } finally {
      closed = this.tryClose(handle)
    }
    if (!closed && !failed) {
      throw new Error("OPFS catalog handle close failed")
    }
  }

  private async catalogFlush(
    slot: 0 | 1,
    expectedBytes: Uint8Array,
    handoffMs: number,
  ): Promise<void> {
    const handle = await this.openCatalogHandle(slot, false, handoffMs)
    let failed = false
    let closed = false
    try {
      const size = handle.getSize()
      if (size !== expectedBytes.byteLength) {
        throw new Error(
          `Catalog slot ${slot} size mismatch before flush (${size} !== ${expectedBytes.byteLength})`,
        )
      }
      const actual = new Uint8Array(size)
      const n = handle.read(actual, { at: 0 })
      if (n !== size) throw new Error(`Short catalog slot read (${n}/${size})`)
      if (!bytesEqual(actual, expectedBytes)) {
        throw new Error(`Catalog slot ${slot} bytes changed before durable flush`)
      }
      handle.flush()
    } catch (error) {
      failed = true
      throw error
    } finally {
      closed = this.tryClose(handle)
    }
    if (!closed && !failed) {
      throw new Error("OPFS catalog handle close failed")
    }
  }

  private async truncateExtent(extent: number, blockCount: number): Promise<void> {
    this.assertWritableVolume()
    const slot = await this.reserveAndAcquireExtent(extent, false)
    slot.handle.truncate(blockCount * BLOCK_SIZE)
    try {
      slot.handle.flush()
    } catch (err) {
      this.faulted = true
      throw err
    }
    slot.dirty = false
  }

  private async reclaimExtent(extent: number): Promise<void> {
    this.assertWritableVolume()
    await this.verifyStorage()
    const fileName = opfsExtentFileName(extent)
    const existing = this.extentHandles.get(extent)
    if (existing) {
      this.closeExtent(existing)
    }
    // A file left behind keeps the extent RECLAIMING, and the next mount's recovery retries it.
    const path = `${this.volumePath}/${fileName}`
    const failed = (error: unknown) => {
      const { name, message, file } = storageErrorDetail(error, path)
      return new VfsErrnoError(
        Errno.EIO,
        `OPFS file ${file} could not be removed (${name}: ${message})`,
      )
    }
    // A stopped owner's handle on the file can outlive the proof that its Worker exited: wait for
    // the browser to let it go, as an open does, checking the storage again before each retry.
    const remove = () =>
      settled(this.dirHandle!.removeEntry(fileName)).then(
        () => ({ value: undefined }),
        (error: unknown) =>
          domErrorName(error) === "NotFoundError" ? { value: undefined } : { error },
      )
    await retryHandoff(remove, {
      deadline: performance.now() + this.handoffMs,
      aborted: () => this.handoffAborted,
      retry: (error) => {
        if (domErrorName(error) !== "NoModificationAllowedError") throw failed(error)
      },
      expired: failed,
      beforeRetry: () => this.verifyStorage(),
    })
  }

  private closeExtent(slot: ExtentHandleSlot): void {
    this.extentHandles.delete(slot.extent)
    this.touchedExtents.delete(slot.extent)
    if (!this.tryClose(slot.handle)) throw new Error("OPFS extent close failed")
  }

  private tryClose(handle: OpfsSyncAccessHandle): boolean {
    try {
      handle.close()
      return true
    } catch {
      this.uncertainClose = true
      this.faulted = true
      return false
    }
  }

  private closeAll(): void {
    for (const slot of this.extentHandles.values()) this.tryClose(slot.handle)
    this.extentHandles.clear()
    this.touchedExtents.clear()
    if (this.metaHandle) this.tryClose(this.metaHandle)
    this.metaHandle = null
    this.metaFile = null
    this.metaImage = null
    this.volumeRoot = null
    this.dirHandle = null
    this.lastPublishedSequence = 0n
    if (this.uncertainClose) throw new Error("OPFS handle close failed")
  }
}

/** A successful reply carrying the token `meta` holds, transferred with `transfer`. */
function withOpenToken(
  id: number,
  fields: { readonly slots?: readonly [ArrayBuffer, ArrayBuffer] },
  openToken: ArrayBuffer | undefined,
  transfer: Transferable[],
): { readonly response: OpfsIoResponse; readonly transfer: Transferable[] } {
  if (!openToken) return { response: { id, ok: true, ...fields }, transfer }
  return { response: { id, ok: true, ...fields, openToken }, transfer: transfer.concat(openToken) }
}

/**
 * Both ports append to one FIFO. A disk signal runs at once, outside it: a fault receipt
 * acknowledges a notice, and a handoff abort ends a wait the FIFO is blocked on. Neither runs I/O.
 * A storage check is answered at once too when the browser closed the volume's files: while Firefox
 * clears a site's data, a file open under way may never return, and the clear waits for this Worker
 * to stop.
 */
export function attachOpfsIoWorkerPort(port: MessagePort, trims?: MessagePort): OpfsIoWorkerEngine {
  const engine = new OpfsIoWorkerEngine((notice) => port.postMessage(notice))
  let queue: Promise<void> = Promise.resolve()
  let closed = false
  // The page serializes trims. Disconnect may interrupt either the FIFO wait or the fault receipt.
  let pendingTrim = false
  const finishTrim = (ok: OpfsTrimReply) => {
    if (!pendingTrim) return
    pendingTrim = false
    trims?.postMessage(ok)
  }
  const endVolume = () => {
    closed = true
    finishTrim(false)
  }
  if (trims) {
    port.addEventListener("close", endVolume)
    trims.onmessage = ({ data }: MessageEvent<OpfsTrim>) => {
      if (data.type !== OpfsMessage.TRIM_HANDLES) return
      if (closed) return trims.postMessage(false)
      pendingTrim = true
      queue = queue.then(async () => {
        if (closed) return
        const result = await engine.trim(data.newCap)
        if (result !== OpfsMessage.FAULTED) finishTrim(result)
      })
    }
  }
  port.onmessage = ({ data }: MessageEvent<OpfsIoRequest | OpfsDiskSignal>) => {
    if ("type" in data) {
      if (data.type === OpfsMessage.FAULT_OBSERVED) finishTrim(false)
      if (data.type === OpfsMessage.HANDOFF_ABORT) engine.abortHandoff()
      return
    }
    const answer = async () => {
      const { response, transfer } = await engine.handle(data)
      port.postMessage(response, transfer)
    }
    if (data.kind === OpfsIoKind.CHECK && engine.leaseClosed) void answer()
    else queue = queue.then(answer)
  }
  return engine
}

/**
 * Fire-and-forget read-only OPFS root hint issued after ports are attached. Discards the returned
 * handle immediately so no directory reference is ever cached or reused across a clear.
 */
function warmOpfsStorageRoot(): void {
  try {
    const storage = typeof navigator === "undefined" ? undefined : navigator.storage
    if (typeof storage?.getDirectory !== "function") return
    void Promise.resolve(storage.getDirectory()).catch(() => {})
  } catch {
    // Contained hint: real OPEN requests remain the single owner of storage error reporting.
  }
}

/** Install the OPFS I/O Worker bootstrap listener on a DedicatedWorkerGlobalScope. */
export function installOpfsIoWorker(scope: {
  onmessage: ((event: MessageEvent) => void) | null
  postMessage?(message: unknown, transfer?: Transferable[]): void
}): void {
  scope.onmessage = (event: MessageEvent) => {
    const msg = event.data as
      | HoldWorkerLifetime
      | {
          readonly type?: string
          readonly port?: MessagePort
          readonly trims?: MessagePort
          readonly storageCalls?: SharedArrayBuffer
        }
      | null
    if (msg?.type === WorkerLifetimeType.HOLD && "arm" in msg) {
      // The reply is plain strings posted to this worker's own scope, which cannot throw.
      void reportWorkerLifetime(msg, (reply) => scope.postMessage?.(reply))
      return
    }
    if (msg?.type === OpfsMessage.ATTACH && "port" in msg && msg.port) {
      if (msg.storageCalls) countStorageCalls(new Int32Array(msg.storageCalls))
      attachOpfsIoWorkerPort(msg.port, msg.trims)
      warmOpfsStorageRoot()
    }
  }
}
