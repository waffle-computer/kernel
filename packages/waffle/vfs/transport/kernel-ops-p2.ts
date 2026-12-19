import { authorizeMutation } from "../mutation-authority.js"
import type { EndpointRelayServer } from "./kernel-ops-relay.js"
import { pipeFlags } from "./kernel-pipe-maps.js"
import { RIGHT_FD_FDSTAT_SET_FLAGS } from "../../core/rights.js"
import type { VfsEngine } from "../engine.js"
import { Errno, VfsErrnoError } from "../errno.js"
import {
  type CanonicalOfd,
  FD_RIGHT_LOCK,
  FD_RIGHT_STAT,
  FD_RIGHT_POLL,
  PollEvent,
  pollDescriptors,
  type FsContextTable,
  type PollTarget,
} from "../kernel/index.js"
import type { DescriptionCellBinding } from "../kernel/endpoint-resource.js"
import type { SlotKindValue } from "../kernel/slot-table.js"
import { LockStyle } from "../locks.js"
import type { ContextKey, CallerContext } from "../types.js"
import {
  Dup2Flag,
  EndpointInstallFlag,
  FcntlFdCmd,
  FcntlLockCmd,
  FileLimitFlagBit,
  LANE_PAYLOAD_BYTES,
  NarrowGrantFlag,
  OpenFlagBit,
  ReplyFlagBit,
  SystemInfoQuery,
  VfsOpcode,
  type LaneView,
} from "./lane-layout.js"
import { encodeSysinfo } from "../kernel/sysinfo.js"
import { RLIMIT_RECORD_BYTES, writeLimitRecord } from "../../core/control/resource-limits.js"
import { endpointStat, statedFile } from "../kernel/ofd-metadata.js"
import { encodePathStat, POLL_EVENTS_OFFSET, POLL_RECORD_BYTES } from "./codec.js"
import { decodeCellId, decodePipeRings, type InstallRing } from "./pipe-ring-wire.js"

import { SlotKind } from "../../core/slot-kind.js"
import {
  ROOT_GRANT_AUTHORITY_FD,
  ROOT_GRANT_BYTES,
  assertDescriptionFits,
  decodeSlotCloses,
  encodePipeSlotDescriptions,
  encodeSlotDescription,
  packGenerationStep,
} from "./slot-description.js"
import { decodePathBytes, writePathBytes } from "../../core/path-bytes.js"
import { OfdResourceKind } from "../kernel/ofd.js"
import type { LaneDescriptors } from "./lane-descriptors.js"
import { releasesSettled } from "./release-handover.js"
import type { EndpointRelease, PipeRingBinding, TerminalBinding } from "../kernel/endpoint-holds.js"
import type { SharedMappingManager } from "../shared/mappings.js"
import type { LazyPathLookup } from "./kernel-lazy-paths.js"

export interface Phase2OpRequest {
  readonly opcode: number
  readonly flags: number
  readonly arg0: bigint
  readonly arg1: bigint
  readonly arg2: bigint
  readonly payload: Uint8Array
  readonly caller: CallerContext
}

export interface Phase2DispatchHost {
  readonly descriptors?: LaneDescriptors | undefined
  readonly relayEndpoints?: () => Promise<EndpointRelayServer>
  readonly sharedMappings?: SharedMappingManager | undefined
  readonly lazyPaths?: LazyPathLookup | undefined
  readonly downloads?: import("./pending-wait.js").LaneDownloads | undefined
  readonly engine: VfsEngine
  readonly processTable: FsContextTable
  canAdmit(): boolean
  finishOk(res: bigint, payloadLen: number, replyFlags?: number, replyEpoch?: number): void
  /**
   * Reply, handing the lane `releases` to perform (`ReplyFlagBit.RELEASE_HERE` when any). The
   * kernel keeps them until the lane's next request, and releases them itself if the lane goes
   * away first.
   */
  finishReleasing(res: bigint, payloadLen: number, releases: readonly EndpointRelease[]): void
  finishError(errno: number, replyFlags?: number, replyEpoch?: number): void
  currentNamespaceEpoch(): number
  getPayloadView(): Uint8Array
  bumpNamespaceEpoch(): void
}

