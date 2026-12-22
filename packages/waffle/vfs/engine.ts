import { authorizeMutation } from "./mutation-authority.js"
import {
  encodeBytePath,
  joinPathComponents,
  parseBytePath,
  parseMountPath,
  type ParsedBytePath,
} from "./bytes.js"
import {
  addTmpfsFileSeals,
  buildMemfdOfdState,
  buildSharedOfdState,
  cloneDirectoryRef,
  createMemfdMountNode,
  createMountNode,
  createSpecialNodeOnEngine,
  getTmpfsFileSeals,
  releaseDirectoryRef,
  retainDirectoryTarget,
  retainTmpfsMountNode,
  retireHostMountNodes,
  retireMountNodesByKind,
  unlinkMountNode,
  type SpecialNodeKind,
  validateResolvedSocketTarget,
  type SocketNodeIdentity,
  incrementCoveredCount,
  lostWrites,
  reconstructCanonicalDirPath,
  reconstructCanonicalInodePath,
  resolveMutationParent,
  retainAndVerifyRootDirectory,
  EntryBoundRoots,
  type DriverAttachment,
  type ExistingTarget,
  type MountNode,
  type OpenTruncation,
  type ResolvePolicy,
  type RetainedDirRef,
  type SyncCaller,
  type UnifiedResolveResult,
  type WalkStop,
  type WasiEngineHost,
  isServedZoneinfoMount,
} from "./engine-helpers.js"
export type { RetainedDirRef, WasiEngineHost } from "./engine-helpers.js"
import {
  inspectPathPublishOp,
  runPathPublishOp,
  runRootedPublishOp,
  type EnginePublishHost,
  type PathPublishInspectOptions,
  type PathPublishOptions,
} from "./shared/engine-publish.js"
import { fenceUnmount, type UnmountOptions } from "./engine-unmount.js"
import { Errno, VfsErrnoError, isVfsErrnoError } from "./errno.js"
import { VfsLockManager } from "./locks.js"
import {
  InodeWriteSerializer,
  createOpenFileHandle,
  type OfdHost,
  type VfsOpenFile,
} from "./ofd.js"
import { ACCESS_READ, ACCESS_WRITE } from "./permissions.js"
import {
  acquireExecutableLeaseOp,
  chmodPathOp,
  DEFAULT_EXEC_CALLER,
  matchFileContentOp,
  probeExecutableOp,
  readlinkPathOp,
  statFileIdentityOp,
  statPathOp,
  statPathWithCacheabilityOp,
  type AcquireExecutableOptions,
  type EngineHostOpsBridge,
  type FileIdentityRevision,
  type FileRevisionMatchFilter,
  type MatchedFileContent,
  type StatPathOptions,
} from "./engine-host-ops.js"
export type {
  AcquireExecutableOptions,
  FileIdentityRevision,
  FileRevisionMatchFilter,
  MatchedFileContent,
} from "./engine-host-ops.js"
import {
  compactLinkChainTag,
  createRootedHandle,
  openFusedRevisionStream,
  rootSymlinkPolicy,
  type FusedReadStream,
  type RootedHost,
  type RootedPublishContext,
  type RootedRegistration,
  type VfsRootedFilesystem,
} from "./rooted.js"
import { TmpfsBudget, TmpfsDriver } from "./tmpfs.js"
import {
  WatchChangeKind,
  MutationKind,
  ROOT_CALLER,
  DriverKind,
  type BytePath,
  type CallerContext,
  type CommitReceipt,
  type FilesystemDriver,
  type InodeId,
  type InodeRecord,
  type MountFlags,
  type MountId,
  type MountInfo,
  type MountType,
  type OpenOptions,
  type PathStat,
  type RootOptions,
  type RootSymlinkPolicy,
  type SyncResult,
  type VfsExecutableLease,
  type VfsExecutableProbe,
  RootBinding,
} from "./types.js"
import {
  VIRTUAL_LOCALTIME_NAME,
  VIRTUAL_LOCALTIME_PATH,
  VirtualLocaltimeView,
  isLocaltimeComponent,
  isVirtualEtcParentRecord,
  isVirtualLocaltimeRecord,
} from "./shared/virtual-localtime.js"
import {
  continueUnifiedOnceOp,
  isPhysicalEtcDirectory,
  resolveMissingEtcParentForLocaltime,
  resolveUnifiedOnceOp,
  type EngineWalkHost,
  type VirtualLocaltimeEngineBridge,
} from "./shared/engine-walk.js"
import {
  createServedZoneinfoMount,
  type ZoneinfoFallbackBridge,
} from "./shared/zoneinfo-fallback.js"
import { ZONEINFOFS_MOUNT_FLAGS } from "./shared/zoneinfofs.js"
import { VfsWatchManager } from "./watch.js"
import { NestedWalks } from "./shared/nested-walks.js"
import {
  restartWalkOnce,
  retainWalkedInode,
  retryVanishedInode,
  useWalkedInode,
} from "./walk-retry.js"
import { NodeKinds } from "../core/node-kinds.js"
import { OpenAccess } from "../core/open-access.js"
import { openPathOnly, openTarget } from "./engine-wasi-ops.js"
import {
  EngineChangeHub,
  syncAllAttachedDrivers,
  syncAttachedDriverEpoch,
  syncSingleAttachedDriver,
  type AcceptedWritePressure,
  type DriverChangeListener,
  type EngineSyncHost,
} from "./shared/engine-sync.js"
export type { DriverChangeListener } from "./shared/engine-sync.js"

export interface MountDriverOptions {
  readonly at: BytePath
  readonly driver: FilesystemDriver
  readonly type?: MountType
  readonly readOnly?: boolean
  readonly noexec?: boolean
  readonly nodev?: boolean
  readonly createMountPoint?: boolean
}

export interface VfsEngineOptions {
  readonly tmpfsBudget?: TmpfsBudget
  readonly locks?: VfsLockManager
  readonly watches?: VfsWatchManager
  readonly entryBoundRoots?: EntryBoundRoots
  /** Per-engine default IANA timezone exposed via virtual `/etc/localtime` (defaults to `"UTC"`). */
  readonly timezone?: string
}

/**
 * Authoritative single-owner VFS engine (Spec Sections 3, 4, 12).
 * Owns the mount tree, covered-dentry traversal, serialized namespace commits,
 * permission checks, OFDs, three-class advisory locks, rooted capabilities, and watches.
 */
export class VfsEngine {
  readonly tmpfsBudget: TmpfsBudget
  readonly locks: VfsLockManager
  readonly watches: VfsWatchManager

  private readonly mounts = new Map<MountId, MountNode>()
  private readonly detachedMounts = new Map<MountId, MountNode>()
  // Remember release for as long as a caller can supply the same driver again.
  private readonly driverAttachments = new WeakMap<FilesystemDriver, DriverAttachment>()
  /**
   * Every driver mounted or still open after its unmount, until its release has settled. One whose
   * last commit lost writes stays until the page has heard of it from a sync.
   */
  private readonly attachedDrivers = new Set<DriverAttachment>()
  private awaitsReleases = true
  private readonly registeredRoots = new WeakMap<VfsRootedFilesystem, RootedRegistration>()
  private readonly entryBoundRoots: EntryBoundRoots
  private readonly changes = new EngineChangeHub()
  private readonly inodeWrites = new InodeWriteSerializer()
  private rootMount: MountNode | undefined
  private memfdMount: MountNode | undefined
  private zoneinfoMount: MountNode | undefined
  private createZoneinfo: (() => FilesystemDriver) | undefined
  private nextMountSeq = 1
  private nextFsSeq = 1
  private nextOfdId = 1n
  private wasiHost: WasiEngineHost | undefined
  private virtualLocaltime: VirtualLocaltimeView
  private rollbackSeq = 0
  private mutationChain: Promise<void> = Promise.resolve()

