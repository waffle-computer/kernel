import { withPendingContent } from "./pending-wait.js"
import type { ContextKey } from "../types.js"
import { isDot, isDotDot, parseBytePath } from "../bytes.js"
import {
  refuseSlashedNewName,
  validateRenameTrailingSlash,
  type ResolvePolicy,
  type ExpandedNames,
  type RetainedDirRef,
  type WasiEngineHost,
} from "../engine-helpers.js"
import { Errno, VfsErrnoError, isVfsErrnoError } from "../errno.js"
import { FD_RIGHT_STAT, type CanonicalOfd } from "../kernel/index.js"
import { holdsInode } from "../kernel/canonical-ofd.js"
import { statedFile } from "../kernel/ofd-metadata.js"
import { descriptionStatfs } from "../kernel/ofd-statfs.js"
import { encodeStatfs, type FilesystemStatus } from "../kernel/statfs.js"
import { ACCESS_EXEC } from "../permissions.js"
import {
  accessAt,
  accessOpenFile,
  chmodDirAt,
  fchmodOpenFile,
  fsetTimesOpenFile,
  MAX_PROBE_PATHS,
  probeAt,
  readlinkAt,
  readlinkOpenFile,
  realpathAt,
  setTimesDirAt,
  StatAtResultKind,
  statAtWithCacheability,
  statfsAt,
  statfsOpenFile,
  truncateOpenFile,
  type LinkTarget,
  type ProbeAtResult,
  type StatAtResult,
} from "../engine-wasi-ops.js"
import { decodeTwoPaths, encodePathStat } from "./codec.js"
import {
  resolveLogicalPathForDir,
  tryMaterializeOrShouldRetry,
  type LazyPathLookup,
} from "./kernel-lazy-paths.js"
import type { Phase2DispatchHost, Phase2OpRequest } from "./kernel-ops-p2.js"
import {
  FtruncateFlagBit,
  LANE_PAYLOAD_BYTES,
  NAMESPACE_EPOCH_DISABLED,
  ProbeFlagBit,
  ProbeStatus,
  RenameFlagBit,
  ReplyFlagBit,
  StatFlagBit,
  VfsOpcode,
} from "./lane-layout.js"
import { NodeKinds } from "../../core/node-kinds.js"
import { OpenAccess } from "../../core/open-access.js"
import { OfdResourceKind } from "../kernel/ofd.js"

/** Dispatch Phase 5 WASI directory-relative and fast-path opcodes. */
export async function dispatchWasiOp(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
  signal: AbortSignal,
): Promise<boolean> {
  switch (req.opcode) {
    case VfsOpcode.PROBE:
      await handleProbe(host, contextKey, req, signal)
      return true
    case VfsOpcode.REALPATH:
      await handleRealpath(host, contextKey, req)
      return true
    case VfsOpcode.FCHMOD:
      await handleFchmod(host, contextKey, req)
      return true
    case VfsOpcode.FUTIMENS:
      await handleFutimens(host, contextKey, req)
      return true
    case VfsOpcode.STAT_AT:
      await handleStatAt(host, contextKey, req, signal)
      return true
    case VfsOpcode.MKDIR_AT:
      await handleMkdirAt(host, contextKey, req)
      return true
    case VfsOpcode.MKFIFO_AT:
      await handleMkfifoAt(host, contextKey, req)
      return true
    case VfsOpcode.UNLINK_AT:
      await handleUnlinkAt(host, contextKey, req)
      return true
    case VfsOpcode.RMDIR_AT:
      await handleRmdirAt(host, contextKey, req)
      return true
    case VfsOpcode.RENAME_AT:
      await handleRenameAt(host, contextKey, req)
      return true
    case VfsOpcode.LINK_AT:
      await handleLinkAt(host, contextKey, req)
      return true
    case VfsOpcode.SYMLINK_AT:
      await handleSymlinkAt(host, contextKey, req)
      return true
    case VfsOpcode.READLINK_AT:
      await handleReadlinkAt(host, contextKey, req)
      return true
    case VfsOpcode.CHMOD_AT:
      await handleChmodAt(host, contextKey, req)
      return true
    case VfsOpcode.SET_TIMES_AT:
      await handleSetTimesAt(host, contextKey, req)
      return true
    case VfsOpcode.TRUNCATE_AT:
      await handleTruncateAt(host, contextKey, req, signal)
      return true
    case VfsOpcode.ACCESS_AT:
      await handleAccessAt(host, contextKey, req, signal)
      return true
    case VfsOpcode.STATFS_AT:
      await handleStatfsAt(host, contextKey, req, signal)
      return true
    default:
      return false
  }
}

async function withDirFd<T>(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  dirFd: number,
  fn: (dirRef: RetainedDirRef | undefined) => Promise<T>,
): Promise<T> {
  if (dirFd < 0) {
    return host.processTable.withCwdRef(contextKey, fn)
  }
  const proc = host.processTable.requireProcess(contextKey)
  const entry = proc.fds.requireNaming(dirFd, FD_RIGHT_STAT, host.descriptors)
  const ofd = entry.ofd
  const dirRef = extractDirRef(ofd)
  ofd.pinIo()
  try {
    return await fn(dirRef)
  } finally {
    await ofd.unpinIo()
  }
}

type ParentAt = Awaited<
  ReturnType<ReturnType<Phase2DispatchHost["engine"]["wasiOpsHost"]>["openParentRoot"]>
>