const LOCK_TYPE_BY_CODE = ["unlock", "shared", "exclusive"] as const
const LOCK_WHENCE_BY_CODE = ["set", "current", "end"] as const

/** Dispatch Phase 2 canonical opcodes (`dup2`, `fcntl`, `chdir`/`getcwd`, `umask`, `poll`). */
export async function dispatchPhase2Op(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
  signal: AbortSignal,
): Promise<boolean> {
  switch (req.opcode) {
    case VfsOpcode.FSTAT:
      await handleFstat(host, contextKey, req)
      return true
    case VfsOpcode.DUP2:
      await handleDup2(host, contextKey, req, signal)
      return true
    case VfsOpcode.ROOT_GRANT:
      handleRootGrant(host, contextKey, Number(req.arg0))
      return true
    case VfsOpcode.DESCRIBE_SLOT:
      handleDescribeSlot(host, contextKey, req)
      return true
    case VfsOpcode.NARROW_GRANT:
      handleNarrowGrant(host, contextKey, req)
      return true
    case VfsOpcode.INSTALL_ENDPOINT:
      handleInstallEndpoint(host, contextKey, req)
      return true
    case VfsOpcode.INSTALL_PIPE:
      handleInstallPipe(host, contextKey, req)
      return true
    case VfsOpcode.CLOSE_MANY:
      await handleCloseMany(host, contextKey, req, signal)
      return true
    case VfsOpcode.RESERVE_FD:
      host.processTable.requireProcess(contextKey).fds.reserveFd(Number(req.arg0))
      host.finishOk(0n, 0)
      return true
    case VfsOpcode.FCNTL_FD:
      await handleFcntlFd(host, contextKey, req)
      return true
    case VfsOpcode.FCNTL_LOCK:
      await handleFcntlLock(host, contextKey, req, signal)
      return true
    case VfsOpcode.CHDIR:
      await handleChdir(host, contextKey, req)
      return true
    case VfsOpcode.FCHDIR:
      await handleFchdir(host, contextKey, req)
      return true
    case VfsOpcode.GETCWD:
      await handleGetcwd(host, contextKey)
      return true
    case VfsOpcode.SYSTEM_INFO:
      handleSystemInfo(host, req)
      return true
    case VfsOpcode.UMASK:
      host.finishOk(
        BigInt(host.processTable.exchangeUmask(contextKey, Number(req.arg0 & 0o777n))),
        0,
      )
      return true
    case VfsOpcode.FILE_LIMIT:
      handleFileLimit(host, contextKey, req)
      return true
    case VfsOpcode.POLL:
      await handlePoll(host, contextKey, req, signal)
      return true
    default:
      return false
  }
}

/** `getrlimit`/`setrlimit(RLIMIT_NOFILE)`: reply with the limit the process had. */
function handleFileLimit(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
): void {
  if ((req.flags & ~FileLimitFlagBit.SET) !== 0)
    throw new VfsErrnoError(Errno.EINVAL, `Unknown FILE_LIMIT flags ${req.flags}`)
  // A lane argument arrives signed, and RLIM_INFINITY is all ones.
  const next =
    (req.flags & FileLimitFlagBit.SET) === 0
      ? undefined
      : { cur: BigInt.asUintN(64, req.arg0), max: BigInt.asUintN(64, req.arg1) }
  const previous = host.processTable.exchangeFileLimit(contextKey, next)
  const payload = host.getPayloadView()
  writeLimitRecord(
    new DataView(payload.buffer, payload.byteOffset, payload.byteLength),
    0,
    previous,
  )
  host.finishOk(0n, RLIMIT_RECORD_BYTES)
}