  constructor(options: VfsEngineOptions = {}) {
    this.tmpfsBudget = options.tmpfsBudget ?? new TmpfsBudget()
    this.locks = options.locks ?? new VfsLockManager()
    this.watches = options.watches ?? new VfsWatchManager()
    this.entryBoundRoots = options.entryBoundRoots ?? new EntryBoundRoots()
    this.virtualLocaltime = new VirtualLocaltimeView(options.timezone)
  }

  /** Resolved IANA timezone served by this engine's virtual `/etc/localtime` fallback symlink. */
  get timezone(): string {
    return this.virtualLocaltime.timezone
  }

  /** Target path (`/usr/share/zoneinfo/<timezone>`) of this engine's virtual `/etc/localtime`. */
  virtualLocaltimeTarget(): string {
    return this.virtualLocaltime.targetPath
  }

  /** True iff `entryName` is the virtual `/etc/localtime` leaf name (`"localtime"`). */
  isVirtualLocaltimeName(entryName: string): boolean {
    return entryName === VIRTUAL_LOCALTIME_NAME
  }

  /** Configure this engine's per-instance timezone during kernel startup. */
  setTimezone(timezone: string): void {
    this.virtualLocaltime = new VirtualLocaltimeView(timezone)
    this.notifyNamespaceChange()
  }

  /**
   * Serve time zone data at `/usr/share/zoneinfo` when the root volume has none there. Without
   * this, as in a stored workspace opened on its own, a path finds only what the volumes hold.
   */
  serveZoneinfo(createDriver: () => FilesystemDriver): void {
    this.createZoneinfo = createDriver
    this.notifyNamespaceChange()
  }

  /** Subscribe to every namespace, mount, or file/metadata change for transport cache invalidation. */
  onNamespaceChange(listener: () => void): () => void {
    return this.changes.onNamespaceChange(listener)
  }

  /** Subscribe to accepted mutations on a concrete driver (excludes mount-table invalidations). */
  onDriverChange(listener: DriverChangeListener): () => void {
    return this.changes.onDriverChange(listener)
  }

  private notifyNamespaceChange(): void {
    this.changes.notifyNamespaceChange()
  }

  private async emitMutationAndInvalidate(
    event: Parameters<VfsWatchManager["emitMutation"]>[0],
    writePressure?: AcceptedWritePressure,
  ): Promise<void> {
    this.entryBoundRoots.noteChange(event)
    this.changes.notifyNamespaceChange()
    await this.watches.emitMutation(event)
    this.changes.notifyDriverChange(
      event.driver,
      event.kind !== WatchChangeKind.METADATA,
      writePressure,
    )
  }

  /** Serialize every namespace/metadata mutation and watch watermark publication. */
  private runSerializedMutation<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.mutationChain.then(fn, fn)
    this.mutationChain = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  /** Mount a filesystem driver at `at` (root `/` must be mounted first). */
  async mount(
    options: MountDriverOptions,
    caller: CallerContext = ROOT_CALLER,
    prepared?: ParsedBytePath,
  ): Promise<MountInfo> {
    return this.runSerializedMutation(async () => {
      const rawPath = encodeBytePath(options.at)
      const parsed = prepared ?? parseMountPath(rawPath)
      const isZoneinfo = options.driver.kind === DriverKind.ZONEINFOFS
      const flags: MountFlags = isZoneinfo
        ? ZONEINFOFS_MOUNT_FLAGS
        : {
            readOnly: Boolean(options.readOnly) || Boolean(options.driver.readOnlyDriver),
            noexec: Boolean(options.noexec),
            nodev: Boolean(options.nodev),
          }
      const mountType = options.type ?? options.driver.kind
      if (parsed.components.length === 0) return this.mountRoot(options.driver, mountType, flags)
      const target = await this.resolveMountPoint(rawPath, parsed, options.createMountPoint, caller)
      return this.attachChildMount(
        target.mount,
        target.inode.ino,
        this.retainDriverAttachment(options.driver),
        options.driver.rootInode,
        false,
        mountType,
        flags,
        joinPathComponents(parsed.components, true),
      )
    })
  }

  async prepareMount(at: BytePath, createMountPoint: boolean): Promise<ParsedBytePath> {
    const rawPath = encodeBytePath(at)
    const parsed = parseMountPath(rawPath)
    await this.runSerializedMutation(async () => {
      if (parsed.components.length === 0) {
        if (this.rootMount)
          throw new VfsErrnoError(Errno.EBUSY, "Root filesystem is already mounted")
        return
      }
      const root = this.requireRootMount()
      const result = await this.resolveUnified(
        rawPath,
        {
          ...this.unconfinedPolicy(root, ROOT_CALLER, true),
          allowMissingLeaf: false,
          dryRunCreateDirs: createMountPoint,
          attachedOnly: true,
          checkDirectoryComponents: createMountPoint,
        },
        parsed,
      )
      if (result.kind === "existing") this.assertMountPoint(result)
    })
    return parsed
  }

  private async resolveMountPoint(
    rawPath: Uint8Array,
    parsed: ParsedBytePath,
    createMountPoint: boolean | undefined,
    caller: CallerContext,
  ): Promise<ExistingTarget> {
    const root = this.requireRootMount()
    const target = await this.resolveExisting(
      rawPath,
      {
        ...this.unconfinedPolicy(root, caller, true),
        attachedOnly: true,
        ...(createMountPoint ? { createMissingDirsMode: 0o755 } : {}),
      },
      parsed,
    )
    this.assertMountPoint(target)
    return target
  }

  private assertMountPoint(target: ExistingTarget): void {
    if (target.inode.kind !== NodeKinds.DIRECTORY)
      throw new VfsErrnoError(Errno.ENOTDIR, "Mount point must be a directory")
    if (target.mount.children.has(target.inode.ino))
      throw new VfsErrnoError(Errno.EBUSY, "Directory already has a child mount")
  }

  async createMountPoint(at: BytePath, parsed: ParsedBytePath): Promise<void> {
    if (parsed.components.length === 0) return
    await this.runSerializedMutation(async () => {
      const root = this.requireRootMount()
      const target = await this.resolveExisting(
        encodeBytePath(at),
        { ...this.unconfinedPolicy(root, ROOT_CALLER, true), createMissingDirsMode: 0o755 },
        parsed,
      )
      this.assertMountPoint(target)
    })
  }

  /** Create a bind mount referencing an owner-issued directory capability (Spec Section 3.1). */
  async bindMount(
    source: VfsRootedFilesystem,
    at: BytePath,
    options: { readonly readOnly: boolean; readonly createMountPoint?: boolean },
    caller: CallerContext = ROOT_CALLER,
  ): Promise<MountInfo> {
    return this.runSerializedMutation(async () => {
      const reg = this.resolveRegisteredRoot(source)
      await reg.assertLive()
      const sourceMount = this.requireActiveMount(reg.mountId)
      const rawPath = encodeBytePath(at)
      const parsed = parseBytePath(rawPath)
      if (!parsed.absolute || parsed.components.length === 0) {
        throw new VfsErrnoError(Errno.EINVAL, "Bind mount target must be a non-root absolute path")
      }
      const root = this.requireRootMount()
      const target = await this.resolveExisting(rawPath, {
        ...this.unconfinedPolicy(root, caller, true),
        attachedOnly: true,
        ...(options.createMountPoint ? { createMissingDirsMode: 0o755 } : {}),
      })
      if (target.inode.kind !== NodeKinds.DIRECTORY) {
        throw new VfsErrnoError(Errno.ENOTDIR, "Bind mount target must be a directory")
      }
      if (target.mount.children.has(target.inode.ino)) {
        throw new VfsErrnoError(Errno.EBUSY, "Target directory already has a mount")
      }
      const flags: MountFlags = {
        readOnly: sourceMount.flags.readOnly || options.readOnly,
        noexec: sourceMount.flags.noexec,
        nodev: sourceMount.flags.nodev,
      }
      const driverRef = this.retainDriverAttachment(sourceMount.driver)
      sourceMount.driver.retainOpen(reg.rootInode)
      return this.attachChildMount(
        target.mount,
        target.inode.ino,
        driverRef,
        reg.rootInode,
        true,
        "bind",
        flags,
        joinPathComponents(parsed.components, true),
      )
    })
  }

