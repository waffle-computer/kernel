import { openExternalRevisionReader, readExternalLinkedFile } from "./external-links.js"
import { createPendingFile, pendingPath } from "./pending.js"
import {
  assertValidOperationId,
  isTrustingWireBuffers,
  prepareStatManyCall,
  snapshotBytePath,
  snapshotOwnedBytes,
  snapshotPublishOptions,
  validateBytePathType,
  validateOwnedBytesType,
  type PreparedStatMany,
  type SnapshottedPublishOptions,
} from "./complete-inputs.js"
import {
  closeTrackedOpenFiles,
  createSerializedReaddirIterable,
  createTreeStageHandle,
  finishSealedTreePublish,
  getOwnedSealedTree,
  StageState,
  type SealedTreeInternals,
  type StageStateOf,
  type TreeStageLinkContext,
} from "./tree-stage.js"
import { encodeBytePath } from "../bytes.js"
import type { PublishedDiskfsOp } from "../diskfs/commit/public-commit.js"
import { publishedWritePressure } from "../diskfs/commit/write-pressure.js"
import { DiskfsDriver } from "../diskfs/engine.js"
import type { DiskfsPublicOpResult, SealedExternalLinkRef } from "../diskfs/public-ops.js"
import type { FileStageHandle } from "../diskfs/stages.js"
import { Errno, isVfsErrnoError, VfsErrnoError } from "../errno.js"
import type { VfsEngine } from "../engine.js"
import { toPathStat, type VfsOpenFile, type VfsRevisionReader } from "../ofd.js"
import type { RootedPublishContext, VfsRootedFilesystem } from "../rooted.js"
import { VfsOwnerLostError } from "../shared/owner-lost.js"
import {
  CompleteFilePublishKind,
  runCompleteFilePublish,
  type CompleteFilePublished,
} from "../shared/staged-publish.js"
import { TmpfsDriver } from "../tmpfs.js"
import {
  WatchChangeKind,
  MutationKind,
  ROOT_CALLER,
  type BytePath,
  type CommitReceipt,
  type DirectoryEntry,
  type EntryVersion,
  type FilesystemDriver,
  type InodeId,
  type MountId,
  type NodeKind,
  type WatchChange,
  type OpenOptions,
  type PathStat,
  type PendingIdentity,
  type PendingOptions,
  type SyncResult,
  type UnlinkOptions,
  type VolumeId,
  type WatchBatch,
  DriverKind,
} from "../types.js"
import { Durability, StatManyStatus } from "./types.js"
import type {
  CompletePublishOptions,
  DurableReceipt,
  FileStage,
  OpenFile,
  OperationId,
  OperationReceipt,
  Publication,
  PublishOptions,
  ReconcileResult,
  ReplaceContentOptions,
  RetirementReceipt,
  RevisionReader,
  RootedFilesystem,
  SealedTree,
  StatManyOutcome,
  SymlinkPublishOptions,
  TreePublishOptions,
  TreeStage,
} from "./types.js"
import { NodeKinds } from "../../core/node-kinds.js"
import { isVirtualEtcParentRecord } from "../shared/virtual-localtime.js"
import { OpenAccess } from "../../core/open-access.js"

export interface PublicRootedInternals {
  readonly ownerId: symbol
  readonly mountId: MountId
  readonly volume: VolumeId
  readonly inner: VfsRootedFilesystem
  readonly engine: VfsEngine
  readonly driver: FilesystemDriver
  readonly receipts: Map<OperationId, OperationReceipt>
  readonly isClosed: () => boolean
  readonly onClose: (listener: () => void) => () => void
}

interface FileStageInternals {
  readonly ownerId: symbol
  readonly mountId: MountId
  readonly volume: VolumeId
  readonly mode: number
  state: StageStateOf<"WRITING" | "FINISHED" | "SEALED" | "CONSUMED" | "ABORTED">
  readonly diskfsHandle: FileStageHandle | undefined
  readonly diskfsDriver: DiskfsDriver | undefined
  readonly chunks: Uint8Array[]
  totalBytes: number
}

async function fillFromStage(
  state: FileStageInternals,
  ctx: RootedPublishContext,
  fill: PendingIdentity,
  durable: boolean,
) {
  if (state.diskfsDriver && state.diskfsHandle) {
    return state.diskfsDriver.replaceContentFromStage(
      state.diskfsHandle,
      ctx.parent.ino,
      ctx.leaf,
      { fill, durable, turn: ctx.turn, waitAtPressure: !durable && ctx.hasWritePressure() },
    )
  }
  if (!(ctx.driver instanceof TmpfsDriver)) throw new VfsErrnoError(Errno.ENOTSUP)
  const payload = concatChunks(state.chunks, state.totalBytes)
  return ctx.driver.replaceFileContent(ctx.parent.ino, ctx.leaf, payload, { fill })
}

const ROOTED_REGISTRY = new WeakMap<RootedFilesystem, PublicRootedInternals>()
const FILE_STAGE_REGISTRY = new WeakMap<FileStage, FileStageInternals>()

const PublishSourceKind = Object.freeze({
  BYTES: "bytes",
  STAGE: "stage",
} as const)

export function getOwnedRootedInternals(
  handle: RootedFilesystem,
  expectedOwner?: symbol,
): PublicRootedInternals {
  const internals = ROOTED_REGISTRY.get(handle)
  if (!internals || (expectedOwner !== undefined && internals.ownerId !== expectedOwner)) {
    throw new VfsErrnoError(Errno.EBADF, "Handle is not an owner-issued RootedFilesystem")
  }
  return internals
}

function assertValidEntryCondition(options: {
  readonly ifVersion?: EntryVersion
  readonly exclusive?: boolean
}): void {
  if (options.ifVersion !== undefined && options.exclusive !== undefined) {
    throw new VfsErrnoError(
      Errno.EINVAL,
      "EntryCondition forbids combining ifVersion with exclusive",
    )
  }
}

function assertDurabilitySupported(driver: FilesystemDriver, durability: Durability): void {
  if (durability === Durability.DURABLE && driver.kind !== DriverKind.DISKFS) {
    throw new VfsErrnoError(
      Errno.ENOTSUP,
      `Durability 'durable' is not supported on ${driver.kind} mounts`,
    )
  }
}

function isRootFatalStatError(error: unknown): boolean {
  if (error instanceof VfsOwnerLostError) return true
  if (!isVfsErrnoError(error)) return false
  return error.errno === Errno.ESTALE || error.errno === Errno.EBADF
}

type PreparedFilePublish<D extends Durability> =
  | {
      readonly kind: typeof PublishSourceKind.BYTES
      readonly path: BytePath
      readonly bytes: Uint8Array<ArrayBuffer>
      readonly options: SnapshottedPublishOptions<D>
    }
  | {
      readonly kind: typeof PublishSourceKind.STAGE
      readonly path: BytePath
      readonly stageState: FileStageInternals
      readonly options: SnapshottedPublishOptions<D>
    }