function handleSystemInfo(host: Phase2DispatchHost, req: Phase2OpRequest): void {
  const query = Number(req.arg0)
  if (query === SystemInfoQuery.IDENTITY) {
    const { cpus, release } = host.processTable.systemInfo
    host.finishOk(BigInt(cpus), writePathBytes(release, host.getPayloadView()))
    return
  }
  if (query !== SystemInfoQuery.LOAD) throw new VfsErrnoError(Errno.EINVAL, "Unknown system query")
  const systemLoad = host.processTable.systemLoad
  if (!systemLoad) throw new VfsErrnoError(Errno.ENOSYS, "This kernel reports no system load")
  host.finishOk(0n, encodeSysinfo(systemLoad(), host.getPayloadView()))
}

async function handleDup2(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
  signal: AbortSignal,
): Promise<void> {
  const proc = host.processTable.requireProcess(contextKey)
  const oldFd = Number(req.arg0)
  const newFd = Number(req.arg1)
  const expectedSrcIncarnation = Number((req.arg2 >> 32n) & 0xffff_ffffn) || undefined
  let installed = 0
  let length = 0
  // Describing runs inside the scope, so a failure there leaves any decided release to the kernel.
  const replacedHeld = (req.flags & Dup2Flag.REPLACED_HELD) !== 0
  const { lane, started } = proc.fds.releasing(replacedHeld, () => {
    installed =
      (req.flags & Dup2Flag.PARK) !== 0
        ? proc.fds.park(oldFd, expectedSrcIncarnation)
        : dup2Into(proc, oldFd, newFd, req, expectedSrcIncarnation)
    // The reply carries the new slot's exact grant, so the guest binds it without a second call.
    length = encodeSlotDescription(proc.fds.describe(installed), host.getPayloadView())
  })
  if (started.length > 0) await releasesSettled(started, signal)
  host.finishReleasing(BigInt(installed), length, lane ? [lane] : [])
}

function dup2Into(
  proc: ReturnType<Phase2DispatchHost["processTable"]["requireProcess"]>,
  oldFd: number,
  newFd: number,
  req: Phase2OpRequest,
  expectedSrcIncarnation: number | undefined,
): number {
  const isDup3 = (req.flags & Dup2Flag.DUP3) !== 0
  const move = (req.flags & Dup2Flag.MOVE) !== 0
  const cloexec = (req.flags & OpenFlagBit.CLOEXEC) !== 0
  const expectedDestIncarnation = Number(req.arg2 & 0xffff_ffffn) || undefined
  return proc.fds.dup2(oldFd, newFd, {
    cloexec,
    isDup3,
    move,
    limited: (req.flags & Dup2Flag.UNLIMITED) === 0,
    ...(expectedSrcIncarnation !== undefined ? { expectedSrcIncarnation } : {}),
    ...(expectedDestIncarnation !== undefined ? { expectedDestIncarnation } : {}),
  })
}

/** A guest-supplied expected slot incarnation; `0` accepts any. */
function expectedSlotIncarnation(value: number | bigint): number | undefined {
  const incarnation = Number(BigInt.asUintN(32, BigInt(value)))
  return incarnation === 0 ? undefined : incarnation
}

async function handleFstat(
  host: Phase2DispatchHost,
  key: ContextKey,
  req: Phase2OpRequest,
): Promise<void> {
  const { ofd } = host.processTable
    .requireProcess(key)
    .fds.requireNaming(Number(req.arg0), FD_RIGHT_STAT, host.descriptors)
  const file = statedFile(ofd.resource)
  if (!file) {
    host.finishOk(0n, encodePathStat(endpointStat(ofd, req.caller), host.getPayloadView()))
    return
  }
  ofd.pinIo()
  try {
    const stat = await file.stat()
    if (!host.canAdmit()) return
    host.finishOk(
      0n,
      encodePathStat({ ...stat, version: { ...stat.version, entry: "" } }, host.getPayloadView()),
    )
  } finally {
    await ofd.unpinIo()
  }
}

