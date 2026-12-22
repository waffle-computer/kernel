import { authorizeMutation } from "./mutation-authority.js"
import {
  bytesToKey,
  concatBytes,
  encodeBytePath,
  isDot,
  isDotDot,
  joinPathComponents,
  parseBytePath,
  validateEntryName,
} from "./bytes.js"
import { Errno, VfsErrnoError, isVfsErrnoError } from "./errno.js"
import { type OpenIntent, refusesDirectoryOpen } from "../core/control/open-rules.js"
import { openedDevice } from "./devfs-device.js"
import type { SharedOfdState, VfsOpenFile } from "./ofd.js"
import {
  ACCESS_EXEC,
  ACCESS_READ,
  ACCESS_WRITE,
  assertUnsealedDirectory,
  checkInodeAccess,
  computeCreationAttributes,
} from "./permissions.js"
import {
  compactLinkChainTag,
  type EntryAnchor,
  type RootedRegistration,
  type VfsRootedFilesystem,
} from "./rooted.js"
import {
  DriverKind,
  WatchChangeKind,
  MutationKind,
  SYMLOOP_MAX,
  type CallerContext,
  type DescriptionAccess,
  type FilesystemDriver,
  type InodeId,
  type InodeRecord,
  type MountFlags,
  type MountId,
  type MountType,
  type OpenOptions,
  type ReadlinkResult,
  type RootSymlinkPolicy,
  RootBinding,
} from "./types.js"
import {
  isLocaltimeComponent,
  isVirtualEtcParentRecord,
  isVirtualLocaltimeRecord,
  virtualEtcParentRecord,
} from "./shared/virtual-localtime.js"
import { TmpfsDriver, type TmpfsBudget } from "./tmpfs.js"
import type { MutationWatchEvent } from "./watch.js"
import type { WalkTrail } from "./shared/walk-trail.js"
import { NodeKinds } from "../core/node-kinds.js"
import { OpenAccess } from "../core/open-access.js"
import { TtyDeviceKind } from "../core/filesystem.js"

/** Minimal structural mount view used by pure mount-tree walk helpers. */
export interface WalkableMountNode {
  readonly driver: FilesystemDriver
  readonly rootInode: InodeId
  readonly mountPath: Uint8Array
  readonly parentMount: WalkableMountNode | undefined
  readonly coveredInode: InodeId | undefined
  readonly detached?: boolean
}

/** Why the last commit of a released driver may have lost writes; empty if none were lost. */
export async function lostWrites(driver: FilesystemDriver): Promise<readonly unknown[]> {
  return (await driver.whenLastCommitted?.()) ?? []
}

/** Who hears what a sync of every filesystem could not save. */
export const SyncCaller = {
  /** A background commit tells nobody. */
  KERNEL: "kernel",
  /** C's `sync()` returns nothing, so what a guest hears stays to be told to the page. */
  GUEST: "guest",
  PAGE: "page",
} as const
export type SyncCaller = (typeof SyncCaller)[keyof typeof SyncCaller]

export interface DriverAttachment {
  readonly fsId: string
  readonly driver: FilesystemDriver
  readonly coveredInodes: Map<InodeId, number>
  refCount: number
  /** Set once the last mount and open file let go: the driver's one release. */
  release?: Promise<void>
  unsubRollback?: () => void
}

export interface MountNode {
  readonly id: MountId
  readonly mountKey: number
  readonly type: MountType
  readonly driverRef: DriverAttachment
  readonly driver: FilesystemDriver
  readonly rootInode: InodeId
  readonly retainsRootInode: boolean
  readonly flags: MountFlags
  readonly mountPath: Uint8Array
  readonly parentMount: MountNode | undefined
  readonly coveredInode: InodeId | undefined
  readonly children: Map<InodeId, MountNode>
  detached: boolean
  unmounting: boolean
  refCount: number
}

export type UnifiedResolveResult =
  | {
      readonly kind: "existing"
      readonly mount: MountNode
      readonly inode: InodeRecord
      readonly entryVersion: string
      readonly linkChainTag: string
      readonly trailingSlash: boolean
    }
  | {
      readonly kind: "missing"
      readonly mount: MountNode
      readonly parent: InodeRecord
      readonly leaf: Uint8Array
      readonly linkChainTag: string
      readonly trailingSlash: boolean
    }

export type ExistingTarget = Extract<UnifiedResolveResult, { readonly kind: "existing" }>

export interface ResolvePolicy {
  readonly caller: CallerContext
  readonly startMount: MountNode
  readonly startDir: InodeId
  readonly rootMount: MountNode
  readonly rootDir: InodeId
  /** True when `startDir` is the synthetic bare-root `/etc` parent sentinel. */
  readonly startVirtualEtcParent?: boolean
  /** True when `rootDir` is the synthetic bare-root `/etc` parent sentinel. */
  readonly rootVirtualEtcParent?: boolean
  /** Disables virtual `/etc/localtime` fallback matching (used for physical `/etc` checks). */
  readonly disableVirtualLocaltime?: boolean
  /** Sees only what attached mounts hold, never the served `/usr/share/zoneinfo`. */
  readonly attachedOnly?: boolean
  readonly followFinal: boolean
  readonly allowMissingLeaf: boolean
  readonly createMissingDirsMode?: number
  readonly dryRunCreateDirs?: boolean
  readonly checkDirectoryComponents?: boolean
  readonly confineToMount: boolean
  readonly rejectDotDotEscape?: boolean
  readonly allowMagicLinks: boolean
  /** Symlink policy for the walk; `"reject-eperm"` is the WASI preopen variant of `"reject"`. */
  readonly absoluteSymlinks: RootSymlinkPolicy | "reject-eperm"
  readonly onMountVisit?: (driverKind: FilesystemDriver["kind"]) => void
  /** Optional observer receiving the final named leaf's parent mount, inode, and name. */
  readonly onFinalParent?: (mount: MountNode, ino: InodeId, leaf: Uint8Array) => void
  /** Optional observer receiving the place where the walk ends because a name does not exist. */
  readonly onMissing?: (stop: WalkStop) => void
  /** Receives every link the walk follows, in order. */
  readonly followed?: FollowedLink[]
  /** Told each step, to spell where the walk ends without the links on the way. */
  readonly trail?: WalkTrail
  /** Adds up the names this walk, and any it starts to find `/etc` or `/usr/share`, had to take. */
  readonly expanded?: ExpandedNames
}

/** One link a walk followed. */
export interface FollowedLink {
  readonly target: Uint8Array
  /** How many names of the path were left to walk after the link. */
  readonly left: number
}

/** The names of some paths and of every link followed on them: the most steps their walks take. */
export interface ExpandedNames {
  count: number
}

/** Where a walk stands: a directory and what is left to do from there. */
export interface WalkPosition {
  readonly mount: MountNode
  readonly dir: InodeId
  /**
   * The names left to walk with every link so far expanded, the next one last, so that a step
   * costs the same however many follow. The walk that starts here takes the array over.
   */
  readonly rest: Uint8Array[]
  /** The path or its final link ends in `/`. */
  readonly trailingSlash: boolean
  readonly symlinksFollowed: number
  /** One of those links was the virtual `/etc/localtime`. */
  readonly viaVirtualLocaltime: boolean
}