async function withOpenParentRoot<T>(
  host: Phase2DispatchHost,
  req: Phase2OpRequest,
  path: Uint8Array,
  cwd: RetainedDirRef | undefined,
  rooted: boolean,
  fn: (parent: ParentAt) => Promise<T>,
  followSource = false,
): Promise<T> {
  const parent = await host.engine
    .wasiOpsHost()
    .openParentRoot(path, req.caller, cwd, rooted, followSource)
  try {
    return await fn(parent)
  } finally {
    await parent.parentRoot.close()
  }
}

/**
 * Open the parent of `path` beneath directory FD `dirFd` (default `req.arg0`; ROOTED from the
 * single-path flag), run `fn` against it, and always close the parent root.
 */
function withParentAt<T>(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
  path: Uint8Array,
  fn: (parent: ParentAt) => Promise<T>,
  dirFd = Number(req.arg0),
  rooted = (req.flags & StatFlagBit.ROOTED) !== 0,
): Promise<T> {
  return withDirFd(host, contextKey, dirFd, (cwd) =>
    withOpenParentRoot(host, req, path, cwd, rooted, fn),
  )
}

/**
 * The leaf to mutate, keeping a trailing slash so the mutation's own resolution, under the same
 * serialized lock as the update, demands that it reach a directory through any final link.
 */
function mutationLeaf(parent: ParentAt): Uint8Array {
  if (!parent.trailingSlash) return parent.leaf
  const out = new Uint8Array(parent.leaf.byteLength + 1)
  out.set(parent.leaf, 0)
  out[parent.leaf.byteLength] = 0x2f
  return out
}

/** The two-path form: source beneath `req.arg0`, destination beneath `req.arg1`. */
function withParentPair<T>(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
  fn: (from: ParentAt, to: ParentAt) => Promise<T>,
  checkFrom?: (from: ParentAt) => Promise<void>,
): Promise<T> {
  const [fromPath, toPath] = decodeTwoPaths(req.payload)
  if (rootOnly(fromPath) || rootOnly(toPath)) {
    if (!checkFrom) throw new VfsErrnoError(Errno.EBUSY, "Cannot rename root")
    throw new VfsErrnoError(rootOnly(toPath) ? Errno.EEXIST : Errno.EPERM, "Cannot link root")
  }
  const rooted = (req.flags & RenameFlagBit.ROOTED) !== 0
  const follow = checkFrom !== undefined && (req.flags & RenameFlagBit.FOLLOW) !== 0
  const fromDirFd = Number(req.arg0)
  const toDirFd = Number(req.arg1)
  const runPair = (from: ParentAt, to: ParentAt): Promise<T> => {
    if (from.mountId !== to.mountId) {
      throw new VfsErrnoError(Errno.EXDEV, "Cross-mount")
    }
    return fn(from, to)
  }
  // `checkFrom` answers before the second name's parent opens.
  const runFrom = async (
    from: ParentAt,
    openTo: (next: (to: ParentAt) => Promise<T>) => Promise<T>,
  ): Promise<T> => {
    if (!follow) await checkFrom?.(from)
    return openTo((to) => runPair(from, to))
  }
  if (fromDirFd < 0 && toDirFd < 0) {
    return host.processTable.withCwdRef(contextKey, (cwd) =>
      withOpenParentRoot(
        host,
        req,
        fromPath,
        cwd,
        rooted,
        (from) => runFrom(from, (next) => withOpenParentRoot(host, req, toPath, cwd, rooted, next)),
        follow,
      ),
    )
  }
  return withDirFd(host, contextKey, fromDirFd, (cwd) =>
    withOpenParentRoot(
      host,
      req,
      fromPath,
      cwd,
      rooted,
      (from) =>
        runFrom(from, (next) => withParentAt(host, contextKey, req, toPath, next, toDirFd, rooted)),
      follow,
    ),
  )
}

function extractDirRef(ofd: CanonicalOfd): RetainedDirRef {
  if (holdsInode(ofd.resource)) {
    return { mountId: ofd.resource.file.mountId, dirIno: ofd.resource.file.inode }
  }
  throw new VfsErrnoError(Errno.ENOTDIR, "Descriptor is not a directory")
}

function decodeProbePaths(payload: Uint8Array): Uint8Array[] {
  if (payload.byteLength < 2) throw new VfsErrnoError(Errno.EINVAL, "Truncated probe payload")
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
  const count = view.getUint16(0, true)
  if (count > MAX_PROBE_PATHS) {
    throw new VfsErrnoError(Errno.EINVAL, `Probe path count ${count} exceeds ${MAX_PROBE_PATHS}`)
  }
  const paths: Uint8Array[] = []
  let off = 2
  for (let i = 0; i < count; i++) {
    if (off + 2 > payload.byteLength) throw new VfsErrnoError(Errno.EINVAL, "Truncated probe entry")
    const len = view.getUint16(off, true)
    off += 2
    if (off + len > payload.byteLength) {
      throw new VfsErrnoError(Errno.EINVAL, "Truncated probe path")
    }
    paths.push(payload.subarray(off, off + len))
    off += len
  }
  return paths
}

interface ProbeQueryOptions {
  readonly dirFd: number
  readonly rooted: boolean
  readonly wanted: "file" | "directory"
  readonly hasMachineId: boolean
  readonly allowAbsolute: boolean
  readonly expanded: ExpandedNames
}

function probeHit(wanted: "file" | "directory", status: number): boolean {
  if (wanted === NodeKinds.FILE) return status === ProbeStatus.FILE
  return status === ProbeStatus.DIRECTORY
}

