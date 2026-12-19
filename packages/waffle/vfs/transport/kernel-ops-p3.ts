import { withPendingContent } from "./pending-wait.js"
import { bindMutationAuthority, releaseMutationAuthority } from "../mutation-authority.js"
import { installFifo } from "../kernel/fifo-install.js"
import { Errno, VfsErrnoError, isVfsErrnoError } from "../errno.js"
import { authorizeOpenGrant, type OpenGrantRequest, type SlotGrant } from "../kernel/grant.js"
import {
  CanonicalOfd,
  FD_RIGHT_READ,
  FD_RIGHT_STAT,
  FD_RIGHT_WRITE,
  openRightsForAccess,
} from "../kernel/index.js"
import type { ContextKey, OpenOptions } from "../types.js"
import { openAtDir, readdirOpenDir, reopenOpenFile } from "../engine-wasi-ops.js"
import { encodeDirectoryEntries } from "./codec.js"
import { decodeOpenOptions } from "./dispatcher-state.js"
import { resolveLogicalPathForDir, tryMaterializeOrShouldRetry } from "./kernel-lazy-paths.js"
import type { Phase2DispatchHost, Phase2OpRequest } from "./kernel-ops-p2.js"
import { OpenFlagBit, READDIR_HAS_MORE_BIT, VfsOpcode } from "./lane-layout.js"
import {
  ROOT_GRANT_AUTHORITY_FD,
  encodeSlotDescription,
  takeGrantOpenPayload,
  type GrantAuthority,
} from "./slot-description.js"
import { OpenAccess } from "../../core/open-access.js"
import { OfdResourceKind, type FdSlotReservation } from "../kernel/ofd.js"
import { openedResource } from "../kernel/canonical-ofd.js"
import type { RetainedDirRef } from "../engine-helpers.js"
import type { VfsOpenFile } from "../ofd.js"

/** Dispatch descriptor-relative opcodes (`OPENAT`, `READDIR_FD`). */
export async function dispatchPhase3Op(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
  signal: AbortSignal,
): Promise<boolean> {
  switch (req.opcode) {
    case VfsOpcode.OPENAT:
      await handleOpenAt(host, contextKey, req, signal)
      return true
    case VfsOpcode.READDIR_FD:
      await handleReaddirFd(host, contextKey, req)
      return true
    default:
      return false
  }
}

function decodeOpenAtOptions(flags: number, mode: number): OpenOptions {
  return decodeOpenOptions(flags, mode)
}

function openRightsFor(access: OpenOptions["access"]): bigint {
  return openRightsForAccess(access, true)
}

/** Refuse a reopen whose access the source descriptor's rights do not cover. */
function requireEmptyPathRights(sourceRights: bigint, options: OpenOptions): void {
  const required = requiredEmptyPathRights(options)
  if ((sourceRights & required) !== required) {
    throw new VfsErrnoError(Errno.EACCES, "Source descriptor lacks required right for reopen")
  }
}

function requiredEmptyPathRights(options: OpenOptions): bigint {
  let required = FD_RIGHT_STAT
  if (options.access === OpenAccess.READ || options.access === OpenAccess.READWRITE)
    required |= FD_RIGHT_READ
  if (
    options.access === OpenAccess.WRITE ||
    options.access === OpenAccess.READWRITE ||
    options.truncate
  ) {
    required |= FD_RIGHT_WRITE
  }
  return required
}

type ProcessState = ReturnType<Phase2DispatchHost["processTable"]["requireProcess"]>

/** A rights request and the slot whose grant authorizes it. */
interface AuthorizedOpenRequest {
  readonly request: OpenGrantRequest
  readonly authority: GrantAuthority
}

