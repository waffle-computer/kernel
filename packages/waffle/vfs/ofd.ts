import { authorizeMutation } from "./mutation-authority.js"
import { Errno, VfsErrnoError, isVfsErrnoError } from "./errno.js"
import type { openedDevice } from "./devfs-device.js"
import { retryStaleRevision } from "./walk-retry.js"
import { copyBytesFrom } from "./bytes.js"
import { OpenAccess } from "../core/open-access.js"
import { SeekWhence } from "../core/seek-whence.js"
import { absoluteLockRange, LockStyle, taskLessLockOwner, type VfsLockManager } from "./locks.js"
import { assertUnsealedForContent, assertWritableMount } from "./permissions.js"
import {
  DriverKind,
  WatchChangeKind,
  MutationKind,
  BLOCK_SIZE,
  MAX_FILE_SIZE,
  type AppliedMutation,
  type CallerContext,
  type CommitReceipt,
  type ContentRoot,
  type DescriptionAccess,
  type FilesystemDriver,
  type InodeId,
  type InodeRecord,
  type InodeStat,
  type LockConflict,
  type LockRequest,
  type MountFlags,
  type MountId,
  type NodeKind,
  type OpenOptions,
  type PathStat,
  type PreparedMutation,
  type SyncResult,
} from "./types.js"
import type { AcceptedWritePressure } from "./shared/engine-sync.js"
import type { MutationWatchEvent } from "./watch.js"
import { NodeKinds } from "../core/node-kinds.js"

const BLOCK_SIZE_BIG = BigInt(BLOCK_SIZE)
const MAX_REVISION_BATCH_PAGES = 64
const MAX_I64 = (1n << 63n) - 1n

let nextFdId = 1n

/** Allocate a globally unique descriptor slot ID shared by direct OFDs and canonical FD tables. */
export function allocateFdSlotId(): bigint {
  return nextFdId++
}

interface LockHolderOverride {
  readonly pid: number
  readonly fdId: bigint
}

/** Both accepted and completed frames were delivered. Only accepted asks for another frame. */
export const FrameDelivery = {
  ACCEPTED: "accepted",
  COMPLETED: "completed",
  REJECTED: "rejected",
} as const
export type FrameDelivery = (typeof FrameDelivery)[keyof typeof FrameDelivery]
type DeliverChunk = (chunk: Uint8Array, isFinal: boolean) => Promise<FrameDelivery>

export interface VfsOpenFile {
  readonly ofdId: bigint
  readonly mountId: MountId
  readonly fsId: string
  readonly inode: InodeId
  readonly access: OpenOptions["access"]
  /** Whether the description names a directory (fixed for the inode's lifetime). */
  readonly directory: boolean
  /** The kind of inode the description names; only a path-only open reaches a symbolic link. */
  readonly nodeKind: NodeKind
  /**
   * The description is a FIFO's retained inode, opened with `OpenOptions.fifo`: it moves no data,
   * and the kernel's FIFO table owns it.
   */
  readonly fifo: boolean
  readonly device: SharedOfdState["device"]
  /** Immutable metadata for a path-only virtual inode not stored in the mount's driver. */
  readonly virtualInode?: InodeRecord
  /** A plain write can have an effect even when the guest supplies no bytes. */
  readonly control: boolean
  readonly append: boolean
  readonly syncOnWrite: boolean
  setAppend(value: boolean): void
  stat(): Promise<InodeStat>
  read(
    into: Uint8Array,
    options?: {
      readonly offset?: bigint
      readonly nonBlock?: boolean
      readonly signal?: AbortSignal
    },
  ): Promise<number>
  /**
   * A sequential read holds the cursor across frames. Host files supply live ranges,
   * while revision-backed reads hold one revision through the transfer.
   */
  readFramed(
    maxBytes: number,
    chunkSize: number,
    onChunk: DeliverChunk,
    options?: {
      readonly offset?: bigint
      readonly nonBlock?: boolean
      readonly signal?: AbortSignal
    },
  ): Promise<number>
  write(
    bytes: Uint8Array,
    options?: {
      readonly offset?: bigint
      readonly nonBlock?: boolean
      readonly signal?: AbortSignal
    },
  ): Promise<number>
  /**
   * Multi-frame write serializing per-inode/OFD mutations across all frames: chooses append
   * placement once, streams bounded chunks without a whole-write buffer, preserves truthful
   * accepted prefixes on mid-stream cancellation/error, and crosses O_SYNC once.
   */
  writeFramed(
    pullFrame: (dst?: Uint8Array) => Promise<Uint8Array | undefined>,
    options?: {
      readonly offset?: bigint
      /** Control files check the current writer. Stored files keep the opener's credentials. */
      readonly writer?: CallerContext
      readonly stageBuffer?: Uint8Array
      readonly diagnostic?: boolean
      readonly nonBlock?: boolean
      readonly signal?: AbortSignal
      /** Place this write at EOF even when the description lacks `O_APPEND`. */
      readonly append?: boolean
      /** Receives the description offset after the write, before any other cursor user runs. */
      readonly placed?: (offset: bigint) => void
    },
  ): Promise<number>
  seek(offset: bigint, whence: "start" | "current" | "end"): Promise<bigint>
  truncate(size: bigint, options?: { readonly growOnly?: boolean }): Promise<void>
  sync(): Promise<SyncResult>
  lock(request: LockRequest, holder?: LockHolderOverride): Promise<void>
  getLock(
    request: Pick<LockRequest, "style" | "type" | "whence" | "start" | "length">,
    holder?: LockHolderOverride,
  ): Promise<LockConflict | undefined>
  duplicate(caller?: CallerContext): Promise<VfsOpenFile>
  close(options?: { readonly skipPosixRelease?: boolean }): Promise<void>
}

export interface VfsRevisionReader {
  readonly version: {
    readonly file: string
    readonly content: string
    readonly metadata: string
  }
  readonly size: bigint
  read(into: Uint8Array, offset: bigint): Promise<number>
  close(): Promise<void>
}

interface OfdMountView {
  readonly id: MountId
  readonly fsId: string
  readonly driver: FilesystemDriver
  readonly flags: MountFlags
}