function handleRootGrant(host: Phase2DispatchHost, key: ContextKey, fd: number): void {
  const proc = host.processTable.requireProcess(key)
  if (fd !== ROOT_GRANT_AUTHORITY_FD) {
    const entry = proc.fds.require(fd)
    const resource = entry.ofd.resource
    if (
      entry.grant.preopen !== "/" ||
      resource.kind !== OfdResourceKind.VFS ||
      !host.engine.isRootDirectory(resource.file.mountId, resource.file.inode)
    )
      throw new VfsErrnoError(Errno.ENOTCAPABLE, "Invalid root preopen")
    for (const other of proc.fds.heldEntries()) {
      if (other !== entry && other.grant.preopen === "/")
        throw new VfsErrnoError(Errno.ENOTCAPABLE, "Ambiguous root preopens")
    }
    const { base, inheriting } = entry.grant
    proc.rootGrant ??= { base, inheriting }
  }
  const grant = proc.rootGrant
  if (!grant) throw new VfsErrnoError(Errno.ENOTCAPABLE, "No admitted root")
  const payload = host.getPayloadView()
  const view = new DataView(payload.buffer, payload.byteOffset, ROOT_GRANT_BYTES)
  view.setBigUint64(0, grant.base, true)
  view.setBigUint64(BigUint64Array.BYTES_PER_ELEMENT, grant.inheriting, true)
  host.finishOk(0n, ROOT_GRANT_BYTES)
}

function handleDescribeSlot(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
): void {
  const proc = host.processTable.requireProcess(contextKey)
  const description = proc.fds.describe(Number(req.arg0), expectedSlotIncarnation(req.arg1))
  const length = encodeSlotDescription(description, host.getPayloadView())
  host.finishOk(BigInt(description.fd), length)
}

function handleNarrowGrant(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
): void {
  const proc = host.processTable.requireProcess(contextKey)
  const preopen = req.payload.byteLength > 0 ? decodePathBytes(req.payload) : undefined
  const payload = host.getPayloadView()
  assertDescriptionFits(preopen, payload.byteLength)
  const description = proc.fds.narrowGrant(Number(req.arg0 & 0xffff_ffffn), req.arg1, req.arg2, {
    ...(preopen === undefined ? {} : { preopen }),
    expectedIncarnation: expectedSlotIncarnation(req.arg0 >> 32n),
    kernelRights: (req.flags & NarrowGrantFlag.KERNEL_RIGHTS) !== 0,
  })
  const length = encodeSlotDescription(description, payload)
  host.finishOk(BigInt(description.fd), length)
}

function handleInstallEndpoint(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
): void {
  const proc = host.processTable.requireProcess(contextKey)
  const exact = (req.flags & EndpointInstallFlag.EXACT_FD) !== 0
  const target = exact ? Number(BigInt.asUintN(32, req.arg0 >> 32n)) : undefined
  if (req.flags & EndpointInstallFlag.VACANT_ONLY) {
    if (target === undefined) throw new VfsErrnoError(Errno.EINVAL, "Missing endpoint target")
    if (proc.fds.get(target)) throw new VfsErrnoError(Errno.EEXIST, "Descriptor already open")
  }
  const kind = (req.flags & EndpointInstallFlag.KIND_MASK) as SlotKindValue
  const endpointId = Number(BigInt.asUintN(32, req.arg0))
  authorizeMutation(req.caller)
  const fd = proc.fds.installEndpoint(
    {
      kind,
      endpointId,
      secondary: (req.flags & EndpointInstallFlag.SECONDARY) !== 0,
      viaCtty: (req.flags & EndpointInstallFlag.VIA_CTTY) !== 0,
      cloexec: (req.flags & EndpointInstallFlag.CLOEXEC) !== 0,
      nonBlock: (req.flags & EndpointInstallFlag.NONBLOCK) !== 0,
      append: (req.flags & EndpointInstallFlag.APPEND) !== 0,
      grant: { base: BigInt.asUintN(64, req.arg1), inheriting: BigInt.asUintN(64, req.arg2) },
      ...installPayload(kind, endpointId, req.flags, req.payload, contextKey),
    },
    target,
  )
  host.descriptors?.opened(fd)
  host.finishOk(BigInt(fd), encodeSlotDescription(proc.fds.describe(fd), host.getPayloadView()))
}