  /**
   * Unmount by mount ID. Rejects with EBUSY while referenced unless `detach: true`.
   *
   * The mount leaves the namespace inside the serialized mutation; its driver is released after
   * it, as Linux's umount(2) drops the namespace lock before the final teardown and still waits
   * for that teardown to finish. Releasing waits for the driver's running calls, which for a host
   * directory can be host calls that never return, so it must not hold back every other mutation
   * in the engine. The returned promise still settles only once the driver is released.
   */
  async unmount(id: MountId, options?: UnmountOptions): Promise<void> {
    const detached = await this.detachMount(id, options)
    if (detached) await this.finalizeDetachedMount(detached)
  }

  /** Take mount `id` out of the namespace; returns it when nothing references it any more. */
  private detachMount(id: MountId, options?: UnmountOptions): Promise<MountNode | undefined> {
    return this.runSerializedMutation(async () => {
      const node = this.mounts.get(id)
      if (!node || isServedZoneinfoMount(node)) {
        throw new VfsErrnoError(Errno.ENOENT, "Unknown mount id")
      }
      const commit = fenceUnmount(node, options)
      if (commit) await commit
      if (node.refCount > 0 && !options?.detach) {
        node.unmounting = false
        throw new VfsErrnoError(Errno.EBUSY, "Mount became busy during unmount")
      }
      this.unlinkMount(node)
      this.notifyNamespaceChange()
      this.detachedMounts.set(id, node)
      this.watches.invalidateMount(id, "reopened")
      if (node.refCount > 0) return undefined
      this.detachedMounts.delete(id)
      return node
    })
  }

  private unlinkMount(node: MountNode): void {
    unlinkMountNode(node, this.mounts, (n) => {
      if (this.rootMount === n) this.rootMount = undefined
    })
  }

  /** Terminal cleanup after failed startup or after all users of this kernel have drained. */
  retireHostMounts(): Promise<void> {
    return retireHostMountNodes(
      this.mounts,
      this.detachedMounts,
      (n) => this.unlinkMount(n),
      (n) => this.finalizeDetachedMount(n),
    )
  }

  /** Release every active or detached zoneinfofs mount on kernel shutdown or failed init. */
  retireZoneinfoMounts(): Promise<void> {
    return retireMountNodesByKind(
      DriverKind.ZONEINFOFS,
      this.mounts,
      this.detachedMounts,
      (n) => this.unlinkMount(n),
      (n) => this.finalizeDetachedMount(n),
    )
  }

  /** The mount table. The served zoneinfo directory is attached nowhere, so it is not in it. */
  listMounts(): readonly MountInfo[] {
    const attached = Array.from(this.mounts.values()).filter((node) => !isServedZoneinfoMount(node))
    return attached.map((node) => this.toMountInfo(node))
  }

  /** Internal lookup of the backing driver for an active, detached, or anonymous memfd mount ID. */
  getDriverForMount(id: MountId): FilesystemDriver | undefined {
    return this.findMount(id)?.driver
  }

  /** Return the `TmpfsDriver` backing `mountId` (including anonymous memfds), or `undefined`. */
  resolveTmpfsDriver(mountId: MountId): TmpfsDriver | undefined {
    const driver = this.findMount(mountId)?.driver
    return driver instanceof TmpfsDriver ? driver : undefined
  }

  /** Retain a mount reference for an active `MAP_SHARED` mapping on an already-open tmpfs file. */
  retainTmpfsMountRef(mountId: MountId): TmpfsDriver | undefined {
    return retainTmpfsMountNode(this.findMount(mountId))
  }

  /** Release a mount reference previously retained by `retainTmpfsMountRef`. */
  releaseTmpfsMountRef(mountId: MountId): Promise<void> {
    return this.releaseMountRef(mountId)
  }

  /** Create an anonymous unlinked tmpfs file (`memfd_create`) sharing this engine's tmpfs budget. */
  createMemfd(
    caller: CallerContext,
    allowSealing: boolean,
    name?: Uint8Array,
    noexecSeal = false,
  ): VfsOpenFile {
    const mount =
      this.memfdMount ??
      (this.memfdMount = createMemfdMountNode(this.tmpfsBudget, (d) =>
        this.retainDriverAttachment(d),
      ))
    const shared = buildMemfdOfdState(
      this.nextOfdId++,
      mount,
      caller,
      allowSealing,
      name,
      noexecSeal,
    )
    return createOpenFileHandle(this.ofdHost(), shared, caller)
  }

  /** Return the raw `memfd_create` name bytes if `file` names an anonymous memfd inode. */
  getMemfdName(file: VfsOpenFile): Uint8Array | undefined {
    return this.resolveTmpfsDriver(file.mountId)?.getMemfdName(file.inode)
  }

  /** Read the Linux `F_SEAL_*` bitmask for a sealable tmpfs file, or throw `EINVAL`. */
  getFileSeals(file: VfsOpenFile): number {
    return getTmpfsFileSeals(this.resolveTmpfsDriver(file.mountId), file.inode)
  }

  /** Add Linux `F_SEAL_*` bits to a sealable tmpfs file, enforcing `F_SEAL_SEAL` and `EBUSY`. */
  addFileSeals(file: VfsOpenFile, seals: number): void {
    addTmpfsFileSeals(this.resolveTmpfsDriver(file.mountId), file.inode, seals)
  }

  private findMount(mountId: MountId): MountNode | undefined {
    if (this.memfdMount?.id === mountId) return this.memfdMount
    return this.mounts.get(mountId) ?? this.detachedMounts.get(mountId)
  }

  /** Obtain a mount-confined RootedFilesystem capability (Spec Sections 4.1, 12). */
  async openRoot(
    path: BytePath,
    options: RootOptions = {},
    caller: CallerContext = ROOT_CALLER,
    cwd?: RetainedDirRef,
  ): Promise<VfsRootedFilesystem> {
    const root = this.requireRootMount()
    const resolved = await this.resolveExisting(encodeBytePath(path), {
      ...this.unconfinedPolicy(root, caller, true, cwd),
      allowMagicLinks: false,
      absoluteSymlinks: rootSymlinkPolicy(options),
    })
    return this.bindRoot(resolved, options, caller)
  }

  private async bindRoot(
    resolved: ExistingTarget,
    options: RootOptions,
    caller: CallerContext,
  ): Promise<VfsRootedFilesystem> {
    if (resolved.inode.kind !== NodeKinds.DIRECTORY) {
      throw new VfsErrnoError(Errno.ENOTDIR, "Root capability requires a directory")
    }
    const anchors = await retainAndVerifyRootDirectory({
      mount: resolved.mount,
      inode: resolved.inode,
      binding: options.binding ?? "entry",
      caller,
      retainMountRef: (id) => this.retainMountRef(id),
      releaseMountRef: (id) => this.releaseMountRef(id),
    })
    const ownerToken = Symbol("vfs-root")
    const { handle, registration } = createRootedHandle(
      this.rootedHost(),
      this.toRootedMountView(resolved.mount),
      resolved.inode.ino,
      anchors,
      rootSymlinkPolicy(options),
      caller,
      ownerToken,
    )
    this.registeredRoots.set(handle, registration)
    this.entryBoundRoots.add(registration)
    return handle
  }