function unwrapExpectEntry(
  ifVersion: EntryVersion | undefined,
  linkChainTag: string,
): EntryVersion | undefined {
  if (!ifVersion) return undefined
  if (!linkChainTag) return ifVersion
  if (!ifVersion.entry.endsWith(linkChainTag)) {
    throw new VfsErrnoError(Errno.ESTALE, "Target symlink chain changed (ifVersion)")
  }
  return {
    ...ifVersion,
    entry: ifVersion.entry.slice(0, -linkChainTag.length),
  }
}

function wrapEntryVersion(version: EntryVersion, linkChainTag: string): EntryVersion {
  if (!linkChainTag) return version
  return { ...version, entry: `${version.entry}${linkChainTag}` }
}

function wrapOpenFile(file: VfsOpenFile, tracked?: Set<VfsOpenFile>): OpenFile {
  if (tracked) tracked.add(file)
  return {
    stat: () => file.stat(),
    read: (into, opts) => file.read(into, opts),
    write: (bytes, opts) => file.write(bytes, opts),
    seek: (offset, whence) => file.seek(offset, whence),
    truncate: (size) => file.truncate(size),
    sync: () => file.sync(),
    lock: (req) => file.lock(req),
    duplicate: async () => wrapOpenFile(await file.duplicate(), tracked),
    close: async () => {
      tracked?.delete(file)
      await file.close()
    },
  }
}

function wrapRevisionReader(reader: VfsRevisionReader): RevisionReader {
  return {
    get version() {
      return reader.version
    },
    get size() {
      return reader.size
    },
    read: (into, offset) => reader.read(into, offset),
    close: () => reader.close(),
  }
}

export class PublicRootedHandle implements RootedFilesystem {
  readonly volume: VolumeId
  private readonly internals: PublicRootedInternals
  private readonly closeListeners = new Set<() => void>()
  private readonly trackedOpenFiles: Set<VfsOpenFile> | undefined
  private readonly treeStageLinkContext: TreeStageLinkContext | undefined
  private closed = false

  constructor(
    ownerId: symbol,
    engine: VfsEngine,
    inner: VfsRootedFilesystem,
    driver: FilesystemDriver,
    receipts: Map<OperationId, OperationReceipt>,
    private readonly contentReady?: (file: PendingIdentity) => void,
    trackedOpenFiles?: Set<VfsOpenFile>,
    treeStageLinkContext?: TreeStageLinkContext,
  ) {
    this.volume = inner.volume
    this.trackedOpenFiles = trackedOpenFiles
    this.treeStageLinkContext = treeStageLinkContext
    this.internals = {
      ownerId,
      mountId: inner.mountId,
      volume: inner.volume,
      inner,
      engine,
      driver,
      receipts,
      isClosed: () => this.closed,
      onClose: (listener: () => void) => {
        if (this.closed) {
          listener()
          return () => {}
        }
        this.closeListeners.add(listener)
        return () => {
          this.closeListeners.delete(listener)
        }
      },
    }
    ROOTED_REGISTRY.set(this, this.internals)
  }