export interface SharedOfdState {
  readonly id: bigint
  readonly mount: OfdMountView
  readonly inode: InodeId
  readonly access: OpenOptions["access"]
  /**
   * The access the driver's `openDescription` admitted, which its final close passes back to
   * `closeDescription`. Undefined for a driver without the hook.
   */
  readonly description: DescriptionAccess | undefined
  readonly directory: boolean
  readonly nodeKind: NodeKind
  readonly fifo: boolean
  readonly device: ReturnType<typeof openedDevice>
  /** Immutable metadata for a path-only virtual inode not stored in the mount's driver. */
  readonly virtualInode?: InodeRecord
  append: boolean
  readonly syncOnWrite: boolean
  offset: bigint
  refs: number
  inFlightOps: number
  closingFinal: boolean
  finalReleaseDone: boolean
  cursorChain: Promise<void>
  /** The copy of a generated file this description serves reads from; see `renderFile`. */
  rendered: Promise<Uint8Array> | undefined
}

/** Only an admission refusal, never an error from a driver. */
export class DiagnosticBusy extends Error {}

/** The borrow belongs to the writing request. The driver still receives the opener. */
interface DiagnosticMutation {
  signal: AbortSignal
  authority: CallerContext
}

/** Per-inode write serializer so multi-frame writes/appends never interleave on the same inode. */
export class InodeWriteSerializer {
  private readonly chains = new Map<string, Promise<void>>()

  run<T>(fsId: string, inode: InodeId, fn: () => Promise<T>): Promise<T> {
    const key = `${fsId}:${inode.toString(16)}`
    const prev = this.chains.get(key) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    const tail = next.then(
      () => undefined,
      () => undefined,
    )
    this.chains.set(key, tail)
    void tail.finally(() => {
      if (this.chains.get(key) === tail) this.chains.delete(key)
    })
    return next
  }

  runImmediate<T>(fsId: string, inode: InodeId, fn: () => Promise<T>): Promise<T> {
    const key = `${fsId}:${inode.toString(16)}`
    if (this.chains.has(key)) throw new DiagnosticBusy()
    return this.run(fsId, inode, fn)
  }
}

function prepareDiagnosticWrite(
  shared: SharedOfdState,
  caller: CallerContext,
  opts: NonNullable<Parameters<VfsOpenFile["writeFramed"]>[1]>,
): DiagnosticMutation {
  if (
    !opts.stageBuffer ||
    !opts.signal ||
    opts.offset !== undefined ||
    opts.append ||
    shared.device ||
    shared.mount.driver.writeControl ||
    shared.fifo ||
    shared.directory
  )
    throw new VfsErrnoError(Errno.EINVAL, "diagnostic requires a staged regular file")
  if (shared.inFlightOps) throw new DiagnosticBusy()
  return { signal: opts.signal, authority: opts.writer ?? caller }
}

export interface OfdHost {
  readonly locks: VfsLockManager
  readonly inodeWrites: InodeWriteSerializer
  runSerializedMutation<T>(fn: () => Promise<T>): Promise<T>
  hasWritePressure(): boolean
  notifyDriverWriteWithoutInode(
    driver: FilesystemDriver,
    writePressure?: AcceptedWritePressure,
  ): void
  emitWatchMutation(event: MutationWatchEvent, writePressure?: AcceptedWritePressure): Promise<void>
  emitWatchDurable(driver: FilesystemDriver, receipt: CommitReceipt): Promise<void>
  releaseMountRef(mountId: MountId): Promise<void>
}

function toInodeStat(record: InodeRecord): InodeStat {
  return {
    kind: record.kind,
    dev: record.dev,
    ino: record.ino,
    nlink: record.nlink,
    size: record.size,
    blocks: record.blocks,
    ...(record.pendingDigest === undefined ? {} : { pending: true as const }),
    mode: record.mode,
    uid: record.uid,
    gid: record.gid,
    atimeNs: record.atimeNs,
    mtimeNs: record.mtimeNs,
    ctimeNs: record.ctimeNs,
    ...(record.rdev === undefined ? {} : { rdev: record.rdev }),
    inodeSealed: record.inodeSealed,
    treeSealed: record.treeSealed,
    version: {
      file: record.fileIdentity,
      content: record.contentVersion,
      metadata: record.metadataVersion,
    },
  }
}

export function toPathStat(record: InodeRecord, entryVersion: string): PathStat {
  return {
    ...toInodeStat(record),
    version: {
      file: record.fileIdentity,
      content: record.contentVersion,
      metadata: record.metadataVersion,
      entry: entryVersion,
    },
  }
}

function runOnCursorQueue<T>(shared: SharedOfdState, fn: () => Promise<T>): Promise<T> {
  const result = shared.cursorChain.then(fn, fn)
  shared.cursorChain = result.then(
    () => undefined,
    () => undefined,
  )
  return result
}

async function finishFinalOfdRelease(host: OfdHost, shared: SharedOfdState): Promise<void> {
  if (!shared.closingFinal || shared.inFlightOps > 0 || shared.finalReleaseDone) return
  shared.finalReleaseDone = true
  shared.rendered = undefined
  if (shared.description)
    closeDriverDescription(shared.mount.driver, shared.inode, shared.description)
  if (!shared.virtualInode) shared.mount.driver.releaseOpen(shared.inode)
  await host.releaseMountRef(shared.mount.id)
}

/**
 * Start the driver's `closeDescription` without awaiting it, dropping any error it throws or
 * rejects with. As Linux's `__fput` ignores `->release()`, the close and any operation still in
 * flight keep their own results, and the VFS has no channel that reports driver errors.
 */
function closeDriverDescription(
  driver: FilesystemDriver,
  inode: InodeId,
  access: DescriptionAccess,
): void {
  let closing: void | Promise<void>
  try {
    closing = driver.closeDescription?.(inode, access)
  } catch {
    return
  }
  if (closing instanceof Promise) closing.catch(() => undefined)
}