/**
 * What an `INSTALL_ENDPOINT` hands the kernel: a pipe end's ring, a terminal endpoint's hold
 * (`EndpointInstallFlag.HELD`), or a synthetic file's cursor, bound to the installing `context`,
 * whose lane sent the pipe's notice, keeps the terminal's hold or posted the cursor's cell.
 */
function installPayload(
  kind: SlotKindValue,
  endpointId: number,
  flags: number,
  payload: Uint8Array,
  contextKey: ContextKey,
): {
  readonly ring?: PipeRingBinding
  readonly terminal?: TerminalBinding
  readonly flags?: DescriptionCellBinding
  readonly cursor?: DescriptionCellBinding
} {
  if (kind === SlotKind.TTY) {
    const id = decodeCellId(payload)
    return {
      ...((flags & EndpointInstallFlag.HELD) === 0
        ? {}
        : { terminal: { endpointId, installer: contextKey } }),
      ...(id === undefined ? {} : { flags: { id, installer: contextKey } }),
    }
  }
  if (kind === SlotKind.PIPE) {
    const [ring] = decodePipeRings(payload, 1)
    return { ring: ring && { ring, installer: contextKey } }
  }
  if (kind !== SlotKind.DEVICE) return {}
  const id = decodeCellId(payload)
  return id === undefined ? {} : { cursor: { id, installer: contextKey } }
}

function handleInstallPipe(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
): void {
  const proc = host.processTable.requireProcess(contextKey)
  const [read, write] = decodePipeRings(req.payload, 2)
  const bound = (ring: InstallRing) => ({ ring, installer: contextKey })
  const [readFd, writeFd] = proc.fds.installPipe({
    cloexec: (req.flags & EndpointInstallFlag.CLOEXEC) !== 0,
    readBase: BigInt.asUintN(64, req.arg0),
    writeBase: BigInt.asUintN(64, req.arg1),
    ...(read && write ? { rings: [bound(read), bound(write)] as const } : {}),
  })
  const length = encodePipeSlotDescriptions(
    proc.fds.describe(readFd),
    proc.fds.describe(writeFd),
    host.getPayloadView(),
  )
  host.finishOk(BigInt(readFd) | (BigInt(writeFd) << 32n), length)
}

/**
 * Close each listed slot that still holds its expected incarnation; skip the rest. The reply
 * payload holds one verdict byte per entry: `ReplyFlagBit.RELEASE_HERE` when the lane releases
 * that held entry's ring now. Every release starts before the one wait for them.
 */
async function handleCloseMany(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
  signal: AbortSignal,
): Promise<void> {
  const proc = host.processTable.requireProcess(contextKey)
  const slots = decodeSlotCloses(req.payload, Number(BigInt.asUintN(32, req.arg0)))
  const verdicts = host.getPayloadView().subarray(0, slots.length)
  verdicts.fill(0)
  let closed = 0
  let failure: unknown
  const releases: EndpointRelease[] = []
  const started: Promise<void>[] = []
  // Each slot closes on its own, as single closes do: one failure never strands the rest.
  for (let index = 0; index < slots.length; index++) {
    const slot = slots[index]!
    try {
      let current = false
      const left = proc.fds.releasing(slot.held === true, () => {
        current = proc.fds.closeIfCurrent(slot.fd, expectedSlotIncarnation(slot.incarnation))
      })
      if (current) closed++
      started.push(...left.started)
      if (!left.lane) continue
      verdicts[index] = ReplyFlagBit.RELEASE_HERE
      releases.push(left.lane)
    } catch (error) {
      failure ??= error
    }
  }
  if (started.length > 0) await releasesSettled(started, signal)
  if (failure === undefined) {
    host.finishReleasing(BigInt(closed), verdicts.byteLength, releases)
    return
  }
  // The reply carries the first failure's errno and no verdicts, so the kernel releases those.
  for (const release of releases) release.reclaim()
  throw failure
}