function probeHasEnoent(statuses: Uint8Array): boolean {
  for (let i = 0; i < statuses.byteLength; i++) {
    if (statuses[i] === ProbeStatus.ENOENT) return true
  }
  return false
}

interface ProbeCandidateOutcome {
  readonly status: number
  readonly cacheable: boolean
  readonly mayHaveMutated: boolean
}

function isProbeAbortError(host: Phase2DispatchHost, signal: AbortSignal, err: unknown): boolean {
  if (signal.aborted || !host.canAdmit()) return true
  if (!isVfsErrnoError(err)) return false
  return err.errno === Errno.EINTR || err.errno === Errno.ECANCELED || err.errno === Errno.ESRCH
}

async function probeSingleCandidate(
  host: Phase2DispatchHost,
  req: Phase2OpRequest,
  cwd: RetainedDirRef | undefined,
  path: Uint8Array,
  opts: ProbeQueryOptions,
): Promise<{ readonly status: number; readonly cacheable: boolean }> {
  const res = await probeAt(host.engine, [path], opts.wanted, {
    caller: req.caller,
    cwd,
    rooted: opts.rooted,
    hasMachineId: opts.hasMachineId,
    allowAbsolute: opts.allowAbsolute,
    expanded: opts.expanded,
  })
  return { status: res.statuses[0] ?? ProbeStatus.ERROR, cacheable: res.cacheable }
}

function resolveProbeLogicalPath(
  host: Phase2DispatchHost,
  req: Phase2OpRequest,
  cwd: RetainedDirRef | undefined,
  path: Uint8Array,
  opts: ProbeQueryOptions,
): Promise<string | undefined> {
  const scopedCwd = opts.allowAbsolute && path[0] === SLASH ? undefined : cwd
  return resolveLogicalPathForDir(host.engine, path, scopedCwd, req.caller)
}

async function probeCandidateWithLazy(
  host: Phase2DispatchHost,
  req: Phase2OpRequest,
  cwd: RetainedDirRef | undefined,
  path: Uint8Array,
  opts: ProbeQueryOptions,
  lazyPaths: LazyPathLookup,
  signal: AbortSignal,
): Promise<ProbeCandidateOutcome | undefined> {
  const lazyEpochBefore = lazyPaths.epoch
  let cand = await probeSingleCandidate(host, req, cwd, path, opts)
  let logicalPath: string | undefined
  let mayHaveMutated = false
  if (cand.status === ProbeStatus.ENOENT) {
    if (!lazyPaths.isEmpty) {
      logicalPath = await resolveProbeLogicalPath(host, req, cwd, path, opts)
    }
    let shouldRetry = false
    try {
      shouldRetry = await tryMaterializeOrShouldRetry(
        lazyPaths,
        logicalPath,
        lazyEpochBefore,
        signal,
        Errno.EINTR,
      )
    } catch (err) {
      if (isProbeAbortError(host, signal, err)) throw err
      return { status: ProbeStatus.ERROR, cacheable: false, mayHaveMutated: true }
    }
    if (shouldRetry) {
      if (!host.canAdmit()) return undefined
      mayHaveMutated = true
      cand = await probeSingleCandidate(host, req, cwd, path, opts)
    }
  }
  const unresolvedWhileLazy =
    cand.status === ProbeStatus.ENOENT && !lazyPaths.isEmpty && logicalPath === undefined
  const stillLazy =
    cand.status === ProbeStatus.ENOENT &&
    (unresolvedWhileLazy ||
      (logicalPath !== undefined && lazyPaths.match(logicalPath) !== undefined))
  return { status: cand.status, cacheable: cand.cacheable && !stillLazy, mayHaveMutated }
}

async function recheckProbePrefix(
  host: Phase2DispatchHost,
  req: Phase2OpRequest,
  cwd: RetainedDirRef | undefined,
  paths: readonly Uint8Array[],
  prefixEnd: number,
  opts: ProbeQueryOptions,
  statuses: Uint8Array,
): Promise<{ readonly hitIndex: number; readonly cacheable: boolean }> {
  let cacheable = true
  for (let j = 0; j < prefixEnd; j++) {
    const rechecked = await probeSingleCandidate(host, req, cwd, paths[j]!, opts)
    if (!rechecked.cacheable) cacheable = false
    if (statuses[j] !== ProbeStatus.ERROR || rechecked.status !== ProbeStatus.ENOENT) {
      statuses[j] = rechecked.status
    }
    if (probeHit(opts.wanted, rechecked.status)) {
      return { hitIndex: j, cacheable }
    }
  }
  return { hitIndex: -1, cacheable }
}

async function probeWithLazyPaths(
  host: Phase2DispatchHost,
  req: Phase2OpRequest,
  cwd: RetainedDirRef | undefined,
  paths: readonly Uint8Array[],
  opts: ProbeQueryOptions,
  lazyPaths: LazyPathLookup,
  signal: AbortSignal,
): Promise<ProbeAtResult | undefined> {
  const statuses = new Uint8Array(paths.length)
  let allCacheable = true
  for (let i = 0; i < paths.length; i++) {
    const cand = await probeCandidateWithLazy(host, req, cwd, paths[i]!, opts, lazyPaths, signal)
    if (!cand) return undefined
    if (!cand.cacheable) allCacheable = false
    statuses[i] = cand.status
    if (cand.mayHaveMutated && i > 0) {
      const earlier = await recheckProbePrefix(host, req, cwd, paths, i, opts, statuses)
      if (!earlier.cacheable) allCacheable = false
      if (earlier.hitIndex >= 0) {
        return {
          index: earlier.hitIndex,
          statuses: statuses.subarray(0, earlier.hitIndex + 1),
          cacheable: allCacheable,
        }
      }
    }
    if (probeHit(opts.wanted, cand.status)) {
      return { index: i, statuses: statuses.subarray(0, i + 1), cacheable: allCacheable }
    }
  }
  return { index: -1, statuses, cacheable: allCacheable }
}