function takeGrantRequest(req: Phase2OpRequest): {
  readonly req: Phase2OpRequest
  readonly grant?: AuthorizedOpenRequest
} {
  if ((req.flags & OpenFlagBit.WASI_GRANT) === 0) return { req }
  const { grant, path } = takeGrantOpenPayload(req.payload)
  const options = decodeOpenAtOptions(req.flags, Number(req.arg1))
  return {
    req: { ...req, payload: path },
    grant: {
      request: {
        base: grant.base,
        inheriting: grant.inheriting,
        create: options.create === true,
        truncate: options.truncate === true,
      },
      authority: grant.authority,
    },
  }
}

/**
 * Authorize `grant` against its authority slot now and return the check the commit repeats: the
 * commit is the open's linearization point, and the slot must still be the one checked here.
 */
function openAuthorizer(
  host: Phase2DispatchHost,
  proc: ProcessState,
  grant: AuthorizedOpenRequest,
): () => SlotGrant {
  const { authority, request } = grant
  if (authority.fd === ROOT_GRANT_AUTHORITY_FD) {
    const authorize = () => {
      if (!proc.rootGrant) throw new VfsErrnoError(Errno.ENOTCAPABLE, "No admitted root")
      return authorizeOpenGrant(proc.rootGrant, request)
    }
    authorize()
    return authorize
  }
  if (authority.fd < 0) {
    throw new VfsErrnoError(Errno.ENOTCAPABLE, "No directory grant authorizes this open")
  }
  const entry = proc.fds.get(authority.fd, host.descriptors)
  if (!entry || (authority.incarnation !== 0 && entry.slotIncarnation !== authority.incarnation)) {
    throw new VfsErrnoError(Errno.EBADF, `Directory descriptor ${authority.fd} is not open`)
  }
  authorizeOpenGrant(entry.grant, request)
  return () => {
    if (proc.fds.get(authority.fd, host.descriptors) !== entry) {
      throw new VfsErrnoError(
        Errno.EBADF,
        `Directory descriptor ${authority.fd} closed during open`,
      )
    }
    return authorizeOpenGrant(entry.grant, request)
  }
}

async function openAtWithLazyRetry(
  host: Phase2DispatchHost,
  call: OpenAtCall,
  dirRef: RetainedDirRef | undefined,
  allowLazy: boolean,
  openOnce: () => Promise<VfsOpenFile>,
): Promise<VfsOpenFile | undefined> {
  const { req, authorize, bindMutation, signal } = call
  if (bindMutation && authorize) bindMutationAuthority(req.caller, authorize)
  const open = () =>
    withPendingContent(host.engine, host.lazyPaths, signal, Errno.EINTR, openOnce, host.downloads)
  const lazyPaths = allowLazy ? host.lazyPaths : undefined
  if (!lazyPaths) return open()
  const lazyEpochBefore = lazyPaths.epoch
  try {
    return await open()
  } catch (err) {
    if (!isVfsErrnoError(err) || err.errno !== Errno.ENOENT) throw err
    // The rewalk left the pending file. A prefix wait has its own cancellation.
    host.downloads?.endRequest()
    releaseMutationAuthority(req.caller)
    const logicalPath = lazyPaths.isEmpty
      ? undefined
      : await resolveLogicalPathForDir(host.engine, req.payload, dirRef, req.caller)
    const retry = await tryMaterializeOrShouldRetry(
      lazyPaths,
      logicalPath,
      lazyEpochBefore,
      signal,
      Errno.EINTR,
    )
    if (!retry) throw err
    if (!host.canAdmit()) return undefined
    if (!call.proc.alive) {
      throw new VfsErrnoError(Errno.ESRCH, "Process exited during openat")
    }
    if (bindMutation && authorize) bindMutationAuthority(req.caller, authorize)
    return open()
  }
}