async function handleFcntlFd(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
): Promise<void> {
  const proc = host.processTable.requireProcess(contextKey)
  const fd = Number(req.arg0)
  const cmd = req.flags
  const expectedIncarnation = req.arg2 !== 0n ? Number(req.arg2) : undefined
  if (cmd === FcntlFdCmd.F_DUPFD || cmd === FcntlFdCmd.F_DUPFD_CLOEXEC) {
    const res = proc.fds.dup(
      fd,
      {
        minFd: Number(req.arg1),
        cloexec: cmd === FcntlFdCmd.F_DUPFD_CLOEXEC,
        ...(expectedIncarnation !== undefined
          ? { expectedSrcIncarnation: expectedIncarnation }
          : {}),
      },
      host.descriptors,
    )
    host.finishOk(BigInt(res), 0)
    return
  }
  if (cmd === FcntlFdCmd.F_GETFD || cmd === FcntlFdCmd.DIAGNOSTIC_GETFD) {
    if (
      cmd === FcntlFdCmd.DIAGNOSTIC_GETFD &&
      (fd !== 2 || !expectedIncarnation || req.arg1 !== BigInt(contextKey))
    )
      throw new VfsErrnoError(Errno.EBADF, "unconfirmed diagnostic context")
    const flags = proc.fds.getFdFlags(fd, expectedIncarnation, host.descriptors)
    host.finishOk(BigInt(flags), 0)
    return
  }
  if (cmd === FcntlFdCmd.F_SETFD) {
    const step = proc.fds.setFdFlags(fd, Number(req.arg1), expectedIncarnation)
    host.finishOk(packGenerationStep(step), 0)
    return
  }
  if (cmd === FcntlFdCmd.F_GETFL || cmd === FcntlFdCmd.F_SETFL) {
    const entry = proc.fds.require(fd, undefined, host.descriptors)
    const { ofd, slotIncarnation } = entry
    const resource = ofd.resource
    let cell: Int32Array | undefined
    const flagsCell =
      resource.kind === OfdResourceKind.PIPE_END || resource.kind === OfdResourceKind.TTY
        ? resource.flags
        : undefined
    if (flagsCell) {
      const right = cmd === FcntlFdCmd.F_SETFL ? RIGHT_FD_FDSTAT_SET_FLAGS : 0n
      proc.fds.requireWasiRight(entry, right, false, expectedIncarnation)
      if (!host.relayEndpoints) throw new VfsErrnoError(Errno.EIO, "No status flags relay")
      cell = await pipeFlags(await host.relayEndpoints(), ofd, flagsCell)
      proc.fds.requireWasiRight(
        proc.fds.require(fd, undefined, host.descriptors),
        right,
        false,
        slotIncarnation,
      )
    }
    if (cmd === FcntlFdCmd.F_GETFL) {
      host.finishOk(
        BigInt(proc.fds.getStatusFlags(fd, expectedIncarnation, cell, host.descriptors)),
        0,
      )
      return
    }
    const step = proc.fds.setStatusFlags(
      fd,
      Number(req.arg1),
      expectedIncarnation,
      cell,
      host.descriptors,
    )
    host.finishOk(packGenerationStep(step), 0)
    return
  }
  throw new VfsErrnoError(Errno.EINVAL, `Unsupported fcntl fd cmd ${cmd}`)
}