async function handleProbe(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
  signal: AbortSignal,
): Promise<void> {
  const rooted = (req.flags & ProbeFlagBit.ROOTED) !== 0
  const opts: ProbeQueryOptions = {
    dirFd: Number(req.arg0),
    rooted,
    wanted: (req.flags & ProbeFlagBit.DIRECTORY) !== 0 ? "directory" : "file",
    expanded: { count: 0 },
    hasMachineId: (req.flags & ProbeFlagBit.HAS_MACHINE_ID) !== 0,
    allowAbsolute: rooted && (req.flags & ProbeFlagBit.ALLOW_ABSOLUTE) !== 0,
  }
  const paths = decodeProbePaths(req.payload)
  const lazyPaths = host.lazyPaths
  let epochBefore = host.currentNamespaceEpoch()
  let lazyEpochAtLookup = lazyPaths?.epoch ?? 0
  const res = await withDirFd(host, contextKey, opts.dirFd, async (cwd) => {
    if (lazyPaths && !lazyPaths.isEmpty) {
      return probeWithLazyPaths(host, req, cwd, paths, opts, lazyPaths, signal)
    }
    const lazyEpochBefore = lazyPaths?.epoch ?? 0
    const runFast = () =>
      probeAt(host.engine, paths, opts.wanted, {
        caller: req.caller,
        cwd,
        rooted: opts.rooted,
        hasMachineId: opts.hasMachineId,
        allowAbsolute: opts.allowAbsolute,
        expanded: opts.expanded,
      })
    const first = await runFast()
    if (lazyPaths && lazyPaths.epoch !== lazyEpochBefore && probeHasEnoent(first.statuses)) {
      epochBefore = host.currentNamespaceEpoch()
      lazyEpochAtLookup = lazyPaths.epoch
      if (!lazyPaths.isEmpty) {
        return probeWithLazyPaths(host, req, cwd, paths, opts, lazyPaths, signal)
      }
      return runFast()
    }
    return first
  })
  if (!res) return
  const epochAfter = host.currentNamespaceEpoch()
  const lazyChanged =
    lazyPaths !== undefined && lazyPaths.epoch !== lazyEpochAtLookup && probeHasEnoent(res.statuses)
  const cacheable =
    !lazyChanged &&
    res.cacheable &&
    epochBefore === epochAfter &&
    epochAfter !== NAMESPACE_EPOCH_DISABLED
  const dst = host.getPayloadView()
  dst.set(res.statuses, 0)
  host.finishOk(
    BigInt(res.index),
    res.statuses.byteLength,
    cacheable ? ReplyFlagBit.CACHEABLE : 0,
    cacheable ? epochAfter : 0,
  )
}

async function handleRealpath(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
): Promise<void> {
  const dirFd = Number(req.arg0)
  const rooted = (req.flags & ProbeFlagBit.ROOTED) !== 0
  const canonical = await withDirFd(host, contextKey, dirFd, (cwd) =>
    realpathAt(host.engine, req.payload, {
      caller: req.caller,
      cwd,
      rooted,
      allowAbsolute: rooted && (req.flags & ProbeFlagBit.ALLOW_ABSOLUTE) !== 0,
    }),
  )
  if (canonical.byteLength > LANE_PAYLOAD_BYTES) {
    throw new VfsErrnoError(Errno.ENAMETOOLONG, "Resolved realpath exceeds lane payload")
  }
  host.getPayloadView().set(canonical, 0)
  host.finishOk(BigInt(canonical.byteLength), canonical.byteLength)
}

async function handleFchmod(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
): Promise<void> {
  const proc = host.processTable.requireProcess(contextKey)
  const entry = proc.fds.require(Number(req.arg0), FD_RIGHT_STAT, host.descriptors)
  if (entry.ofd.resource.kind !== OfdResourceKind.VFS) {
    throw new VfsErrnoError(Errno.EINVAL, "fchmod requires a VFS file descriptor")
  }
  entry.ofd.pinIo()
  try {
    await fchmodOpenFile(
      host.engine,
      entry.ofd.resource.file,
      Number(req.arg1) & 0o7777,
      req.caller,
    )
    host.finishOk(0n, 0)
  } finally {
    await entry.ofd.unpinIo()
  }
}

async function handleFutimens(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
): Promise<void> {
  const proc = host.processTable.requireProcess(contextKey)
  const entry = proc.fds.require(Number(req.arg0), FD_RIGHT_STAT, host.descriptors)
  if (entry.ofd.resource.kind !== OfdResourceKind.VFS) {
    throw new VfsErrnoError(Errno.EINVAL, "futimens requires a VFS file descriptor")
  }
  const hasAtime = (req.flags & 1) !== 0
  const hasMtime = (req.flags & 2) !== 0
  const unsigned = (req.flags & 4) !== 0
  const decodeTime = (value: bigint) =>
    unsigned ? BigInt.asUintN(64, value) : BigInt.asIntN(64, value)
  entry.ofd.pinIo()
  try {
    await fsetTimesOpenFile(
      host.engine,
      entry.ofd.resource.file,
      {
        ...(hasAtime ? { atimeNs: decodeTime(req.arg1) } : {}),
        ...(hasMtime ? { mtimeNs: decodeTime(req.arg2) } : {}),
      },
      req.caller,
    )
    host.finishOk(0n, 0)
  } finally {
    await entry.ofd.unpinIo()
  }
}