/** Where a walk ended at a missing name: enough to judge the rest of the path, or to go on. */
export interface WalkStop extends WalkPosition {
  /** The name `dir` does not hold, already taken off `rest`. */
  readonly name: Uint8Array
}

/** Retained mount + directory inode handle backing process `cwd` across renames and unlinks. */
export interface RetainedDirRef {
  readonly mountId: MountId
  readonly dirIno: InodeId
}

/** The file an `O_TRUNC` open reached, emptied once the open is made. */
export interface OpenTruncation {
  readonly mount: MountNode
  readonly inode: InodeRecord
  readonly caller: CallerContext
}

export interface WasiEngineHost {
  resolve(rawPath: Uint8Array, policy: ResolvePolicy): Promise<UnifiedResolveResult>
  openUnder(rawPath: Uint8Array, options: OpenOptions, policy: ResolvePolicy): Promise<VfsOpenFile>
  policyFor(
    caller: CallerContext,
    followFinal: boolean,
    cwd?: RetainedDirRef,
    rooted?: boolean,
  ): ResolvePolicy
  getMount(mountId: MountId): MountNode | undefined
  retainMountRef(mountId: MountId): void
  releaseMountRef(mountId: MountId): Promise<void>
  createOfd(
    mount: MountNode,
    inode: InodeRecord,
    options: OpenOptions,
    caller: CallerContext,
    description: DescriptionAccess | undefined,
  ): VfsOpenFile
  emitMutation(event: MutationWatchEvent): Promise<void>
  runMutation<T>(fn: () => Promise<T>): Promise<T>
  /** Empty the file an `O_TRUNC` open reached; a failure closes `file` and throws. */
  truncateOpened(file: VfsOpenFile, target: OpenTruncation): Promise<VfsOpenFile>
  /** Read the symlink target for this engine's virtual `/etc/localtime` fallback. */
  readVirtualLocaltime(): ReadlinkResult
  openParentRoot(
    rawPath: Uint8Array,
    caller: CallerContext,
    cwd?: RetainedDirRef,
    rooted?: boolean,
    followSource?: boolean,
  ): Promise<{
    readonly mountId: MountId
    readonly parentRoot: VfsRootedFilesystem
    readonly leaf: Uint8Array
    readonly trailingSlash: boolean
  }>
}

/** The length of "/", the only path a mount without a parent normally has. */
const ROOT_PATH_BYTES = 1

/** True iff `mount` is the unattached fallback, not a zoneinfofs an embedder mounted itself. */
export function isServedZoneinfoMount(mount: MountNode): boolean {
  if (mount.driver.kind !== DriverKind.ZONEINFOFS) return false
  return mount.parentMount === undefined && mount.mountPath.length > ROOT_PATH_BYTES
}

/**
 * Reconstruct the canonical absolute byte path for `(mount, dirIno)` across mount boundaries.
 * Throws `ENOENT` if the directory or an ancestor is unlinked/detached, or `ENAMETOOLONG` if
 * the directory hierarchy exceeds the maximum depth cap — never returns a partial path.
 */
export async function reconstructCanonicalDirPath(
  mount: WalkableMountNode,
  dirIno: InodeId,
  caller: CallerContext,
): Promise<Uint8Array> {
  const reversed: Uint8Array[] = []
  let curMount: WalkableMountNode = mount
  let curIno = dirIno
  for (let depth = 0; depth < 1024; depth++) {
    if (curMount.detached) {
      throw new VfsErrnoError(Errno.ENOENT, "Directory mount is detached")
    }
    if (curIno === curMount.rootInode) {
      if (!curMount.parentMount || curMount.coveredInode === undefined) {
        // The root's own path adds nothing; the served zoneinfo directory's path is its name.
        const base = parseBytePath(curMount.mountPath).components
        return joinPathComponents(base.concat(reversed.toReversed()), true)
      }
      curIno = curMount.coveredInode
      curMount = curMount.parentMount
      continue
    }
    const link = await curMount.driver.getDirectoryParent(curIno, caller)
    if (!link) {
      throw new VfsErrnoError(Errno.ENOENT, "Directory is unlinked or unreachable")
    }
    reversed.push(link.name)
    curIno = link.parent
  }
  throw new VfsErrnoError(Errno.ENAMETOOLONG, "Directory path exceeds maximum depth")
}

const SLASH_BYTES = Uint8Array.of(0x2f)

/**
 * The canonical absolute byte path of an inode, as `/proc/<pid>/fd/N` names it: a directory's own
 * path, or another inode's first remaining parent link beneath its directory's path. Throws
 * `ENOENT` once it is unlinked, as {@link reconstructCanonicalDirPath} does for a directory.
 */
export async function reconstructCanonicalInodePath(
  mount: WalkableMountNode,
  inode: InodeId,
  directory: boolean,
  caller: CallerContext,
): Promise<Uint8Array> {
  if (directory || inode === mount.rootInode) {
    return reconstructCanonicalDirPath(mount, inode, caller)
  }
  const link = (await mount.driver.getParentLinks(inode, 1)).links[0]
  if (!link) throw new VfsErrnoError(Errno.ENOENT, "File is unlinked")
  const parent = await reconstructCanonicalDirPath(mount, link.parent, caller)
  const separator = parent.byteLength === SLASH_BYTES.byteLength ? [] : [SLASH_BYTES]
  return concatBytes([parent].concat(separator, [link.name]))
}

/** Capture ancestor entry anchors from `targetInode` up to `mount.rootInode` for entry-bound roots. */
async function captureMountAncestorAnchors(
  mount: WalkableMountNode,
  targetInode: InodeId,
  caller: CallerContext,
): Promise<readonly EntryAnchor[]> {
  const anchors: EntryAnchor[] = []
  const visited = new Set<InodeId>()
  let cur = targetInode
  while (!visited.has(cur) && cur !== mount.rootInode) {
    visited.add(cur)
    const parentLink = await mount.driver.getDirectoryParent(cur, caller)
    if (!parentLink) break
    const found = await mount.driver.lookup(caller, parentLink.parent, parentLink.name)
    if (!found || found.inode.ino !== cur) {
      throw new VfsErrnoError(Errno.ESTALE, "Root directory moved during binding")
    }
    anchors.push({
      parent: parentLink.parent,
      name: parentLink.name,
      expectedEntryVersion: found.entryVersion,
      expectedInode: cur,
    })
    cur = parentLink.parent
  }
  return anchors
}