export function createOpenFileHandle(
  host: OfdHost,
  shared: SharedOfdState,
  caller: CallerContext,
): VfsOpenFile {
  const fdId = nextFdId++
  let closed = false
  const ensureOpen = () => {
    if (closed) throw new VfsErrnoError(Errno.EBADF, "File descriptor is closed")
  }
  const lockTarget = () => ({ fsId: shared.mount.fsId, ino: shared.inode })
  // A handle opened outside a kernel context runs for no task: it locks as its context alone.
  const resolveLockHolder = (override?: LockHolderOverride) => ({
    pid: override?.pid ?? taskLessLockOwner(caller.contextKey),
    ofdId: shared.id,
    fdId: override?.fdId ?? fdId,
  })

  const withInFlight = async <T>(fn: () => Promise<T>): Promise<T> => {
    ensureOpen()
    shared.inFlightOps++
    try {
      return await fn()
    } finally {
      shared.inFlightOps--
      if (shared.closingFinal && shared.inFlightOps === 0) {
        await finishFinalOfdRelease(host, shared)
      }
    }
  }

  return {
    ofdId: shared.id,
    mountId: shared.mount.id,
    fsId: shared.mount.fsId,
    inode: shared.inode,
    access: shared.access,
    directory: shared.directory,
    nodeKind: shared.nodeKind,
    fifo: shared.fifo,
    device: shared.device,
    ...(shared.virtualInode ? { virtualInode: shared.virtualInode } : {}),
    control: shared.mount.driver.writeControl !== undefined,
    get append(): boolean {
      return shared.append
    },
    get syncOnWrite(): boolean {
      return shared.syncOnWrite
    },
    setAppend: (value: boolean) => {
      ensureOpen()
      shared.append = value
    },
    stat: () =>
      withInFlight(async () => {
        if (shared.virtualInode) return toInodeStat(shared.virtualInode)
        const rec = await shared.mount.driver.getattr(caller, shared.inode)
        return toInodeStat(rec)
      }),
    read: (into, opts) => {
      ensureOpen()
      if (
        shared.access === OpenAccess.WRITE ||
        shared.access === OpenAccess.PATH ||
        shared.access === OpenAccess.SEARCH ||
        shared.virtualInode !== undefined
      ) {
        return Promise.reject(new VfsErrnoError(Errno.EBADF, "Not open for reading"))
      }
      if (opts?.offset !== undefined) {
        return withInFlight(() => readFromOfd(shared, caller, into, opts.offset!))
      }
      return withInFlight(() =>
        runOnCursorQueue(shared, async () => {
          const n = await readFromOfd(shared, caller, into, shared.offset)
          shared.offset += BigInt(n)
          return n
        }),
      )
    },
    readFramed: (maxBytes, chunkSize, onChunk, opts) => {
      ensureOpen()
      if (
        shared.access === OpenAccess.WRITE ||
        shared.access === OpenAccess.PATH ||
        shared.access === OpenAccess.SEARCH ||
        shared.virtualInode !== undefined
      ) {
        return Promise.reject(new VfsErrnoError(Errno.EBADF, "Not open for reading"))
      }
      if (maxBytes <= 0 || chunkSize <= 0) return Promise.resolve(0)
      if (opts?.offset !== undefined) {
        return withInFlight(() =>
          streamFromOfd(
            shared,
            caller,
            opts.offset!,
            maxBytes,
            chunkSize,
            onChunk,
            opts.signal,
            false,
          ),
        )
      }
      return withInFlight(() =>
        runOnCursorQueue(shared, () =>
          streamFromOfd(
            shared,
            caller,
            shared.offset,
            maxBytes,
            chunkSize,
            onChunk,
            opts?.signal,
            true,
          ),
        ),
      )
    },
    write: (bytes, opts) => {
      ensureOpen()
      if (
        shared.access === OpenAccess.READ ||
        shared.access === OpenAccess.PATH ||
        shared.access === OpenAccess.SEARCH ||
        shared.virtualInode !== undefined
      ) {
        return Promise.reject(new VfsErrnoError(Errno.EBADF, "Not open for writing"))
      }
      if (opts?.offset !== undefined) {
        return withInFlight(() =>
          host.inodeWrites.run(shared.mount.fsId, shared.inode, () =>
            writeToOfd(host, shared, caller, bytes, opts.offset),
          ),
        )
      }
      return withInFlight(() =>
        runOnCursorQueue(shared, () =>
          host.inodeWrites.run(shared.mount.fsId, shared.inode, () =>
            writeToOfd(host, shared, caller, bytes, undefined),
          ),
        ),
      )
    },
    writeFramed: (pullFrame, opts) => {
      ensureOpen()
      if (
        shared.access === OpenAccess.READ ||
        shared.access === OpenAccess.PATH ||
        shared.access === OpenAccess.SEARCH ||
        shared.virtualInode !== undefined
      ) {
        return Promise.reject(new VfsErrnoError(Errno.EBADF, "Not open for writing"))
      }
      const writer = shared.mount.driver.writeControl ? (opts?.writer ?? caller) : caller
      const stageBuf = opts?.stageBuffer
      if (opts?.diagnostic) {
        const diagnostic = prepareDiagnosticWrite(shared, caller, opts)
        return withInFlight(() =>
          runOnCursorQueue(shared, () =>
            host.inodeWrites.runImmediate(shared.mount.fsId, shared.inode, async () => {
              const written = await streamWriteToOfd(
                host,
                shared,
                writer,
                pullFrame,
                undefined,
                stageBuf,
                false,
                diagnostic,
              )
              opts.placed?.(shared.offset)
              return written
            }),
          ),
        )
      }
      if (opts?.offset !== undefined) {
        return withInFlight(() =>
          host.inodeWrites.run(shared.mount.fsId, shared.inode, () =>
            streamWriteToOfd(host, shared, writer, pullFrame, opts.offset, stageBuf),
          ),
        )
      }
      const append = opts?.append === true
      return withInFlight(() =>
        runOnCursorQueue(shared, () =>
          host.inodeWrites.run(shared.mount.fsId, shared.inode, async () => {
            const written = await streamWriteToOfd(
              host,
              shared,
              writer,
              pullFrame,
              undefined,
              stageBuf,
              append,
            )
            opts?.placed?.(shared.offset)
            return written
          }),
        ),
      )
    },
    seek: (offset, whence) => {
      if (shared.access === OpenAccess.PATH || shared.virtualInode !== undefined) {
        return Promise.reject(new VfsErrnoError(Errno.EBADF, "Path-only descriptor cannot seek"))
      }
      return withInFlight(() =>
        runOnCursorQueue(shared, async () => {
          const next = await seekTarget(shared, caller, offset, whence)
          if (next < 0n) throw new VfsErrnoError(Errno.EINVAL, "Seek before start of file")
          if (next > MAX_I64) throw new VfsErrnoError(Errno.EOVERFLOW, "Seek offset overflows")
          shared.offset = next
          return next
        }),
      )
    },
    truncate: (size, options) =>
      withInFlight(() =>
        host.inodeWrites.run(shared.mount.fsId, shared.inode, () =>
          truncateOfd(host, shared, caller, size, options?.growOnly === true),
        ),
      ),
    sync: () =>
      withInFlight(async () => {
        const res = await shared.mount.driver.sync(BigInt(Number.MAX_SAFE_INTEGER))
        if (res.kind === "durable") {
          await host.emitWatchDurable(shared.mount.driver, res)
        }
        return res
      }),
    lock: async (request, holder) => {
      ensureOpen()
      if (shared.access === OpenAccess.PATH || shared.virtualInode !== undefined) {
        throw new VfsErrnoError(Errno.EBADF, "Path-only descriptor cannot be locked")
      }
      if (request.style === LockStyle.FLOCK) {
        await host.locks.lock(lockTarget(), resolveLockHolder(holder), request)
        return
      }
      const { start, length } = await withInFlight(() =>
        resolveLockRequestRange(shared, caller, request),
      )
      // As Linux's fcntl_setlk, the range is checked before the descriptor's access mode.
      validateLockAccess(shared.access, request)
      ensureOpen()
      await host.locks.lock(lockTarget(), resolveLockHolder(holder), {
        ...request,
        whence: SeekWhence.Set,
        start,
        length,
      })
    },
    getLock: async (request, holder) => {
      ensureOpen()
      if (shared.access === OpenAccess.PATH || shared.virtualInode !== undefined) {
        throw new VfsErrnoError(Errno.EBADF, "Path-only descriptor cannot query locks")
      }
      if (request.style === LockStyle.FLOCK || request.type === "unlock") {
        throw new VfsErrnoError(Errno.EINVAL, "getRecordLock requires posix or ofd read/write lock")
      }
      const { start, length } = await withInFlight(() =>
        resolveLockRequestRange(shared, caller, request),
      )
      ensureOpen()
      return host.locks.getRecordLock(lockTarget(), resolveLockHolder(holder), {
        style: request.style,
        type: request.type,
        start,
        length,
      })
    },
    duplicate: async (dupCaller) => {
      ensureOpen()
      shared.refs++
      return createOpenFileHandle(host, shared, dupCaller ?? caller)
    },
    close: async (options) => {
      if (closed) return
      closed = true
      if (!shared.virtualInode && !options?.skipPosixRelease) {
        host.locks.releaseOnFdClose(lockTarget(), resolveLockHolder())
      }
      shared.refs--
      if (shared.refs > 0) return
      if (!shared.virtualInode) {
        host.locks.releaseAllForOfd(lockTarget(), shared.id)
      }
      shared.closingFinal = true
      await finishFinalOfdRelease(host, shared)
    },
  }
}