  private runInStageIfActive<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.treeStageLinkContext) return fn()
    return this.treeStageLinkContext.runStageOp(fn)
  }

  private async resolveExternalLink(
    path: BytePath,
    follow = true,
  ): Promise<{ readonly st: PathStat; readonly ext?: SealedExternalLinkRef }> {
    const st = await this.internals.inner.stat(path, { follow })
    const ext = this.treeStageLinkContext?.externalLinks.get(st.ino)
    return ext ? { st, ext } : { st }
  }

  private async statResolvedPath(path: BytePath, follow: boolean): Promise<PathStat> {
    const { st, ext } = await this.resolveExternalLink(path, follow)
    if (!ext || !this.treeStageLinkContext) return st
    const live = await this.treeStageLinkContext.parentDriver.getattr(ROOT_CALLER, ext.targetIno)
    return toPathStat(live, st.version.entry)
  }

  stat(path: BytePath, options?: { readonly follow?: boolean }): Promise<PathStat> {
    return this.runInStageIfActive(() => this.statResolvedPath(path, options?.follow ?? true))
  }

  statMany(
    paths: readonly BytePath[],
    options?: { readonly follow?: boolean },
  ): Promise<readonly StatManyOutcome[]> {
    let prepared: PreparedStatMany
    try {
      prepared = prepareStatManyCall(paths, options, isTrustingWireBuffers())
    } catch (error) {
      return Promise.reject(error)
    }
    return this.runInStageIfActive(() => this.executeStatMany(prepared))
  }

  private async executeStatMany(prepared: PreparedStatMany): Promise<readonly StatManyOutcome[]> {
    await this.assertStatLive()
    const outcomes: StatManyOutcome[] = []
    for (const path of prepared.paths) {
      if (this.closed) {
        throw new VfsErrnoError(Errno.ESTALE, "Root capability closed or expired")
      }
      outcomes.push(await this.statManyEntry(path, prepared.follow))
    }
    return outcomes
  }

  private assertStatLive(): Promise<void> {
    if (this.closed) {
      return Promise.reject(new VfsErrnoError(Errno.ESTALE, "Root capability closed or expired"))
    }
    return this.internals.inner.assertLive()
  }

  private async statManyEntry(path: BytePath, follow: boolean): Promise<StatManyOutcome> {
    try {
      return { status: StatManyStatus.OK, stat: await this.statResolvedPath(path, follow) }
    } catch (error) {
      if (isVfsErrnoError(error) && error.errno === Errno.ENOENT) {
        return { status: StatManyStatus.MISSING }
      }
      if (isRootFatalStatError(error)) throw error
      return {
        status: StatManyStatus.ERROR,
        error: error instanceof Error ? error : new Error(String(error)),
      }
    }
  }

  open(path: BytePath, options: OpenOptions): Promise<OpenFile> {
    return this.runInStageIfActive(async () =>
      wrapOpenFile(await this.internals.inner.open(path, options), this.trackedOpenFiles),
    )
  }

  openRevision(path: BytePath): Promise<RevisionReader> {
    return this.runInStageIfActive(async () => {
      const { ext } = await this.resolveExternalLink(path, true)
      if (!ext || !this.treeStageLinkContext) {
        return wrapRevisionReader(await this.internals.inner.openRevision(path))
      }
      return openExternalRevisionReader(this.treeStageLinkContext.parentDriver, ext.targetIno)
    })
  }

  readFile(
    path: BytePath,
    options?: { readonly maxBytes?: number },
  ): Promise<{ readonly bytes: Uint8Array; readonly version: EntryVersion }> {
    return this.runInStageIfActive(async () => {
      const { st, ext } = await this.resolveExternalLink(path, true)
      if (!ext || !this.treeStageLinkContext) {
        return this.internals.inner.readFile(path, options)
      }
      return readExternalLinkedFile(
        this.treeStageLinkContext.parentDriver,
        ext.targetIno,
        st.version.entry,
        options?.maxBytes,
      )
    })
  }

  mkdir(
    path: BytePath,
    options?: { readonly mode?: number; readonly recursive?: boolean },
  ): Promise<void> {
    return this.runInStageIfActive(() => this.internals.inner.mkdir(path, options))
  }

  link(existing: BytePath, destination: BytePath): Promise<void> {
    return this.runInStageIfActive(() => this.internals.inner.link(existing, destination))
  }

  async linkFrom(
    source: RootedFilesystem,
    existing: BytePath,
    destination: BytePath,
  ): Promise<void> {
    const srcInternals = getOwnedRootedInternals(source, this.internals.ownerId)
    if (
      srcInternals.engine === this.internals.engine &&
      srcInternals.mountId === this.internals.mountId
    ) {
      return this.runInStageIfActive(() =>
        this.internals.inner.linkFrom(srcInternals.inner, existing, destination),
      )
    }
    const stageCtx = this.treeStageLinkContext
    if (
      stageCtx &&
      srcInternals.engine === stageCtx.parentEngine &&
      srcInternals.mountId === stageCtx.parentMountId
    ) {
      await this.linkSealedIntoTreeStage(stageCtx, srcInternals, existing, destination)
      return
    }
    throw new VfsErrnoError(Errno.EXDEV, "Cross-mount hardlink is not supported")
  }

  private linkSealedIntoTreeStage(
    stageCtx: TreeStageLinkContext,
    srcInternals: PublicRootedInternals,
    existing: BytePath,
    destination: BytePath,
  ): Promise<void> {
    return stageCtx.runStageOp(() =>
      this.linkSealedIntoTreeStageSerialized(stageCtx, srcInternals, existing, destination),
    )
  }

  private async linkSealedIntoTreeStageSerialized(
    stageCtx: TreeStageLinkContext,
    srcInternals: PublicRootedInternals,
    existing: BytePath,
    destination: BytePath,
  ): Promise<void> {
    const stat = await srcInternals.inner.stat(existing, { follow: false })
    if (stat.kind !== NodeKinds.FILE) {
      throw new VfsErrnoError(Errno.EPERM, "TreeStage linkFrom requires a sealed regular file")
    }
    if (!stat.inodeSealed) {
      throw new VfsErrnoError(Errno.EPERM, "TreeStage linkFrom rejects unsealed external aliases")
    }
    stageCtx.parentDriver.retainOpen(stat.ino)
    let committed = false
    let placeholderCreated = false
    try {
      const live = await stageCtx.parentDriver.getattr(ROOT_CALLER, stat.ino)
      if (live.fileIdentity !== stat.version.file || !live.inodeSealed) {
        throw new VfsErrnoError(Errno.ESTALE, "Sealed store inode changed during linkFrom")
      }
      const placeholder = await this.internals.inner.open(destination, {
        access: OpenAccess.WRITE,
        create: true,
        exclusive: true,
        mode: stat.mode & 0o7777,
      })
      placeholderCreated = true
      const placeholderIno = placeholder.inode
      await placeholder.close()
      stageCtx.stagingDriver.sealInode(placeholderIno)
      stageCtx.externalLinks.set(placeholderIno, {
        targetIno: stat.ino,
        fileIdentity: stat.version.file,
      })
      stageCtx.retainedInodes.push(stat.ino)
      committed = true
    } finally {
      if (!committed) {
        await this.rollbackExternalPlaceholder(stageCtx, destination, stat.ino, placeholderCreated)
      }
    }
  }

  private async rollbackExternalPlaceholder(
    stageCtx: TreeStageLinkContext,
    destination: BytePath,
    targetIno: InodeId,
    placeholderCreated: boolean,
  ): Promise<void> {
    if (placeholderCreated) await this.internals.inner.unlink(destination).catch(() => {})
    stageCtx.parentDriver.releaseOpen(targetIno)
  }

  symlink(target: BytePath, destination: BytePath): Promise<void> {
    return this.runInStageIfActive(() => this.internals.inner.symlink(target, destination))
  }

  readlink(path: BytePath): Promise<Uint8Array> {
    return this.runInStageIfActive(() => this.internals.inner.readlink(path))
  }

  chmod(
    path: BytePath,
    mode: number,
    options?: { readonly ifVersion?: EntryVersion },
  ): Promise<EntryVersion> {
    return this.runInStageIfActive(() => this.internals.inner.chmod(path, mode, options))
  }

  setTimes(
    path: BytePath,
    times: { readonly atimeNs?: bigint; readonly mtimeNs?: bigint },
    options?: { readonly follow?: boolean },
  ): Promise<void> {
    return this.runInStageIfActive(() => this.internals.inner.setTimes(path, times, options))
  }

  async createPending(path: BytePath, options: PendingOptions): Promise<void> {
    if (this.treeStageLinkContext)
      throw new VfsErrnoError(Errno.ENOTSUP, "A sealed tree requires complete files")
    await createPendingFile(this.internals, path, options)
  }

  async fillPending(
    file: PendingIdentity,
    stage: FileStage,
    { durability }: { readonly durability: Durability },
  ): Promise<void> {
    const root = this.internals
    assertDurabilitySupported(root.driver, durability)
    const state = this.assertOwnedFileStage(stage)
    const version = file?.version
    const identity = { ino: file?.ino, version: { file: version?.file, content: version?.content } }
    if (
      typeof identity.ino !== "bigint" ||
      typeof identity.version.file !== "string" ||
      !identity.version.file ||
      typeof identity.version.content !== "string" ||
      !identity.version.content
    ) {
      throw new VfsErrnoError(
        Errno.EINVAL,
        "fillPending requires the inode, file identity and content version from stat",
      )
    }
    if (durability !== Durability.DURABLE && durability !== Durability.VISIBLE)
      throw new VfsErrnoError(Errno.EINVAL, "Unknown durability")
    const durable = durability === Durability.DURABLE
    await root.engine.runRootedPublish(
      root.inner,
      () => pendingPath(root, identity),
      { followFinalSymlink: false, requireParentWrite: false },
      async (ctx) => {
        if (state.state !== StageState.FINISHED)
          throw new VfsErrnoError(Errno.EINVAL, "fillPending requires a finished FileStage")
        if (ctx.driver !== root.driver)
          throw new VfsErrnoError(Errno.EXDEV, "Pending file changed mounts")
        const updated = await fillFromStage(state, ctx, identity, durable)
        state.state = StageState.CONSUMED
        state.chunks.length = 0
        // The page must hear success before the namespace change releases the last waiter.
        this.contentReady?.(identity)
        await ctx.emitMutation(
          WatchChangeKind.MODIFY,
          NodeKinds.FILE,
          identity.ino,
          identity.version.file,
          updated.mutationSeq,
          ctx.parent.ino,
          ctx.leaf,
          "writeWatermark" in updated ? publishedWritePressure(updated) : undefined,
        )
      },
    )
  }

  async stageFile(options?: { readonly mode?: number }): Promise<FileStage> {
    const mode = options?.mode ?? 0o644
    let diskfsHandle: FileStageHandle | undefined
    let diskfsDriver: DiskfsDriver | undefined
    if (this.internals.driver instanceof DiskfsDriver) {
      diskfsDriver = this.internals.driver
      diskfsHandle = await diskfsDriver.openFileStage({ mode })
    }
    const state: FileStageInternals = {
      ownerId: this.internals.ownerId,
      mountId: this.internals.mountId,
      volume: this.volume,
      mode,
      state: StageState.WRITING,
      diskfsHandle,
      diskfsDriver,
      chunks: [],
      totalBytes: 0,
    }

    const stage: FileStage = {
      async write(chunk: Uint8Array): Promise<void> {
        if (state.state !== StageState.WRITING) {
          throw new VfsErrnoError(Errno.EINVAL, `Cannot write to FileStage in state ${state.state}`)
        }
        if (state.diskfsDriver && state.diskfsHandle) {
          // Stream directly to diskfs stage blocks without buffering copies in RAM
          await state.diskfsDriver.appendFileStage(state.diskfsHandle, chunk)
          state.totalBytes += chunk.byteLength
          return
        }
        state.chunks.push(chunk.slice())
        state.totalBytes += chunk.byteLength
      },
      async finish(): Promise<void> {
        if (state.state !== StageState.WRITING) {
          throw new VfsErrnoError(Errno.EINVAL, `Cannot finish FileStage in state ${state.state}`)
        }
        state.state = StageState.FINISHED
      },
      async seal(): Promise<void> {
        if (state.state !== StageState.FINISHED) {
          throw new VfsErrnoError(
            Errno.EINVAL,
            `FileStage.seal() requires a finished stage (current: ${state.state})`,
          )
        }
        state.state = StageState.SEALED
      },
      async abort(): Promise<void> {
        if (state.state === StageState.CONSUMED || state.state === StageState.ABORTED) return
        state.state = StageState.ABORTED
        state.chunks.length = 0
        state.totalBytes = 0
        if (state.diskfsDriver && state.diskfsHandle) {
          await state.diskfsDriver.abortFileStage(state.diskfsHandle)
        }
      },
    }
    FILE_STAGE_REGISTRY.set(stage, state)
    return stage
  }

  stageTree(): Promise<TreeStage> {
    return createTreeStageHandle(
      this.internals,
      (stagingEngine, innerRoot, stagingDriver, openFiles, linkContext) =>
        new PublicRootedHandle(
          this.internals.ownerId,
          stagingEngine,
          innerRoot,
          stagingDriver,
          new Map(),
          undefined,
          openFiles,
          linkContext,
        ),
    )
  }

  replaceFile<D extends Durability>(
    path: BytePath,
    stage: FileStage,
    options: PublishOptions<D>,
  ): Promise<Publication<D>>
  replaceFile<D extends Durability>(
    path: BytePath,
    bytes: Uint8Array,
    options: CompletePublishOptions<D>,
  ): Promise<Publication<D>>
  replaceFile<D extends Durability>(
    path: BytePath,
    source: FileStage | Uint8Array,
    options: PublishOptions<D> | CompletePublishOptions<D>,
  ): Promise<Publication<D>> {
    let prepared: PreparedFilePublish<D>
    try {
      prepared = this.prepareFilePublish(path, source, options, false)
    } catch (error) {
      return Promise.reject(error)
    }
    return this.runInStageIfActive(() => this.executeReplaceFile(prepared))
  }

  private prepareFilePublish<D extends Durability>(
    path: BytePath,
    source: FileStage | Uint8Array,
    options: PublishOptions<D> | CompletePublishOptions<D> | ReplaceContentOptions<D>,
    isReplaceContent: boolean,
  ): PreparedFilePublish<D> {
    const trustWire = isTrustingWireBuffers()
    if (source instanceof Uint8Array) {
      const snapped = snapshotPublishOptions<D>(options, isReplaceContent, !isReplaceContent)
      validateOwnedBytesType(source)
      validateBytePathType(path)
      assertDurabilitySupported(this.internals.driver, snapped.durability)
      if (
        !(this.internals.driver instanceof DiskfsDriver) &&
        !(this.internals.driver instanceof TmpfsDriver)
      ) {
        const label = isReplaceContent ? "replaceContent" : "replaceFile"
        throw new VfsErrnoError(
          Errno.ENOTSUP,
          `${label} not supported on ${this.internals.driver.kind}`,
        )
      }
      return {
        kind: PublishSourceKind.BYTES,
        path: snapshotBytePath(path, trustWire),
        bytes: snapshotOwnedBytes(source, trustWire),
        options: snapped,
      }
    }
    const stageState = this.requireRegisteredFileStage(source)
    const snapped = snapshotPublishOptions<D>(options, isReplaceContent, false)
    const copiedPath = snapshotBytePath(path, trustWire)
    assertDurabilitySupported(this.internals.driver, snapped.durability)
    this.assertOwnedFileStageState(stageState)
    assertFileStageReady(stageState, isReplaceContent)
    return { kind: PublishSourceKind.STAGE, path: copiedPath, stageState, options: snapped }
  }

  private executeReplaceFile<D extends Durability>(
    prepared: PreparedFilePublish<D>,
  ): Promise<Publication<D>> {
    if (prepared.kind === PublishSourceKind.BYTES) {
      return this.publishCompleteBytes(
        prepared.path,
        prepared.bytes,
        prepared.options,
        CompleteFilePublishKind.REPLACE_FILE,
      )
    }
    return this.replaceFileFromStage(prepared.path, prepared.stageState, prepared.options)
  }

  private async publishCompleteBytes<D extends Durability>(
    path: BytePath,
    bytes: Uint8Array<ArrayBuffer>,
    options: SnapshottedPublishOptions<D>,
    kind: (typeof CompleteFilePublishKind)[keyof typeof CompleteFilePublishKind],
  ): Promise<Publication<D>> {
    const { driver, engine, inner } = this.internals
    const isReplaceContent = kind === CompleteFilePublishKind.REPLACE_CONTENT
    if (!(driver instanceof DiskfsDriver) && !(driver instanceof TmpfsDriver)) {
      const label = isReplaceContent ? "replaceContent" : "replaceFile"
      throw new VfsErrnoError(Errno.ENOTSUP, `${label} not supported on ${driver.kind}`)
    }
    const followFinal = options.followFinalSymlink ?? isReplaceContent
    const stageMeta =
      !isReplaceContent && options.mode !== undefined ? { mode: options.mode } : undefined
    const watchKind = isReplaceContent ? WatchChangeKind.MODIFY : WatchChangeKind.CREATE
    const result = await runCompleteFilePublish({
      driver,
      bytes,
      durable: options.durability === Durability.DURABLE,
      stageMeta,
      rejectTrailingSlash: {
        errno: Errno.EINVAL,
        message: `${isReplaceContent ? "replaceContent" : "replaceFile"} target cannot have trailing slash`,
      },
      enterPublish: (run) =>
        engine.runRootedPublish(
          inner,
          path,
          isReplaceContent
            ? { followFinalSymlink: followFinal, requireParentWrite: false }
            : { followFinalSymlink: followFinal },
          run,
        ),
      prepare: async (ctx) => {
        const conditions = await resolvePublicPublishConditions(ctx, options, isReplaceContent)
        return {
          kind,
          ...(!isReplaceContent && options.exclusive !== undefined
            ? { exclusive: options.exclusive }
            : {}),
          ...conditions,
          ...(ctx.linkChainTag ? { linkChainTag: ctx.linkChainTag } : {}),
          opId: options.operation,
        }
      },
      onPublished: (ctx, published) =>
        this.projectPublication(ctx, options, published, watchKind, NodeKinds.FILE),
    })
    return this.rememberPublication(result)
  }

  private async replaceFileFromStage<D extends Durability>(
    path: BytePath,
    stageState: FileStageInternals,
    options: SnapshottedPublishOptions<D>,
  ): Promise<Publication<D>> {
    const followFinal = options.followFinalSymlink ?? false

    const result = await this.internals.engine.runRootedPublish(
      this.internals.inner,
      path,
      { followFinalSymlink: followFinal },
      async (ctx) => {
        if (ctx.trailingSlash) {
          throw new VfsErrnoError(Errno.EINVAL, "replaceFile target cannot have trailing slash")
        }
        // Re-check stage state INSIDE the serialized mutation lock so concurrent replaceFile/replaceContent cannot double-consume!
        assertFileStageReady(stageState, false)
        const conditions = await resolvePublicPublishConditions(ctx, options, false)
        // Recheck synchronously after awaiting destination lookup so a concurrent stage.abort() cannot publish cleared chunks.
        assertFileStageReady(stageState, false)
        const sealedStage = stageState.state === StageState.SEALED
        if (stageState.diskfsDriver && stageState.diskfsHandle) {
          const committed = await stageState.diskfsDriver.commitFileStage(
            stageState.diskfsHandle,
            ctx.parent.ino,
            ctx.leaf,
            {
              ...(options.exclusive !== undefined ? { exclusive: options.exclusive } : {}),
              ...conditions,
              ...(sealedStage ? { sealed: true } : {}),
              ...(ctx.linkChainTag ? { linkChainTag: ctx.linkChainTag } : {}),
              opId: options.operation,
              turn: ctx.turn,
              durable: options.durability === Durability.DURABLE,
              waitAtPressure: ctx.hasWritePressure(),
            },
          )
          stageState.state = StageState.CONSUMED
          return this.projectPublication(
            ctx,
            options,
            committed,
            WatchChangeKind.CREATE,
            NodeKinds.FILE,
          )
        }
        if (!(ctx.driver instanceof TmpfsDriver)) {
          throw new VfsErrnoError(Errno.ENOTSUP, `replaceFile not supported on ${ctx.driver.kind}`)
        }
        const payload = concatChunks(stageState.chunks, stageState.totalBytes)
        const published = ctx.driver.publishStagedFile(ctx.parent.ino, ctx.leaf, payload, {
          mode: stageState.mode,
          ...(options.exclusive !== undefined ? { exclusive: options.exclusive } : {}),
          ...tmpfsPublishConditions(conditions),
          ...(sealedStage ? { sealed: true } : {}),
        })
        stageState.state = StageState.CONSUMED
        stageState.chunks.length = 0
        stageState.totalBytes = 0
        const version = wrapEntryVersion(published.entryVersion, ctx.linkChainTag)
        await ctx.emitMutation(
          WatchChangeKind.CREATE,
          "file",
          published.inode.ino,
          version.file,
          published.mutationSeq,
          ctx.parent.ino,
          ctx.leaf,
        )
        return this.buildPublication(
          options.operation,
          options.durability,
          version,
          published.mutationSeq,
          undefined,
        )
      },
    )

    return this.rememberPublication(result)
  }

  replaceContent<D extends Durability>(
    path: BytePath,
    stage: FileStage,
    options: ReplaceContentOptions<D>,
  ): Promise<Publication<D>>
  replaceContent<D extends Durability>(
    path: BytePath,
    bytes: Uint8Array,
    options: ReplaceContentOptions<D>,
  ): Promise<Publication<D>>
  replaceContent<D extends Durability>(
    path: BytePath,
    source: FileStage | Uint8Array,
    options: ReplaceContentOptions<D>,
  ): Promise<Publication<D>> {
    let prepared: PreparedFilePublish<D>
    try {
      prepared = this.prepareFilePublish(path, source, options, true)
    } catch (error) {
      return Promise.reject(error)
    }
    return this.runInStageIfActive(() => this.executeReplaceContent(prepared))
  }

  private executeReplaceContent<D extends Durability>(
    prepared: PreparedFilePublish<D>,
  ): Promise<Publication<D>> {
    if (prepared.kind === PublishSourceKind.BYTES) {
      return this.publishCompleteBytes(
        prepared.path,
        prepared.bytes,
        prepared.options,
        CompleteFilePublishKind.REPLACE_CONTENT,
      )
    }
    return this.replaceContentFromStage(prepared.path, prepared.stageState, prepared.options)
  }

  private async replaceContentFromStage<D extends Durability>(
    path: BytePath,
    stageState: FileStageInternals,
    options: SnapshottedPublishOptions<D>,
  ): Promise<Publication<D>> {
    const followFinal = options.followFinalSymlink ?? true

    const result = await this.internals.engine.runRootedPublish(
      this.internals.inner,
      path,
      { followFinalSymlink: followFinal, requireParentWrite: false },
      async (ctx) => {
        if (ctx.trailingSlash) {
          throw new VfsErrnoError(Errno.EINVAL, "replaceContent target cannot have trailing slash")
        }
        // Re-check stage state INSIDE the serialized mutation lock so concurrent publications cannot double-consume!
        assertFileStageReady(stageState, true)
        const conditions = await resolvePublicPublishConditions(ctx, options, true)
        // Recheck synchronously after awaiting destination lookup so a concurrent stage.abort() cannot publish cleared chunks.
        assertFileStageReady(stageState, true)
        if (stageState.diskfsDriver && stageState.diskfsHandle) {
          const updated = await stageState.diskfsDriver.replaceContentFromStage(
            stageState.diskfsHandle,
            ctx.parent.ino,
            ctx.leaf,
            {
              ...conditions,
              ...(ctx.linkChainTag ? { linkChainTag: ctx.linkChainTag } : {}),
              opId: options.operation,
              turn: ctx.turn,
              durable: options.durability === Durability.DURABLE,
              waitAtPressure: ctx.hasWritePressure(),
            },
          )
          stageState.state = StageState.CONSUMED
          return this.projectPublication(
            ctx,
            options,
            updated,
            WatchChangeKind.MODIFY,
            NodeKinds.FILE,
          )
        }
        if (!(ctx.driver instanceof TmpfsDriver)) {
          throw new VfsErrnoError(
            Errno.ENOTSUP,
            `replaceContent not supported on ${ctx.driver.kind}`,
          )
        }
        const payload = concatChunks(stageState.chunks, stageState.totalBytes)
        const updated = ctx.driver.replaceFileContent(ctx.parent.ino, ctx.leaf, payload, {
          ...tmpfsPublishConditions(conditions),
        })
        stageState.state = StageState.CONSUMED
        stageState.chunks.length = 0
        stageState.totalBytes = 0
        const version = wrapEntryVersion(updated.entryVersion, ctx.linkChainTag)
        await ctx.emitMutation(
          WatchChangeKind.MODIFY,
          "file",
          updated.inode.ino,
          version.file,
          updated.mutationSeq,
          ctx.parent.ino,
          ctx.leaf,
        )
        return this.buildPublication(
          options.operation,
          options.durability,
          version,
          updated.mutationSeq,
          undefined,
        )
      },
    )

    return this.rememberPublication(result)
  }

  replaceSymlink<D extends Durability>(
    path: BytePath,
    target: BytePath,
    options: SymlinkPublishOptions<D>,
  ): Promise<Publication<D>> {
    return this.runInStageIfActive(() => this.replaceSymlinkSerialized(path, target, options))
  }

  private async replaceSymlinkSerialized<D extends Durability>(
    path: BytePath,
    target: BytePath,
    options: SymlinkPublishOptions<D>,
  ): Promise<Publication<D>> {
    assertValidOperationId(options.operation)
    assertValidEntryCondition(options)
    assertDurabilitySupported(this.internals.driver, options.durability)

    const targetBytes = encodeBytePath(target)

    const result = await this.internals.engine.runRootedPublish(
      this.internals.inner,
      path,
      { followFinalSymlink: false },
      async (ctx) => {
        if (ctx.trailingSlash) {
          throw new VfsErrnoError(Errno.ENOTDIR, "Symlink destination cannot have trailing slash")
        }
        const conditions = await resolvePublicPublishConditions(ctx, options, false)
        if (ctx.driver instanceof DiskfsDriver) {
          const updated = await ctx.driver.replaceSymlinkWithReceipt(
            ctx.parent.ino,
            ctx.leaf,
            targetBytes,
            {
              ...(options.exclusive !== undefined ? { exclusive: options.exclusive } : {}),
              ...(conditions.expectEntry !== undefined
                ? { expectEntry: conditions.expectEntry }
                : {}),
              ...(conditions.preconditionsVerified ? { preconditionsVerified: true } : {}),
              ...(ctx.linkChainTag ? { linkChainTag: ctx.linkChainTag } : {}),
              opId: options.operation,
              turn: ctx.turn,
              durable: options.durability === Durability.DURABLE,
              waitAtPressure: ctx.hasWritePressure(),
            },
          )
          return this.projectPublication(
            ctx,
            options,
            updated,
            WatchChangeKind.CREATE,
            NodeKinds.SYMLINK,
          )
        }
        const expectEntry = conditions.preconditionsVerified ? undefined : conditions.expectEntry
        const applied = await ctx.driver.apply(ROOT_CALLER, {
          kind: MutationKind.REPLACE_SYMLINK,
          parent: ctx.parent.ino,
          name: ctx.leaf,
          target: targetBytes,
          uid: 0,
          gid: 0,
          exclusive: options.exclusive === true,
          ...(expectEntry !== undefined ? { expectEntry } : {}),
        })
        const inode = applied.inode!
        const version = wrapEntryVersion(
          {
            file: inode.fileIdentity,
            entry: applied.entryVersion!,
            content: inode.contentVersion,
            metadata: inode.metadataVersion,
          },
          ctx.linkChainTag,
        )
        await ctx.emitMutation(
          WatchChangeKind.CREATE,
          "symlink",
          inode.ino,
          version.file,
          applied.mutationSeq,
          ctx.parent.ino,
          ctx.leaf,
        )
        return this.buildPublication(
          options.operation,
          options.durability,
          version,
          applied.mutationSeq,
          undefined,
        )
      },
    )

    return this.rememberPublication(result)
  }

  publishTree<D extends Durability>(
    path: BytePath,
    tree: SealedTree,
    options: TreePublishOptions<D>,
  ): Promise<Publication<D>> {
    return this.runInStageIfActive(() => this.publishTreeSerialized(path, tree, options))
  }

  private async publishTreeSerialized<D extends Durability>(
    path: BytePath,
    tree: SealedTree,
    options: TreePublishOptions<D>,
  ): Promise<Publication<D>> {
    assertValidOperationId(options.operation)
    // Untyped runtime input: only the literal `true` requests an exclusive publication.
    const exclusive: unknown = options.exclusive
    if (exclusive !== true) {
      throw new VfsErrnoError(Errno.EINVAL, "publishTree requires exclusive: true")
    }
    assertDurabilitySupported(this.internals.driver, options.durability)
    const sealed = getOwnedSealedTree(tree, this.internals.ownerId, this.internals.mountId)
    if (sealed.state !== StageState.SEALED || sealed.releaseRequested) {
      throw new VfsErrnoError(Errno.EINVAL, `SealedTree cannot publish in state ${sealed.state}`)
    }

    sealed.inFlightPublishes++
    let result: Publication<D>
    try {
      result = await this.internals.engine.runRootedPublish(
        this.internals.inner,
        path,
        { followFinalSymlink: false },
        (ctx) => this.executeSealedTreePublish(ctx, sealed, options),
      )
    } finally {
      finishSealedTreePublish(sealed)
    }

    return this.rememberPublication(result)
  }

  private async executeSealedTreePublish<D extends Durability>(
    ctx: RootedPublishContext,
    sealed: SealedTreeInternals,
    options: TreePublishOptions<D>,
  ): Promise<Publication<D>> {
    if (sealed.state !== StageState.SEALED || sealed.releaseRequested) {
      throw new VfsErrnoError(Errno.EINVAL, `SealedTree cannot publish in state ${sealed.state}`)
    }
    await resolvePublicPublishConditions(ctx, { exclusive: true }, false)
    if (sealed.state !== StageState.SEALED || sealed.releaseRequested) {
      throw new VfsErrnoError(Errno.EINVAL, `SealedTree cannot publish in state ${sealed.state}`)
    }
    if (ctx.driver instanceof DiskfsDriver) {
      const pub = await ctx.driver.publishSealedTree(ctx.parent.ino, ctx.leaf, sealed.snapshot, {
        exclusive: true,
        ...(ctx.linkChainTag ? { linkChainTag: ctx.linkChainTag } : {}),
        opId: options.operation,
        turn: ctx.turn,
        durable: options.durability === Durability.DURABLE,
        waitAtPressure: ctx.hasWritePressure(),
        ...(sealed.externalLinks.size > 0 ? { externalLinks: sealed.externalLinks } : {}),
      })
      sealed.state = StageState.CONSUMED
      return this.projectPublication(ctx, options, pub, WatchChangeKind.CREATE, NodeKinds.DIRECTORY)
    }
    if (!(ctx.driver instanceof TmpfsDriver)) {
      throw new VfsErrnoError(Errno.ENOTSUP, `publishTree not supported on ${ctx.driver.kind}`)
    }
    const pub = ctx.driver.publishSealedTree(
      ctx.parent.ino,
      ctx.leaf,
      sealed.snapshot,
      true,
      sealed.externalLinks.size > 0 ? sealed.externalLinks : undefined,
    )
    sealed.state = StageState.CONSUMED
    const version = wrapEntryVersion(pub.entryVersion, ctx.linkChainTag)
    await ctx.emitMutation(
      WatchChangeKind.CREATE,
      "directory",
      pub.inode.ino,
      version.file,
      pub.mutationSeq,
      ctx.parent.ino,
      ctx.leaf,
    )
    return this.buildPublication(
      options.operation,
      options.durability,
      version,
      pub.mutationSeq,
      undefined,
    )
  }

  unpublishTree(
    path: BytePath,
    options: {
      readonly operation: OperationId
      readonly ifVersion: EntryVersion
      readonly durability: "durable"
    },
  ): Promise<RetirementReceipt> {
    return this.runInStageIfActive(() => this.unpublishTreeSerialized(path, options))
  }

  private async unpublishTreeSerialized(
    path: BytePath,
    options: {
      readonly operation: OperationId
      readonly ifVersion: EntryVersion
      readonly durability: "durable"
    },
  ): Promise<RetirementReceipt> {
    assertValidOperationId(options.operation)
    if (options.durability !== Durability.DURABLE) {
      throw new VfsErrnoError(Errno.EINVAL, "unpublishTree requires durability: 'durable'")
    }
    assertDurabilitySupported(this.internals.driver, Durability.DURABLE)

    const receipt = await this.internals.engine.runRootedPublish(
      this.internals.inner,
      path,
      { followFinalSymlink: false },
      async (ctx) => {
        if (!(ctx.driver instanceof DiskfsDriver)) {
          throw new VfsErrnoError(Errno.ENOTSUP, "unpublishTree requires a durable diskfs mount")
        }
        if (isVirtualEtcParentRecord(ctx.parent)) {
          throw new VfsErrnoError(Errno.ENOENT, "Physical /etc directory does not exist")
        }
        const physical = await ctx.driver.lookup(ROOT_CALLER, ctx.parent.ino, ctx.leaf)
        if (!physical && (await ctx.isVirtualLocaltimeSlot())) {
          throw new VfsErrnoError(Errno.ENOTDIR, "unpublishTree requires a directory")
        }
        const expectEntry = unwrapExpectEntry(options.ifVersion, ctx.linkChainTag)!
        const retired = await ctx.driver.unpublishSealedTree(ctx.parent.ino, ctx.leaf, {
          turn: ctx.turn,
          expectEntry,
          ...(ctx.linkChainTag ? { linkChainTag: ctx.linkChainTag } : {}),
          opId: options.operation,
        })
        await ctx.emitMutation(
          WatchChangeKind.REMOVE,
          "directory",
          retired.targetIno,
          options.ifVersion.file,
          retired.mutationSeq,
          ctx.parent.ino,
          ctx.leaf,
        )
        const rec: RetirementReceipt = {
          kind: "durable",
          volume: retired.receipt.volume,
          commit: retired.receipt.commit,
          throughMutation: retired.receipt.throughMutation,
          effect: "detached-tree",
          operation: options.operation,
          removed: options.ifVersion,
          retirement: `retire-${retired.receipt.commit}-${options.operation}`,
        }
        return rec
      },
    )

    this.internals.receipts.set(options.operation, receipt)
    return receipt
  }

  rename(
    from: BytePath,
    to: BytePath,
    options?: { readonly noReplace?: boolean; readonly exchange?: boolean },
  ): Promise<void> {
    return this.runInStageIfActive(() => this.internals.inner.rename(from, to, options))
  }

  unlink(path: BytePath, options?: UnlinkOptions): Promise<boolean> {
    return this.runInStageIfActive(() => this.internals.inner.unlink(path, options))
  }

  rmdir(path: BytePath): Promise<void> {
    return this.runInStageIfActive(() => this.internals.inner.rmdir(path))
  }

  readdir(
    path: BytePath,
    options?: { readonly pageEntries?: number },
  ): AsyncIterable<readonly DirectoryEntry[]> {
    if (!this.treeStageLinkContext) return this.internals.inner.readdir(path, options)
    const { runStageOp, openIterators } = this.treeStageLinkContext
    return createSerializedReaddirIterable(
      runStageOp,
      openIterators,
      this.internals.inner,
      path,
      options,
    )
  }

  watch(options?: {
    readonly recursive?: boolean
    readonly signal?: AbortSignal
  }): AsyncIterable<WatchBatch> {
    return this.internals.inner.watch(options)
  }

  async reconcile(operation: OperationId): Promise<ReconcileResult> {
    assertValidOperationId(operation)
    const stored = this.internals.receipts.get(operation)
    if (stored) {
      return { status: "committed", receipt: stored }
    }
    return reconcileOperationOnDriver(this.volume, this.internals.driver, operation)
  }

  sync(): Promise<SyncResult> {
    return this.internals.inner.sync()
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    for (const listener of Array.from(this.closeListeners)) {
      listener()
    }
    this.closeListeners.clear()
    if (this.trackedOpenFiles) {
      await closeTrackedOpenFiles(this.trackedOpenFiles)
    }
    await this.internals.inner.close()
  }

  private requireRegisteredFileStage(source: unknown): FileStageInternals {
    if (typeof source !== "object" || source === null) {
      throw new VfsErrnoError(Errno.EINVAL, "source must be a FileStage or Uint8Array")
    }
    const state = FILE_STAGE_REGISTRY.get(source as FileStage)
    if (!state) {
      throw new VfsErrnoError(Errno.EINVAL, "source must be a FileStage or Uint8Array")
    }
    return state
  }

  private assertOwnedFileStageState(state: FileStageInternals): void {
    if (state.ownerId !== this.internals.ownerId || state.mountId !== this.internals.mountId) {
      throw new VfsErrnoError(Errno.EXDEV, "FileStage does not belong to this mount")
    }
  }

  private assertOwnedFileStage(stage: FileStage): FileStageInternals {
    const state = FILE_STAGE_REGISTRY.get(stage)
    if (
      !state ||
      state.ownerId !== this.internals.ownerId ||
      state.mountId !== this.internals.mountId
    ) {
      throw new VfsErrnoError(Errno.EXDEV, "FileStage does not belong to this mount")
    }
    return state
  }

  /** Emit the visible change while its name still belongs to this mutation. */
  private async projectPublication<D extends Durability>(
    ctx: RootedPublishContext,
    options: { readonly operation: OperationId; readonly durability: D },
    applied: PublishedDiskfsOp<DiskfsPublicOpResult> | CompleteFilePublished,
    kind: WatchChange["kind"],
    entryKind: NodeKind,
  ): Promise<Publication<D>> {
    if (!applied.replayed) {
      await ctx.emitMutation(
        kind,
        entryKind,
        applied.targetIno,
        applied.entryVersion.file,
        applied.mutationSeq,
        ctx.parent.ino,
        ctx.leaf,
        publishedWritePressure(applied),
      )
    }
    return this.buildPublication(
      options.operation,
      options.durability,
      applied.entryVersion,
      applied.mutationSeq,
      applied.receipt,
      applied.replayed,
    )
  }

  /** Only the caller outside the namespace turn knows that the frozen epoch landed. */
  private rememberPublication<D extends Durability>(result: Publication<D>): Publication<D> {
    if (result.durability === Durability.DURABLE) {
      this.internals.receipts.set(result.receipt.operation, result.receipt)
    }
    return result
  }

  private buildPublication<D extends Durability>(
    operation: OperationId,
    durability: D,
    version: EntryVersion,
    mutationSeq: bigint,
    commitReceipt: CommitReceipt | undefined,
    replayed = false,
  ): Publication<D> {
    if (durability === Durability.VISIBLE) {
      return {
        durability: "visible",
        version,
        mutation: mutationSeq,
      } as Publication<D>
    }
    if (!commitReceipt || commitReceipt.kind !== "durable") {
      throw new VfsErrnoError(Errno.EIO, "Durable publication failed to earn a durable commit")
    }
    const existing = replayed ? this.internals.receipts.get(operation) : undefined
    const receipt: DurableReceipt =
      existing && existing.effect === "published"
        ? existing
        : {
            kind: "durable",
            volume: commitReceipt.volume,
            commit: commitReceipt.commit,
            throughMutation: commitReceipt.throughMutation,
            effect: "published",
            operation,
            version,
          }
    return {
      durability: "durable",
      version: receipt.version,
      mutation: receipt.throughMutation,
      receipt,
    } as Publication<D>
  }
}

