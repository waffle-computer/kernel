import { requireContent } from "./shared/pending.js"
import { authorizeMutation } from "./mutation-authority.js"
import { clampDirPageLimit, joinPathComponents } from "./bytes.js"
import type { VfsEngine } from "./engine.js"
import {
  admitDriverDescription,
  reconstructCanonicalDirPath,
  resolveOrCreateOpenTarget,
  retainReopenResources,
  validateOpenTarget,
  type DescriptionAdmission,
  type ExistingTarget,
  type MountNode,
  type OpenTruncation,
  type ResolvePolicy,
  type RetainedDirRef,
  type ExpandedNames,
  type FollowedLink,
  type WalkStop,
  type WasiEngineHost,
} from "./engine-helpers.js"
import { Errno, VfsErrnoError, isVfsErrnoError } from "./errno.js"
import { namesSyntheticFile } from "./synthetic-file-path.js"
import { retainWalkedInode, useWalkedInode, vanishedIfGone } from "./walk-retry.js"
import { toPathStat, type VfsOpenFile } from "./ofd.js"
import {
  ACCESS_READ,
  assertOwnerOrRoot,
  assertWritableMount,
  checkInodeAccess,
  normalizeChmodMode,
} from "./permissions.js"
import { statfsFlags, type FilesystemStatus } from "./kernel/statfs.js"
import { ProbeStatus } from "./transport/lane-layout.js"
import {
  WatchChangeKind,
  MutationKind,
  ROOT_CALLER,
  PATH_MAX,
  SYMLOOP_MAX,
  type CallerContext,
  type DirectoryPage,
  type FilesystemDriver,
  type InodeId,
  type InodeRecord,
  type MountFlags,
  type OpenOptions,
  type PathStat,
  DriverKind,
} from "./types.js"
import { NodeKinds } from "../core/node-kinds.js"
import { OpenAccess } from "../core/open-access.js"
import { isVirtualLocaltimeRecord } from "./shared/virtual-localtime.js"
import { WalkTrail } from "./shared/walk-trail.js"

const DOT_BYTES = new Uint8Array([0x2e])

const SLASH = 0x2f

/**
 * Reopen `source`'s live inode as a fresh independent OFD (offset 0, independent flags).
 * `admit` runs once the inode and mount allow the open, as Linux's `may_open` decides, and before
 * any description exists or truncation happens; it may refuse the reopen on other grounds.
 */
export async function reopenOpenFile(
  engine: VfsEngine,
  source: VfsOpenFile,
  options: OpenOptions,
  caller: CallerContext = ROOT_CALLER,
  admit?: () => void,
): Promise<VfsOpenFile> {
  if (options.create || options.exclusive) {
    throw new VfsErrnoError(Errno.EINVAL, "Cannot create or exclusive-open an existing fd")
  }
  const host = engine.wasiOpsHost()
  const mount = host.getMount(source.mountId)
  if (!mount) throw new VfsErrnoError(Errno.ENOENT, "Mount is no longer active")
  const virtualInode = source.virtualInode
  if (virtualInode) {
    if (options.access === OpenAccess.PATH) {
      if (options.directory && virtualInode.kind !== NodeKinds.DIRECTORY) {
        throw new VfsErrnoError(Errno.ENOTDIR, "O_DIRECTORY requires a directory target")
      }
    } else {
      validateOpenTarget({
        inode: virtualInode,
        mountFlags: mount.flags,
        createdNow: false,
        options,
        caller,
      })
    }
    admit?.()
    host.retainMountRef(mount.id)
    return host.createOfd(mount, virtualInode, options, caller, undefined)
  }
  const inode = await mount.driver.getattr(caller, source.inode)
  validateOpenTarget({ inode, mountFlags: mount.flags, createdNow: false, options, caller })
  admit?.()
  if (!options.truncate && options.access !== OpenAccess.PATH)
    requireContent(inode, mount.driver.kind)
  host.retainMountRef(mount.id)
  await retainReopenResources(mount, inode, () => host.releaseMountRef(mount.id))
  const admission = admitDriverDescription(mount.driver, caller, inode.ino, options)
  if (admission) await awaitReopenAdmission(admission.admitted, host, mount, inode)
  const file = host.createOfd(mount, inode, options, caller, admission?.access)
  if (!options.truncate || inode.kind !== NodeKinds.FILE) return file
  return host.truncateOpened(file, { mount, inode, caller })
}

/** Wait for a reopen's `openDescription`; a refusal drops the reopen's references. */
async function awaitReopenAdmission(
  admitted: Promise<void>,
  host: WasiEngineHost,
  mount: MountNode,
  inode: InodeRecord,
): Promise<void> {
  try {
    await admitted
  } catch (err) {
    mount.driver.releaseOpen(inode.ino)
    await host.releaseMountRef(mount.id)
    throw err
  }
}