  /** Resolve a host lookup once, keeping the selected inode for any further reads. */
  lookupPath(path: Uint8Array) {
    return retryVanishedInode(() => this.lookupPathOnce(path))
  }

  private async lookupPathOnce(path: Uint8Array) {
    const caller = ROOT_CALLER
    const target = await this.resolveExisting(
      path,
      this.unconfinedPolicy(this.requireRootMount(), caller, false),
    )
    const { inode, mount } = target
    if (inode.kind === NodeKinds.DIRECTORY) {
      const root = await this.bindRoot(target, { binding: RootBinding.INODE }, caller)
      return { kind: NodeKinds.DIRECTORY, inode, mount, root } as const
    }
    if (inode.kind === NodeKinds.SYMLINK) {
      const link = await this.readResolvedLink(target, caller)
      return { kind: NodeKinds.SYMLINK, inode, link } as const
    }
    return { kind: "leaf", inode } as const
  }

  /** Resolve and stat across mounts (ordinary guest VFS traversal, crosses mounts). */
  statPath(path: BytePath, options: StatPathOptions = {}): Promise<PathStat> {
    return statPathOp(this.hostOpsBridge(), path, options)
  }

  private hostOpsBridge(): EngineHostOpsBridge {
    return {
      requireRootMount: () => this.requireRootMount(),
      unconfinedPolicy: (r, c, f, cwd) => this.unconfinedPolicy(r, c, f, cwd),
      resolveExisting: (rawPath, policy) => this.resolveExisting(rawPath, policy),
      readResolvedLink: (target, caller) => this.readResolvedLink(target, caller),
      runSerializedMutation: (fn) => this.runSerializedMutation(fn),
      rollbackEpoch: () => this.rollbackSeq,
      emitMutationAndInvalidate: (ev) => this.emitMutationAndInvalidate(ev),
      retainMountRef: (id) => this.retainMountRef(id),
      releaseMountRef: (id) => this.releaseMountRef(id),
    }
  }

  /** Acquire a pinned executable revision lease under `caller` (default guest `1000:1000`). */
  acquireExecutableLease(
    path: BytePath,
    caller = DEFAULT_EXEC_CALLER,
    options?: AcquireExecutableOptions,
  ): Promise<VfsExecutableLease | undefined> {
    return acquireExecutableLeaseOp(this.hostOpsBridge(), path, caller, options)
  }

  /** Probe an executable path under `caller` without retaining an open lease. */
  probeExecutable(
    path: BytePath,
    caller = DEFAULT_EXEC_CALLER,
    options?: AcquireExecutableOptions,
  ): Promise<VfsExecutableProbe | undefined> {
    return probeExecutableOp(this.hostOpsBridge(), path, caller, options)
  }

  /** Linearized identity lookup for host binding without requiring `X_OK`. */
  statFileIdentity(path: BytePath): Promise<FileIdentityRevision | undefined> {
    return statFileIdentityOp(this.hostOpsBridge(), path)
  }

  /** Host `chmod` across the full page namespace under the serialized mutation lock. */
  chmodPath(path: BytePath, mode: number, caller: CallerContext = ROOT_CALLER): Promise<void> {
    return chmodPathOp(this.hostOpsBridge(), path, mode, caller)
  }

  /**
   * Read-only, bounded, no-follow `ROOT_CALLER` check that `path` is a regular file whose live
   * revision matches `expected` bytes (and optionally one of `ifRevisions`).
   */
  matchFileContent(
    path: BytePath,
    expected: Uint8Array,
    ifRevisions?: readonly FileRevisionMatchFilter[],
  ): Promise<MatchedFileContent> {
    return matchFileContentOp(this.hostOpsBridge(), path, expected, ifRevisions)
  }

  /** Resolve and stat across mounts while reporting whether all visited mounts are cacheable. */
  statPathWithCacheability(
    path: BytePath,
    options: {
      readonly follow?: boolean
      readonly caller?: CallerContext
      readonly cwd?: RetainedDirRef
    } = {},
  ): Promise<
    | { readonly kind: "stat"; readonly stat: PathStat; readonly cacheable: boolean }
    | { readonly kind: "enoent"; readonly cacheable: boolean }
  > {
    return statPathWithCacheabilityOp(this.hostOpsBridge(), path, options)
  }

  /** Open a single-revision stream for fused readFile without whole-file owner buffers (§10.2). */
  async openFusedReadStream(
    path: BytePath,
    maxBytes: number,
    caller: CallerContext = ROOT_CALLER,
    cwd?: RetainedDirRef,
  ): Promise<FusedReadStream> {
    const root = this.requireRootMount()
    return retryVanishedInode(async () => {
      const target = await this.resolveExisting(
        encodeBytePath(path),
        this.unconfinedPolicy(root, caller, true, cwd),
      )
      this.retainMountRef(target.mount.id)
      return openFusedRevisionStream(
        this.toRootedMountView(target.mount),
        target,
        maxBytes,
        caller,
        () => this.releaseMountRef(target.mount.id),
      )
    })
  }

  /** Read symlink target across mounts (ordinary guest VFS traversal). */
  readlinkPath(
    path: BytePath,
    caller: CallerContext = ROOT_CALLER,
    cwd?: RetainedDirRef,
  ): Promise<Uint8Array> {
    return readlinkPathOp(this.hostOpsBridge(), path, caller, cwd)
  }

  private async readResolvedLink({ mount, inode }: ExistingTarget, caller: CallerContext) {
    if (isVirtualLocaltimeRecord(inode)) return this.virtualLocaltime.readlink().target
    this.retainMountRef(mount.id)
    try {
      retainWalkedInode(mount.driver, inode)
      try {
        return (await useWalkedInode(mount.driver.readlink(caller, inode.ino))).target
      } finally {
        mount.driver.releaseOpen(inode.ino)
      }
    } finally {
      await this.releaseMountRef(mount.id)
    }
  }

  private wrapParentRoot(
    res: {
      readonly mount: MountNode
      readonly parent: InodeRecord
      readonly leaf: Uint8Array
      readonly trailingSlash: boolean
    },
    caller: CallerContext,
    symlinkPolicy: RootSymlinkPolicy,
    label: string,
  ) {
    const virtualEtcParent = isVirtualEtcParentRecord(res.parent)
    this.retainMountRef(res.mount.id)
    if (!virtualEtcParent) {
      res.mount.driver.retainOpen(res.parent.ino, res.parent)
    }
    const { handle, registration } = createRootedHandle(
      this.rootedHost(),
      this.toRootedMountView(res.mount),
      res.parent.ino,
      undefined,
      symlinkPolicy,
      caller,
      Symbol(label),
      virtualEtcParent,
    )
    this.registeredRoots.set(handle, registration)
    return {
      mountId: res.mount.id,
      parentRoot: handle,
      leaf: res.leaf,
      trailingSlash: res.trailingSlash,
    }
  }

  /** Resolve a pathname's parent directory across mounts and return a temporary rooted handle on it. */
  async openParentRootForPath(
    path: BytePath,
    caller: CallerContext = ROOT_CALLER,
    cwd?: RetainedDirRef,
  ) {
    const res = await this.resolveParentAndLeaf(
      encodeBytePath(path),
      this.unconfinedPolicy(this.requireRootMount(), caller, false, cwd),
    )
    return this.wrapParentRoot(res, caller, "in-root", "vfs-parent-root")
  }