/** Query durable operation receipt directly against a specific volume's driver (immune to stacked mounts). */
export async function reconcileOperationOnDriver(
  volume: VolumeId,
  driver: FilesystemDriver,
  operation: OperationId,
): Promise<ReconcileResult> {
  assertValidOperationId(operation)
  if (!(driver instanceof DiskfsDriver) || driver.isReleased) {
    return { status: "unknown", reason: "unavailable" }
  }
  const diskRec = await driver.reconcile(operation, new Uint8Array(0))
  if (!diskRec) return { status: "not-committed" }
  if (diskRec.effect === "detached-tree") {
    const retirement: RetirementReceipt = {
      kind: "durable",
      volume,
      commit: diskRec.commitSequence,
      throughMutation: diskRec.mutationSeq,
      effect: "detached-tree",
      operation,
      removed: diskRec.entryVersion,
      retirement: `retire-${diskRec.commitSequence}-${operation}`,
    }
    return { status: "committed", receipt: retirement }
  }
  const published: DurableReceipt = {
    kind: "durable",
    volume,
    commit: diskRec.commitSequence,
    throughMutation: diskRec.mutationSeq,
    effect: "published",
    operation,
    version: diskRec.entryVersion,
  }
  return { status: "committed", receipt: published }
}

function assertFileStageReady(stageState: FileStageInternals, isReplaceContent: boolean): void {
  if (isReplaceContent) {
    if (stageState.state === StageState.SEALED) {
      throw new VfsErrnoError(Errno.EINVAL, "replaceContent rejects a sealed FileStage")
    }
    if (stageState.state !== StageState.FINISHED) {
      throw new VfsErrnoError(
        Errno.EINVAL,
        `replaceContent requires a finished FileStage (current: ${stageState.state})`,
      )
    }
    return
  }
  if (stageState.state !== StageState.FINISHED && stageState.state !== StageState.SEALED) {
    throw new VfsErrnoError(
      Errno.EINVAL,
      `replaceFile requires a finished or sealed FileStage (current: ${stageState.state})`,
    )
  }
}