/**
 * `truncate(2)` of a name that reaches `source`'s inode, such as `/proc/self/fd/N`. As Linux's
 * `vfs_truncate`, a directory is EISDIR and any other non-regular file EINVAL; then the inode's
 * write permission decides, not `source`'s access mode. The inode is reopened inside the engine
 * only, so no process descriptor is taken or closed and the caller's record locks stay.
 */
export async function truncateOpenFile(
  engine: VfsEngine,
  source: VfsOpenFile,
  size: bigint,
  growOnly: boolean,
  caller: CallerContext = ROOT_CALLER,
): Promise<void> {
  const mount = requireMount(engine.wasiOpsHost(), source.mountId)
  const inode = source.virtualInode ?? (await mount.driver.getattr(caller, source.inode))
  if (inode.kind === NodeKinds.DIRECTORY) {
    throw new VfsErrnoError(Errno.EISDIR, "Cannot truncate a directory")
  }
  if (inode.kind !== NodeKinds.FILE) {
    throw new VfsErrnoError(Errno.EINVAL, "Only a regular file can be truncated")
  }
  const truncate = size === 0n && !growOnly
  const file = await reopenOpenFile(engine, source, { access: OpenAccess.WRITE, truncate }, caller)
  try {
    if (!truncate) await file.truncate(size, growOnly ? { growOnly: true } : undefined)
  } finally {
    await file.close({ skipPosixRelease: true })
  }
}

export const StatAtResultKind = {
  STAT: "stat",
  ENOENT: "enoent",
} as const

export type StatAtResult =
  | {
      readonly kind: typeof StatAtResultKind.STAT
      readonly stat: PathStat
      readonly cacheable: boolean
    }
  | {
      readonly kind: typeof StatAtResultKind.ENOENT
      readonly parentExists: boolean
      readonly cacheable: boolean
    }

/** Resolve and stat relative to an optional directory ref, reporting parent existence on ENOENT. */
export async function statAtWithCacheability(
  engine: VfsEngine,
  rawPath: Uint8Array,
  options: {
    readonly follow?: boolean
    readonly caller?: CallerContext
    readonly cwd?: RetainedDirRef
    readonly rooted?: boolean
    readonly onMissing?: (stop: WalkStop) => void
    /** Receives every link followed on the way. */
    readonly followed?: FollowedLink[]
    readonly expanded?: ExpandedNames
  } = {},
): Promise<StatAtResult> {
  const host = engine.wasiOpsHost()
  const caller = options.caller ?? ROOT_CALLER
  let cacheable = true
  const onMountVisit = (kind: FilesystemDriver["kind"]): void => {
    if (kind !== DriverKind.TMPFS && kind !== DriverKind.DISKFS) cacheable = false
  }
  const policy = {
    ...host.policyFor(caller, options.follow ?? true, options.cwd, options.rooted ?? true),
    allowMissingLeaf: true,
    onMountVisit,
    onMissing: options.onMissing,
    followed: options.followed,
    expanded: options.expanded,
  }
  try {
    const target = await host.resolve(rawPath, policy)
    if (target.kind === "missing") {
      return { kind: StatAtResultKind.ENOENT, parentExists: true, cacheable }
    }
    if (isVirtualLocaltimeRecord(target.inode)) cacheable = false
    return {
      kind: StatAtResultKind.STAT,
      stat: toPathStat(target.inode, target.entryVersion),
      cacheable,
    }
  } catch (err) {
    if (isVfsErrnoError(err) && err.errno === Errno.ENOENT) {
      return { kind: StatAtResultKind.ENOENT, parentExists: false, cacheable }
    }
    throw err
  }
}

export interface AccessAtResult {
  readonly isDirectory: boolean
}

/** Check effective access permissions relative to an optional directory ref. */
export async function accessAt(
  engine: VfsEngine,
  rawPath: Uint8Array,
  amode: number,
  options: {
    readonly follow?: boolean
    readonly caller?: CallerContext
    readonly cwd?: RetainedDirRef
    readonly rooted?: boolean
    /** Receives every link followed on the way. */
    readonly followed?: FollowedLink[]
  } = {},
): Promise<AccessAtResult> {
  if (!Number.isInteger(amode) || (amode & ~7) !== 0) {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid access mode")
  }
  const host = engine.wasiOpsHost()
  const caller = options.caller ?? ROOT_CALLER
  const policy = host.policyFor(caller, options.follow ?? true, options.cwd, options.rooted ?? true)
  const { followed } = options
  const target = await host.resolve(rawPath, { ...policy, allowMissingLeaf: false, followed })
  if (target.kind === "missing") throw new VfsErrnoError(Errno.ENOENT, "Path does not exist")
  if (amode !== 0) checkAccess(caller, target.inode, amode, target.mount.flags)
  return { isDirectory: target.inode.kind === NodeKinds.DIRECTORY }
}