  /** Open a file across mounts (ordinary guest VFS traversal, crosses mounts). */
  async openPath(
    path: BytePath,
    options: OpenOptions,
    caller: CallerContext = ROOT_CALLER,
    cwd?: RetainedDirRef,
  ): Promise<VfsOpenFile> {
    const root = this.requireRootMount()
    return this.openUnderPolicy(
      encodeBytePath(path),
      options,
      this.unconfinedPolicy(root, caller, !options.noFollow, cwd),
    )
  }

  /** The key of the mount at `/`, which no later mount gets again; undefined without one. */
  get rootMountKey(): number | undefined {
    return this.rootMount?.mountKey
  }

  /** Identity of the mounted filesystem root (`/`), or throws `ENOENT` if unmounted. */
  rootMountIdentity(): { readonly mountId: MountId; readonly rootIno: InodeId } {
    const root = this.requireRootMount()
    return { mountId: root.id, rootIno: root.rootInode }
  }

  private socketPolicy(caller: CallerContext, cwd: RetainedDirRef | undefined, confined: boolean) {
    return confined && cwd
      ? this.wasiOpsHost().policyFor(caller, true, cwd, false)
      : this.unconfinedPolicy(this.requireRootMount(), caller, true, cwd)
  }

  /**
   * Create a real `"socket"` inode at `rawPath` for AF_UNIX `bind()` (throws EADDRINUSE if exists).
   * Scope binds ask 0600 under umask (docs/unix-sockets.md); POSIX AF_UNIX bind asks 0777.
   */
  createSocketNode(
    rawPath: Uint8Array,
    caller: CallerContext = ROOT_CALLER,
    cwd?: RetainedDirRef,
    confined = false,
    requestedMode = 0o600,
  ): Promise<SocketNodeIdentity> {
    return this.createSpecialNode(NodeKinds.SOCKET, rawPath, caller, cwd, confined, requestedMode)
  }

  createFifoNode(
    rawPath: Uint8Array,
    caller: CallerContext,
    cwd: RetainedDirRef | undefined,
    confined: boolean,
    requestedMode: number,
  ): Promise<SocketNodeIdentity> {
    return this.createSpecialNode(NodeKinds.FIFO, rawPath, caller, cwd, confined, requestedMode)
  }

  private createSpecialNode(
    kind: SpecialNodeKind,
    rawPath: Uint8Array,
    caller: CallerContext,
    cwd: RetainedDirRef | undefined,
    confined: boolean,
    requestedMode: number,
  ): Promise<SocketNodeIdentity> {
    return createSpecialNodeOnEngine({
      kind,
      rawPath,
      policy: this.socketPolicy(caller, cwd, confined),
      caller,
      requestedMode,
      runSerialized: (op) => this.runSerializedMutation(op),
      resolveParentAndLeaf: (p, pol) => this.resolveParentAndLeaf(p, pol),
      emitMutation: (ev) => this.emitMutationAndInvalidate(ev),
      isVirtualLocaltimeSlot: (mountId, parentIno, leaf) =>
        this.isVirtualLocaltimeSlot(mountId, parentIno, leaf),
    })
  }

  /** Resolve a pathname to an existing `"socket"` inode identity for AF_UNIX `connect()`. */
  async resolveSocketNode(
    rawPath: Uint8Array,
    caller: CallerContext = ROOT_CALLER,
    cwd?: RetainedDirRef,
    confined = false,
    accessMask = ACCESS_READ | ACCESS_WRITE,
  ): Promise<SocketNodeIdentity> {
    const target = await this.resolveExisting(rawPath, this.socketPolicy(caller, cwd, confined))
    return validateResolvedSocketTarget(target, caller, accessMask)
  }

  async retainDirectory(
    rawPath: Uint8Array,
    caller: CallerContext = ROOT_CALLER,
    cwd?: RetainedDirRef,
  ): Promise<RetainedDirRef> {
    const target = await this.resolveExisting(
      rawPath,
      this.unconfinedPolicy(this.requireRootMount(), caller, true, cwd),
    )
    return retainDirectoryTarget(target, caller, (id) => this.retainMountRef(id))
  }

  cloneRetainedDirectory(ref: RetainedDirRef): RetainedDirRef {
    return cloneDirectoryRef(this.findMount(ref.mountId), ref, (id) => this.retainMountRef(id))
  }

  releaseRetainedDirectory(ref: RetainedDirRef): Promise<void> {
    return releaseDirectoryRef(this.findMount(ref.mountId), ref, (id) => this.releaseMountRef(id))
  }

  /** True iff `(mountId, inode)` is the active root mount's root directory inode (`/`). */
  isRootDirectory(mountId: MountId, inode: InodeId): boolean {
    return this.rootMount?.id === mountId && this.rootMount.rootInode === inode
  }

  /** Reconstruct the current canonical absolute path of a retained `cwd` directory (throws ENOENT if unlinked). */
  async reconstructRetainedDirPath(
    ref: RetainedDirRef,
    caller: CallerContext = ROOT_CALLER,
  ): Promise<Uint8Array> {
    const mount = this.mounts.get(ref.mountId)
    if (!mount || mount.detached) {
      throw new VfsErrnoError(Errno.ENOENT, "Working directory mount is no longer mounted")
    }
    const stat = await mount.driver.getattr(caller, ref.dirIno)
    if (stat.nlink === 0n) {
      throw new VfsErrnoError(Errno.ENOENT, "Working directory has been unlinked")
    }
    return reconstructCanonicalDirPath(mount, ref.dirIno, caller)
  }

  /**
   * The path an open file's inode has now, as `/proc/<pid>/fd/N` names it, or undefined once it
   * is unlinked or its mount is gone: Linux then prints the old path and ` (deleted)`, which the
   * engine does not keep.
   */
  async openFilePath(
    file: Pick<VfsOpenFile, "mountId" | "inode" | "directory" | "virtualInode">,
    caller: CallerContext = ROOT_CALLER,
  ): Promise<Uint8Array | undefined> {
    if (file.virtualInode) return encodeBytePath(VIRTUAL_LOCALTIME_PATH)
    const mount = this.mounts.get(file.mountId)
    if (!mount || mount.detached) return undefined
    try {
      return await reconstructCanonicalInodePath(mount, file.inode, file.directory, caller)
    } catch (error) {
      if (isVfsErrnoError(error) && error.errno === Errno.ENOENT) return undefined
      throw error
    }
  }

  private syncHost(): EngineSyncHost {
    return {
      driverAttachments: this.driverAttachments,
      attachedDrivers: this.attachedDrivers,
      emitWatchDurable: (driver, receipt) => this.emitWatchDurable(driver, receipt),
    }
  }

  /**
   * Sync every filesystem in use, also one unmounted while something still holds it open. One that
   * fails does not keep the others from being saved.
   */
  syncAll(caller: SyncCaller): Promise<readonly SyncResult[]> {
    return syncAllAttachedDrivers(this.syncHost(), caller)
  }

  /**
   * Sync one attached driver through its existing attachment sync and watch path, without looking
   * up a replacement by `volumeId`.
   */
  syncDriver(driver: FilesystemDriver, caller: SyncCaller): Promise<SyncResult | undefined> {
    return syncSingleAttachedDriver(this.syncHost(), driver, caller)
  }

  /**
   * Save one accepted working epoch on the original attached driver and publish its durable watch
   * watermark. Returns `undefined` if the driver detached/released or the epoch already retired.
   */
  syncDriverEpoch(
    driver: FilesystemDriver,
    targetEpoch: Promise<CommitReceipt>,
  ): Promise<CommitReceipt | undefined> {
    return syncAttachedDriverEpoch(this.syncHost(), driver, targetEpoch)
  }