function concatChunks(chunks: readonly Uint8Array[], totalBytes: number): Uint8Array {
  const out = new Uint8Array(totalBytes)
  let pos = 0
  for (const chunk of chunks) {
    out.set(chunk, pos)
    pos += chunk.byteLength
  }
  return out
}

interface ResolvedPublishConditions {
  readonly expectEntry?: EntryVersion
  readonly ifSize?: bigint
  readonly ifSingleLink?: boolean
  readonly preconditionsVerified?: boolean
}

function tmpfsPublishConditions(conditions: ResolvedPublishConditions) {
  if (conditions.preconditionsVerified) return {}
  return {
    ...(conditions.expectEntry !== undefined ? { expectEntry: conditions.expectEntry } : {}),
    ...(conditions.ifSize !== undefined ? { ifSize: conditions.ifSize } : {}),
    ...(conditions.ifSingleLink !== undefined ? { ifSingleLink: conditions.ifSingleLink } : {}),
  }
}

async function resolvePublicPublishConditions(
  ctx: RootedPublishContext,
  options: {
    readonly exclusive?: boolean
    readonly ifVersion?: EntryVersion
    readonly ifSize?: bigint
    readonly ifSingleLink?: boolean
  },
  isReplaceContent: boolean,
): Promise<ResolvedPublishConditions> {
  if (isVirtualEtcParentRecord(ctx.parent)) {
    throw new VfsErrnoError(Errno.ENOENT, "Physical /etc directory does not exist")
  }
  const expectEntry = unwrapExpectEntry(options.ifVersion, ctx.linkChainTag)
  const forwarded = {
    ...(expectEntry !== undefined ? { expectEntry } : {}),
    ...(options.ifSize !== undefined ? { ifSize: options.ifSize } : {}),
    ...(options.ifSingleLink !== undefined ? { ifSingleLink: options.ifSingleLink } : {}),
  }
  const existing = await ctx.driver.lookup(ROOT_CALLER, ctx.parent.ino, ctx.leaf)
  if (existing || !(await ctx.isVirtualLocaltimeSlot())) {
    return forwarded
  }
  if (options.ifVersion) ctx.assertVirtualLocaltimeVersion(options.ifVersion)
  if (options.ifSize !== undefined && ctx.virtualLocaltimeSize() !== options.ifSize) {
    throw new VfsErrnoError(Errno.ESTALE, "Entry size mismatch")
  }
  if (isReplaceContent) {
    throw new VfsErrnoError(Errno.EISDIR, "replaceContent requires a regular file")
  }
  if (options.exclusive) throw new VfsErrnoError(Errno.EEXIST, "File exists")
  return { ...forwarded, preconditionsVerified: true }
}