async function handleFcntlLock(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
  signal: AbortSignal,
): Promise<void> {
  const proc = host.processTable.requireProcess(contextKey)
  const entry = proc.fds.require(Number(req.arg0), FD_RIGHT_LOCK, host.descriptors)
  if (entry.ofd.resource.kind !== OfdResourceKind.VFS) {
    throw new VfsErrnoError(Errno.EINVAL, "fcntl record locks require a VFS file descriptor")
  }
  const cmd = req.flags & 0xff
  const typeCode = (req.flags >>> 8) & 0xff
  const whenceCode = (req.flags >>> 16) & 0x3
  const extraBits = req.flags >>> 18
  const lockType = LOCK_TYPE_BY_CODE[typeCode]
  if (!lockType) throw new VfsErrnoError(Errno.EINVAL, `Invalid fcntl lock type ${typeCode}`)
  const whence = extraBits === 0 ? LOCK_WHENCE_BY_CODE[whenceCode] : undefined
  if (!whence) {
    throw new VfsErrnoError(Errno.EINVAL, `Invalid fcntl lock whence ${req.flags >>> 16}`)
  }
  const isPosixCmd =
    cmd === FcntlLockCmd.POSIX_SETLK ||
    cmd === FcntlLockCmd.POSIX_SETLKW ||
    cmd === FcntlLockCmd.POSIX_GETLK
  const isOfdCmd =
    cmd === FcntlLockCmd.OFD_SETLK ||
    cmd === FcntlLockCmd.OFD_SETLKW ||
    cmd === FcntlLockCmd.OFD_GETLK
  if (!isPosixCmd && !isOfdCmd) {
    throw new VfsErrnoError(Errno.EINVAL, `Unsupported fcntl lock cmd ${cmd}`)
  }
  const style: "posix" | "ofd" = isOfdCmd ? LockStyle.OFD : LockStyle.POSIX
  const start = BigInt.asIntN(64, req.arg1)
  const length = BigInt.asIntN(64, req.arg2)
  const file = entry.ofd.resource.file
  const holder = { pid: proc.fds.lockOwnerPid, fdId: entry.slotId }

  if (cmd === FcntlLockCmd.POSIX_GETLK || cmd === FcntlLockCmd.OFD_GETLK) {
    if (lockType === "unlock") throw new VfsErrnoError(Errno.EINVAL, "F_GETLK forbids unlock")
    proc.fds.beginLockOp()
    try {
      await handleFcntlGetLock(
        host,
        entry.ofd,
        file,
        { style, type: lockType, whence, start, length },
        holder,
      )
    } finally {
      proc.fds.endLockOp()
    }
    return
  }

  const wait = cmd === FcntlLockCmd.POSIX_SETLKW || cmd === FcntlLockCmd.OFD_SETLKW
  proc.fds.beginLockOp()
  entry.ofd.pinIo()
  try {
    await file.lock({ style, type: lockType, whence, start, length, wait, signal }, holder)
    host.finishOk(0n, 0)
  } finally {
    proc.fds.endLockOp()
    await entry.ofd.unpinIo()
  }
}

async function handleFcntlGetLock(
  host: Phase2DispatchHost,
  ofd: CanonicalOfd,
  file: Extract<CanonicalOfd["resource"], { readonly kind: "vfs" }>["file"],
  request: {
    readonly style: "posix" | "ofd"
    readonly type: "shared" | "exclusive"
    readonly whence: "set" | "current" | "end"
    readonly start: bigint
    readonly length: bigint
  },
  holder: { readonly pid: number; readonly fdId: bigint },
): Promise<void> {
  ofd.pinIo()
  try {
    const conflict = await file.getLock(request, holder)
    if (!conflict) {
      host.finishOk(0n, 0)
      return
    }
    const dst = host.getPayloadView()
    const view = new DataView(dst.buffer, dst.byteOffset, 24)
    view.setInt32(0, conflict.type === "exclusive" ? 2 : 1, true)
    view.setInt32(4, conflict.pid, true)
    view.setBigInt64(8, conflict.start, true)
    view.setBigInt64(16, conflict.length, true)
    host.finishOk(1n, 24)
  } finally {
    await ofd.unpinIo()
  }
}

async function handleChdir(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
): Promise<void> {
  await host.processTable.chdir(contextKey, req.payload, () => authorizeMutation(req.caller))
  host.bumpNamespaceEpoch()
  host.finishOk(0n, 0)
}

async function handleFchdir(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
): Promise<void> {
  await host.processTable.fchdir(contextKey, Number(req.arg0), host.descriptors, () =>
    authorizeMutation(req.caller),
  )
  host.bumpNamespaceEpoch()
  host.finishOk(0n, 0)
}