  /** Execute an atomic rooted publish/retire operation inside the serialized mutation queue. */
  runRootedPublish<T>(
    rooted: VfsRootedFilesystem,
    path: BytePath | (() => Promise<Uint8Array>),
    options: { readonly followFinalSymlink: boolean; readonly requireParentWrite?: boolean },
    fn: (ctx: RootedPublishContext) => Promise<T>,
  ): Promise<T> {
    return runRootedPublishOp(
      this.publishHost(),
      this.resolveRegisteredRoot(rooted),
      path,
      options,
      fn,
    )
  }

  /**
   * Read-only namespace walk matching `runPathPublish` so host whole-file callers can choose a
   * staging driver before entering the serialized mutation queue.
   */
  inspectPathPublish(path: BytePath, options: PathPublishInspectOptions) {
    return inspectPathPublishOp(this.publishHost(), path, options)
  }

  /**
   * Execute an atomic host-namespace publish inside the serialized mutation queue. Every turn
   * rewalks `path` from `/` across active mounts so re-entry after a yield sees the live path.
   */
  runPathPublish<T>(
    path: BytePath,
    options: PathPublishOptions,
    fn: (ctx: RootedPublishContext) => Promise<T>,
  ): Promise<T> {
    return runPathPublishOp(this.publishHost(), path, options, fn)
  }

  private publishHost(): EnginePublishHost {
    return {
      entryBoundRoots: this.entryBoundRoots,
      requireRootMount: () => this.requireRootMount(),
      requireActiveMount: (id) => this.requireActiveMount(id),
      confinedPolicy: (mount, rootInode, caller, followFinal, absoluteSymlinks, virtualEtcParent) =>
        this.confinedPolicy(
          mount,
          rootInode,
          caller,
          followFinal,
          absoluteSymlinks,
          true,
          virtualEtcParent,
        ),
      unconfinedPolicy: (root, caller, followFinal) =>
        this.unconfinedPolicy(root, caller, followFinal),
      resolveExisting: (rawPath, policy, parsed) => this.resolveExisting(rawPath, policy, parsed),
      resolveParentAndLeaf: (rawPath, policy) => this.resolveParentAndLeaf(rawPath, policy),
      runSerializedMutation: (fn) => this.runSerializedMutation(fn),
      hasWritePressure: () => this.changes.hasDriverChangeListeners,
      emitMutationAndInvalidate: (event, writePressure) =>
        this.emitMutationAndInvalidate(event, writePressure),
      emitWatchDurable: (driver, receipt) => this.emitWatchDurable(driver, receipt),
      virtualLocaltime: () => this.virtualLocaltime,
      isVirtualLocaltimeSlot: (mountId, parentIno, leaf) =>
        this.isVirtualLocaltimeSlot(mountId, parentIno, leaf),
    }
  }

  emitWatchDurable(driver: FilesystemDriver, receipt: CommitReceipt): Promise<void> {
    return this.runSerializedMutation(async () => {
      this.watches.emitDurableForDriver(driver, receipt)
    })
  }

  private resolveRegisteredRoot(handle: VfsRootedFilesystem): RootedRegistration {
    const reg = this.registeredRoots.get(handle)
    if (!reg) throw new VfsErrnoError(Errno.EINVAL, "Unrecognized rooted filesystem capability")
    return reg
  }

  private ofdHost(): OfdHost {
    return {
      locks: this.locks,
      inodeWrites: this.inodeWrites,
      runSerializedMutation: (fn) => this.runSerializedMutation(fn),
      hasWritePressure: () => this.changes.hasDriverChangeListeners,
      notifyDriverWriteWithoutInode: (driver, writePressure) => {
        this.changes.notifyNamespaceChange()
        this.changes.notifyDriverChange(driver, true, writePressure)
      },
      emitWatchMutation: (event, writePressure) =>
        this.emitMutationAndInvalidate(event, writePressure),
      emitWatchDurable: (driver, receipt) => this.emitWatchDurable(driver, receipt),
      releaseMountRef: (mountId) => this.releaseMountRef(mountId),
    }
  }

  private rootedHost(): RootedHost {
    return {
      watches: this.watches,
      runSerializedMutation: (fn) => this.runSerializedMutation(fn),
      emitWatchMutation: (event) => this.emitMutationAndInvalidate(event),
      emitWatchDurable: (driver, receipt) => this.emitWatchDurable(driver, receipt),
      checkEntryBoundRoots: (driver) => this.entryBoundRoots.check(driver),
      forgetRoot: (root) => this.entryBoundRoots.delete(root),
      resolveRegisteredRoot: (handle) => this.resolveRegisteredRoot(handle),
      resolveRooted: async (
        mountId,
        rootInode,
        rawPath,
        followFinal,
        absoluteSymlinks,
        caller,
        virtualEtcParent,
      ) => {
        const mount = this.requireActiveMount(mountId)
        return this.resolveExisting(
          rawPath,
          this.confinedPolicy(
            mount,
            rootInode,
            caller,
            followFinal,
            absoluteSymlinks,
            true,
            virtualEtcParent,
          ),
        )
      },
      resolveRootedParent: async (
        mountId,
        rootInode,
        rawPath,
        absoluteSymlinks,
        caller,
        virtualEtcParent,
      ) => {
        const mount = this.requireActiveMount(mountId)
        const res = await this.resolveParentAndLeaf(
          rawPath,
          this.confinedPolicy(
            mount,
            rootInode,
            caller,
            true,
            absoluteSymlinks,
            true,
            virtualEtcParent,
          ),
        )
        return {
          mountId: res.mount.id,
          parent: res.parent,
          leaf: res.leaf,
          trailingSlash: res.trailingSlash,
          linkChainTag: compactLinkChainTag(res.linkChainTag),
        }
      },
      openRooted: async (
        mountId,
        rootInode,
        rawPath,
        options,
        absoluteSymlinks,
        caller,
        assertLive,
        virtualEtcParent,
      ) => {
        const mount = this.requireActiveMount(mountId)
        return this.openUnderPolicy(
          rawPath,
          options,
          this.confinedPolicy(
            mount,
            rootInode,
            caller,
            !options.noFollow,
            absoluteSymlinks,
            true,
            virtualEtcParent,
          ),
          assertLive,
        )
      },
      mkdirRecursiveRooted: async (
        mountId,
        rootInode,
        rawPath,
        mode,
        absoluteSymlinks,
        caller,
        assertLive,
        virtualEtcParent,
      ) => {
        await this.runSerializedMutation(async () => {
          await assertLive()
          const mount = this.requireActiveMount(mountId)
          await this.resolveExisting(rawPath, {
            ...this.confinedPolicy(
              mount,
              rootInode,
              caller,
              true,
              absoluteSymlinks,
              true,
              virtualEtcParent,
            ),
            createMissingDirsMode: mode,
          })
        })
      },
      retainMountRef: (mountId) => this.retainMountRef(mountId),
      releaseMountRef: (mountId) => this.releaseMountRef(mountId),
      virtualLocaltime: () => this.virtualLocaltime,
      isVirtualLocaltimeSlot: (mountId, parentIno, leaf) =>
        this.isVirtualLocaltimeSlot(mountId, parentIno, leaf),
    }
  }

  private unconfinedPolicy(
    root: MountNode,
    caller: CallerContext,
    followFinal: boolean,
    cwd?: RetainedDirRef,
  ): ResolvePolicy {
    let startMount = root
    let startDir = root.rootInode
    if (cwd) {
      const m = this.mounts.get(cwd.mountId) ?? this.detachedMounts.get(cwd.mountId)
      if (!m) throw new VfsErrnoError(Errno.ENOENT, "Working directory mount released")
      startMount = m
      startDir = cwd.dirIno
    }
    return {
      caller,
      startMount,
      startDir,
      rootMount: root,
      rootDir: root.rootInode,
      followFinal,
      allowMissingLeaf: false,
      confineToMount: false,
      allowMagicLinks: true,
      absoluteSymlinks: "in-root",
    }
  }

