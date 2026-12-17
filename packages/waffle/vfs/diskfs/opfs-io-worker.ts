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
  type OpfsNotice,
} from "./opfs-messages.js"
import { bytesEqual } from "../bytes.js"
import { Errno, VfsErrnoError } from "../errno.js"
import { BLOCK_SIZE } from "../types.js"
import {
  BLOCKS_PER_EXTENT,
  CorruptDiskError,
  decodeSuperblockSlot,
  OPEN_INTENT_BYTES,
  OPEN_INTENT_OFFSET,
} from "./format.js"
import {
  CONTENTION_PROBE_PREFIX,
  DISKFS_OPFS_META,
  DISKFS_OPFS_ROOT,
  OpfsIoKind,
  WORKSPACE_CATALOG_DIR,
  opfsExtentFileName,
  workspaceCatalogSlotName,
} from "./opfs-layout.js"
import { MetaImage } from "./opfs-identity.js"
import { hasExtentFile, type ProbeDirectory } from "./opfs-probe.js"
import { OpfsIoErrorCode, type OpfsIoFailure } from "./opfs-io-errors.js"
import {
  classifySyncAccessHandleError,
  domErrorName,
  isStorageUnavailableError,
  requireOpfsRoot,
  requireSyncAccessHandleCapable,
  storageErrorDetail,
} from "./storage-availability.js"
import type { StorageErrorDetail } from "../runtime-error.js"
import { VfsErrorCode } from "../shared/error-code.js"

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
      readonly kind: typeof OpfsIoKind.DETACH
      /** Write this incarnation's open-intent token first, unless it already did. */
      readonly stamp: boolean
    }
  | {
      readonly id: number
      readonly incarnation: number
      readonly kind: typeof OpfsIoKind.CLOSE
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
    }
  | (OpfsIoFailure & {
      readonly id: number
      readonly ok: false
      readonly fatalFault?: boolean
      readonly uncertainClose?: true
    })

interface OpfsSyncAccessHandle {
  read(buffer: ArrayBufferView, options?: { at?: number }): number
  write(buffer: ArrayBufferView, options?: { at?: number }): number
  truncate(newSize: number): void
  getSize(): number
  flush(): void
  close(): void
}

interface OpfsSyncFileHandle {
  createSyncAccessHandle(): Promise<OpfsSyncAccessHandle>
  getFile(): Promise<unknown>
}

/** Wait between attempts to open a sync handle that another handle may hold. */
const SYNC_HANDLE_RETRY_MS = 20

/** Requests that change the volume: its incarnation writes the open-intent token before the first. */
const MUTATING_KINDS: ReadonlySet<OpfsIoRequest["kind"]> = new Set([
  OpfsIoKind.PROVISION,
  OpfsIoKind.WRITE_RUNS,
  OpfsIoKind.PUBLISH_ROOT,
  OpfsIoKind.TRUNCATE_EXTENT,
  OpfsIoKind.RECLAIM_EXTENT,
])

/** Requests a volume still answers once its storage is lost: neither touches the volume. */
const ANSWERED_AFTER_LOSS: ReadonlySet<OpfsIoRequest["kind"]> = new Set([
  OpfsIoKind.OPEN,
  OpfsIoKind.CLOSE,
  OpfsIoKind.CATALOG_WRITE,
  OpfsIoKind.CATALOG_FLUSH,
])

/** What one failed `createSyncAccessHandle()` says about its file. */
const OpenFailure = Object.freeze({
  /** Another handle holds the file, such as a predecessor still shutting down. */
  CONTENDED: "contended",
  /** Worth retrying, but no proof of another handle. */
  TRANSIENT: "transient",
  /** The file cannot be opened: fail `EIO` naming it and the browser's error. */
  FAILED: "failed",
  /** Not the open's own failure, such as denied storage: rethrown for the caller to classify. */
  FATAL: "fatal",
} as const)
type OpenFailure = (typeof OpenFailure)[keyof typeof OpenFailure]

/**
 * The error name this engine gives a second sync handle on a held file, or undefined when the
 * second open succeeds.
 */
type ContentionName = string | undefined