/** `access` of the inode an open file names, as a path to it would check it. */
export async function accessOpenFile(
  engine: VfsEngine,
  file: VfsOpenFile,
  amode: number,
  caller: CallerContext,
): Promise<AccessAtResult> {
  const host = engine.wasiOpsHost()
  const mount = requireMount(host, file.mountId)
  const inode = file.virtualInode ?? (await mount.driver.getattr(caller, file.inode))
  if (amode !== 0) checkAccess(caller, inode, amode, mount.flags)
  return { isDirectory: inode.kind === NodeKinds.DIRECTORY }
}

/** `statfs` of the filesystem a path names an inode of, as Linux's `user_statfs`. */
export async function statfsAt(
  engine: VfsEngine,
  rawPath: Uint8Array,
  options: {
    readonly follow: boolean
    readonly caller: CallerContext
    readonly cwd: RetainedDirRef | undefined
    readonly rooted: boolean
    /** Receives every link followed on the way. */
    readonly followed?: FollowedLink[]
  },
): Promise<FilesystemStatus> {
  const host = engine.wasiOpsHost()
  const policy = host.policyFor(options.caller, options.follow, options.cwd, options.rooted)
  const { followed } = options
  const target = await host.resolve(rawPath, { ...policy, allowMissingLeaf: false, followed })
  if (target.kind === "missing") throw new VfsErrnoError(Errno.ENOENT, "Path does not exist")
  const statIno = isVirtualLocaltimeRecord(target.inode) ? target.mount.rootInode : target.inode.ino
  return mountStatfs(target.mount, statIno)
}

/** `statfs` of the filesystem an open file's inode is on, as Linux's `fd_statfs`. */
export function statfsOpenFile(engine: VfsEngine, file: VfsOpenFile): Promise<FilesystemStatus> {
  const mount = requireMount(engine.wasiOpsHost(), file.mountId)
  const statIno = file.virtualInode ? mount.rootInode : file.inode
  return mountStatfs(mount, statIno)
}

/** The driver's usage of `inode`'s filesystem, the driver's device as its id and the mount's flags. */
async function mountStatfs(mount: MountNode, inode: InodeId): Promise<FilesystemStatus> {
  const driver = mount.driver
  if (!driver.statfs) throw new VfsErrnoError(Errno.ENOSYS, "The filesystem reports no statistics")
  const usage = await driver.statfs(inode)
  return { usage, fsid: driver.devId, flags: statfsFlags(mount.flags) }
}

/** A device accepts writes on a read-only mount: writing it changes no stored file. */
function checkAccess(
  caller: CallerContext,
  inode: InodeRecord,
  amode: number,
  flags: MountFlags,
): void {
  const effectiveFlags = inode.kind === NodeKinds.DEVICE ? { ...flags, readOnly: false } : flags
  checkInodeAccess(caller, inode, amode, effectiveFlags)
}

export interface ProbeAtResult {
  readonly index: number
  readonly statuses: Uint8Array
  readonly cacheable: boolean
}

/** Most paths one probe takes. */
export const MAX_PROBE_PATHS = 64

/**
 * Most names the walks of one probe may take, links expanded: what the paths themselves can hold.
 * So one pass over paths without links stays below it, and one request costs little more than one
 * path can. Links lead past it, and so do paths looked up again after a lazy path was fetched.
 */
const MAX_PROBE_NAMES = (MAX_PROBE_PATHS * PATH_MAX) / 2

/**
 * Batched path probe evaluating up to 64 candidate paths in one owner turn. Fails with `ELOOP`
 * once the paths expand to too many names, counted in `expanded` across the calls that answer one
 * request. That is checked before the next path: the one that goes over is finished and can match.
 */
export async function probeAt(
  engine: VfsEngine,
  paths: readonly Uint8Array[],
  wanted: "file" | "directory",
  options: {
    readonly caller?: CallerContext
    readonly cwd?: RetainedDirRef
    readonly allowAbsolute?: boolean
    readonly rooted?: boolean
    /** The root has a machine ID, so it serves `/etc/machine-id` (core/synthetic-files.ts). */
    readonly hasMachineId?: boolean
    readonly expanded?: ExpandedNames
    /** Receives every link followed on the way to the last path walked. */
    readonly followed?: FollowedLink[]
  } = {},
): Promise<ProbeAtResult> {
  const expanded = options.expanded ?? { count: 0 }
  const statuses = new Uint8Array(paths.length)
  let allCacheable = true
  let matched = -1
  for (let i = 0; i < paths.length; i++) {
    if (expanded.count > MAX_PROBE_NAMES) {
      throw new VfsErrnoError(Errno.ELOOP, "The probed paths expand too far")
    }
    const path = paths[i]!
    const scope =
      options.allowAbsolute && path[0] === SLASH ? { ...options, cwd: undefined } : options
    const res = await probeSinglePath(engine, path, scope, expanded)
    if (!res.cacheable) allCacheable = false
    statuses[i] = res.status
    const isHit =
      (wanted === NodeKinds.FILE && res.status === ProbeStatus.FILE) ||
      (wanted === NodeKinds.DIRECTORY && res.status === ProbeStatus.DIRECTORY)
    if (isHit) {
      matched = i
      return { index: matched, statuses: statuses.subarray(0, i + 1), cacheable: allCacheable }
    }
  }
  return { index: matched, statuses, cacheable: allCacheable }
}