  private confinedPolicy(
    mount: MountNode,
    rootInode: InodeId,
    caller: CallerContext,
    followFinal: boolean,
    absoluteSymlinks: ResolvePolicy["absoluteSymlinks"],
    confineToMount = true,
    virtualEtcParent = false,
  ): ResolvePolicy {
    return {
      caller,
      startMount: mount,
      startDir: rootInode,
      rootMount: mount,
      rootDir: rootInode,
      ...(virtualEtcParent ? { startVirtualEtcParent: true, rootVirtualEtcParent: true } : {}),
      followFinal,
      allowMissingLeaf: false,
      confineToMount,
      allowMagicLinks: false,
      absoluteSymlinks,
    }
  }

  private retainDriverAttachment(driver: FilesystemDriver): DriverAttachment {
    let attachment = this.driverAttachments.get(driver)
    if (attachment?.release) {
      throw new VfsErrnoError(Errno.EBUSY, "Driver release has started. Mount a fresh driver")
    }
    if (!attachment) {
      const unsubRollback = driver.onRollback?.(() => {
        this.rollbackSeq++
        this.entryBoundRoots.suspectAll(driver)
        this.notifyNamespaceChange()
      })
      attachment = {
        fsId: `fs-${this.nextFsSeq++}`,
        driver,
        coveredInodes: new Map(),
        refCount: 0,
        ...(unsubRollback ? { unsubRollback } : {}),
      }
      this.driverAttachments.set(driver, attachment)
      this.attachedDrivers.add(attachment)
    }
    attachment.refCount++
    return attachment
  }

  private async releaseDriverAttachment(attachment: DriverAttachment): Promise<void> {
    attachment.refCount = Math.max(0, attachment.refCount - 1)
    if (attachment.refCount > 0 || attachment.release) return
    attachment.unsubRollback?.()
    attachment.release = attachment.driver.release()
    const settled = this.settleRelease(attachment, attachment.release)
    if (this.awaitsReleases) await settled
    else void settled.catch(() => {})
  }

  private async settleRelease(attachment: DriverAttachment, release: Promise<void>): Promise<void> {
    try {
      await release
    } finally {
      const lost = await lostWrites(attachment.driver)
      if (lost.length === 0) this.attachedDrivers.delete(attachment)
    }
  }

  /**
   * Kernel disposal: dropping a filesystem's last reference still starts its release, but no longer
   * waits for it, so closing what one stuck disk held open cannot keep the others from their final
   * commit. The caller joins the releases, and reports what they reject with, once all have started.
   */
  stopAwaitingReleases(): void {
    this.awaitsReleases = false
  }

  private mountRoot(driver: FilesystemDriver, type: MountType, flags: MountFlags): MountInfo {
    if (this.rootMount) throw new VfsErrnoError(Errno.EBUSY, "Root filesystem is already mounted")
    const mountKey = this.nextMountSeq++
    const id = `mnt-${mountKey}`
    const node = createMountNode({
      id,
      mountKey,
      type,
      driverRef: this.retainDriverAttachment(driver),
      rootInode: driver.rootInode,
      retainsRootInode: false,
      flags,
      mountPath: new Uint8Array([0x2f]),
      parentMount: undefined,
      coveredInode: undefined,
    })
    this.rootMount = node
    this.mounts.set(id, node)
    this.notifyNamespaceChange()
    return this.toMountInfo(node)
  }

  private attachChildMount(
    parentMount: MountNode,
    coveredInode: InodeId,
    driverRef: DriverAttachment,
    rootInode: InodeId,
    retainsRootInode: boolean,
    type: MountType,
    flags: MountFlags,
    mountPath: Uint8Array,
  ): MountInfo {
    const mountKey = this.nextMountSeq++
    const id = `mnt-${mountKey}`
    const node = createMountNode({
      id,
      mountKey,
      type,
      driverRef,
      rootInode,
      retainsRootInode,
      flags,
      mountPath,
      parentMount,
      coveredInode,
    })
    parentMount.children.set(coveredInode, node)
    parentMount.refCount++
    incrementCoveredCount(parentMount.driverRef.coveredInodes, coveredInode)
    this.mounts.set(id, node)
    this.notifyNamespaceChange()
    return this.toMountInfo(node)
  }

  private requireRootMount(): MountNode {
    if (!this.rootMount) throw new VfsErrnoError(Errno.ENOENT, "No root filesystem mounted")
    return this.rootMount
  }

  private requireActiveMount(id: MountId): MountNode {
    const mount = this.mounts.get(id)
    if (!mount || mount.detached || mount.unmounting) {
      throw new VfsErrnoError(
        mount?.unmounting ? Errno.EBUSY : Errno.ESTALE,
        "Mount is no longer active",
      )
    }
    return mount
  }

  private toRootedMountView(mount: MountNode) {
    return {
      id: mount.id,
      driver: mount.driver,
      flags: mount.flags,
      get detached() {
        return mount.detached
      },
      coveredBackingDirs: mount.driverRef.coveredInodes,
      hasViewChildMount: (ino: InodeId) => mount.children.has(ino),
    }
  }

  private toMountInfo(node: MountNode): MountInfo {
    return {
      id: node.id,
      at: new Uint8Array(node.mountPath),
      type: node.type,
      readOnly: node.flags.readOnly,
      volume: node.driver.volumeId,
    }
  }

  private retainMountRef(mountId: MountId): void {
    const mount = this.findMount(mountId)
    if (!mount) throw new VfsErrnoError(Errno.ESTALE, "Mount is no longer active")
    if (mount.unmounting) throw new VfsErrnoError(Errno.EBUSY, "Mount is unmounting")
    mount.refCount++
  }

  private async releaseMountRef(mountId: MountId): Promise<void> {
    const mount = this.findMount(mountId)
    if (!mount) return
    mount.refCount = Math.max(0, mount.refCount - 1)
    if (!mount.detached || mount.refCount > 0) return
    this.detachedMounts.delete(mountId)
    await this.finalizeDetachedMount(mount)
  }

  private async finalizeDetachedMount(mount: MountNode): Promise<void> {
    if (mount.retainsRootInode) {
      mount.driver.releaseOpen(mount.rootInode)
    }
    await this.releaseDriverAttachment(mount.driverRef)
  }

  private async resolveExisting(
    rawPath: Uint8Array,
    policy: ResolvePolicy,
    parsed?: ParsedBytePath,
    from?: WalkStop,
  ): Promise<ExistingTarget> {
    const existing = { ...policy, allowMissingLeaf: false }
    const res = await this.resolveUnified(rawPath, existing, parsed, from)
    if (res.kind === "missing") throw new VfsErrnoError(Errno.ENOENT, "Path does not exist")
    return res
  }

  /**
   * Single canonical pathname walker shared by stat, open, O_CREAT, mutations, and mkdir -p.
   * Crosses stacked mounts cleanly and preserves accurate entry & symlink-chain bindings.
   * Given `from`, where an earlier walk of `rawPath` ended, it goes on from there and uses it up.
   */
  private resolveUnified(
    rawPath: Uint8Array,
    policy: ResolvePolicy,
    parsed?: ParsedBytePath,
    from?: WalkStop,
  ): Promise<UnifiedResolveResult> {
    const recheckAncestor = restartWalkOnce()
    const nested = new NestedWalks(policy.expanded)
    let unfinished = from
    let startsOver = false
    return retryVanishedInode(() => {
      const host: EngineWalkHost = {
        virtualLocaltimeBridge: this.virtualLocaltimeBridge(nested),
        zoneinfoBridge: this.zoneinfoBridge(nested, recheckAncestor),
        emitMutationAndInvalidate: (ev) => this.emitMutationAndInvalidate(ev),
      }
      // The tree changed since: neither this attempt nor a later step may use the old results.
      if (startsOver) nested.forget()
      startsOver = true
      const stop = unfinished
      unfinished = undefined
      if (stop) return continueUnifiedOnceOp(host, stop, policy)
      return resolveUnifiedOnceOp(host, rawPath, policy, parsed)
    })
  }