function validateLockAccess(access: OpenOptions["access"], request: LockRequest): void {
  if (request.type === "shared" && access === OpenAccess.WRITE) {
    throw new VfsErrnoError(Errno.EBADF, "Read lock requires readable descriptor")
  }
  if (request.type === "exclusive" && access === OpenAccess.READ) {
    throw new VfsErrnoError(Errno.EBADF, "Write lock requires writable descriptor")
  }
}

async function resolveLockBase(
  shared: SharedOfdState,
  caller: CallerContext,
  whence: SeekWhence,
): Promise<bigint> {
  if (whence === SeekWhence.Set) return 0n
  if (whence === SeekWhence.Current) {
    return runOnCursorQueue(shared, async () => shared.offset)
  }
  if (whence === SeekWhence.End) {
    return (await shared.mount.driver.getattr(caller, shared.inode)).size
  }
  throw new VfsErrnoError(Errno.EINVAL, "Invalid lock whence")
}

async function resolveLockRequestRange(
  shared: SharedOfdState,
  caller: CallerContext,
  request: Pick<LockRequest, "whence" | "start" | "length">,
): Promise<{ readonly start: bigint; readonly length: bigint }> {
  const base = await resolveLockBase(shared, caller, request.whence ?? SeekWhence.Set)
  return absoluteLockRange(base, request.start ?? 0n, request.length ?? 0n)
}

async function truncateOfd(
  host: OfdHost,
  shared: SharedOfdState,
  caller: CallerContext,
  size: bigint,
  growOnly: boolean,
): Promise<void> {
  if (shared.access === OpenAccess.PATH) {
    throw new VfsErrnoError(Errno.EBADF, "Path-only descriptor cannot be truncated")
  }
  if (shared.access === OpenAccess.READ || shared.access === OpenAccess.SEARCH) {
    throw new VfsErrnoError(Errno.EINVAL, "Not open for writing")
  }
  if (shared.virtualInode) {
    throw new VfsErrnoError(Errno.EROFS, "Cannot truncate virtual /etc/localtime")
  }
  assertWritableMount(shared.mount.flags)
  if (!growOnly && shared.mount.driver.writeControl) {
    if (size < 0n) throw new VfsErrnoError(Errno.EINVAL, "Negative file size")
    return
  }
  await host.runSerializedMutation(async () => {
    if (growOnly && (await isAlreadyAtLeastSize(shared, caller, size))) return
    authorizeMutation(caller)
    const applied = await shared.mount.driver.apply(caller, {
      kind: MutationKind.TRUNCATE,
      inode: shared.inode,
      size,
    })
    if (!applied.inode) return
    await host.emitWatchMutation({
      mountId: shared.mount.id,
      driver: shared.mount.driver,
      mutation: applied.mutationSeq,
      kind: WatchChangeKind.MODIFY,
      entryKind: applied.inode.kind,
      file: applied.inode.fileIdentity,
      inode: shared.inode,
    })
  })
}