/** Step `..` upward across mount boundaries while respecting root/mount confinement. */
export async function stepMountDotDot<M extends WalkableMountNode>(
  mount: M,
  inode: InodeId,
  rootMount: M,
  rootDir: InodeId,
  caller: CallerContext,
  confineToMount: boolean,
  rejectDotDotEscape = false,
): Promise<{ readonly mount: M; readonly inode: InodeId }> {
  let curMount: M = mount
  let curInode = inode
  while (curInode === curMount.rootInode) {
    if (curMount === rootMount && curInode === rootDir) {
      if (rejectDotDotEscape) {
        throw new VfsErrnoError(Errno.EPERM, "Path escapes directory capability")
      }
      return { mount: curMount, inode: curInode }
    }
    if (!curMount.parentMount || curMount.coveredInode === undefined || confineToMount) {
      if (rejectDotDotEscape) {
        throw new VfsErrnoError(Errno.EPERM, "Path escapes directory capability")
      }
      return { mount: curMount, inode: curInode }
    }
    curInode = curMount.coveredInode
    curMount = curMount.parentMount as M
  }
  if (curMount === rootMount && curInode === rootDir) {
    if (rejectDotDotEscape) {
      throw new VfsErrnoError(Errno.EPERM, "Path escapes directory capability")
    }
    return { mount: curMount, inode: curInode }
  }
  const parentLink = await curMount.driver.getDirectoryParent(curInode, caller)
  if (parentLink) return { mount: curMount, inode: parentLink.parent }
  // A removed directory still climbs to the parent it had (docs/host-abi.md, as on Linux).
  const former = curMount.driver.getRemovedDirectoryParent?.(curInode)
  return { mount: curMount, inode: former ?? curInode }
}

/** Socket inode identity disambiguated by mount key. */
export interface SocketNodeIdentity {
  readonly fsId: string
  readonly mountId: MountId
  readonly mountKey: number
  readonly ino: InodeId
}

/** Validate a resolved existing target as a socket inode and verify requested access. */
export function validateResolvedSocketTarget(
  target: ExistingTarget,
  caller: CallerContext,
  accessMask: number,
): SocketNodeIdentity {
  if (target.inode.kind !== NodeKinds.SOCKET) {
    throw new VfsErrnoError(Errno.ECONNREFUSED, "Target path is not a Unix domain socket")
  }
  checkInodeAccess(caller, target.inode, accessMask, target.mount.flags)
  return {
    fsId: target.mount.driverRef.fsId,
    mountId: target.mount.id,
    mountKey: target.mount.mountKey,
    ino: target.inode.ino,
  }
}

/** The special inodes a path call creates: an AF_UNIX `bind()` name or a `mkfifo` FIFO. */
export type SpecialNodeKind = typeof NodeKinds.SOCKET | typeof NodeKinds.FIFO

/**
 * Create a special inode inside a resolved parent directory, reporting errors in Linux's order
 * (`filename_create`, then `may_create`): no search permission on the parent, an existing entry,
 * a trailing slash on the missing leaf, a read-only mount, then no write permission. A socket
 * reports an existing entry as `EADDRINUSE`, as `bind()` does.
 */
async function createSpecialInodeInParent(
  kind: SpecialNodeKind,
  mount: {
    readonly id: MountId
    readonly mountKey: number
    readonly driver: FilesystemDriver
    readonly driverRef: { readonly fsId: string }
    readonly flags: MountFlags
  },
  parent: InodeRecord,
  leaf: Uint8Array,
  trailingSlash: boolean,
  caller: CallerContext,
  emitMutation: (event: MutationWatchEvent) => Promise<void>,
  requestedMode: number,
  isVirtualLocaltimeSlot?: (
    mountId: MountId,
    parentIno: InodeId,
    leaf: Uint8Array,
  ) => Promise<boolean>,
): Promise<SocketNodeIdentity> {
  if (isVirtualEtcParentRecord(parent)) {
    if (isLocaltimeComponent(leaf)) throw existingEntry(kind)
    throw new VfsErrnoError(Errno.ENOENT, "Parent directory does not exist")
  }
  checkInodeAccess(caller, parent, ACCESS_EXEC, mount.flags)
  if (await mount.driver.lookup(caller, parent.ino, leaf)) throw existingEntry(kind)
  if (isVirtualLocaltimeSlot && (await isVirtualLocaltimeSlot(mount.id, parent.ino, leaf))) {
    throw existingEntry(kind)
  }
  if (trailingSlash) throw new VfsErrnoError(Errno.ENOENT, "Trailing '/' names a directory")
  if (mount.flags.readOnly) throw new VfsErrnoError(Errno.EROFS, "Mount is read-only")
  checkInodeAccess(caller, parent, ACCESS_WRITE | ACCESS_EXEC, mount.flags)
  const attrs = computeCreationAttributes(caller, parent, requestedMode, kind)
  try {
    authorizeMutation(caller)
    const applied = await mount.driver.apply(caller, {
      kind: MutationKind.CREATE,
      parent: parent.ino,
      name: leaf,
      nodeKind: kind,
      mode: attrs.mode,
      uid: attrs.uid,
      gid: attrs.gid,
      exclusive: true,
      expectParentRevision: parent.dirRevision,
    })
    const inode = applied.inode!
    await emitMutation({
      mountId: mount.id,
      driver: mount.driver,
      mutation: applied.mutationSeq,
      kind: WatchChangeKind.CREATE,
      entryKind: kind,
      file: inode.fileIdentity,
      inode: inode.ino,
      parentInode: parent.ino,
      name: leaf,
    })
    return {
      fsId: mount.driverRef.fsId,
      mountId: mount.id,
      mountKey: mount.mountKey,
      ino: inode.ino,
    }
  } catch (err) {
    if (isVfsErrnoError(err) && err.errno === Errno.EEXIST) throw existingEntry(kind)
    throw err
  }
}

function existingEntry(kind: SpecialNodeKind): VfsErrnoError {
  return kind === NodeKinds.SOCKET
    ? new VfsErrnoError(Errno.EADDRINUSE, "Socket path already exists")
    : new VfsErrnoError(Errno.EEXIST, "Path already exists")
}

/**
 * The shared state of a new description `id` of `inode` on `mount`. `description` is the access
 * `openDescription` admitted, undefined for a driver without the hook.
 */
export function buildSharedOfdState(
  id: bigint,
  mount: MountNode,
  inode: InodeRecord,
  options: OpenOptions,
  description: DescriptionAccess | undefined,
): SharedOfdState {
  return {
    id,
    mount: {
      id: mount.id,
      fsId: mount.driverRef.fsId,
      driver: mount.driver,
      flags: mount.flags,
    },
    inode: inode.ino,
    access: options.access,
    description,
    directory: inode.kind === NodeKinds.DIRECTORY,
    nodeKind: inode.kind,
    // A path-only description of a FIFO is no FIFO end: it never meets the FIFO table.
    fifo: inode.kind === NodeKinds.FIFO && options.access !== OpenAccess.PATH,
    device: openedDevice(mount.driver, inode),
    ...(isVirtualLocaltimeRecord(inode) ? { virtualInode: inode } : {}),
    append: Boolean(options.append),
    syncOnWrite: Boolean(options.sync),
    offset: 0n,
    refs: 1,
    inFlightOps: 0,
    closingFinal: false,
    finalReleaseDone: false,
    cursorChain: Promise.resolve(),
    rendered: undefined,
  }
}