async function handleOpenAt(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  request: Phase2OpRequest,
  signal: AbortSignal,
): Promise<void> {
  const proc = host.processTable.requireProcess(contextKey)
  const { req, grant } = takeGrantRequest(request)
  const authorize = grant ? openAuthorizer(host, proc, grant) : undefined
  const bindMutation = Boolean(
    authorize && (grant?.request.create === true || grant?.request.truncate === true),
  )
  const dirFd = Number(req.arg0)
  const emptyPath = (req.flags & OpenFlagBit.EMPTY_PATH) !== 0
  const call: OpenAtCall = { contextKey, proc, req, authorize, bindMutation, signal }
  if (dirFd < 0) {
    if (emptyPath) {
      throw new VfsErrnoError(Errno.EBADF, "O_EMPTY_PATH requires an open descriptor")
    }
    await handleOpenAtCwd(host, call)
    return
  }
  const dirEntry = proc.fds.requireNaming(dirFd, FD_RIGHT_STAT, host.descriptors)
  await handleOpenAtVfsDir(host, call, {
    ofd: dirEntry.ofd,
    file: openAtBase(dirEntry.ofd, dirFd, emptyPath),
    rights: dirEntry.rights,
    emptyPath,
  })
}

/**
 * The file an `OPENAT` starts from: the directory a name resolves beneath, which a path-only
 * descriptor can name, or with `EMPTY_PATH` the open file to reopen, which it cannot.
 */
function openAtBase(ofd: CanonicalOfd, dirFd: number, emptyPath: boolean): VfsOpenFile {
  const res = ofd.resource
  if (res.kind === OfdResourceKind.VFS) return res.file
  if (res.kind === OfdResourceKind.PATH && !emptyPath) return res.file
  throw new VfsErrnoError(
    emptyPath ? Errno.EBADF : Errno.ENOTDIR,
    `Descriptor ${dirFd} is not a VFS handle`,
  )
}

/** One `OPENAT` request and the opener it is for. */
interface OpenAtCall {
  readonly contextKey: ContextKey
  readonly proc: ProcessState
  readonly req: Phase2OpRequest
  /** Repeats the directory grant check at the commit; absent without a `WASI_GRANT` request. */
  readonly authorize: (() => SlotGrant) | undefined
  /** Whether `req` mutates (`create`/`truncate`) and binds `authorize` on `req.caller`. */
  readonly bindMutation: boolean
  /** Cancels a FIFO or lazy-path open parked for its partner/materializer. */
  readonly signal: AbortSignal
}

/**
 * Open the FIFO end `file` names, commit it into `slot` and reply. The grant is rechecked
 * as the node matches the two ends. A later close cannot undo a committed rendezvous.
 */
async function finishFifoOpen(
  host: Phase2DispatchHost,
  call: OpenAtCall,
  options: OpenOptions,
  file: VfsOpenFile,
  slot: FdSlotReservation,
): Promise<void> {
  const { req, proc } = call
  // A replacement FIFO waits for its partner, never for the previous download.
  host.downloads?.endRequest()
  const fd = await installFifo(host.processTable, {
    file,
    options,
    contextKey: call.contextKey,
    nonBlock: (req.flags & OpenFlagBit.NONBLOCK) !== 0,
    cloexec: (req.flags & OpenFlagBit.CLOEXEC) !== 0,
    signal: call.signal,
    authorize: call.authorize,
    commit(ofd, install) {
      if (!host.canAdmit() || !proc.alive) {
        throw new VfsErrnoError(Errno.ESRCH, "Lane or process retired during openat")
      }
      return slot.commit(ofd, install)
    },
  })
  host.finishOk(BigInt(fd), describesOpen(req.flags) ? describeOpened(host, proc, fd) : 0)
}

/**
 * A `WASI_GRANT` open replies with the new slot's grant, and a `RUNTIME` open with its incarnation,
 * which the runtime's later close of that band slot must name.
 */
function describesOpen(flags: number): boolean {
  return (flags & (OpenFlagBit.WASI_GRANT | OpenFlagBit.RUNTIME)) !== 0
}

/** Reply with the opened slot's exact grant, so the guest binds it without a second call. */
function describeOpened(host: Phase2DispatchHost, proc: ProcessState, fd: number): number {
  host.descriptors?.opened(fd)
  return encodeSlotDescription(proc.fds.describe(fd), host.getPayloadView())
}