function runStatAtAttempt(
  host: Phase2DispatchHost,
  cwd: RetainedDirRef | undefined,
  req: Phase2OpRequest,
  follow: boolean,
  rooted: boolean,
): Promise<StatAtResult> {
  return statAtWithCacheability(host.engine, req.payload, {
    follow,
    caller: req.caller,
    cwd,
    rooted,
  })
}

async function handleStatAt(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
  signal: AbortSignal,
): Promise<void> {
  const dirFd = Number(req.arg0)
  const follow = (req.flags & StatFlagBit.FOLLOW) !== 0
  const rooted = (req.flags & StatFlagBit.ROOTED) !== 0
  const lazyPaths = host.lazyPaths
  const lazyEpochBefore = lazyPaths?.epoch ?? 0
  let lazyEpochAtLookup = lazyEpochBefore
  let epochBefore = host.currentNamespaceEpoch()
  const outcome = await withDirFd(host, contextKey, dirFd, async (cwd) => {
    let res = await runStatAtAttempt(host, cwd, req, follow, rooted)
    let logicalPath: string | undefined
    if (res.kind === StatAtResultKind.ENOENT && lazyPaths) {
      if (!lazyPaths.isEmpty) {
        logicalPath = await resolveLogicalPathForDir(host.engine, req.payload, cwd, req.caller)
      }
      const retry = await tryMaterializeOrShouldRetry(
        lazyPaths,
        logicalPath,
        lazyEpochBefore,
        signal,
        Errno.EINTR,
      )
      if (retry) {
        if (!host.canAdmit()) return undefined
        epochBefore = host.currentNamespaceEpoch()
        lazyEpochAtLookup = lazyPaths.epoch
        res = await runStatAtAttempt(host, cwd, req, follow, rooted)
      }
    }
    return { res, logicalPath }
  })
  if (!outcome) return
  const { res, logicalPath } = outcome
  const epochAfter = host.currentNamespaceEpoch()
  const lazyChanged = lazyPaths !== undefined && lazyPaths.epoch !== lazyEpochAtLookup
  const unresolvedWhileLazy =
    res.kind === StatAtResultKind.ENOENT &&
    lazyPaths !== undefined &&
    !lazyPaths.isEmpty &&
    logicalPath === undefined
  const stillLazy =
    res.kind === StatAtResultKind.ENOENT &&
    lazyPaths !== undefined &&
    (unresolvedWhileLazy ||
      (logicalPath !== undefined && lazyPaths.match(logicalPath) !== undefined))
  const cacheable =
    !stillLazy &&
    !lazyChanged &&
    res.cacheable &&
    epochBefore === epochAfter &&
    epochAfter !== NAMESPACE_EPOCH_DISABLED
  let replyFlags = cacheable ? ReplyFlagBit.CACHEABLE : 0
  if (res.kind === StatAtResultKind.ENOENT) {
    if (res.parentExists) replyFlags |= ReplyFlagBit.PARENT_EXISTS
    host.finishError(Errno.ENOENT, replyFlags, cacheable ? epochAfter : 0)
    return
  }
  const len = encodePathStat(res.stat, host.getPayloadView())
  host.finishOk(0n, len, replyFlags, cacheable ? epochAfter : 0)
}

async function handleMkdirAt(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
): Promise<void> {
  if (rootOnly(req.payload)) throw new VfsErrnoError(Errno.EEXIST, "Cannot mutate root entry")
  const mode = Number(req.arg1) & 0o7777
  await withParentAt(host, contextKey, req, req.payload, (parent) =>
    parent.parentRoot.mkdir(parent.leaf, { mode }),
  )
  host.finishOk(0n, 0)
}

async function handleMkfifoAt(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
): Promise<void> {
  const confined = (req.flags & StatFlagBit.ROOTED) === 0
  const created = await withDirFd(host, contextKey, Number(req.arg0), (cwd) =>
    host.engine.createFifoNode(req.payload, req.caller, cwd, confined, Number(req.arg1) & 0o7777),
  )
  host.finishOk(created.ino, 0)
}

async function handleUnlinkAt(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
): Promise<void> {
  if (rootOnly(req.payload)) throw new VfsErrnoError(Errno.EISDIR, "Cannot mutate root entry")
  await withParentAt(host, contextKey, req, req.payload, async (parent) => {
    if (parent.trailingSlash) {
      throw new VfsErrnoError(Errno.ENOTDIR, "Cannot unlink path with trailing slash")
    }
    if (!(await parent.parentRoot.unlink(parent.leaf))) {
      throw new VfsErrnoError(Errno.ENOENT, "Entry does not exist")
    }
  })
  host.finishOk(0n, 0)
}

async function handleRmdirAt(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
): Promise<void> {
  if (rootOnly(req.payload)) throw new VfsErrnoError(Errno.EBUSY, "Cannot mutate root entry")
  await withParentAt(host, contextKey, req, req.payload, (parent) =>
    parent.parentRoot.rmdir(parent.leaf),
  )
  host.finishOk(0n, 0)
}