async function isAlreadyAtLeastSize(
  shared: SharedOfdState,
  caller: CallerContext,
  size: bigint,
): Promise<boolean> {
  const current = await shared.mount.driver.getattr(caller, shared.inode)
  if (current.kind !== NodeKinds.FILE) {
    throw new VfsErrnoError(Errno.EINVAL, "Not a regular file")
  }
  assertUnsealedForContent(current)
  shared.mount.driver.assertWriteUnsealed?.(shared.inode)
  if (size < 0n) throw new VfsErrnoError(Errno.EINVAL, "Negative file size")
  if (size > MAX_FILE_SIZE) throw new VfsErrnoError(Errno.EFBIG, "File size exceeds maximum")
  return size <= current.size
}

async function readFromOfd(
  shared: SharedOfdState,
  caller: CallerContext,
  into: Uint8Array,
  offset: bigint,
): Promise<number> {
  const rendered = renderFor(shared, caller, offset)
  if (!rendered) return shared.mount.driver.readRange(caller, shared.inode, offset, into)
  return copyBytesFrom(await rendered, offset, into)
}

/** Resolve the requested position before validating and committing the new offset. */
async function seekTarget(
  shared: SharedOfdState,
  caller: CallerContext,
  offset: bigint,
  whence: Parameters<VfsOpenFile["seek"]>[1],
): Promise<bigint> {
  if (shared.device?.zeroPosition) return 0n
  if (whence === SeekWhence.Current) return shared.offset + offset
  if (whence !== SeekWhence.End) return offset
  const { driver } = shared.mount
  const origin = driver.seekEnd?.(shared.inode) ?? (await driver.getattr(caller, shared.inode)).size
  return origin + offset
}

/** The render a read at `offset` serves, or undefined when the driver generates no files. */
function renderFor(
  shared: SharedOfdState,
  caller: CallerContext,
  offset: bigint,
  signal?: AbortSignal,
): Promise<Uint8Array> | undefined {
  const driver = shared.mount.driver
  const renderFile = driver.renderFile
  if (!renderFile) return undefined
  // The current read can come from a different thread than the one that opened the file.
  return renderedCopy(shared, offset, () =>
    renderFile.call(driver, signal ? { ...caller, signal } : caller, shared.inode),
  )
}

/**
 * The generated file `shared` reads from: rendered afresh for a read at offset 0 or when the
 * description holds no copy, as Linux's `seq_read_iter` restarts at position 0. A failed render
 * keeps nothing, so the next read renders again.
 */
function renderedCopy(
  shared: SharedOfdState,
  offset: bigint,
  render: () => Promise<Uint8Array>,
): Promise<Uint8Array> {
  if (offset !== 0n && shared.rendered) return shared.rendered
  const rendered = render()
  shared.rendered = rendered
  rendered.catch(() => {
    if (shared.rendered === rendered) shared.rendered = undefined
  })
  return rendered
}

async function tryCaptureOfdRevision(
  shared: SharedOfdState,
  caller: CallerContext,
): Promise<ContentRoot | undefined> {
  const { driver } = shared.mount
  // A host append invalidates the whole revision, even for bytes before the append.
  // Ordinary descriptor reads use the open file's live ranges just as readFromOfd does.
  if (driver.kind === DriverKind.HOST) return undefined
  try {
    return await driver.captureRevision(caller, shared.inode)
  } catch (err) {
    if (isVfsErrnoError(err) && err.errno === Errno.ENOTSUP) return undefined
    throw err
  }
}

function computeAvailableBytes(
  rev: ContentRoot | undefined,
  startOffset: bigint,
  maxBytes: number,
): number {
  if (!rev) return maxBytes
  if (startOffset >= rev.size) return 0
  const rem = rev.size - startOffset
  const maxBig = BigInt(maxBytes)
  return Number(rem < maxBig ? rem : maxBig)
}

async function streamFromOfd(
  shared: SharedOfdState,
  caller: CallerContext,
  startOffset: bigint,
  maxBytes: number,
  chunkSize: number,
  onChunk: DeliverChunk,
  signal: AbortSignal | undefined,
  advanceCursor: boolean,
): Promise<number> {
  if (signal?.aborted) throw new VfsErrnoError(Errno.EINTR, "Read interrupted")
  // One Diskfs range copies a consistent snapshot before delivery. Only a
  // transfer spanning reads needs a pinned revision. Bound the scratch even at EOF.
  const singleRange =
    maxBytes <= chunkSize &&
    maxBytes <= BLOCK_SIZE &&
    shared.nodeKind === NodeKinds.FILE &&
    shared.mount.driver.kind === DriverKind.DISKFS
  const attempt = async () => {
    const rev = singleRange ? undefined : await tryCaptureOfdRevision(shared, caller)
    try {
      return await streamFromOfdLoop(
        shared,
        caller,
        rev,
        startOffset,
        maxBytes,
        chunkSize,
        onChunk,
        signal,
        advanceCursor,
      )
    } finally {
      if (rev) shared.mount.driver.releaseRevision(rev)
    }
  }
  // A local read never fails ESTALE. A revision that changed before any byte was delivered is
  // captured once more; a second change in a row is a read error.
  try {
    return await retryStaleRevision(attempt)
  } catch (err) {
    if (!isVfsErrnoError(err) || err.errno !== Errno.ESTALE) throw err
    throw new VfsErrnoError(Errno.EIO, "The file kept changing while it was read")
  }
}

/** Fill `into`, or end the read short (0) when the revision changed after bytes were delivered. */
async function readChunkOrEnd(
  readChunk: (into: Uint8Array, offset: bigint) => Promise<number> | number,
  into: Uint8Array,
  offset: bigint,
  delivered: number,
): Promise<number> {
  try {
    return await readChunk(into, offset)
  } catch (err) {
    if (delivered > 0 && isVfsErrnoError(err) && err.errno === Errno.ESTALE) return 0
    throw err
  }
}