async function probeSinglePath(
  engine: VfsEngine,
  path: Uint8Array,
  options: {
    readonly caller?: CallerContext
    readonly cwd?: RetainedDirRef
    readonly allowAbsolute?: boolean
    readonly rooted?: boolean
    readonly hasMachineId?: boolean
    readonly followed?: FollowedLink[]
  },
  expanded: ExpandedNames,
): Promise<{ readonly status: number; readonly cacheable: boolean }> {
  if (
    path.byteLength === 0 ||
    (!options.allowAbsolute && options.cwd !== undefined && path[0] === SLASH)
  ) {
    return { status: ProbeStatus.ERROR, cacheable: true }
  }
  let missing: WalkStop | undefined
  const onMissing = (stop: WalkStop): void => {
    missing = stop
  }
  try {
    const res = await statAtWithCacheability(engine, path, {
      ...options,
      follow: true,
      onMissing,
      expanded,
    })
    if (res.kind === StatAtResultKind.ENOENT) {
      const status = await missingPathStatus(engine, missing, options, expanded)
      return { status, cacheable: res.cacheable }
    }
    if (res.stat.kind === NodeKinds.FILE)
      return { status: ProbeStatus.FILE, cacheable: res.cacheable }
    if (res.stat.kind === NodeKinds.DIRECTORY) {
      return { status: ProbeStatus.DIRECTORY, cacheable: res.cacheable }
    }
    return { status: ProbeStatus.OTHER, cacheable: res.cacheable }
  } catch {
    return { status: ProbeStatus.ERROR, cacheable: false }
  }
}

/**
 * A missing path naming a served synthetic `/etc` file is a file whatever kind is wanted: the
 * client caches each status by path for both kinds of query.
 */
async function missingPathStatus(
  engine: VfsEngine,
  stop: WalkStop | undefined,
  options: { readonly caller?: CallerContext; readonly hasMachineId?: boolean },
  expanded: ExpandedNames,
): Promise<number> {
  if (!stop) return ProbeStatus.ENOENT
  const caller = options.caller ?? ROOT_CALLER
  const hasMachineId = options.hasMachineId === true
  const host = engine.wasiOpsHost()
  const served = await namesSyntheticFile(host, stop, caller, hasMachineId, expanded)
  return served ? ProbeStatus.FILE : ProbeStatus.ENOENT
}

/** Open a file or directory relative to an optional directory ref with rooted/confined semantics. */
export async function openAtDir(
  engine: VfsEngine,
  rawPath: Uint8Array,
  options: OpenOptions,
  context: {
    readonly caller?: CallerContext
    readonly cwd?: RetainedDirRef
    readonly rooted?: boolean
    /** Receives every link followed on the way. */
    readonly followed?: FollowedLink[]
  } = {},
): Promise<VfsOpenFile> {
  const host = engine.wasiOpsHost()
  const caller = context.caller ?? ROOT_CALLER
  const policy = host.policyFor(caller, !options.noFollow, context.cwd, context.rooted ?? true)
  return host.openUnder(rawPath, options, { ...policy, followed: context.followed })
}

/** What an ordinary open reached, and the truncation an `O_TRUNC` open still owes. */
export interface OpenedTarget {
  readonly file: VfsOpenFile
  readonly pendingTruncate?: OpenTruncation
}

/**
 * Open what `rawPath` names, creating it for `O_CREAT`: the walk, the driver's admission of the
 * description and the mount and inode references the description holds. The truncation an
 * `O_TRUNC` open asks for is the caller's to run.
 */
export async function openTarget(
  host: WasiEngineHost,
  rawPath: Uint8Array,
  options: OpenOptions,
  policy: ResolvePolicy,
  assertLive?: () => Promise<void>,
): Promise<OpenedTarget> {
  // Revalidate rooted capability liveness inside the commit turn BEFORE any open or truncate.
  if (assertLive) await assertLive()
  const { target, createdNow } = await resolveOpenTarget(host, rawPath, options, policy, assertLive)
  validateOpenTarget({
    inode: target.inode,
    mountFlags: target.mount.flags,
    createdNow,
    options,
    caller: policy.caller,
  })
  if (!options.truncate && options.access !== OpenAccess.PATH)
    requireContent(target.inode, target.mount.driver.kind)
  // Pin mount and inode refs BEFORE awaiting async getattr or serialized O_TRUNC.
  host.retainMountRef(target.mount.id)
  let inodeRetained = false
  let admission: DescriptionAdmission | undefined
  try {
    retainWalkedInode(target.mount.driver, target.inode)
    inodeRetained = true
    if (!options.create) {
      await useWalkedInode(target.mount.driver.getattr(policy.caller, target.inode.ino))
    }
    admission = admitDriverDescription(
      target.mount.driver,
      policy.caller,
      target.inode.ino,
      options,
    )
    if (admission) await admission.admitted
  } catch (err) {
    if (inodeRetained) target.mount.driver.releaseOpen(target.inode.ino)
    await host.releaseMountRef(target.mount.id)
    // A driver that opens its file by name, as a host directory does, finds the walked inode
    // gone once a rename replaces it; like `getattr`'s, that ENOENT walks the path again.
    throw admission && !options.create ? vanishedIfGone(err) : err
  }
  const file = host.createOfd(target.mount, target.inode, options, policy.caller, admission?.access)
  if (!options.truncate || target.inode.kind !== NodeKinds.FILE || createdNow) return { file }
  return {
    file,
    pendingTruncate: { mount: target.mount, inode: target.inode, caller: policy.caller },
  }
}