/**
 * Learn how this engine reports contention: hold one sync handle on a fresh scratch file and try
 * a second. It runs in place of an open that just failed, on that open's handle permit. Any
 * failure, including removing the scratch file, rejects.
 */
async function probeContentionName(): Promise<ContentionName> {
  const root = await requireOpfsRoot("OPFS storage is unavailable")
  const name = `${CONTENTION_PROBE_PREFIX}${crypto.randomUUID()}`
  const file = await root.getFileHandle(name, { create: true })
  try {
    requireSyncAccessHandleCapable(file)
    const held = await file.createSyncAccessHandle()
    try {
      return await file.createSyncAccessHandle().then(
        (second) => void second.close(),
        (error: unknown) => domErrorName(error),
      )
    } finally {
      held.close()
    }
  } finally {
    await root.removeEntry(name)
  }
}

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

/**
 * The browser refused to resolve a directory or file an open needs with `InvalidStateError`, as
 * Chromium does for every directory create once a handle from a cleared bucket created, opened
 * or removed something. No handle contention looks like this, so no wait or retry ends it.
 */
class OpfsRestartRequiredError extends Error {
  constructor(readonly detail: StorageErrorDetail) {
    super(
      `OPFS ${detail.file} could not be opened (${detail.name}: ${detail.message}); ` +
        "the browser's storage for this site fails until the browser restarts",
    )
  }
}

/** Resolve the directory or file at `path` for an open, telling a broken origin apart. */
async function resolveForOpen<T>(path: string, resolve: () => Promise<T>): Promise<T> {
  try {
    return await resolve()
  } catch (error) {
    if (domErrorName(error) !== "InvalidStateError") throw error
    throw new OpfsRestartRequiredError(storageErrorDetail(error, path))
  }
}

/**
 * Before a retry of a wait for `path`: fail storage-lost once the file is gone, as Clear site data
 * leaves it, rather than open a handle into storage that was cleared. Reading takes no lock.
 */
async function requireFilePresent(file: OpfsSyncFileHandle, path: string): Promise<void> {
  const error = await file.getFile().then(
    () => undefined,
    (reason: unknown) => reason,
  )
  if (domErrorName(error) !== "NotFoundError") return
  throw new OpfsStorageLostError(path, "the file vanished while the open waited for it")
}