/** Create a new regular file inside a resolved missing parent directory for `O_CREAT`. */
async function createFileInMissingParent(params: {
  readonly mountId: MountId
  readonly driver: FilesystemDriver
  readonly flags: MountFlags
  readonly parent: InodeRecord
  readonly leaf: Uint8Array
  readonly trailingSlash: boolean
  readonly linkChainTag: string
  readonly options: OpenOptions
  readonly caller: CallerContext
  readonly emitMutation: (event: MutationWatchEvent) => Promise<void>
}): Promise<{ readonly inode: InodeRecord; readonly entryVersion: string }> {
  if (params.trailingSlash) {
    throw new VfsErrnoError(Errno.EISDIR, "Cannot create file with trailing slash")
  }
  if (params.options.directory || params.options.access === OpenAccess.SEARCH) {
    throw new VfsErrnoError(Errno.ENOTDIR, "Cannot create regular file with O_DIRECTORY")
  }
  checkInodeAccess(params.caller, params.parent, ACCESS_WRITE | ACCESS_EXEC, params.flags)
  const attrs = computeCreationAttributes(
    params.caller,
    params.parent,
    params.options.mode ?? 0o666,
    "file",
  )
  authorizeMutation(params.caller)
  const applied = await params.driver.apply(params.caller, {
    kind: MutationKind.CREATE,
    parent: params.parent.ino,
    name: params.leaf,
    nodeKind: NodeKinds.FILE,
    mode: attrs.mode,
    uid: attrs.uid,
    gid: attrs.gid,
    exclusive: true,
    expectParentRevision: params.parent.dirRevision,
  })
  const created = applied.inode!
  await params.emitMutation({
    mountId: params.mountId,
    driver: params.driver,
    mutation: applied.mutationSeq,
    kind: WatchChangeKind.CREATE,
    entryKind: created.kind,
    file: created.fileIdentity,
    inode: created.ino,
    parentInode: params.parent.ino,
    name: params.leaf,
  })
  const entryVersion = `${applied.entryVersion!}${compactLinkChainTag(params.linkChainTag)}`
  return { inode: created, entryVersion }
}
/**
 * Refuse a new directory `name` under `parent` the way the create would. The mount dry run and
 * `mkdir -p` share it so the dry run never passes a parent the create then refuses. A removed
 * directory (still reachable through a bind mount or an open handle) takes no new entries: ENOENT,
 * checked before access as Linux `may_create` does.
 */
export function assertDirectoryCreatable(
  caller: CallerContext,
  parent: InodeRecord,
  name: Uint8Array,
  flags: MountFlags,
): void {
  validateEntryName(name)
  if (parent.nlink === 0n) throw new VfsErrnoError(Errno.ENOENT, "Parent directory was removed")
  checkInodeAccess(caller, parent, ACCESS_WRITE | ACCESS_EXEC, flags)
  assertUnsealedDirectory(parent)
}

/** Create an intermediate directory during recursive `mkdir -p` walk. */
export async function createIntermediateDirectory(params: {
  readonly mountId: MountId
  readonly driver: FilesystemDriver
  readonly flags: MountFlags
  readonly parent: InodeRecord
  readonly name: Uint8Array
  readonly mode: number
  readonly caller: CallerContext
  readonly emitMutation: (event: MutationWatchEvent) => Promise<void>
}): Promise<{ readonly inode: InodeRecord; readonly entryVersion: string }> {
  assertDirectoryCreatable(params.caller, params.parent, params.name, params.flags)
  const attrs = computeCreationAttributes(params.caller, params.parent, params.mode, "directory")
  authorizeMutation(params.caller)
  const applied = await params.driver.apply(params.caller, {
    kind: MutationKind.CREATE,
    parent: params.parent.ino,
    name: params.name,
    nodeKind: NodeKinds.DIRECTORY,
    mode: attrs.mode,
    uid: attrs.uid,
    gid: attrs.gid,
    exclusive: true,
    expectParentRevision: params.parent.dirRevision,
  })
  const created = applied.inode!
  await params.emitMutation({
    mountId: params.mountId,
    driver: params.driver,
    mutation: applied.mutationSeq,
    kind: WatchChangeKind.CREATE,
    entryKind: "directory",
    file: created.fileIdentity,
    inode: created.ino,
    parentInode: params.parent.ino,
    name: params.name,
  })
  return { inode: created, entryVersion: applied.entryVersion! }
}

/**
 * Following a magic symlink (`/proc/<pid>/exe`, `/proc/<pid>/fd/<n>`) needs a live kernel resource
 * behind it. None is retained, so rooted walks get EACCES and every other walk ENOENT.
 */
export function rejectMagicSymlink(
  policy: Pick<ResolvePolicy, "allowMagicLinks" | "absoluteSymlinks">,
): never {
  if (policy.absoluteSymlinks === "reject-all") {
    throw new VfsErrnoError(Errno.ELOOP, "Symlinks are refused by root policy")
  }
  if (!policy.allowMagicLinks) {
    throw new VfsErrnoError(Errno.EACCES, "Magic links are forbidden in rooted walks")
  }
  throw new VfsErrnoError(Errno.ENOENT, "Magic link has no live kernel resource")
}

/** The entries a change names: its target, and for a rename its source. */
type NamedEntries = Pick<
  MutationWatchEvent,
  "driver" | "parentInode" | "name" | "fromParentInode" | "fromName"
>

/** The open entry-bound roots of one driver. */
export interface DriverRoots {
  readonly open: Set<RootedRegistration>
  /** Each root under every entry its path goes through, by `entryKey`. */
  readonly byEntry: Map<string, Set<RootedRegistration>>
  /** Roots whose path may have changed since it was last checked. */
  readonly suspects: Set<RootedRegistration>
}

/**
 * Open roots that end when the entry they were opened through, or one above it, is moved, removed
 * or replaced. Each is filed under those entries, so a change leaves only the roots below the
 * entries it names to check, and `check` then compares their paths with the driver.
 */
export class EntryBoundRoots {
  constructor(private readonly drivers = new Map<FilesystemDriver, DriverRoots>()) {}

  add(root: RootedRegistration): void {
    // The root of a mount has no entry to lose.
    if (!root.anchors?.length) return
    const roots = this.rootsOf(root.driver)
    roots.open.add(root)
    for (const { parent, name } of root.anchors) {
      const key = entryKey(parent, name)
      const beside = roots.byEntry.get(key)
      if (beside) beside.add(root)
      else roots.byEntry.set(key, new Set([root]))
    }
    // Its path may have changed between the walk that found it and now.
    roots.suspects.add(root)
  }

  delete(root: RootedRegistration): void {
    const roots = this.drivers.get(root.driver)
    if (!roots?.open.delete(root)) return
    roots.suspects.delete(root)
    for (const { parent, name } of root.anchors ?? []) {
      const key = entryKey(parent, name)
      const beside = roots.byEntry.get(key)
      beside?.delete(root)
      if (beside?.size === 0) roots.byEntry.delete(key)
    }
    if (roots.open.size === 0) this.drivers.delete(root.driver)
  }

  /** Suspect the roots below the entries a change names. */
  noteChange(event: NamedEntries): void {
    const roots = this.drivers.get(event.driver)
    if (!roots) return
    suspectBelow(roots, event.parentInode, event.name)
    suspectBelow(roots, event.fromParentInode, event.fromName)
  }

  /** Suspect every root of `driver`, after a change that names no entries. */
  suspectAll(driver: FilesystemDriver): void {
    const roots = this.drivers.get(driver)
    if (!roots) return
    for (const root of roots.open) roots.suspects.add(root)
  }