async function handleGetcwd(host: Phase2DispatchHost, contextKey: ContextKey): Promise<void> {
  const cwd = await host.processTable.getcwd(contextKey)
  if (cwd.byteLength > LANE_PAYLOAD_BYTES) {
    throw new VfsErrnoError(Errno.ERANGE, "cwd exceeds lane payload")
  }
  host.getPayloadView().set(cwd, 0)
  host.finishOk(BigInt(cwd.byteLength), cwd.byteLength)
}

async function handlePoll(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
  signal: AbortSignal,
): Promise<void> {
  const proc = host.processTable.requireProcess(contextKey)
  const count = Number(req.arg0)
  const timeoutMs = Number(req.arg1)
  if (!Number.isInteger(count) || count < 0 || count * POLL_RECORD_BYTES > req.payload.byteLength) {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid poll descriptor array")
  }
  const srcView = new DataView(
    req.payload.buffer,
    req.payload.byteOffset,
    count * POLL_RECORD_BYTES,
  )
  const retained: CanonicalOfd[] = []
  const targets: PollTarget[] = []
  try {
    for (let i = 0; i < count; i++) {
      const fd = srcView.getInt32(i * POLL_RECORD_BYTES, true)
      const events = srcView.getInt32(i * POLL_RECORD_BYTES + POLL_EVENTS_OFFSET, true)
      if (fd < 0) continue
      const entry = proc.fds.get(fd, host.descriptors)
      if (!entry || entry.ofd.isClosed || (entry.rights & FD_RIGHT_POLL) === 0n) {
        targets.push({
          fd,
          events,
          readiness: () => PollEvent.POLLNVAL,
          subscribe: () => () => {},
        })
        continue
      }
      entry.ofd.pinIo()
      retained.push(entry.ofd)
      const ofd = entry.ofd
      targets.push({
        fd,
        events,
        readiness: () => ofd.readiness(),
        subscribe: () => () => {},
      })
    }
    const results = await pollDescriptors(targets, {
      ...(timeoutMs >= 0 ? { timeoutMs } : {}),
      signal,
    })
    const dst = host.getPayloadView()
    const replyBytes = results.length * POLL_RECORD_BYTES
    const outView = new DataView(dst.buffer, dst.byteOffset, replyBytes)
    for (let i = 0; i < results.length; i++) {
      outView.setInt32(i * POLL_RECORD_BYTES, results[i]!.fd, true)
      outView.setInt32(i * POLL_RECORD_BYTES + POLL_EVENTS_OFFSET, results[i]!.revents, true)
    }
    host.finishOk(BigInt(results.length), replyBytes)
  } finally {
    for (const ofd of retained) {
      await ofd.unpinIo()
    }
  }
}

export function createPhase2HostAdapter(
  view: LaneView,
  engine: VfsEngine,
  processTable: FsContextTable,
  canAdmit: () => boolean,
  finishOk: (res: bigint, payloadLen: number, replyFlags?: number, replyEpoch?: number) => void,
  finishReleasing: Phase2DispatchHost["finishReleasing"],
  finishError: (errno: number, replyFlags?: number, replyEpoch?: number) => void,
  currentNamespaceEpoch: () => number,
  bumpNamespaceEpoch: () => void,
  descriptors?: LaneDescriptors,
  relayEndpoints?: Phase2DispatchHost["relayEndpoints"],
  sharedMappings?: SharedMappingManager,
  lazyPaths?: LazyPathLookup,
  downloads?: Phase2DispatchHost["downloads"],
): Phase2DispatchHost {
  return {
    descriptors,
    engine,
    processTable,
    relayEndpoints,
    sharedMappings,
    lazyPaths,
    downloads,
    canAdmit,
    finishOk,
    finishReleasing,
    finishError,
    currentNamespaceEpoch,
    getPayloadView: () => view.payload,
    bumpNamespaceEpoch,
  }
}