async function handleRenameAt(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
): Promise<void> {
  const noReplace = (req.flags & RenameFlagBit.NOREPLACE) !== 0
  const exchange = (req.flags & RenameFlagBit.EXCHANGE) !== 0
  await withParentPair(host, contextKey, req, async (from, to) => {
    await validateRenameTrailingSlash(from, to)
    await to.parentRoot.renameFrom(from.parentRoot, from.leaf, to.leaf, { noReplace, exchange })
  })
  host.finishOk(0n, 0)
}

async function handleLinkAt(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
): Promise<void> {
  await withParentPair(
    host,
    contextKey,
    req,
    async (from, to) => {
      if (to.trailingSlash) await refuseSlashedNewName(to)
      if (from.trailingSlash) await refuseDirectoryLink(to)
      await to.parentRoot.linkFrom(from.parentRoot, from.leaf, to.leaf)
    },
    lookUpLinkSource,
  )
  host.finishOk(0n, 0)
}

/**
 * As Linux's `do_linkat`, the source is looked up before the new name: a missing one is ENOENT,
 * and one ending in '/' follows a final symlink and must be a directory.
 */
async function lookUpLinkSource(from: ParentAt): Promise<void> {
  const stat = await from.parentRoot.stat(from.leaf, { follow: from.trailingSlash })
  if (from.trailingSlash && stat.kind !== NodeKinds.DIRECTORY) {
    throw new VfsErrnoError(Errno.ENOTDIR, "Trailing slash requires a directory")
  }
}

/**
 * A source ending in '/' named a directory, which has no hard links. As on Linux, an existing new
 * name is EEXIST before the link is refused EPERM.
 */
async function refuseDirectoryLink(to: ParentAt): Promise<never> {
  const exists = await to.parentRoot.stat(to.leaf, { follow: false }).then(
    () => true,
    (error: unknown) => {
      if (isVfsErrnoError(error) && error.errno === Errno.ENOENT) return false
      throw error
    },
  )
  if (exists) throw new VfsErrnoError(Errno.EEXIST, "File exists")
  throw new VfsErrnoError(Errno.EPERM, "Hard links to directories are not allowed")
}

async function handleSymlinkAt(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
): Promise<void> {
  const [target, linkPath] = decodeTwoPaths(req.payload)
  await withParentAt(host, contextKey, req, linkPath, async (parent) => {
    if (parent.trailingSlash) await refuseSlashedNewName(parent)
    await parent.parentRoot.symlink(target, parent.leaf)
  })
  host.finishOk(0n, 0)
}

async function handleReadlinkAt(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
): Promise<void> {
  const dirFd = Number(req.arg0)
  const rooted = (req.flags & StatFlagBit.ROOTED) !== 0
  const epochBefore = host.currentNamespaceEpoch()
  const res =
    req.payload.byteLength === 0
      ? await readlinkDescription(host, contextKey, dirFd, req)
      : await withDirFd(host, contextKey, dirFd, (cwd) =>
          readlinkAt(host.engine, req.payload, { caller: req.caller, cwd, rooted }),
        )
  if (res.target.byteLength > LANE_PAYLOAD_BYTES) {
    throw new VfsErrnoError(Errno.ENAMETOOLONG, "Symlink target exceeds lane payload")
  }
  const epochAfter = host.currentNamespaceEpoch()
  const cacheable =
    res.cacheable && epochBefore === epochAfter && epochAfter !== NAMESPACE_EPOCH_DISABLED
  host.getPayloadView().set(res.target, 0)
  const flags =
    (cacheable ? ReplyFlagBit.CACHEABLE : 0) | (res.magicLink ? ReplyFlagBit.MAGIC_LINK : 0)
  host.finishOk(
    BigInt(res.target.byteLength),
    res.target.byteLength,
    flags,
    cacheable ? epochAfter : 0,
  )
}

/**
 * As Linux's `readlinkat` with an empty path: the link a path-only descriptor names, and ENOENT for
 * any other descriptor, which names no symbolic link.
 */
async function readlinkDescription(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  dirFd: number,
  req: Phase2OpRequest,
): Promise<LinkTarget> {
  if (dirFd < 0) throw new VfsErrnoError(Errno.ENOENT, "Empty path names no symbolic link")
  const proc = host.processTable.requireProcess(contextKey)
  const { ofd } = proc.fds.requireNaming(dirFd, FD_RIGHT_STAT, host.descriptors)
  const resource = ofd.resource
  if (resource.kind !== OfdResourceKind.PATH || resource.file.nodeKind !== NodeKinds.SYMLINK) {
    throw new VfsErrnoError(Errno.ENOENT, "Descriptor names no symbolic link")
  }
  ofd.pinIo()
  try {
    return await readlinkOpenFile(host.engine, resource.file, req.caller)
  } finally {
    await ofd.unpinIo()
  }
}

const SLASH = 0x2f
function rootOnly(path: Uint8Array): boolean {
  return path[0] === SLASH && path.every((byte) => byte === SLASH)
}

function isSelfOrRootPath(rawPath: Uint8Array): boolean {
  if (rawPath.byteLength === 0) return false
  const parsed = parseBytePath(rawPath)
  if (parsed.components.length === 0) return true
  const last = parsed.components[parsed.components.length - 1]!
  return isDot(last) || isDotDot(last)
}