async function resolveOpenTarget(
  host: WasiEngineHost,
  rawPath: Uint8Array,
  options: OpenOptions,
  policy: ResolvePolicy,
  assertLive: (() => Promise<void>) | undefined,
): Promise<{ readonly target: ExistingTarget; readonly createdNow: boolean }> {
  if (options.create) {
    return resolveOrCreateOpenTarget({
      rawPath,
      options,
      policy,
      assertLive,
      resolveUnified: host.resolve,
      emitMutation: host.emitMutation,
    })
  }
  const target = await host.resolve(rawPath, {
    ...policy,
    allowMissingLeaf: false,
    followFinal: !options.noFollow,
  })
  if (target.kind === "missing") throw new VfsErrnoError(Errno.ENOENT, "Path does not exist")
  return { target, createdNow: false }
}

/**
 * A path-only open (Linux `O_PATH`). The walk checks search permission on every ancestor, as any
 * lookup does, and the description retains the inode and its mount. Nothing else is checked or
 * opened: no permission on the inode itself, no driver description, no FIFO rendezvous, no
 * truncation, and a final link reached without following is the inode the description names.
 */
export async function openPathOnly(
  host: WasiEngineHost,
  rawPath: Uint8Array,
  options: OpenOptions,
  policy: ResolvePolicy,
  assertLive?: () => Promise<void>,
): Promise<VfsOpenFile> {
  if (assertLive) await assertLive()
  const target = await host.resolve(rawPath, {
    ...policy,
    allowMissingLeaf: false,
    followFinal: !options.noFollow,
  })
  if (target.kind === "missing") throw new VfsErrnoError(Errno.ENOENT, "Path does not exist")
  if (options.directory && target.inode.kind !== NodeKinds.DIRECTORY) {
    throw new VfsErrnoError(Errno.ENOTDIR, "O_DIRECTORY requires a directory target")
  }
  if (isVirtualLocaltimeRecord(target.inode)) {
    host.retainMountRef(target.mount.id)
    return host.createOfd(target.mount, target.inode, options, policy.caller, undefined)
  }
  host.retainMountRef(target.mount.id)
  let inodeRetained = false
  try {
    retainWalkedInode(target.mount.driver, target.inode)
    inodeRetained = true
    await useWalkedInode(target.mount.driver.getattr(policy.caller, target.inode.ino))
  } catch (err) {
    if (inodeRetained) target.mount.driver.releaseOpen(target.inode.ino)
    await host.releaseMountRef(target.mount.id)
    throw err
  }
  return host.createOfd(target.mount, target.inode, options, policy.caller, undefined)
}

/** A link's text; a magic link's names an open file and is never cached. */
export interface LinkTarget {
  readonly target: Uint8Array
  readonly cacheable: boolean
}

/** Read a symlink target relative to an optional directory ref with rooted/confined semantics. */
export async function readlinkAt(
  engine: VfsEngine,
  rawPath: Uint8Array,
  context: {
    readonly caller?: CallerContext
    readonly cwd?: RetainedDirRef
    readonly rooted?: boolean
  } = {},
): Promise<LinkTarget> {
  const host = engine.wasiOpsHost()
  const caller = context.caller ?? ROOT_CALLER
  let cacheable = true
  const onMountVisit = (kind: FilesystemDriver["kind"]): void => {
    if (kind !== DriverKind.TMPFS && kind !== DriverKind.DISKFS) cacheable = false
  }
  const policy = {
    ...host.policyFor(caller, false, context.cwd, context.rooted ?? true),
    allowMissingLeaf: false,
    onMountVisit,
  }
  const target = await host.resolve(rawPath, policy)
  if (target.kind === "missing") throw new VfsErrnoError(Errno.ENOENT, "Path does not exist")
  if (isVirtualLocaltimeRecord(target.inode)) {
    return { target: host.readVirtualLocaltime().target, cacheable: false }
  }
  const result = await target.mount.driver.readlink(caller, target.inode.ino)
  return {
    target: result.target,
    cacheable: cacheable && !result.magicLink,
  }
}