  private resolveParentAndLeaf(rawPath: Uint8Array, policy: ResolvePolicy, followSource = false) {
    return resolveMutationParent(
      rawPath,
      policy,
      followSource,
      (path, walk) => this.resolveExisting(path, walk),
      (leaf, parentComps, parsedAbsolute) =>
        resolveMissingEtcParentForLocaltime(
          this.virtualLocaltimeBridge(),
          leaf,
          parentComps,
          parsedAbsolute,
          policy,
        ),
    )
  }

  private virtualLocaltimeBridge(nested = new NestedWalks()): VirtualLocaltimeEngineBridge {
    return {
      rootMount: this.rootMount,
      view: this.virtualLocaltime,
      resolveExisting: (rawPath, policy) => this.resolveExisting(rawPath, policy),
      resolvePhysical: (rawPath) => this.resolvePhysical(nested, rawPath),
    }
  }

  private zoneinfoBridge(nested: NestedWalks, recheckAncestor: () => void): ZoneinfoFallbackBridge {
    return {
      rootMount: this.rootMount,
      servedZoneinfo: () => this.servedZoneinfo(),
      resolvePhysical: (rawPath, caller) => this.resolvePhysical(nested, rawPath, caller),
      recheckAncestor,
    }
  }

  /**
   * The walk a virtual lookup starts from inside another walk. Each walk counts its own symlinks,
   * so a nested one that could start the other lookup would never end: both are always off here.
   */
  private resolvePhysical(
    nested: NestedWalks,
    rawPath: Uint8Array,
    caller = ROOT_CALLER,
  ): Promise<ExistingTarget> {
    return nested.resolve(rawPath, caller, (stop, onMissing) => {
      const policy: ResolvePolicy = {
        ...this.unconfinedPolicy(this.requireRootMount(), caller, true),
        attachedOnly: true,
        disableVirtualLocaltime: true,
        onMissing,
        expanded: nested.expanded,
      }
      return this.resolveExisting(rawPath, policy, undefined, stop)
    })
  }

  /** Created by the first walk that needs it and released with every other zoneinfofs mount. */
  private servedZoneinfo(): MountNode | undefined {
    if (this.zoneinfoMount || !this.createZoneinfo) return this.zoneinfoMount
    const node = createServedZoneinfoMount(this.nextMountSeq++, this.createZoneinfo(), (driver) =>
      this.retainDriverAttachment(driver),
    )
    this.zoneinfoMount = node
    this.mounts.set(node.id, node)
    return node
  }

  private async isVirtualLocaltimeSlot(
    mountId: MountId,
    parentIno: InodeId,
    leaf: Uint8Array,
  ): Promise<boolean> {
    if (!isLocaltimeComponent(leaf)) return false
    const mount = this.findMount(mountId)
    if (!mount) return false
    return isPhysicalEtcDirectory(this.virtualLocaltimeBridge(), mount, parentIno)
  }

  private async openUnderPolicy(
    rawPath: Uint8Array,
    options: OpenOptions,
    policy: ResolvePolicy,
    assertLive?: () => Promise<void>,
  ): Promise<VfsOpenFile> {
    const host = this.wasiOpsHost()
    if (options.access === OpenAccess.PATH) {
      return retryVanishedInode(() => openPathOnly(host, rawPath, options, policy, assertLive))
    }
    const open = () => openTarget(host, rawPath, options, policy, assertLive)
    // O_CREAT walks under the mutation chain, where no rename or unlink can free its target.
    const opened = options.create
      ? await this.runSerializedMutation(open)
      : await retryVanishedInode(open)
    if (!opened.pendingTruncate) return opened.file
    return this.truncateOpened(opened.file, opened.pendingTruncate, assertLive)
  }

  /**
   * Empty the regular file an `O_TRUNC` open reached, whatever its access mode, as Linux's
   * `do_open` does; the open already checked write permission. A failed truncation closes `file`,
   * which never became a descriptor, so the caller's record locks stay.
   */
  private async truncateOpened(
    file: VfsOpenFile,
    target: OpenTruncation,
    assertLive?: () => Promise<void>,
  ): Promise<VfsOpenFile> {
    const { mount, inode, caller } = target
    if (mount.driver.writeControl) return file
    try {
      await this.inodeWrites.run(mount.driverRef.fsId, inode.ino, () =>
        this.runSerializedMutation(async () => {
          if (assertLive) await assertLive()
          authorizeMutation(caller)
          const applied = await mount.driver.apply(caller, {
            kind: MutationKind.TRUNCATE,
            inode: inode.ino,
            size: 0n,
          })
          await this.emitMutationAndInvalidate({
            mountId: mount.id,
            driver: mount.driver,
            mutation: applied.mutationSeq,
            kind: WatchChangeKind.MODIFY,
            entryKind: "file",
            file: inode.fileIdentity,
            inode: inode.ino,
          })
        }),
      )
    } catch (err) {
      await file.close({ skipPosixRelease: true }).catch(() => {})
      throw err
    }
    return file
  }

  /** Internal engine bridge for companion WASI directory-relative operations, built once. */
  wasiOpsHost(): WasiEngineHost {
    this.wasiHost ??= this.buildWasiOpsHost()
    return this.wasiHost
  }

  private buildWasiOpsHost(): WasiEngineHost {
    const policyFor: WasiEngineHost["policyFor"] = (caller, followFinal, cwd, rooted = true) => {
      if (!rooted && cwd) {
        const mount = this.mounts.get(cwd.mountId) ?? this.detachedMounts.get(cwd.mountId)
        if (!mount) throw new VfsErrnoError(Errno.ENOENT, "Directory mount released")
        return {
          ...this.confinedPolicy(mount, cwd.dirIno, caller, followFinal, "reject-eperm", false),
          rejectDotDotEscape: true,
        }
      }
      return this.unconfinedPolicy(this.requireRootMount(), caller, followFinal, cwd)
    }
    return {
      resolve: (rawPath, policy) => this.resolveUnified(rawPath, policy),
      openUnder: (rawPath, options, policy) => this.openUnderPolicy(rawPath, options, policy),
      policyFor,
      getMount: (mountId) => this.findMount(mountId),
      retainMountRef: (mountId) => this.retainMountRef(mountId),
      releaseMountRef: (mountId) => this.releaseMountRef(mountId),
      createOfd: (mount, inode, options, caller, description) =>
        createOpenFileHandle(
          this.ofdHost(),
          buildSharedOfdState(this.nextOfdId++, mount, inode, options, description),
          caller,
        ),
      emitMutation: (ev) => this.emitMutationAndInvalidate(ev),
      runMutation: (fn) => this.runSerializedMutation(fn),
      truncateOpened: (file, target) => this.truncateOpened(file, target),
      readVirtualLocaltime: () => this.virtualLocaltime.readlink(),
      openParentRoot: async (rawPath, caller, cwd, rooted = true, followSource = false) => {
        const policy = policyFor(caller, followSource, cwd, rooted)
        const res = await this.resolveParentAndLeaf(rawPath, policy, followSource)
        return this.wrapParentRoot(
          res,
          caller,
          policy.confineToMount ? "reject" : "in-root",
          "vfs-wasi-parent",
        )
      },
    }
  }
}