  /** End every suspect of `driver` whose path did change. */
  async check(driver: FilesystemDriver): Promise<void> {
    // Other host processes change a host directory without telling anyone here.
    if (driver.kind === DriverKind.HOST) this.suspectAll(driver)
    const suspects = this.drivers.get(driver)?.suspects
    if (!suspects?.size) return
    for (const root of Array.from(suspects)) {
      // Before the lookups, so a change reported during them makes it a suspect again.
      suspects.delete(root)
      await root.assertLive().catch(() => undefined)
    }
  }

  private rootsOf(driver: FilesystemDriver): DriverRoots {
    const known = this.drivers.get(driver)
    if (known) return known
    const roots: DriverRoots = { open: new Set(), byEntry: new Map(), suspects: new Set() }
    this.drivers.set(driver, roots)
    return roots
  }
}

function entryKey(parent: InodeId, name: Uint8Array): string {
  return `${parent}/${bytesToKey(name)}`
}

function suspectBelow(
  roots: DriverRoots,
  parent: InodeId | undefined,
  name: Uint8Array | undefined,
): void {
  if (parent === undefined || name === undefined) return
  for (const root of roots.byEntry.get(entryKey(parent, name)) ?? []) roots.suspects.add(root)
}

/** Apply a regular symlink target onto `queue` and return the next directory anchor. */
export function applySymlinkTarget<M extends WalkableMountNode>(
  targetBytes: Uint8Array,
  curMount: M,
  curDir: InodeId,
  rootMount: M,
  rootDir: InodeId,
  absoluteSymlinks: RootSymlinkPolicy | "reject-eperm",
  rest: Uint8Array[],
): {
  readonly nextMount: M
  readonly nextInode: InodeId
  readonly absolute: boolean
  readonly trailingSlash: boolean
} {
  if (absoluteSymlinks === "reject-all") {
    throw new VfsErrnoError(Errno.ELOOP, "Symlinks are refused by root policy")
  }
  const linkParsed = parseBytePath(targetBytes)
  let nextMount = curMount
  let nextInode = curDir
  if (linkParsed.absolute) {
    if (absoluteSymlinks === "reject-eperm") {
      throw new VfsErrnoError(Errno.EPERM, "Absolute symlinks are rejected by directory policy")
    }
    if (absoluteSymlinks === "reject") {
      throw new VfsErrnoError(Errno.EACCES, "Absolute symlinks are rejected by root policy")
    }
    nextMount = rootMount
    nextInode = rootDir
  }
  for (let i = linkParsed.components.length - 1; i >= 0; i--) {
    rest.push(linkParsed.components[i]!)
  }
  const { absolute, trailingSlash } = linkParsed
  return { nextMount, nextInode, absolute, trailingSlash }
}
/** Traverse stacked child mounts attached to `inode`, enforcing confinement and loop bounds. */
export async function traverseMountedChildren<
  M extends WalkableMountNode & {
    readonly id: MountId
    readonly children: ReadonlyMap<InodeId, M>
  },
>(
  mount: M,
  inode: InodeRecord,
  entryVersion: string,
  caller: CallerContext,
  confineToMount: boolean,
  onMountVisit?: (driverKind: FilesystemDriver["kind"]) => void,
): Promise<{ readonly mount: M; readonly inode: InodeRecord; readonly entryVersion: string }> {
  let curMount = mount
  let curInode = inode
  let curVersion = entryVersion
  let hops = 0
  while (curMount.children.has(curInode.ino)) {
    if (confineToMount) {
      throw new VfsErrnoError(Errno.EXDEV, "Rooted filesystem cannot cross mount boundary")
    }
    hops++
    if (hops > SYMLOOP_MAX) throw new VfsErrnoError(Errno.ELOOP, "Mount stack loop")
    curMount = curMount.children.get(curInode.ino)!
    onMountVisit?.(curMount.driver.kind)
    curInode = await curMount.driver.getattr(caller, curMount.rootInode)
    curVersion = `mount:${curMount.id}:${curMount.rootInode.toString(16)}`
  }
  return { mount: curMount, inode: curInode, entryVersion: curVersion }
}

/** Compute a stable directory entry version tag for `(mount, inode)`. */
export async function computeEntryVersionForDir<
  M extends WalkableMountNode & { readonly id: MountId },
>(mount: M, inode: InodeId, caller: CallerContext): Promise<string> {
  if (inode === mount.rootInode) return `mount:${mount.id}:${inode.toString(16)}`
  const parentLink = await mount.driver.getDirectoryParent(inode, caller)
  if (!parentLink) return `dir:${mount.id}:${inode.toString(16)}`
  const found = await mount.driver.lookup(caller, parentLink.parent, parentLink.name)
  if (found && found.inode.ino === inode) return found.entryVersion
  return `dir:${mount.id}:${inode.toString(16)}`
}

/** Resolve `(parent directory, leaf name)` for creation/mutation operations. */
export function resolveMutationParent(
  rawPath: Uint8Array,
  policy: ResolvePolicy,
  followSource: boolean,
  resolveExisting: (path: Uint8Array, policy: ResolvePolicy) => Promise<ExistingTarget>,
  resolveMissingEtcParent?: (
    leaf: Uint8Array,
    parentComps: readonly Uint8Array[],
    parsedAbsolute: boolean,
  ) => Promise<{ readonly mount: MountNode; readonly parent: InodeRecord } | undefined>,
) {
  if (followSource) return resolveLinkSource(rawPath, policy, resolveExisting)
  return resolveParentAndLeafTarget({
    rawPath,
    rootMount: policy.rootMount,
    rootDir: policy.rootDir,
    startMount: policy.startMount,
    startDir: policy.startDir,
    startVirtualEtcParent: policy.startVirtualEtcParent,
    rootVirtualEtcParent: policy.rootVirtualEtcParent,
    caller: policy.caller,
    resolveExistingParent: (parent) => resolveExisting(parent, { ...policy, followFinal: true }),
    resolveMissingEtcParent,
  })
}

/** Retain the final parent reported by the same walk that checks confinement and the link budget. */
async function resolveLinkSource(
  path: Uint8Array,
  policy: ResolvePolicy,
  resolveExisting: (path: Uint8Array, policy: ResolvePolicy) => Promise<ExistingTarget>,
) {
  let location: { ino: InodeId; leaf: Uint8Array } | undefined
  const target = await resolveExisting(path, {
    ...policy,
    onFinalParent: (_mount, ino, leaf) => {
      location = { ino, leaf }
    },
  })
  const { mount, inode, linkChainTag } = target
  // A directory, including a mount root, survives the mount comparison. The destination's
  // existence must be checked before reporting EPERM.
  if (inode.kind === NodeKinds.DIRECTORY)
    return { mount, parent: inode, leaf: encodeBytePath("."), trailingSlash: true, linkChainTag }
  if (!location) throw new VfsErrnoError(Errno.ENOENT, "Link source has no parent")
  const parent = await mount.driver.getattr(policy.caller, location.ino)
  return { mount, parent, leaf: location.leaf, trailingSlash: false, linkChainTag }
}

async function resolveParentAndLeafTarget<
  M extends WalkableMountNode & { readonly flags: MountFlags },