/** The target of the symbolic link a path-only description names, as `readlinkat(fd, "")` reads it. */
export async function readlinkOpenFile(
  engine: VfsEngine,
  file: VfsOpenFile,
  caller: CallerContext = ROOT_CALLER,
): Promise<LinkTarget> {
  const host = engine.wasiOpsHost()
  if (file.virtualInode) {
    return { target: host.readVirtualLocaltime().target, cacheable: false }
  }
  const mount = requireMount(host, file.mountId)
  const result = await mount.driver.readlink(caller, file.inode)
  return { target: result.target, cacheable: false }
}

/** Change mode bits on an open VFS file descriptor (works even after unlink). */
export async function fchmodOpenFile(
  engine: VfsEngine,
  file: VfsOpenFile,
  mode: number,
  caller: CallerContext = ROOT_CALLER,
): Promise<void> {
  if (file.virtualInode) {
    throw new VfsErrnoError(Errno.EROFS, "Cannot modify virtual /etc/localtime")
  }
  const host = engine.wasiOpsHost()
  const mount = requireMount(host, file.mountId)
  assertWritableMount(mount.flags)
  await host.runMutation(async () => {
    const rec = await mount.driver.getattr(caller, file.inode)
    assertOwnerOrRoot(caller, rec)
    const normalized = normalizeChmodMode(caller, rec, mode)
    authorizeMutation(caller)
    const applied = await mount.driver.apply(caller, {
      kind: MutationKind.CHMOD,
      inode: file.inode,
      mode: normalized,
    })
    await host.emitMutation({
      mountId: mount.id,
      driver: mount.driver,
      mutation: applied.mutationSeq,
      kind: WatchChangeKind.METADATA,
      entryKind: rec.kind,
      file: rec.fileIdentity,
      inode: file.inode,
    })
  })
}

/** Update atime/mtime on an open VFS file descriptor (works even after unlink). */
export async function fsetTimesOpenFile(
  engine: VfsEngine,
  file: VfsOpenFile,
  times: { readonly atimeNs?: bigint; readonly mtimeNs?: bigint },
  caller: CallerContext = ROOT_CALLER,
): Promise<void> {
  if (file.virtualInode) {
    throw new VfsErrnoError(Errno.EROFS, "Cannot modify virtual /etc/localtime")
  }
  const host = engine.wasiOpsHost()
  const mount = requireMount(host, file.mountId)
  assertWritableMount(mount.flags)
  await host.runMutation(async () => {
    const rec = await mount.driver.getattr(caller, file.inode)
    assertOwnerOrRoot(caller, rec)
    authorizeMutation(caller)
    const applied = await mount.driver.apply(caller, {
      kind: MutationKind.SET_TIMES,
      inode: file.inode,
      ...(times.atimeNs !== undefined ? { atimeNs: times.atimeNs } : {}),
      ...(times.mtimeNs !== undefined ? { mtimeNs: times.mtimeNs } : {}),
    })
    await host.emitMutation({
      mountId: mount.id,
      driver: mount.driver,
      mutation: applied.mutationSeq,
      kind: WatchChangeKind.METADATA,
      entryKind: rec.kind,
      file: rec.fileIdentity,
      inode: file.inode,
    })
  })
}

async function mutateMetadataAt(
  engine: VfsEngine,
  rawPath: Uint8Array,
  caller: CallerContext,
  cwd: RetainedDirRef | undefined,
  rooted: boolean,
  follow: boolean,
  apply: (target: {
    readonly mount: MountNode
    readonly inode: InodeRecord
  }) => Promise<{ readonly mutationSeq: bigint }>,
): Promise<void> {
  if (rawPath.byteLength === 0) throw new VfsErrnoError(Errno.ENOENT, "Empty path")
  const host = engine.wasiOpsHost()
  await host.runMutation(async () => {
    const target = await host.resolve(rawPath, host.policyFor(caller, follow, cwd, rooted))
    if (target.kind !== "existing") throw new VfsErrnoError(Errno.ENOENT, "Path does not exist")
    if (isVirtualLocaltimeRecord(target.inode)) {
      throw new VfsErrnoError(Errno.EROFS, "Cannot modify virtual /etc/localtime")
    }
    assertWritableMount(target.mount.flags)
    assertOwnerOrRoot(caller, target.inode)
    authorizeMutation(caller)
    const applied = await apply(target)
    await host.emitMutation({
      mountId: target.mount.id,
      driver: target.mount.driver,
      mutation: applied.mutationSeq,
      kind: WatchChangeKind.METADATA,
      entryKind: target.inode.kind,
      file: target.inode.fileIdentity,
      inode: target.inode.ino,
    })
  })
}