async function streamFromOfdLoop(
  shared: SharedOfdState,
  caller: CallerContext,
  rev: ContentRoot | undefined,
  startOffset: bigint,
  maxBytes: number,
  chunkSize: number,
  onChunk: DeliverChunk,
  signal: AbortSignal | undefined,
  advanceCursor: boolean,
): Promise<number> {
  const available = computeAvailableBytes(rev, startOffset, maxBytes)
  if (available === 0) return 0
  const readChunk = await framedChunkReader(shared, caller, rev, startOffset, signal)
  const scratch = new Uint8Array(Math.min(chunkSize, available))
  let totalSent = 0
  let curOffset = startOffset
  while (totalSent < available) {
    if (signal?.aborted) {
      if (totalSent > 0) return totalSent
      throw new VfsErrnoError(Errno.EINTR, "Read interrupted")
    }
    const want = Math.min(available - totalSent, scratch.byteLength)
    const slice = scratch.subarray(0, want)
    const n = await readChunkOrEnd(readChunk, slice, curOffset, totalSent)
    // A single range can wait for a held read epoch after the loop's interrupt check.
    if (signal?.aborted && !rev && shared.mount.driver.kind === DriverKind.DISKFS) {
      throw new VfsErrnoError(Errno.EINTR, "Read interrupted")
    }
    if (n === 0) break
    const isFinal = totalSent + n >= available || n < want
    const delivery = await onChunk(slice.subarray(0, n), isFinal)
    if (delivery === FrameDelivery.REJECTED) break
    totalSent += n
    curOffset += BigInt(n)
    if (advanceCursor) shared.offset = curOffset
    if (isFinal || delivery === FrameDelivery.COMPLETED) break
  }
  return totalSent
}

/**
 * Choose once per read. Live files supply each range at its current offset. A revision or
 * render stays fixed even if a concurrent `pread` at 0 renders the file again.
 */
async function framedChunkReader(
  shared: SharedOfdState,
  caller: CallerContext,
  rev: ContentRoot | undefined,
  startOffset: bigint,
  signal: AbortSignal | undefined,
): Promise<(into: Uint8Array, offset: bigint) => Promise<number> | number> {
  if (rev) return (into, offset) => readFromRevision(shared.mount.driver, rev, into, offset)
  const rendered = renderFor(shared, caller, startOffset, signal)
  if (!rendered) {
    return (into, offset) => shared.mount.driver.readRange(caller, shared.inode, offset, into)
  }
  const bytes = await rendered
  return (into, offset) => copyBytesFrom(bytes, offset, into)
}

/** Internal appends and positioned control writes cannot issue an empty command. */
function writeFrames(
  pullFrame: () => Promise<Uint8Array | undefined>,
  forceAppend: boolean,
  controlOffset?: bigint,
) {
  if (!forceAppend && controlOffset === undefined) return pullFrame
  return async () => {
    const frame = await pullFrame()
    return frame?.byteLength ? frame : undefined
  }
}

function shouldWaitAtWritePressure(
  host: OfdHost,
  shared: SharedOfdState,
  byteLength: number,
): boolean {
  return !shared.syncOnWrite && byteLength > 0 && host.hasWritePressure()
}

async function streamWriteToOfd(
  host: OfdHost,
  shared: SharedOfdState,
  caller: CallerContext,
  pullFrame: (dst?: Uint8Array) => Promise<Uint8Array | undefined>,
  explicitOffset: bigint | undefined,
  stageBuffer: Uint8Array | undefined,
  forceAppend = false,
  diagnostic?: DiagnosticMutation,
): Promise<number> {
  if (shared.device && shared.mount.driver.writeDevice) {
    return writeDeviceFramed(
      shared.mount.driver,
      caller,
      shared.inode,
      writeFrames(pullFrame, forceAppend),
      shared.device.writeEmpty,
    )
  }
  assertWritableMount(shared.mount.flags)
  if (shared.mount.driver.writeControl) {
    const frames = writeFrames(pullFrame, forceAppend, explicitOffset)
    return shared.mount.driver.writeControl(caller, shared.inode, frames)
  }
  if (stageBuffer && stageBuffer.byteLength > 0) {
    return stageAndPublishRegularWrite(
      host,
      shared,
      caller,
      pullFrame,
      explicitOffset,
      stageBuffer,
      forceAppend,
      diagnostic,
    )
  }
  const useAppend = explicitOffset === undefined && (shared.append || forceAppend)
  let baseOffset = explicitOffset ?? shared.offset
  let totalAccepted = 0
  let lastApplied: StoredWrite | undefined
  const earlierPrefixes: EarlierWritePrefixes | undefined = shared.syncOnWrite ? [] : undefined
  const watchStream: WriteWatchStream = { stream: Symbol("ofd-write"), hasPrior: false }

  while (true) {
    const afterWrite = earlierPrefixes ? lastApplied?.writeWatermark : undefined
    const append = useAppend && totalAccepted === 0
    let chunk
    let applied
    try {
      chunk = await pullFrame()
      if (!chunk || chunk.byteLength === 0) break
      const waitAtPressure = shouldWaitAtWritePressure(host, shared, chunk.byteLength)
      applied = await applyWriteFrame(host, shared, caller, watchStream, {
        kind: MutationKind.WRITE,
        inode: shared.inode,
        offset: baseOffset + BigInt(totalAccepted),
        bytes: chunk,
        append,
        afterWrite,
        ...(waitAtPressure ? { waitAtPressure: true } : {}),
      })
    } catch (err) {
      if (totalAccepted > 0) break
      throw err
    }
    if (!applied) break
    const count = applied.bytesWritten
    if (append) baseOffset = (await readAppendEnd(host, shared, caller, applied)) - BigInt(count)
    if (
      earlierPrefixes &&
      afterWrite &&
      applied.writeWatermark !== undefined &&
      afterWrite !== applied.writeWatermark
    ) {
      // With one barrier in flight, all epochs older than these two have landed.
      earlierPrefixes[1] = earlierPrefixes[0]
      earlierPrefixes[0] = { written: totalAccepted, watermark: afterWrite }
    }
    lastApplied = applied
    totalAccepted += count
    if (!earlierPrefixes && explicitOffset === undefined) {
      shared.offset = baseOffset + BigInt(totalAccepted)
    }
    if (count < chunk.byteLength) break
  }

  return finishFramedWrite(host, shared, lastApplied, totalAccepted, earlierPrefixes, {
    baseOffset,
    explicitOffset,
  })
}