>(params: {
  readonly rawPath: Uint8Array
  readonly rootMount: M
  readonly rootDir: InodeId
  readonly startMount: M
  readonly startDir: InodeId
  readonly startVirtualEtcParent?: boolean
  readonly rootVirtualEtcParent?: boolean
  readonly caller: CallerContext
  readonly resolveExistingParent: (
    parentBytes: Uint8Array,
  ) => Promise<{ readonly mount: M; readonly inode: InodeRecord; readonly linkChainTag: string }>
  readonly resolveMissingEtcParent?: (
    leaf: Uint8Array,
    parentComps: readonly Uint8Array[],
    parsedAbsolute: boolean,
  ) => Promise<{ readonly mount: M; readonly parent: InodeRecord } | undefined>
}): Promise<{
  readonly mount: M
  readonly parent: InodeRecord
  readonly leaf: Uint8Array
  readonly trailingSlash: boolean
  readonly linkChainTag: string
}> {
  const parsed = parseBytePath(params.rawPath)
  if (parsed.components.length === 0) {
    throw new VfsErrnoError(Errno.EINVAL, "Operation requires a non-root entry path")
  }
  const leaf = parsed.components[parsed.components.length - 1]!
  validateEntryName(leaf)
  const parentComps = parsed.components.slice(0, -1)
  let mount: M
  let parent: InodeRecord
  let linkChainTag = ""
  if (parentComps.length === 0) {
    mount = parsed.absolute ? params.rootMount : params.startMount
    const dirIno = parsed.absolute ? params.rootDir : params.startDir
    const isVirtualEtc = parsed.absolute
      ? params.rootVirtualEtcParent === true
      : params.startVirtualEtcParent === true
    if (isVirtualEtc) {
      if (!isLocaltimeComponent(leaf)) {
        throw new VfsErrnoError(Errno.ENOENT, "Path does not exist")
      }
      return {
        mount,
        parent: virtualEtcParentRecord(mount.driver.devId),
        leaf,
        trailingSlash: parsed.trailingSlash,
        linkChainTag: "",
      }
    }
    parent = await mount.driver.getattr(params.caller, dirIno)
  } else {
    const parentBytes = joinPathComponents(parentComps, parsed.absolute)
    try {
      const parentTarget = await params.resolveExistingParent(parentBytes)
      mount = parentTarget.mount
      parent = parentTarget.inode
      linkChainTag = parentTarget.linkChainTag
    } catch (err) {
      const virtualParent =
        isVfsErrnoError(err) && err.errno === Errno.ENOENT && params.resolveMissingEtcParent
          ? await params.resolveMissingEtcParent(leaf, parentComps, parsed.absolute)
          : undefined
      if (!virtualParent) throw err
      return {
        mount: virtualParent.mount,
        parent: virtualParent.parent,
        leaf,
        trailingSlash: parsed.trailingSlash,
        linkChainTag: "",
      }
    }
  }
  if (parent.kind !== NodeKinds.DIRECTORY) {
    throw new VfsErrnoError(Errno.ENOTDIR, "Parent path is not a directory")
  }
  checkInodeAccess(params.caller, parent, ACCESS_EXEC, mount.flags)
  return {
    mount,
    parent,
    leaf,
    trailingSlash: parsed.trailingSlash,
    linkChainTag,
  }
}

function accessMaskFor(access: OpenOptions["access"]): number {
  if (access === OpenAccess.SEARCH) return ACCESS_EXEC
  if (access === OpenAccess.READ) return ACCESS_READ
  if (access === OpenAccess.WRITE) return ACCESS_WRITE
  return ACCESS_READ | ACCESS_WRITE
}

/** The open-time access of a new description, as `FilesystemDriver.openDescription` receives it. */
function descriptionAccessOf(options: OpenOptions): DescriptionAccess {
  return {
    read: options.access === OpenAccess.READ || options.access === OpenAccess.READWRITE,
    write: options.access === OpenAccess.WRITE || options.access === OpenAccess.READWRITE,
    append: options.append === true,
  }
}

/** A pending `openDescription` call and the access it was given. */
export interface DescriptionAdmission {
  readonly access: DescriptionAccess
  readonly admitted: Promise<void>
}

/**
 * Tell the driver about a new description before it exists. Undefined for a driver without the
 * hook, so its opens take no extra await and allocate nothing.
 */
export function admitDriverDescription(
  driver: FilesystemDriver,
  caller: CallerContext,
  inode: InodeId,
  options: OpenOptions,
): DescriptionAdmission | undefined {
  if (!driver.openDescription) return undefined
  const access = descriptionAccessOf(options)
  return {
    access,
    admitted: callOpenDescription(driver.openDescription, driver, caller, inode, access),
  }
}

/** Call `hook`, turning a synchronous throw into a rejection so every caller cleans up one way. */
function callOpenDescription(
  hook: NonNullable<FilesystemDriver["openDescription"]>,
  driver: FilesystemDriver,
  caller: CallerContext,
  inode: InodeId,
  access: DescriptionAccess,
): Promise<void> {
  try {
    return hook.call(driver, caller, inode, access)
  } catch (err) {
    return Promise.reject(err)
  }
}

/** What a kernel open asks of the file it reaches, for the shared open rules. */
export function openIntentOf(
  options: OpenOptions,
): Pick<OpenIntent, "create" | "truncate" | "write"> {
  return {
    create: options.create === true,
    truncate: options.truncate === true,
    write: options.access === OpenAccess.WRITE || options.access === OpenAccess.READWRITE,
  }
}

/** Retain the inode when reopening an existing open file. */
export async function retainReopenResources(
  mount: MountNode,
  inode: InodeRecord,
  releaseMount: () => Promise<void>,
): Promise<void> {
  try {
    mount.driver.retainOpen(inode.ino, inode)
  } catch (err) {
    await releaseMount()
    throw err
  }
}

/** Validate target inode kind, executable lease write protection, and access bits for `openInner`. */
export function validateOpenTarget(params: {
  readonly inode: InodeRecord
  readonly mountFlags: MountFlags
  readonly createdNow: boolean
  readonly options: OpenOptions
  readonly caller: CallerContext
}): void {
  if (params.inode.kind === NodeKinds.SYMLINK) {
    throw new VfsErrnoError(Errno.ELOOP, "Cannot open symlink directly with noFollow")
  }
  if (
    (params.options.directory || params.options.access === OpenAccess.SEARCH) &&
    params.inode.kind !== NodeKinds.DIRECTORY
  ) {
    throw new VfsErrnoError(Errno.ENOTDIR, "O_DIRECTORY requires a directory target")
  }
  if (
    params.inode.kind === NodeKinds.DIRECTORY &&
    refusesDirectoryOpen(openIntentOf(params.options))
  ) {
    throw new VfsErrnoError(Errno.EISDIR, "Cannot open directory with write, truncate, or create")
  }
  if (params.createdNow) return
  // As Linux's sb_permission: a read-only mount refuses writes to files, directories and links,
  // never to a device or a FIFO.
  const effectiveFlags =
    params.inode.kind === NodeKinds.DEVICE || params.inode.kind === NodeKinds.FIFO
      ? { ...params.mountFlags, readOnly: false }
      : params.mountFlags
  // As Linux's build_open_flags, O_TRUNC asks for write permission whatever the access mode.
  const truncateMask = params.options.truncate ? ACCESS_WRITE : 0
  checkInodeAccess(
    params.caller,
    params.inode,
    accessMaskFor(params.options.access) | truncateMask,
    effectiveFlags,
  )
  if (params.inode.kind === NodeKinds.DEVICE && isTtyDeviceId(params.inode.deviceId)) {
    throw new VfsErrnoError(Errno.ENOTSUP, "Character device requires TTY transport")
  }
  // Only the kernel's FIFO open passes the intent: every other route fails closed here, before
  // any description, reservation or rendezvous is made, instead of opening the FIFO as data.
  if (params.inode.kind === NodeKinds.FIFO && !params.options.fifo) {
    throw new VfsErrnoError(Errno.ENOTSUP, "This open path cannot open a FIFO")
  }
}