async function handleChmodAt(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
): Promise<void> {
  const mode = Number(req.arg1) & 0o7777
  if (isSelfOrRootPath(req.payload)) {
    const rooted = (req.flags & StatFlagBit.ROOTED) !== 0
    await withDirFd(host, contextKey, Number(req.arg0), (cwd) =>
      chmodDirAt(host.engine, req.payload, mode, req.caller, cwd, rooted),
    )
    host.finishOk(0n, 0)
    return
  }
  await withParentAt(host, contextKey, req, req.payload, async (parent) => {
    await parent.parentRoot.chmod(mutationLeaf(parent), mode)
  })
  host.finishOk(0n, 0)
}

async function handleSetTimesAt(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
): Promise<void> {
  const follow = (req.flags & StatFlagBit.FOLLOW) !== 0
  const hasAtime = (req.flags & (1 << 2)) !== 0
  const hasMtime = (req.flags & (1 << 3)) !== 0
  const unsigned = (req.flags & (1 << 4)) !== 0
  const decodeTime = (value: bigint) =>
    unsigned ? BigInt.asUintN(64, value) : BigInt.asIntN(64, value)
  const times = {
    ...(hasAtime ? { atimeNs: decodeTime(req.arg1) } : {}),
    ...(hasMtime ? { mtimeNs: decodeTime(req.arg2) } : {}),
  }
  if (isSelfOrRootPath(req.payload)) {
    const rooted = (req.flags & StatFlagBit.ROOTED) !== 0
    await withDirFd(host, contextKey, Number(req.arg0), (cwd) =>
      setTimesDirAt(host.engine, req.payload, times, req.caller, cwd, rooted),
    )
    host.finishOk(0n, 0)
    return
  }
  await withParentAt(host, contextKey, req, req.payload, async (parent) => {
    // A trailing slash names the directory the final link reaches, as path resolution does.
    await parent.parentRoot.setTimes(mutationLeaf(parent), times, { follow })
  })
  host.finishOk(0n, 0)
}

async function handleTruncateAt(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
  signal: AbortSignal,
): Promise<void> {
  const known = FtruncateFlagBit.GROW_ONLY | FtruncateFlagBit.ROOTED | FtruncateFlagBit.EMPTY_PATH
  if ((req.flags & ~known) !== 0) {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid truncate_at flags")
  }
  const dirFd = Number(req.arg0)
  const size = req.arg1
  const rooted = (req.flags & FtruncateFlagBit.ROOTED) !== 0
  const growOnly = (req.flags & FtruncateFlagBit.GROW_ONLY) !== 0
  if ((req.flags & FtruncateFlagBit.EMPTY_PATH) !== 0) {
    await truncateDescriptorInode(host, contextKey, req, growOnly)
    return
  }
  const truncate = size === 0n && !growOnly
  const file = await withDirFd(host, contextKey, dirFd, async (cwd) => {
    const ops = host.engine.wasiOpsHost()
    await refuseNonRegularTruncate(ops, req.payload, ops.policyFor(req.caller, true, cwd, rooted))
    return withPendingContent(
      host.engine,
      host.lazyPaths,
      signal,
      Errno.EINTR,
      () =>
        ops.openUnder(
          req.payload,
          { access: OpenAccess.WRITE, truncate },
          ops.policyFor(req.caller, true, cwd, rooted),
        ),
      host.downloads,
    )
  })
  try {
    if (!truncate) await file.truncate(size, growOnly ? { growOnly: true } : undefined)
  } finally {
    // truncate(2) opens no descriptor, so the caller's record locks stay.
    await file.close({ skipPosixRelease: true })
  }
  host.finishOk(0n, 0)
}

/** `TRUNCATE_AT` with `EMPTY_PATH`: the inode descriptor `arg0` refers to, whatever its access. */
async function truncateDescriptorInode(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
  growOnly: boolean,
): Promise<void> {
  if (req.payload.byteLength !== 0) {
    throw new VfsErrnoError(Errno.EINVAL, "An empty-path truncate takes no path")
  }
  const proc = host.processTable.requireProcess(contextKey)
  const entry = proc.fds.require(Number(req.arg0), FD_RIGHT_STAT, host.descriptors)
  if (entry.ofd.resource.kind !== OfdResourceKind.VFS) {
    throw new VfsErrnoError(Errno.EINVAL, "Only a regular file can be truncated")
  }
  entry.ofd.pinIo()
  try {
    await truncateOpenFile(host.engine, entry.ofd.resource.file, req.arg1, growOnly, req.caller)
  } finally {
    await entry.ofd.unpinIo()
  }
  host.finishOk(0n, 0)
}

/**
 * As Linux's `vfs_truncate`: a target that is neither a regular file nor a directory fails
 * `EINVAL` before any permission check, and is never opened. A directory keeps open's `EISDIR`.
 */
async function refuseNonRegularTruncate(
  ops: WasiEngineHost,
  rawPath: Uint8Array,
  policy: ResolvePolicy,
): Promise<void> {
  const target = await ops.resolve(rawPath, policy)
  if (target.kind !== "existing") return
  const kind = target.inode.kind
  if (kind === NodeKinds.FILE || kind === NodeKinds.DIRECTORY) return
  throw new VfsErrnoError(Errno.EINVAL, "Only a regular file can be truncated")
}

/** `ACCESS_AT` with `EMPTY_PATH`: the inode descriptor `arg0` refers to, whatever its access. A
 * description with no inode (a pipe, socket or terminal end) is the caller's own, mode `0600`. */