type StoredWrite = AppliedMutation & { readonly bytesWritten: number }

/** Only a write that stored bytes has a placement, a watch change or an O_SYNC barrier. */
function storedBytes(applied: AppliedMutation): applied is StoredWrite {
  return !applied.noMutation && applied.bytesWritten !== undefined && applied.bytesWritten > 0
}

async function readAppendEnd(
  host: OfdHost,
  shared: SharedOfdState,
  caller: CallerContext,
  applied: StoredWrite,
): Promise<bigint> {
  const knownEnd = applied.newOffset ?? applied.inode?.size
  if (knownEnd !== undefined) return knownEnd
  try {
    return (await shared.mount.driver.getattr(caller, shared.inode)).size
  } catch (error) {
    if (!shared.syncOnWrite) throw error
    const driver = shared.mount.driver
    const synced = await driver.sync(applied.mutationSeq, applied.writeWatermark)
    if (synced.kind === "durable") await host.emitWatchDurable(driver, synced)
    throw error
  }
}

interface WriteWatchStream {
  stream: symbol
  watermark?: Promise<CommitReceipt>
  hasPrior: boolean
}

async function applyWriteFrame(
  host: OfdHost,
  shared: SharedOfdState,
  caller: CallerContext,
  watchStream: WriteWatchStream,
  operation: Extract<PreparedMutation, { kind: typeof MutationKind.WRITE }>,
): Promise<StoredWrite | undefined> {
  return host.runSerializedMutation(async () => {
    const applied = await shared.mount.driver.apply(caller, operation)
    if (!storedBytes(applied)) return undefined
    // Rotate stream identity across durability epochs or rollbacks so frames never merge across them.
    if (watchStream.hasPrior && applied.writeWatermark !== watchStream.watermark) {
      watchStream.stream = Symbol("ofd-write")
    }
    watchStream.watermark = applied.writeWatermark
    watchStream.hasPrior = true
    // A synchronous disk write retains per-frame delivery across durability epochs.
    const coalesceStream =
      shared.syncOnWrite && applied.writeWatermark ? undefined : watchStream.stream
    await emitWriteMutation(host, shared, applied, coalesceStream)
    return applied
  })
}

async function stageAndPublishRegularWrite(
  host: OfdHost,
  shared: SharedOfdState,
  caller: CallerContext,
  pullFrame: (dst?: Uint8Array) => Promise<Uint8Array | undefined>,
  explicitOffset: bigint | undefined,
  staged: Uint8Array,
  forceAppend: boolean,
  diagnostic?: DiagnosticMutation,
): Promise<number> {
  const cap = staged.byteLength
  let stagedLen = 0
  while (stagedLen < cap) {
    const dst = staged.subarray(stagedLen)
    const chunk = await pullFrame(dst)
    if (!chunk || chunk.byteLength === 0) break
    const take = Math.min(chunk.byteLength, cap - stagedLen)
    // Zero-copy when pullFrame wrote directly into `dst`; only copy if caller returned an external slice.
    if (chunk.buffer !== staged.buffer || chunk.byteOffset !== staged.byteOffset + stagedLen) {
      staged.set(take === chunk.byteLength ? chunk : chunk.subarray(0, take), stagedLen)
    }
    stagedLen += take
  }
  if (diagnostic && (diagnostic.signal.aborted || stagedLen !== cap))
    throw new VfsErrnoError(Errno.EINTR, "incomplete diagnostic write")
  if (stagedLen === 0) return 0
  return writeToOfd(
    host,
    shared,
    caller,
    staged.subarray(0, stagedLen),
    explicitOffset,
    forceAppend,
    diagnostic,
  )
}

async function writeDeviceFramed(
  driver: FilesystemDriver,
  caller: CallerContext,
  inode: InodeId,
  pullFrame: () => Promise<Uint8Array | undefined>,
  writeEmpty: boolean,
): Promise<number> {
  let chunk = await pullFrame()
  if (writeEmpty && chunk?.byteLength === 0) return driver.writeDevice!(caller, inode, chunk)
  let total = 0
  while (chunk?.byteLength) {
    total += await driver.writeDevice!(caller, inode, chunk)
    chunk = await pullFrame()
  }
  return total
}

interface DurableWritePrefix {
  readonly written: number
  readonly watermark: Promise<CommitReceipt>
}

type EarlierWritePrefixes = [newest?: DurableWritePrefix, older?: DurableWritePrefix]

async function finishFramedWrite(
  host: OfdHost,
  shared: SharedOfdState,
  lastApplied: StoredWrite | undefined,
  totalAccepted: number,
  earlierPrefixes: EarlierWritePrefixes | undefined,
  offset: { readonly baseOffset: bigint; readonly explicitOffset: bigint | undefined },
): Promise<number> {
  if (!lastApplied || !earlierPrefixes) return totalAccepted
  const { written, synced } = await syncFramedWrite(
    shared.mount.driver,
    lastApplied,
    totalAccepted,
    earlierPrefixes,
  )
  if (offset.explicitOffset === undefined) shared.offset = offset.baseOffset + BigInt(written)
  if (synced.kind === "durable") await host.emitWatchDurable(shared.mount.driver, synced)
  return written
}

async function syncFramedWrite(
  driver: FilesystemDriver,
  applied: AppliedMutation,
  written: number,
  earlierPrefixes: readonly (DurableWritePrefix | undefined)[],
): Promise<{ written: number; synced: SyncResult }> {
  try {
    const synced = await driver.sync(applied.mutationSeq, applied.writeWatermark)
    return { written, synced }
  } catch (error) {
    // A prefix from an earlier epoch has already crossed its barrier or rolled back.
    for (const prefix of earlierPrefixes) {
      if (!prefix) break
      const synced = await prefix.watermark.catch(() => undefined)
      if (synced) return { written: prefix.written, synced }
    }
    throw error
  }
}