function isTtyDeviceId(deviceId: string | undefined): boolean {
  return (
    deviceId === TtyDeviceKind.PTMX ||
    deviceId === TtyDeviceKind.TTY ||
    (deviceId?.startsWith("pts:") ?? false)
  )
}

/** Atomically retain an open directory pin for `openRoot`, verify liveness, and capture entry anchors. */
export async function retainAndVerifyRootDirectory<
  M extends WalkableMountNode & { readonly id: MountId },
>(params: {
  readonly mount: M
  readonly inode: InodeRecord
  readonly binding: "entry" | "inode"
  readonly caller: CallerContext
  readonly retainMountRef: (id: MountId) => void
  readonly releaseMountRef: (id: MountId) => Promise<void>
}): Promise<readonly EntryAnchor[] | undefined> {
  params.retainMountRef(params.mount.id)
  let inodeRetained = false
  try {
    const retained = params.mount.driver.tryRetainOpen
      ? params.mount.driver.tryRetainOpen(params.inode.ino)
      : (params.mount.driver.retainOpen(params.inode.ino, params.inode), true)
    if (!retained) {
      throw new VfsErrnoError(Errno.ENOENT, "Directory is being reclaimed")
    }
    inodeRetained = true
    const live = await params.mount.driver.getattr(params.caller, params.inode.ino)
    if (live.kind !== NodeKinds.DIRECTORY) {
      throw new VfsErrnoError(Errno.ENOTDIR, "Root capability requires a directory")
    }
    if (params.binding !== RootBinding.ENTRY) return undefined
    return await captureMountAncestorAnchors(params.mount, params.inode.ino, params.caller)
  } catch (err) {
    if (inodeRetained) params.mount.driver.releaseOpen(params.inode.ino)
    await params.releaseMountRef(params.mount.id)
    throw err
  }
}

export function incrementCoveredCount(map: Map<InodeId, number>, ino: InodeId): void {
  map.set(ino, (map.get(ino) ?? 0) + 1)
}

function decrementCoveredCount(map: Map<InodeId, number>, ino: InodeId): void {
  const next = (map.get(ino) ?? 1) - 1
  if (next <= 0) map.delete(ino)
  else map.set(ino, next)
}

interface ParentLeafTarget {
  readonly parentRoot: {
    stat(
      path: Uint8Array,
      options?: { readonly follow?: boolean },
    ): Promise<{ readonly kind: string }>
  }
  readonly leaf: Uint8Array
  readonly trailingSlash: boolean
}

export async function resolveOrCreateOpenTarget(params: {
  readonly rawPath: Uint8Array
  readonly options: OpenOptions
  readonly policy: ResolvePolicy
  readonly assertLive?: () => Promise<void>
  readonly resolveUnified: (
    rawPath: Uint8Array,
    policy: ResolvePolicy,
  ) => Promise<UnifiedResolveResult>
  readonly emitMutation: (ev: MutationWatchEvent) => Promise<void>
}): Promise<{ readonly target: ExistingTarget; readonly createdNow: boolean }> {
  const { rawPath, options, policy, assertLive, resolveUnified, emitMutation } = params
  const followFinal = !options.noFollow && !options.exclusive
  for (let attempt = 0; attempt < 2; attempt++) {
    if (assertLive) await assertLive()
    const resolved = await resolveUnified(rawPath, {
      ...policy,
      followFinal,
      allowMissingLeaf: true,
    })
    if (resolved.kind === "existing") {
      if (!options.exclusive) return { target: resolved, createdNow: false }
      throw new VfsErrnoError(Errno.EEXIST, "File already exists")
    }
    try {
      const created = await createFileInMissingParent({
        mountId: resolved.mount.id,
        driver: resolved.mount.driver,
        flags: resolved.mount.flags,
        parent: resolved.parent,
        leaf: resolved.leaf,
        trailingSlash: resolved.trailingSlash,
        linkChainTag: resolved.linkChainTag,
        options,
        caller: policy.caller,
        emitMutation,
      })
      return {
        target: {
          kind: "existing",
          mount: resolved.mount,
          inode: created.inode,
          entryVersion: created.entryVersion,
          linkChainTag: resolved.linkChainTag,
          trailingSlash: false,
        },
        createdNow: true,
      }
    } catch (err) {
      if (
        !options.exclusive &&
        isVfsErrnoError(err) &&
        (err.errno === Errno.EEXIST || err.errno === Errno.ESTALE) &&
        attempt === 0
      ) {
        continue
      }
      throw err
    }
  }
  throw new VfsErrnoError(Errno.EEXIST, "Concurrent create contention")
}

export function walkVirtualDirectory(component: Uint8Array, depth: number): number {
  if (isDot(component)) return depth
  if (isDotDot(component)) return depth - 1
  validateEntryName(component)
  return depth + 1
}

/**
 * A symlink or hard link's new name ending in '/', as Linux's `filename_create` answers it: an
 * existing entry, followed or not, is EEXIST and a missing one ENOENT.
 */
export async function refuseSlashedNewName(parent: ParentLeafTarget): Promise<never> {
  await parent.parentRoot.stat(parent.leaf, { follow: false })
  throw new VfsErrnoError(Errno.EEXIST, "File exists")
}

export function createMemfdMountNode(
  budget: TmpfsBudget,
  retainDriver: (driver: FilesystemDriver) => DriverAttachment,
): MountNode {
  const driver = new TmpfsDriver({ volumeId: "memfd-internal", budget })
  const driverRef = retainDriver(driver)
  return {
    id: "mnt-memfd",
    mountKey: 0,
    type: DriverKind.TMPFS,
    driverRef,
    driver,
    rootInode: driver.rootInode,
    retainsRootInode: false,
    flags: {
      readOnly: false,
      noexec: false,
      nodev: true,
    },
    mountPath: new Uint8Array(0),
    parentMount: undefined,
    coveredInode: undefined,
    children: new Map(),
    detached: false,
    unmounting: false,
    refCount: 0,
  }
}

export function buildMemfdOfdState(
  ofdId: bigint,
  mount: MountNode,
  caller: CallerContext,
  allowSealing: boolean,
  name?: Uint8Array,
  noexecSeal = false,
): SharedOfdState {
  const driver = mount.driver as TmpfsDriver
  const inode = driver.createAnonymousFile(caller, allowSealing, name, noexecSeal)
  mount.refCount++
  driver.retainOpen(inode.ino)
  return buildSharedOfdState(ofdId, mount, inode, { access: OpenAccess.READWRITE }, undefined)
}