/** Update the mode of what a followed path names. */
export function chmodAt(
  engine: VfsEngine,
  rawPath: Uint8Array,
  mode: number,
  caller: CallerContext = ROOT_CALLER,
  cwd?: RetainedDirRef,
  rooted = false,
): Promise<void> {
  return mutateMetadataAt(engine, rawPath, caller, cwd, rooted, true, (target) =>
    target.mount.driver.apply(caller, {
      kind: MutationKind.CHMOD,
      inode: target.inode.ino,
      mode: normalizeChmodMode(caller, target.inode, mode),
    }),
  )
}

/** Update the timestamps of what a path names, its final link followed or not. */
export function setTimesAt(
  engine: VfsEngine,
  rawPath: Uint8Array,
  times: { readonly atimeNs?: bigint; readonly mtimeNs?: bigint },
  caller: CallerContext = ROOT_CALLER,
  cwd?: RetainedDirRef,
  rooted = false,
  follow = true,
): Promise<void> {
  return mutateMetadataAt(engine, rawPath, caller, cwd, rooted, follow, (target) =>
    target.mount.driver.apply(caller, {
      kind: MutationKind.SET_TIMES,
      inode: target.inode.ino,
      ...(times.atimeNs !== undefined ? { atimeNs: times.atimeNs } : {}),
      ...(times.mtimeNs !== undefined ? { mtimeNs: times.mtimeNs } : {}),
    }),
  )
}

/** Enumerate directory entries directly from an open VFS directory descriptor. */
export async function readdirOpenDir(
  engine: VfsEngine,
  file: VfsOpenFile,
  options: { readonly afterName?: Uint8Array; readonly pageEntries?: number } = {},
  caller: CallerContext = ROOT_CALLER,
): Promise<DirectoryPage> {
  const host = engine.wasiOpsHost()
  const mount = requireMount(host, file.mountId)
  const rec = file.virtualInode ?? (await mount.driver.getattr(caller, file.inode))
  if (rec.kind !== NodeKinds.DIRECTORY) {
    throw new VfsErrnoError(Errno.ENOTDIR, "Descriptor is not a directory")
  }
  checkInodeAccess(caller, rec, ACCESS_READ, mount.flags)
  const limit = clampDirPageLimit(options.pageEntries ?? 256)
  const page = await mount.driver.readDirectory(
    caller,
    file.inode,
    options.afterName ? { afterName: options.afterName } : {},
    limit,
  )
  if (page.nextCursor?.handleId !== undefined) {
    mount.driver.closeDirectoryCursor?.(page.nextCursor)
  }
  return page
}

/** Resolve canonical realpath relative to an optional directory ref (rooted or confined). */
export async function realpathAt(
  engine: VfsEngine,
  rawPath: Uint8Array,
  options: {
    readonly caller?: CallerContext
    readonly cwd?: RetainedDirRef
    readonly allowAbsolute?: boolean
    readonly rooted?: boolean
  } = {},
): Promise<Uint8Array> {
  if (rawPath.byteLength === 0) throw new VfsErrnoError(Errno.ENOENT, "Empty path")
  const cwd = options.allowAbsolute && rawPath[0] === SLASH ? undefined : options.cwd
  if (cwd !== undefined && rawPath[0] === SLASH) {
    throw new VfsErrnoError(Errno.EPERM, "Absolute path not permitted in relative realpath")
  }
  const host = engine.wasiOpsHost()
  const caller = options.caller ?? ROOT_CALLER
  const rooted = options.rooted ?? true
  const target = await resolveRealpathTarget(host, rawPath, caller, cwd, rooted)
  const canonical = await formatCanonicalTarget(target, caller)
  if (rooted || !options.cwd) return canonical
  return stripConfinedPrefix(host, options.cwd, canonical, caller)
}

/**
 * A pathname without links for the place `rawPath` leads to, its last name missing or not, as the
 * same caller can use from the same directory (shared/walk-trail.ts). Links can lead deeper than one
 * pathname reaches: `ENAMETOOLONG`, though the place is there.
 */
export async function landingAt(
  engine: VfsEngine,
  rawPath: Uint8Array,
  context: {
    readonly caller: CallerContext
    readonly cwd: RetainedDirRef | undefined
    readonly rooted: boolean
  },
): Promise<{ readonly landing: Uint8Array; readonly cacheable: boolean }> {
  const host = engine.wasiOpsHost()
  const trail = new WalkTrail()
  let cacheable = true
  const target = await host.resolve(rawPath, {
    ...host.policyFor(context.caller, true, context.cwd, context.rooted),
    allowMissingLeaf: true,
    onMountVisit: (kind) => {
      if (kind !== DriverKind.TMPFS && kind !== DriverKind.DISKFS) cacheable = false
    },
    trail,
  })
  const landing = trail.spell(target.trailingSlash)
  if (landing.byteLength <= PATH_MAX) return { landing, cacheable }
  throw new VfsErrnoError(Errno.ENAMETOOLONG, "No single pathname reaches the landing")
}