function bufferedWritePressure(
  shared: SharedOfdState,
  applied: StoredWrite,
): AcceptedWritePressure | undefined {
  if (shared.syncOnWrite || !applied.writeWatermark || applied.unfrozenBlocks === undefined) {
    return undefined
  }
  return { epoch: applied.writeWatermark, unfrozenBlocks: applied.unfrozenBlocks }
}

async function emitWriteMutation(
  host: OfdHost,
  shared: SharedOfdState,
  applied: StoredWrite,
  coalesceStream?: symbol,
): Promise<void> {
  const writePressure = bufferedWritePressure(shared, applied)
  if (!applied.inode) {
    host.notifyDriverWriteWithoutInode(shared.mount.driver, writePressure)
    return
  }
  await host.emitWatchMutation(
    {
      coalesceStream,
      mountId: shared.mount.id,
      driver: shared.mount.driver,
      mutation: applied.mutationSeq,
      kind: WatchChangeKind.MODIFY,
      entryKind: applied.inode.kind,
      file: applied.inode.fileIdentity,
      inode: shared.inode,
    },
    writePressure,
  )
}

async function writeToOfd(
  host: OfdHost,
  shared: SharedOfdState,
  caller: CallerContext,
  bytes: Uint8Array,
  explicitOffset: bigint | undefined,
  forceAppend = false,
  diagnostic?: DiagnosticMutation,
): Promise<number> {
  if (shared.device && shared.mount.driver.writeDevice)
    return shared.mount.driver.writeDevice(caller, shared.inode, bytes)
  assertWritableMount(shared.mount.flags)
  if (shared.mount.driver.writeControl) {
    // The driver still validates the inode when there is no frame to apply.
    const source =
      explicitOffset !== undefined && bytes.byteLength === 0 ? async () => undefined : bytes
    return shared.mount.driver.writeControl(caller, shared.inode, source)
  }
  const useAppend = explicitOffset === undefined && (shared.append || forceAppend)
  const offset = explicitOffset ?? shared.offset

  const waitAtPressure = shouldWaitAtWritePressure(host, shared, bytes.byteLength)
  const applied = await host.runSerializedMutation(async () => {
    if (diagnostic) {
      if (diagnostic.signal.aborted)
        throw new VfsErrnoError(Errno.EINTR, "diagnostic cancelled before mutation")
      authorizeMutation(diagnostic.authority)
    }
    const applied = await shared.mount.driver.apply(caller, {
      kind: MutationKind.WRITE,
      inode: shared.inode,
      offset,
      bytes,
      append: useAppend,
      ...(waitAtPressure ? { waitAtPressure: true } : {}),
    })
    if (!storedBytes(applied)) return undefined
    if (!shared.syncOnWrite && explicitOffset === undefined) {
      shared.offset = applied.newOffset ?? shared.offset + BigInt(applied.bytesWritten)
    }
    await emitWriteMutation(host, shared, applied)
    return applied
  })

  if (!applied) return 0
  const written = applied.bytesWritten
  if (!shared.syncOnWrite) return written
  const synced = await shared.mount.driver.sync(applied.mutationSeq, applied.writeWatermark)
  if (synced.kind === "durable") await host.emitWatchDurable(shared.mount.driver, synced)
  if (explicitOffset === undefined) {
    shared.offset = applied.newOffset ?? shared.offset + BigInt(written)
  }
  return written
}

export function createRevisionReader(
  driver: FilesystemDriver,
  record: InodeRecord,
  revision: ContentRoot,
  onRelease: () => Promise<void>,
): VfsRevisionReader {
  let closed = false
  return {
    version: {
      file: record.fileIdentity,
      content: revision.contentVersion,
      metadata: record.metadataVersion,
    },
    size: revision.size,
    read: async (into, offset) => {
      if (closed) throw new VfsErrnoError(Errno.EBADF, "Revision reader closed")
      return readFromRevision(driver, revision, into, offset)
    },
    close: async () => {
      if (closed) return
      closed = true
      try {
        driver.releaseRevision(revision)
      } finally {
        await onRelease()
      }
    },
  }
}

export async function readFromRevision(
  driver: FilesystemDriver,
  revision: ContentRoot,
  into: Uint8Array,
  offset: bigint,
): Promise<number> {
  if (offset < 0n) throw new VfsErrnoError(Errno.EINVAL, "Negative offset")
  if (into.byteLength === 0 || offset >= revision.size) return 0
  const available = revision.size - offset
  const totalToRead = available < BigInt(into.byteLength) ? Number(available) : into.byteLength
  let written = 0
  let curOff = offset
  while (written < totalToRead) {
    const startPage = curOff / BLOCK_SIZE_BIG
    const pageOff = Number(curOff % BLOCK_SIZE_BIG)
    const remaining = totalToRead - written
    const pagesNeeded = Math.min(
      MAX_REVISION_BATCH_PAGES,
      Math.ceil((pageOff + remaining) / BLOCK_SIZE),
    )
    const batchMaxBytes = Math.min(remaining, pagesNeeded * BLOCK_SIZE - pageOff)
    const pages = await driver.readPages(revision, startPage, pagesNeeded)
    const copied = copyFromPages(
      pages,
      curOff,
      into.subarray(written, written + batchMaxBytes),
      batchMaxBytes,
    )
    written += copied
    curOff += BigInt(copied)
  }
  return written
}

function copyFromPages(
  pages: readonly Uint8Array[],
  offset: bigint,
  into: Uint8Array,
  length: number,
): number {
  let written = 0
  let pos = offset
  const firstPage = offset / BLOCK_SIZE_BIG
  while (written < length) {
    const pageIdx = Number(pos / BLOCK_SIZE_BIG - firstPage)
    const pageOff = Number(pos % BLOCK_SIZE_BIG)
    const chunk = Math.min(length - written, BLOCK_SIZE - pageOff)
    const page = pages[pageIdx]
    if (page) into.set(page.subarray(pageOff, pageOff + chunk), written)
    else into.fill(0, written, written + chunk)
    written += chunk
    pos += BigInt(chunk)
  }
  return written
}