/** One `createSyncAccessHandle()` attempt: the handle, or the browser's error. */
async function attemptSyncHandle(
  file: OpfsSyncFileHandle,
): Promise<{ readonly handle: OpfsSyncAccessHandle } | { readonly error: unknown }> {
  try {
    return { handle: await file.createSyncAccessHandle() }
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

function workerFailure(
  kind: OpfsIoRequest["kind"],
  error: unknown,
): Pick<OpfsIoFailure, "code" | "detail"> {
  if (error instanceof OpfsStorageLostError) return { code: OpfsIoErrorCode.STORAGE_LOST }
  if (isStorageUnavailableError(error)) return { code: OpfsIoErrorCode.STORAGE_UNAVAILABLE }
  if (error instanceof OpfsHandleOpenError) return { code: error.code, detail: error.detail }
  if (error instanceof OpfsRestartRequiredError) {
    return { code: OpfsIoErrorCode.STORAGE_RESTART_REQUIRED, detail: error.detail }
  }
  if (error instanceof CorruptDiskError && error.code === VfsErrorCode.CorruptDisk) {
    return { code: OpfsIoErrorCode.CORRUPT_DISK }
  }
  if (error instanceof VfsErrnoError && error.errno === Errno.ESTALE) {
    return { code: OpfsIoErrorCode.ESTALE }
  }
  const name = domErrorName(error)
  if (kind === OpfsIoKind.OPEN && name === "NotFoundError") return { code: OpfsIoErrorCode.ENOENT }
  if (name === "QuotaExceededError") return { code: OpfsIoErrorCode.ENOSPC }
  return { code: OpfsIoErrorCode.EIO }
}

/** A committed block the extent file is too short to hold. */
function shortBlockRead(bytes: number, extent: number, block: number): CorruptDiskError {
  return new CorruptDiskError(
    VfsErrorCode.CorruptDisk,
    `Short block read (${bytes}) at e${extent}:${block}`,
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
 */
export class OpfsIoWorkerEngine {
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

  constructor(private readonly notify?: (notice: OpfsNotice) => void) {}

  /**
   * Fail every handoff wait, now and later, with `ECANCELED`: the disk no longer waits for this
   * Worker's answers. Arrives outside the request FIFO, so it reaches a wait the FIFO is blocked on.
   */
  abortHandoff(): void {
    this.handoffAborted = true
  }

  /** The ceiling survives OPEN, including a trim delivered before the first OPEN. */
  trim(newCap: number): boolean | typeof OpfsMessage.FAULTED {
    if (
      !Number.isInteger(newCap) ||
      newCap < MIN_RUNTIME_OPFS_HANDLES ||
      newCap > MAX_RUNTIME_OPFS_HANDLES
    )
      return false
    if (this.faulted || this.uncertainClose) return false
    try {
      while (this.extentHandles.size >= newCap) this.evictOldest()
      this.cap = Math.min(this.cap, newCap)
      return true
    } catch (error) {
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
      const error = await this.storageLostInstead(req.kind, failure)
      const err = error as { message?: string }
      return {
        response: {
          id: req.id,
          ok: false,
          ...workerFailure(req.kind, error),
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
    const moved = await this.storageMoved().catch(() => false)
    return moved ? this.loseStorage() : error
  }

  /** Whether the open volume's `meta` is gone, or is a file other than the one it holds. */
  private async storageMoved(): Promise<boolean> {
    if (!this.metaFile || !this.metaImage) throw new Error("Meta handle not open")
    return this.metaImage.movedFrom(this.metaFile)
  }

  /**
   * Fail with `STORAGE_LOST` unless the open volume's `meta` is still the file it holds open.
   * Runs before every checkpoint and before any request resolves a name in the volume directory,
   * so nothing is written, created or removed under a directory that replaced it.
   */
  private async verifyStorage(): Promise<void> {
    if (await this.storageMoved()) throw this.loseStorage()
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
    if (MUTATING_KINDS.has(req.kind)) this.stampOpenToken()
    switch (req.kind) {
      case OpfsIoKind.OPEN: {
        const slots = await this.openVolume(req)
        return withOpenToken(req.id, { slots }, this.readOpenToken(), [slots[0], slots[1]])
      }
      case OpfsIoKind.PROVISION:
        await this.provisionExtent(req.extent)
        return { response: { id: req.id, ok: true }, transfer: [] }
      case OpfsIoKind.READ: {
        const buf = await this.readBlock(req.extent, req.block)
        return { response: { id: req.id, ok: true, bytes: buf }, transfer: [buf] }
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
        await this.writeRuns(req.runs)
        return { response: { id: req.id, ok: true }, transfer: [] }
      case OpfsIoKind.READ_META: {
        const buf = this.readMeta(req.slot)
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
      case OpfsIoKind.DETACH:
        return withOpenToken(req.id, {}, this.detachVolume(req.id, req.stamp), [])
      case OpfsIoKind.CLOSE:
        this.closeAll(req.id)
        return { response: { id: req.id, ok: true }, transfer: [] }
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
      return await dir.getFileHandle(DISKFS_OPFS_META, { create: false })
    } catch (error) {
      if (!(error instanceof DOMException) || error.name !== "NotFoundError") throw error
      if (await hasExtentFile(dir as unknown as ProbeDirectory)) {
        throw new CorruptDiskError(
          VfsErrorCode.CorruptDisk,
          `OPFS diskfs volume "${dirName}" has extent files but no "${DISKFS_OPFS_META}" file`,
        )
      }
      if (!create) throw error
    }
    return dir.getFileHandle(DISKFS_OPFS_META, { create: true })
  }

  private async openVolume(
    req: Extract<OpfsIoRequest, { readonly kind: typeof OpfsIoKind.OPEN }>,
  ): Promise<readonly [ArrayBuffer, ArrayBuffer]> {
    const { dirName, create, readOnly, maxHandles, handoffMs } = req
    const minHandles = readOnly ? META_ONLY_OPFS_HANDLES : MIN_RUNTIME_OPFS_HANDLES
    if (
      !Number.isInteger(maxHandles) ||
      maxHandles < minHandles ||
      maxHandles > MAX_RUNTIME_OPFS_HANDLES
    ) {
      throw new Error("OPFS maxHandles out of bounds")
    }
    checkHandoffBudget(handoffMs)
    if (req.openToken.byteLength !== OPEN_INTENT_BYTES) {
      throw new Error("OPFS open-intent token out of bounds")
    }
    if (readOnly && create) {
      throw new Error("Cannot open read-only OPFS volume with create: true")
    }
    this.closeAll()
    const root = await requireOpfsRoot("OPFS storage is unavailable")
    const volumePath = `${DISKFS_OPFS_ROOT}/${dirName}`
    const disksDir = await resolveForOpen(DISKFS_OPFS_ROOT, () =>
      root.getDirectoryHandle(DISKFS_OPFS_ROOT, { create }),
    )
    const dir = await resolveForOpen(volumePath, () =>
      disksDir.getDirectoryHandle(dirName, { create }),
    )
    // Acquire meta sync handle FIRST (acts as exclusive physical ownership lease, §6.2).
    const metaFile = await resolveForOpen(`${volumePath}/${DISKFS_OPFS_META}`, () =>
      this.openMetaFile(dir, dirName, create),
    )
    requireSyncAccessHandleCapable(metaFile)
    const meta = await this.openSyncHandle(
      metaFile,
      `${volumePath}/${DISKFS_OPFS_META}`,
      handoffMs,
      OpfsIoErrorCode.STORAGE_HANDOFF_TIMEOUT,
      () => requireFilePresent(metaFile, `${volumePath}/${DISKFS_OPFS_META}`),
    ).catch((error: unknown) => {
      throw (
        classifySyncAccessHandleError(error, "OPFS FileSystemSyncAccessHandle is unavailable") ??
        error
      )
    })
    this.handoffMs = handoffMs
    this.volumePath = volumePath
    this.dirHandle = dir
    this.metaFile = metaFile
    this.metaHandle = meta
    this.metaImage = MetaImage.read(meta)
    this.storageLost = false
    this.incarnation = req.incarnation
    this.openToken = new Uint8Array(req.openToken.slice(0))
    this.openTokenWritten = false
    this.readOnly = readOnly
    this.faulted = false
    this.cap = Math.min(this.cap, maxHandles)
    const slot0 = this.readMeta(0)
    const slot1 = this.readMeta(1)
    this.lastPublishedSequence = maxMetaSequence(slot0, slot1)
    return [slot0, slot1]
  }

  /**
   * Open `file`'s sync handle, waiting up to `budgetMs` while another handle holds it, and
   * announce the first contention as `HANDOFF_WAIT`. A failure that is not the open's own is
   * rethrown as is. Every other failure carries the browser's last error and `path`: `EIO` when
   * the file cannot be opened, `ECANCELED` once the wait is aborted, and, when the budget runs out,
   * `onContention` if every attempt met contention or `EIO` otherwise. `beforeRetry` runs before
   * each attempt after the first, and a throw from it ends the wait: in Chromium, an open through
   * a handle from before Clear site data breaks the site's OPFS, so every caller checks that the
   * storage it waits for is still there.
   */
  private async openSyncHandle(
    file: OpfsSyncFileHandle,
    path: string,
    budgetMs: number,
    onContention: HandleOpenCode,
    beforeRetry: () => Promise<void>,
  ): Promise<OpfsSyncAccessHandle> {
    const deadline = performance.now() + budgetMs
    let contendedOnly = true
    let announced = false
    for (;;) {
      const attempt = await attemptSyncHandle(file)
      if ("handle" in attempt) return attempt.handle
      const failure = await this.classifyOpenFailure(file, attempt.error)
      if (failure === OpenFailure.FATAL) throw attempt.error
      const detail = storageErrorDetail(attempt.error, path)
      if (failure === OpenFailure.FAILED) throw new OpfsHandleOpenError(OpfsIoErrorCode.EIO, detail)
      contendedOnly &&= failure === OpenFailure.CONTENDED
      if (failure === OpenFailure.CONTENDED && !announced) {
        announced = true
        this.notify?.({ type: OpfsMessage.HANDOFF_WAIT, detail })
      }
      if (!(await this.retryBefore(deadline))) {
        throw new OpfsHandleOpenError(this.handoffEnd(contendedOnly, onContention), detail)
      }
      await beforeRetry()
    }
  }

  /**
   * Chromium and Firefox report contention as `NoModificationAllowedError`. WebKit reports it as
   * `InvalidStateError`, which Chromium also raises for unrelated failures (`FILE_ERROR_FAILED`),
   * so `InvalidStateError` counts as contention only on an engine whose probe shows that name,
   * and only while the file stays readable. Reading the file takes no sync access lock.
   */
  private async classifyOpenFailure(
    file: OpfsSyncFileHandle,
    error: unknown,
  ): Promise<OpenFailure> {
    const name = domErrorName(error)
    if (name === "NoModificationAllowedError") return OpenFailure.CONTENDED
    if (name === "NotReadableError") return OpenFailure.TRANSIENT
    if (name !== "InvalidStateError") return OpenFailure.FATAL
    if ((await this.contention()) !== name) return OpenFailure.FAILED
    const readable = await file.getFile().then(
      () => true,
      () => false,
    )
    return readable ? OpenFailure.CONTENDED : OpenFailure.FAILED
  }

  /** The probe's answer, probing once per engine. A failed probe answers undefined, kept for none. */
  private contention(): Promise<ContentionName> {
    const probe = (this.contentionName ??= probeContentionName())
    return probe.catch(() => {
      if (this.contentionName === probe) this.contentionName = undefined
      return undefined
    })
  }

  /** Wait out one retry interval; false once `deadline` has passed or the wait was aborted. */
  private async retryBefore(deadline: number): Promise<boolean> {
    if (!this.handoffAborted && performance.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, SYNC_HANDLE_RETRY_MS))
    }
    return !this.handoffAborted && performance.now() < deadline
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
    if (!this.dirHandle) throw new Error("OPFS volume is not open")
    if (this.cap <= META_ONLY_OPFS_HANDLES) {
      throw new VfsErrnoError(Errno.EMFILE, "OPFS handle cap 1 permits metadata access only")
    }
    await this.verifyStorage()
    const fileName = opfsExtentFileName(extent)
    // Reserve permit strictly BEFORE opening a new sync handle (Spec Section 5.1 & 6.2).
    while (this.extentHandles.size + this.pendingOpens >= this.cap - 1) {
      this.evictOldest()
    }
    this.pendingOpens++
    try {
      const fh = await this.dirHandle.getFileHandle(fileName, { create })
      requireSyncAccessHandleCapable(fh)
      const path = `${this.volumePath}/${fileName}`
      // In Chromium, opening a sync handle into cleared storage breaks the origin's OPFS as a
      // create does, and a handoff wait can outlast the storage, so each retry checks it again.
      const handle = await this.openSyncHandle(
        fh,
        path,
        this.handoffMs,
        OpfsIoErrorCode.STORAGE_HANDOFF_TIMEOUT,
        () => this.verifyStorage(),
      )
      const slot: ExtentHandleSlot = { extent, handle, dirty: false, lastUsed: ++this.useClock }
      this.extentHandles.set(extent, slot)
      return slot
    } finally {
      this.pendingOpens--
    }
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

  private async provisionExtent(extent: number): Promise<void> {
    this.assertWritableVolume()
    const slot = await this.reserveAndAcquireExtent(extent, true)
    if (slot.handle.getSize() < BLOCK_SIZE) {
      const prefix = new Uint8Array(BLOCK_SIZE)
      const written = slot.handle.write(prefix, { at: 0 })
      if (written !== BLOCK_SIZE) throw new Error(`Short extent prefix write (${written})`)
      if (slot.handle.getSize() < BLOCK_SIZE) throw new Error("Short extent size after init")
      try {
        slot.handle.flush()
      } catch (err) {
        this.faulted = true
        throw err
      }
    }
    // Verify directory name resolves to the provisioned file (§6.2).
    await this.dirHandle!.getFileHandle(opfsExtentFileName(extent), { create: false })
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
    const n = slot.handle.read(buf, { at: block * BLOCK_SIZE })
    if (n !== BLOCK_SIZE) throw shortBlockRead(n, extent, block)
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
      const slice = out.subarray(i * BLOCK_SIZE, (i + 1) * BLOCK_SIZE)
      const n = slot.handle.read(slice, { at: addr.block * BLOCK_SIZE })
      if (n !== BLOCK_SIZE) throw shortBlockRead(n, addr.extent, addr.block)
    }
    return out.buffer
  }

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
    const n = slot.handle.read(out, { at: startBlock * BLOCK_SIZE })
    if (n < BLOCK_SIZE) throw shortBlockRead(n, extent, startBlock)
    const wholeBytes = Math.floor(n / BLOCK_SIZE) * BLOCK_SIZE
    return wholeBytes === out.byteLength ? out.buffer : out.slice(0, wholeBytes).buffer
  }

  private async writeRuns(
    runs: readonly {
      readonly extent: number
      readonly startBlock: number
      readonly bytes: ArrayBuffer
    }[],
  ): Promise<void> {
    this.assertWritableVolume()
    for (const run of runs) {
      const slot = await this.reserveAndAcquireExtent(run.extent, false)
      const view = new Uint8Array(run.bytes)
      const n = slot.handle.write(view, { at: run.startBlock * BLOCK_SIZE })
      if (n !== view.byteLength) throw new Error(`Short block run write (${n}/${view.byteLength})`)
      slot.dirty = true
      this.touchedExtents.add(run.extent)
    }
  }

  private readMeta(slot: 0 | 1): ArrayBuffer {
    if (!this.metaHandle) throw new Error("Meta handle not open")
    const buf = new Uint8Array(BLOCK_SIZE)
    const offset = slot * BLOCK_SIZE
    const size = this.metaHandle.getSize()
    if (size <= offset) return buf.buffer
    if (size >= offset + BLOCK_SIZE) {
      const n = this.metaHandle.read(buf, { at: offset })
      if (n !== BLOCK_SIZE) throw new Error(`Short meta read (${n})`)
      return buf.buffer
    }
    // Physically torn partial slot (1..4095 bytes): return an explicitly invalid, non-empty buffer
    // so it NEVER passes magic/CRC validation (even if a missing trailing CRC byte was 0x00) AND
    // NEVER appears all-zero to formatIfEmpty!
    buf.fill(0xff)
    return buf.buffer
  }

  /** The open-intent token `meta` holds, or undefined when `meta` ends before one. */
  private readOpenToken(): ArrayBuffer | undefined {
    if (!this.metaHandle) throw new Error("Meta handle not open")
    if (this.metaHandle.getSize() < OPEN_INTENT_OFFSET + OPEN_INTENT_BYTES) return undefined
    const token = new Uint8Array(OPEN_INTENT_BYTES)
    const n = this.metaHandle.read(token, { at: OPEN_INTENT_OFFSET })
    if (n !== OPEN_INTENT_BYTES) throw new Error(`Short open-intent read (${n})`)
    return token.buffer
  }

  /**
   * Before this incarnation's first change to the volume, write and flush its open-intent token.
   * `OPEN` and reads write nothing, so a refused or read-only mount leaves `meta` as it found it.
   */
  private stampOpenToken(): void {
    this.assertWritableVolume()
    if (this.openTokenWritten) return
    try {
      const written = this.metaHandle!.write(this.openToken, { at: OPEN_INTENT_OFFSET })
      this.metaImage!.wrote(this.openToken, OPEN_INTENT_OFFSET, written)
      if (written !== OPEN_INTENT_BYTES) throw new Error(`Short open-intent write (${written})`)
      this.metaHandle!.flush()
    } catch (err) {
      this.faulted = true
      throw err
    }
    this.openTokenWritten = true
  }

  /**
   * Let go of the volume without ending it: stamp the token when asked, flush every touched
   * extent, then close every handle, meta last. The port stays for a later `OPEN`. Answers the
   * token `meta` holds.
   */
  private detachVolume(id: number, stamp: boolean): ArrayBuffer | undefined {
    if (!this.metaHandle) throw new Error("Meta handle not open")
    if (stamp) this.stampOpenToken()
    this.flushTouchedExtents()
    const token = this.readOpenToken()
    this.closeAll(id)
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
      if (written !== BLOCK_SIZE) throw new Error(`Short meta write (${written})`)
      this.metaHandle.flush()
    } catch (err) {
      this.faulted = true
      throw err
    }
    this.lastPublishedSequence = nextSequence
  }

  private async openCatalogHandle(
    slot: 0 | 1,
    create: boolean,
    handoffMs: number,
  ): Promise<OpfsSyncAccessHandle> {
    checkHandoffBudget(handoffMs)
    const root = await requireOpfsRoot("OPFS workspace catalog is unavailable")
    const dir = await resolveForOpen(WORKSPACE_CATALOG_DIR, () =>
      root.getDirectoryHandle(WORKSPACE_CATALOG_DIR, { create }),
    )
    const name = workspaceCatalogSlotName(slot)
    const path = `${WORKSPACE_CATALOG_DIR}/${name}`
    const file = await resolveForOpen(path, () => dir.getFileHandle(name, { create }))
    requireSyncAccessHandleCapable(file)
    // The catalog is shared by every workspace, so its contention is never a workspace handoff.
    return this.openSyncHandle(file, path, handoffMs, OpfsIoErrorCode.EIO, () =>
      requireFilePresent(file, path),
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
      if (written !== bytes.byteLength) {
        throw new Error(`Short catalog slot write (${written}/${bytes.byteLength})`)
      }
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
    await this.dirHandle!.removeEntry(fileName).catch((error: unknown) => {
      if (domErrorName(error) === "NotFoundError") return
      const { name, message, file } = storageErrorDetail(error, `${this.volumePath}/${fileName}`)
      throw new VfsErrnoError(
        Errno.EIO,
        `OPFS file ${file} could not be removed (${name}: ${message})`,
      )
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

  private closeAll(id?: number): void {
    let closed = 0
    const close = (handle: OpfsSyncAccessHandle) => {
      if (!this.tryClose(handle)) return
      if (id !== undefined && ++closed % CLOSE_PROGRESS_INTERVAL === 0)
        this.notify?.({ type: OpfsMessage.PROGRESS, id })
    }
    for (const slot of this.extentHandles.values()) close(slot.handle)
    this.extentHandles.clear()
    this.touchedExtents.clear()
    if (this.metaHandle) close(this.metaHandle)
    this.metaHandle = null
    this.metaFile = null
    this.metaImage = null
    this.dirHandle = null
    this.lastPublishedSequence = 0n
    if (this.uncertainClose) throw new Error("OPFS handle close failed")
  }
}

const CLOSE_PROGRESS_INTERVAL = 8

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
 */
export function attachOpfsIoWorkerPort(port: MessagePort, trims?: MessagePort): OpfsIoWorkerEngine {
  const engine = new OpfsIoWorkerEngine((notice) => port.postMessage(notice))
  let queue: Promise<void> = Promise.resolve()
  let closed = false
  // The page serializes trims. Disconnect may interrupt either the FIFO wait or the fault receipt.
  let pendingTrim = false
  const finishTrim = (ok: boolean) => {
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
      queue = queue.then(() => {
        if (closed) return
        const result = engine.trim(data.newCap)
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
    queue = queue.then(async () => {
      if (data.kind === OpfsIoKind.CLOSE) {
        endVolume()
        port.postMessage({ type: OpfsMessage.STARTED, id: data.id })
      }
      const { response, transfer } = await engine.handle(data)
      port.postMessage(response, transfer)
    })
  }
  return engine
}

/** Install the OPFS I/O Worker bootstrap listener on a DedicatedWorkerGlobalScope. */
export function installOpfsIoWorker(scope: {
  onmessage: ((event: MessageEvent) => void) | null
  postMessage?(message: unknown, transfer?: Transferable[]): void
}): void {
  scope.onmessage = (event: MessageEvent) => {
    const msg = event.data as
      | HoldWorkerLifetime
      | { readonly type?: string; readonly port?: MessagePort; readonly trims?: MessagePort }
      | null
    if (msg?.type === WorkerLifetimeType.HOLD && "arm" in msg) {
      // The reply is plain strings posted to this worker's own scope, which cannot throw.
      void reportWorkerLifetime(msg, (reply) => scope.postMessage?.(reply))
      return
    }
    if (msg?.type === OpfsMessage.ATTACH && "port" in msg && msg.port) {
      attachOpfsIoWorkerPort(msg.port, msg.trims)
    }
  }
}