export function createMountNode(params: {
  readonly id: MountId
  readonly mountKey: number
  readonly type: MountType
  readonly driverRef: DriverAttachment
  readonly rootInode: InodeId
  readonly retainsRootInode: boolean
  readonly flags: MountFlags
  readonly mountPath: Uint8Array
  readonly parentMount: MountNode | undefined
  readonly coveredInode: InodeId | undefined
}): MountNode {
  return {
    id: params.id,
    mountKey: params.mountKey,
    type: params.type,
    driverRef: params.driverRef,
    driver: params.driverRef.driver,
    rootInode: params.rootInode,
    retainsRootInode: params.retainsRootInode,
    flags: params.flags,
    mountPath: params.mountPath,
    parentMount: params.parentMount,
    coveredInode: params.coveredInode,
    children: new Map(),
    detached: false,
    unmounting: false,
    refCount: 0,
  }
}

export function retainTmpfsMountNode(mount: MountNode | undefined): TmpfsDriver | undefined {
  if (!mount || !(mount.driver instanceof TmpfsDriver)) return undefined
  if (mount.unmounting && !mount.detached) {
    throw new VfsErrnoError(Errno.EBUSY, "Mount is unmounting")
  }
  if (mount.detached && mount.refCount === 0) {
    throw new VfsErrnoError(Errno.ESTALE, "Mount is no longer active")
  }
  mount.refCount++
  return mount.driver
}

export function getTmpfsFileSeals(driver: TmpfsDriver | undefined, inode: InodeId): number {
  if (!driver) throw new VfsErrnoError(Errno.EINVAL, "File does not support sealing")
  return driver.getSeals(inode)
}

export function addTmpfsFileSeals(
  driver: TmpfsDriver | undefined,
  inode: InodeId,
  seals: number,
): void {
  if (!driver) throw new VfsErrnoError(Errno.EINVAL, "File does not support sealing")
  driver.addSeals(inode, seals)
}

export async function createSpecialNodeOnEngine(params: {
  readonly kind: SpecialNodeKind
  readonly rawPath: Uint8Array
  readonly policy: ResolvePolicy
  readonly caller: CallerContext
  readonly requestedMode: number
  readonly runSerialized: <T>(op: () => Promise<T>) => Promise<T>
  readonly resolveParentAndLeaf: (
    rawPath: Uint8Array,
    policy: ResolvePolicy,
  ) => Promise<{
    readonly mount: MountNode
    readonly parent: InodeRecord
    readonly leaf: Uint8Array
    readonly trailingSlash: boolean
  }>
  readonly emitMutation: (ev: MutationWatchEvent) => Promise<void>
  readonly isVirtualLocaltimeSlot?: (
    mountId: MountId,
    parentIno: InodeId,
    leaf: Uint8Array,
  ) => Promise<boolean>
}): Promise<SocketNodeIdentity> {
  return params.runSerialized(async () => {
    const res = await params.resolveParentAndLeaf(params.rawPath, params.policy)
    return createSpecialInodeInParent(
      params.kind,
      res.mount,
      res.parent,
      res.leaf,
      res.trailingSlash,
      params.caller,
      params.emitMutation,
      params.requestedMode,
      params.isVirtualLocaltimeSlot,
    )
  })
}

export function unlinkMountNode(
  node: MountNode,
  mounts: Map<MountId, MountNode>,
  clearRootIfMatch: (node: MountNode) => void,
): void {
  node.detached = true
  if (node.parentMount && node.coveredInode !== undefined) {
    node.parentMount.children.delete(node.coveredInode)
    node.parentMount.refCount = Math.max(0, node.parentMount.refCount - 1)
    decrementCoveredCount(node.parentMount.driverRef.coveredInodes, node.coveredInode)
  }
  clearRootIfMatch(node)
  mounts.delete(node.id)
}

export async function retireMountNodesByKind(
  kind: FilesystemDriver["kind"],
  mounts: Map<MountId, MountNode>,
  detachedMounts: Map<MountId, MountNode>,
  unlink: (node: MountNode) => void,
  finalize: (node: MountNode) => Promise<void>,
): Promise<void> {
  for (const table of [mounts, detachedMounts]) {
    for (const node of Array.from(table.values())) {
      if (node.driver.kind !== kind) continue
      if (node.detached) table.delete(node.id)
      else unlink(node)
      await finalize(node)
    }
  }
}

export async function retireHostMountNodes(
  mounts: Map<MountId, MountNode>,
  detachedMounts: Map<MountId, MountNode>,
  unlink: (node: MountNode) => void,
  finalize: (node: MountNode) => Promise<void>,
): Promise<void> {
  return retireMountNodesByKind(DriverKind.HOST, mounts, detachedMounts, unlink, finalize)
}

export function retainDirectoryTarget(
  target: ExistingTarget,
  caller: CallerContext,
  retainMountRef: (mountId: MountId) => void,
): RetainedDirRef {
  if (target.inode.kind !== NodeKinds.DIRECTORY) {
    throw new VfsErrnoError(Errno.ENOTDIR, "Not a directory")
  }
  checkInodeAccess(caller, target.inode, ACCESS_EXEC, target.mount.flags)
  retainMountRef(target.mount.id)
  target.mount.driver.retainOpen(target.inode.ino, target.inode)
  return { mountId: target.mount.id, dirIno: target.inode.ino }
}

export function cloneDirectoryRef(
  mount: MountNode | undefined,
  ref: RetainedDirRef,
  retainMountRef: (mountId: MountId) => void,
): RetainedDirRef {
  if (!mount) throw new VfsErrnoError(Errno.ENOENT, "Directory mount released")
  retainMountRef(mount.id)
  mount.driver.retainOpen(ref.dirIno)
  return { mountId: ref.mountId, dirIno: ref.dirIno }
}

export async function releaseDirectoryRef(
  mount: MountNode | undefined,
  ref: RetainedDirRef,
  releaseMountRef: (mountId: MountId) => Promise<void>,
): Promise<void> {
  if (!mount) return
  mount.driver.releaseOpen(ref.dirIno)
  await releaseMountRef(ref.mountId)
}

/** Enforce POSIX trailing-slash directory requirements on rename operands before mutation. */
export async function validateRenameTrailingSlash(
  from: ParentLeafTarget,
  to: ParentLeafTarget,
): Promise<void> {
  if (!from.trailingSlash && !to.trailingSlash) return
  const fromStat = await from.parentRoot.stat(from.leaf, { follow: false })
  if (fromStat.kind !== NodeKinds.DIRECTORY) {
    throw new VfsErrnoError(Errno.ENOTDIR, "Trailing slash requires a directory")
  }
  if (!to.trailingSlash) return
  try {
    const toStat = await to.parentRoot.stat(to.leaf, { follow: false })
    if (toStat.kind !== NodeKinds.DIRECTORY) {
      throw new VfsErrnoError(Errno.ENOTDIR, "Trailing slash requires a directory")
    }
  } catch (err) {
    if (err instanceof VfsErrnoError && err.errno === Errno.ENOENT) return
    throw err
  }
}