async function handleOpenAtCwd(host: Phase2DispatchHost, call: OpenAtCall): Promise<void> {
  const { contextKey, proc, req, authorize } = call
  const options = decodeOpenAtOptions(req.flags, Number(req.arg1))
  const cloexec = (req.flags & OpenFlagBit.CLOEXEC) !== 0
  const slot = reserveOpenSlot(proc, req)
  let openedOfd: CanonicalOfd | undefined
  let committed = false
  try {
    const file = await host.processTable.withCwdRef(contextKey, (cwd) =>
      openAtWithLazyRetry(host, call, cwd, true, () =>
        openAtDir(
          host.engine,
          req.payload,
          { ...options, fifo: true },
          {
            caller: req.caller,
            cwd,
            rooted: (req.flags & OpenFlagBit.ROOTED) !== 0,
          },
        ),
      ),
    )
    if (!file) {
      slot.release()
      return
    }
    if (file.fifo) return await finishFifoOpen(host, call, options, file, slot)
    openedOfd = new CanonicalOfd(openedResource(file), {
      nonBlock: (req.flags & OpenFlagBit.NONBLOCK) !== 0,
    })
    if (!host.canAdmit() || !proc.alive) {
      throw new VfsErrnoError(Errno.ESRCH, "Lane or process retired during openat")
    }
    const grant = authorize?.()
    const fd = slot.commit(openedOfd, {
      cloexec,
      rights: openRightsFor(options.access),
      ...(grant ? { grant } : {}),
    })
    committed = true
    host.finishOk(BigInt(fd), describesOpen(req.flags) ? describeOpened(host, proc, fd) : 0)
  } catch (err) {
    slot.release()
    if (openedOfd && !committed) {
      await openedOfd.drop().catch(() => {})
    }
    throw err
  }
}

async function openAtTargetFile(
  host: Phase2DispatchHost,
  dirFile: VfsOpenFile,
  dirRights: bigint,
  req: Phase2OpRequest,
  options: OpenOptions,
  emptyPath: boolean,
) {
  if (emptyPath) {
    if (req.payload.byteLength !== 0) {
      throw new VfsErrnoError(Errno.EINVAL, "O_EMPTY_PATH requires an empty path")
    }
    // The source descriptor bounds the reopen's access, after the inode and mount have had their
    // say, so a read-only mount answers EROFS and the inode's mode EACCES, as on Linux.
    return reopenOpenFile(host.engine, dirFile, options, req.caller, () =>
      requireEmptyPathRights(dirRights, options),
    )
  }
  return openAtDir(
    host.engine,
    req.payload,
    { ...options, fifo: true },
    {
      caller: req.caller,
      cwd: { mountId: dirFile.mountId, dirIno: dirFile.inode },
      rooted: (req.flags & OpenFlagBit.ROOTED) !== 0,
    },
  )
}

/** The directory descriptor an `OPENAT` is relative to. */
interface OpenAtDirectory {
  readonly ofd: CanonicalOfd
  /** The file `ofd` holds (`openAtBase`). */
  readonly file: VfsOpenFile
  readonly rights: bigint
  /** `O_EMPTY_PATH`: reopen the descriptor's own inode. */
  readonly emptyPath: boolean
}