async function accessDescriptorInode(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
  amode: number,
): Promise<void> {
  if (req.payload.byteLength !== 0) {
    throw new VfsErrnoError(Errno.EINVAL, "An empty-path access takes no path")
  }
  const proc = host.processTable.requireProcess(contextKey)
  // `faccessat(fd, "", AT_EMPTY_PATH)` reaches the inode a path-only descriptor names too.
  const { ofd } = proc.fds.requireNaming(Number(req.arg0), FD_RIGHT_STAT, host.descriptors)
  const file = statedFile(ofd.resource)
  if (!file) {
    if ((amode & ACCESS_EXEC) !== 0) throw new VfsErrnoError(Errno.EACCES, "Permission denied")
    host.finishOk(0n, 0)
    return
  }
  ofd.pinIo()
  try {
    const res = await accessOpenFile(host.engine, file, amode, req.caller)
    if (!host.canAdmit()) return
    host.finishOk(res.isDirectory ? 1n : 0n, 0)
  } finally {
    await ofd.unpinIo()
  }
}

/**
 * Runs a path lookup and, when it misses with `ENOENT` on a lazily populated path, materializes the
 * path and runs the lookup once more. Returns `undefined` when the request may no longer finish.
 */
async function retryOnLazyMiss<T>(
  host: Phase2DispatchHost,
  cwd: RetainedDirRef | undefined,
  req: Phase2OpRequest,
  signal: AbortSignal,
  lookup: () => Promise<T>,
): Promise<T | undefined> {
  const lazyPaths = host.lazyPaths
  const lazyEpochBefore = lazyPaths?.epoch ?? 0
  try {
    return await lookup()
  } catch (error) {
    if (!lazyPaths || !isVfsErrnoError(error) || error.errno !== Errno.ENOENT) throw error
    const logicalPath = lazyPaths.isEmpty
      ? undefined
      : await resolveLogicalPathForDir(host.engine, req.payload, cwd, req.caller)
    const retry = await tryMaterializeOrShouldRetry(
      lazyPaths,
      logicalPath,
      lazyEpochBefore,
      signal,
      Errno.EINTR,
    )
    if (!retry) throw error
  }
  if (!host.canAdmit()) return undefined
  return lookup()
}

async function handleAccessAt(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
  signal: AbortSignal,
): Promise<void> {
  const known = StatFlagBit.FOLLOW | StatFlagBit.ROOTED | StatFlagBit.EMPTY_PATH
  if ((req.flags & ~known) !== 0) {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid access_at flags")
  }
  const dirFd = Number(req.arg0)
  const amode = Number(req.arg1)
  if (!Number.isInteger(amode) || (amode & ~7) !== 0) {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid access mode")
  }
  if ((req.flags & StatFlagBit.EMPTY_PATH) !== 0) {
    await accessDescriptorInode(host, contextKey, req, amode)
    return
  }
  const options = {
    follow: (req.flags & StatFlagBit.FOLLOW) !== 0,
    caller: req.caller,
    rooted: (req.flags & StatFlagBit.ROOTED) !== 0,
  }
  const resolved = await withDirFd(host, contextKey, dirFd, (cwd) =>
    retryOnLazyMiss(host, cwd, req, signal, () =>
      accessAt(host.engine, req.payload, amode, { ...options, cwd }),
    ),
  )
  if (!resolved) return
  host.finishOk(resolved.isDirectory ? 1n : 0n, 0)
}

async function handleStatfsAt(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
  signal: AbortSignal,
): Promise<void> {
  const known = StatFlagBit.FOLLOW | StatFlagBit.ROOTED | StatFlagBit.EMPTY_PATH
  if ((req.flags & ~known) !== 0) {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid statfs_at flags")
  }
  const status =
    (req.flags & StatFlagBit.EMPTY_PATH) !== 0
      ? await statfsDescriptor(host, contextKey, req)
      : await withDirFd(host, contextKey, Number(req.arg0), (cwd) =>
          retryOnLazyMiss(host, cwd, req, signal, () =>
            statfsAt(host.engine, req.payload, {
              follow: (req.flags & StatFlagBit.FOLLOW) !== 0,
              caller: req.caller,
              cwd,
              rooted: (req.flags & StatFlagBit.ROOTED) !== 0,
            }),
          ),
        )
  if (status === undefined || !host.canAdmit()) return
  host.finishOk(0n, encodeStatfs(status, host.getPayloadView()))
}

/** `STATFS_AT` with `EMPTY_PATH`: the filesystem the description descriptor `arg0` holds is on. */
async function statfsDescriptor(
  host: Phase2DispatchHost,
  contextKey: ContextKey,
  req: Phase2OpRequest,
): Promise<FilesystemStatus> {
  if (req.payload.byteLength !== 0) {
    throw new VfsErrnoError(Errno.EINVAL, "An empty-path statfs takes no path")
  }
  const proc = host.processTable.requireProcess(contextKey)
  // As Linux allows `fstatfs` on an `O_PATH` file, a path-only slot names its inode here.
  const { ofd } = proc.fds.requireNaming(Number(req.arg0), FD_RIGHT_STAT, host.descriptors)
  const file = statedFile(ofd.resource)
  if (!file) return descriptionStatfs(ofd.resource)
  ofd.pinIo()
  try {
    return await statfsOpenFile(host.engine, file)
  } finally {
    await ofd.unpinIo()
  }
}