interface RealpathTarget {
  readonly mount: MountNode
  readonly dirIno: bigint
  readonly leaf?: Uint8Array
}

async function resolveRealpathTarget(
  host: WasiEngineHost,
  rawPath: Uint8Array,
  caller: CallerContext,
  cwd: RetainedDirRef | undefined,
  rooted: boolean,
): Promise<RealpathTarget> {
  const policy = host.policyFor(caller, true, cwd, rooted)
  let finalParent: RealpathTarget | undefined
  const direct = await host.resolve(rawPath, {
    ...policy,
    allowMissingLeaf: false,
    onFinalParent: (mount, dirIno, leaf) => {
      finalParent = { mount, dirIno, leaf }
    },
  })
  if (direct.kind === "missing") throw new VfsErrnoError(Errno.ENOENT, "Path does not exist")
  if (direct.inode.kind === NodeKinds.DIRECTORY) {
    return { mount: direct.mount, dirIno: direct.inode.ino }
  }
  if (finalParent !== undefined) return finalParent
  return resolveLeafThroughSymlinks(host, rawPath, caller, cwd, rooted)
}

async function resolveLeafThroughSymlinks(
  host: WasiEngineHost,
  initialPath: Uint8Array,
  caller: CallerContext,
  cwd: RetainedDirRef | undefined,
  rooted: boolean,
): Promise<RealpathTarget> {
  let curPath = initialPath
  let curCwd = cwd
  for (let depth = 0; depth <= SYMLOOP_MAX; depth++) {
    const parentInfo = await host.openParentRoot(curPath, caller, curCwd, rooted)
    try {
      const mount = requireMount(host, parentInfo.mountId)
      const found = await mount.driver.lookup(
        caller,
        parentInfo.parentRoot.rootInode,
        parentInfo.leaf,
      )
      if (!found) throw new VfsErrnoError(Errno.ENOENT, "Path does not exist")
      if (found.inode.kind === NodeKinds.DIRECTORY) {
        return { mount, dirIno: found.inode.ino }
      }
      if (found.inode.kind !== NodeKinds.SYMLINK) {
        return { mount, dirIno: parentInfo.parentRoot.rootInode, leaf: parentInfo.leaf }
      }
      if (depth === SYMLOOP_MAX) {
        throw new VfsErrnoError(Errno.ELOOP, "Too many symbolic links")
      }
      const link = await mount.driver.readlink(caller, found.inode.ino)
      curPath = link.target
      curCwd = { mountId: mount.id, dirIno: parentInfo.parentRoot.rootInode }
    } finally {
      await parentInfo.parentRoot.close()
    }
  }
  throw new VfsErrnoError(Errno.ELOOP, "Too many symbolic links")
}

async function formatCanonicalTarget(
  target: RealpathTarget,
  caller: CallerContext,
): Promise<Uint8Array> {
  const dirPath = await reconstructCanonicalDirPath(target.mount, target.dirIno, caller)
  if (!target.leaf) return dirPath
  const isRoot = dirPath.byteLength === 1 && dirPath[0] === SLASH
  const out = new Uint8Array(dirPath.byteLength + (isRoot ? 0 : 1) + target.leaf.byteLength)
  out.set(dirPath, 0)
  let pos = dirPath.byteLength
  if (!isRoot) out[pos++] = SLASH
  out.set(target.leaf, pos)
  return out
}

async function stripConfinedPrefix(
  host: WasiEngineHost,
  cwd: RetainedDirRef,
  canonical: Uint8Array,
  caller: CallerContext,
): Promise<Uint8Array> {
  const mount = requireMount(host, cwd.mountId)
  const base = await reconstructCanonicalDirPath(mount, cwd.dirIno, caller)
  if (bytesEqualSlice(canonical, base, 0, canonical.byteLength)) return DOT_BYTES
  const isBaseRoot = base.byteLength === 1 && base[0] === SLASH
  const prefixLen = isBaseRoot ? 1 : base.byteLength + 1
  if (canonical.byteLength < prefixLen || !bytesEqualSlice(canonical, base, 0, base.byteLength)) {
    throw new VfsErrnoError(Errno.EPERM, "Path escapes directory capability")
  }
  if (!isBaseRoot && canonical[base.byteLength] !== SLASH) {
    throw new VfsErrnoError(Errno.EPERM, "Path escapes directory capability")
  }
  return joinPathComponents([canonical.subarray(prefixLen)], false)
}

function bytesEqualSlice(a: Uint8Array, b: Uint8Array, start: number, len: number): boolean {
  if (len !== b.byteLength || start + len > a.byteLength) return false
  for (let i = 0; i < len; i++) {
    if (a[start + i] !== b[i]) return false
  }
  return true
}

function requireMount(host: WasiEngineHost, mountId: string): MountNode {
  const mount = host.getMount(mountId)
  if (!mount) throw new VfsErrnoError(Errno.ESTALE, "Mount is no longer active")
  return mount
}