async function handleOpenAtVfsDir(
  host: Phase2DispatchHost,
  call: OpenAtCall,
  directory: OpenAtDirectory,
): Promise<void> {
  const { proc, req, authorize } = call
  const { ofd: dirOfd, file: dirFile, rights: dirRights, emptyPath } = directory
  const options = decodeOpenAtOptions(req.flags, Number(req.arg1))
  const cloexec = (req.flags & OpenFlagBit.CLOEXEC) !== 0
  const slot = reserveOpenSlot(proc, req)
  dirOfd.pinIo()
  let pinned = true
  const unpinDirectory = async () => {
    if (!pinned) return
    pinned = false
    await dirOfd.unpinIo()
  }
  let openedOfd: CanonicalOfd | undefined
  let committed = false
  const dirRef: RetainedDirRef = { mountId: dirFile.mountId, dirIno: dirFile.inode }
  try {
    const file = await openAtWithLazyRetry(host, call, dirRef, !emptyPath, () =>
      openAtTargetFile(host, dirFile, dirRights, req, options, emptyPath),
    )
    // The name is resolved (or admission closed): drop the directory pin before parking/committing.
    try {
      await unpinDirectory()
    } catch (unpinErr) {
      if (file) await file.close({ skipPosixRelease: true }).catch(() => {})
      throw unpinErr
    }
    if (!file) {
      slot.release()
      return
    }
    if (file.fifo) {
      return await finishFifoOpen(host, call, options, file, slot)
    }
    openedOfd = new CanonicalOfd(openedResource(file), {
      nonBlock: (req.flags & OpenFlagBit.NONBLOCK) !== 0,
    })
    if (!host.canAdmit() || !proc.alive) {
      throw new VfsErrnoError(Errno.ESRCH, "Lane or process retired during openat")
    }
    const baseRights = openRightsFor(options.access)
    const rights = emptyPath ? baseRights & dirRights : baseRights
    // The commit is the open's linearization point: the directory grant is checked again here.
    const grant = authorize?.()
    const fd = slot.commit(openedOfd, { cloexec, rights, ...(grant ? { grant } : {}) })
    committed = true
    host.finishOk(BigInt(fd), describesOpen(req.flags) ? describeOpened(host, proc, fd) : 0)
  } catch (err) {
    slot.release()
    if (openedOfd && !committed) {
      await openedOfd.drop().catch(() => {})
    }
    throw err
  } finally {
    await unpinDirectory()
  }
}

async function handleReaddirFd(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
): Promise<void> {
  const proc = host.processTable.requireProcess(contextKey)
  const dirFd = Number(req.arg0)
  const dirEntry = proc.fds.require(dirFd, FD_RIGHT_READ, host.descriptors)
  const limit = Math.max(1, Math.min(256, Number(req.arg1) || 128))
  // The payload is only the continuation name; `arg2` repeats its length.
  if (Number(req.arg2) !== req.payload.byteLength) {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid readdir cursor length")
  }
  const afterName = req.payload.byteLength > 0 ? req.payload : undefined
  dirEntry.ofd.pinIo()
  try {
    const page = await readDirectoryPageForOfd(host, dirEntry.ofd, afterName, limit, req.caller)
    const dst = host.getPayloadView()
    const payloadLen = encodeDirectoryEntries(page.entries, dst)
    const written = new DataView(dst.buffer, dst.byteOffset, dst.byteLength).getUint32(0, true)
    const hasMore = written < page.entries.length || !page.done
    const result = BigInt(written) | (hasMore ? READDIR_HAS_MORE_BIT : 0n)
    host.finishOk(result, payloadLen)
  } finally {
    await dirEntry.ofd.unpinIo()
  }
}

async function readDirectoryPageForOfd(
  host: Phase2DispatchHost,
  ofd: CanonicalOfd,
  afterName: Uint8Array | undefined,
  limit: number,
  caller: Phase2OpRequest["caller"],
) {
  if (ofd.resource.kind === OfdResourceKind.VFS) {
    return readdirOpenDir(
      host.engine,
      ofd.resource.file,
      { pageEntries: limit, ...(afterName ? { afterName } : {}) },
      caller,
    )
  }
  throw new VfsErrnoError(Errno.ENOTDIR, "Descriptor is not a directory")
}

/** The slot an `OPENAT` commits into: the runtime band for `OpenFlagBit.RUNTIME`, else lowest free. */
function reserveOpenSlot(proc: ProcessState, req: Phase2OpRequest): FdSlotReservation {
  if ((req.flags & OpenFlagBit.RUNTIME) !== 0) return proc.fds.reserveRuntimeSlot()
  return proc.fds.reserveSlot(Number(req.arg2))
}
