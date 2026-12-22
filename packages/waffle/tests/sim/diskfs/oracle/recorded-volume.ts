import { NodeKinds } from "../../../../core/node-kinds.js"
import { bytesToKey, concatBytes } from "../../../../vfs/bytes.js"
import type { DiskfsPublishOptions } from "../../../../vfs/diskfs/commit/public-commit.js"
import type { DiskfsDriver, FileStageHandle } from "../../../../vfs/diskfs/engine.js"
import { isVfsErrnoError } from "../../../../vfs/errno.js"
import { BusyPublication, type PublicationTurn } from "../../../../vfs/shared/publication.js"
import type { TmpfsDriver } from "../../../../vfs/tmpfs.js"
import {
  MutationKind,
  ROOT_CALLER,
  type AppliedMutation,
  type CommitReceipt,
  type DirectoryEntry,
  type InodeId,
  type PreparedMutation,
} from "../../../../vfs/types.js"
import { readEntries, readSource } from "./driver-tree.js"
import type { DiskHistory } from "./history.js"
import { reasonOf } from "./image-walk.js"
import { joinPath } from "./logical-tree.js"
import { OperationKind, type DiskOperation, type SealedNode } from "./operations.js"
import { DiskProperty } from "./properties.js"

type InstallOptions = NonNullable<Parameters<DiskfsDriver["commitCompleteFile"]>[3]>
type ReplaceOptions = Parameters<DiskfsDriver["replaceContentComplete"]>[3]
type SymlinkOptions = Parameters<DiskfsDriver["replaceSymlinkWithReceipt"]>[3]
type PublishTreeOptions = Parameters<DiskfsDriver["publishSealedTree"]>[3]
type UnpublishTreeOptions = Parameters<DiskfsDriver["unpublishSealedTree"]>[2]
type StageOptions = NonNullable<Parameters<DiskfsDriver["openFileStage"]>[0]>
type PublishConditions = Pick<
  InstallOptions,
  "exclusive" | "expectEntry" | "ifSize" | "ifSingleLink"
>

/** What every durable publication answers, as far as the history needs it. */
interface PublicationResult {
  readonly mutationSeq: bigint
  readonly targetIno: InodeId
  readonly replayed?: boolean
  readonly replayedDurable?: boolean
  readonly receipt: CommitReceipt
}

/** What a stage was opened with and given since. */
interface RecordedStage {
  readonly owner: Owner
  readonly chunks: Uint8Array[]
}

type Owner = Pick<SealedNode, "mode" | "uid" | "gid">

/** The calls of `DiskfsDriver` that change or save the volume, each written into a history. */
export class RecordedVolume {
  private readonly stages = new Map<FileStageHandle, RecordedStage>()
  /** Requests under way, and all that ever started. */
  private running = 0
  private started = 0

  /** `maxBlocks` when the volume was mounted with less room than the shipped limit. */
  constructor(
    readonly driver: DiskfsDriver,
    readonly history: DiskHistory,
    maxBlocks?: bigint,
  ) {
    history.opened(driver.currentCommitSequence, maxBlocks !== undefined)
  }

  /** Whether every request so far was answered. */
  get isIdle(): boolean {
    return this.running === 0
  }

  async apply(tx: PreparedMutation): Promise<AppliedMutation> {
    const operation: DiskOperation = { kind: OperationKind.MUTATION, tx: ownBytes(tx) }
    const requested = this.history.request(operation)
    try {
      const applied = await this.ask(() => this.driver.apply(ROOT_CALLER, tx))
      this.history.answer(requested, {
        mutationSeq: applied.mutationSeq,
        ino: applied.inode?.ino,
        unchanged: applied.noMutation,
        bytesWritten: applied.bytesWritten,
      })
      return applied
    } catch (error) {
      this.history.refuse(requested, error)
      throw error
    }
  }

  /**
   * Save everything answered so far. A synchronous write waits with its own `writeWatermark`
   * instead, for no more than the change it made.
   */
  async sync(
    throughMutation = 0n,
    writeWatermark?: Promise<CommitReceipt>,
  ): Promise<CommitReceipt> {
    const mustCover = writeWatermark ? throughMutation : this.history.highestAnswered
    const syncing = this.ask(() => this.driver.sync(throughMutation, writeWatermark))
    const receipt = await this.blaming("a sync", syncing, this.history.faultCount)
    this.history.acknowledge(receipt, mustCover)
    return receipt
  }

  async openFileStage(options: StageOptions = {}): Promise<FileStageHandle> {
    const stage = await this.blaming(
      "a new stage",
      this.ask(() => this.driver.openFileStage(options)),
    )
    this.stages.set(stage, { owner: ownerOf(options), chunks: [] })
    return stage
  }

  async appendFileStage(stage: FileStageHandle, chunk: Uint8Array): Promise<void> {
    const bytes = new Uint8Array(chunk)
    await this.blaming(
      "an append",
      this.ask(() => this.driver.appendFileStage(stage, chunk)),
    )
    this.stages.get(stage)?.chunks.push(bytes)
  }

  async abortFileStage(stage: FileStageHandle): Promise<void> {
    this.stages.delete(stage)
    await this.blaming(
      "an abort",
      this.ask(() => this.driver.abortFileStage(stage)),
    )
  }

  commitFileStage(
    stage: FileStageHandle,
    parent: InodeId,
    name: Uint8Array,
    options: Parameters<DiskfsDriver["commitFileStage"]>[3] = {},
  ) {
    const { owner, bytes } = this.contentOf(stage)
    const operation = installFile(bytes, parent, name, { ...options, ...owner })
    return this.publish(operation, options, () =>
      this.driver.commitFileStage(stage, parent, name, options),
    )
  }

  commitCompleteFile(
    bytes: Uint8Array,
    parent: InodeId,
    name: Uint8Array,
    options: InstallOptions = {},
  ) {
    const operation = installFile(new Uint8Array(bytes), parent, name, options)
    return this.publish(operation, options, () =>
      this.driver.commitCompleteFile(bytes, parent, name, options),
    )
  }

  replaceContentFromStage(
    stage: FileStageHandle,
    parent: InodeId,
    name: Uint8Array,
    options: ReplaceOptions,
  ) {
    const operation = replaceContent(this.contentOf(stage).bytes, parent, name, options)
    return this.publish(operation, options, () =>
      this.driver.replaceContentFromStage(stage, parent, name, options),
    )
  }

  replaceContentComplete(
    bytes: Uint8Array,
    parent: InodeId,
    name: Uint8Array,
    options: ReplaceOptions,
  ) {
    const operation = replaceContent(new Uint8Array(bytes), parent, name, options)
    return this.publish(operation, options, () =>
      this.driver.replaceContentComplete(bytes, parent, name, options),
    )
  }

  replaceSymlinkWithReceipt(
    parent: InodeId,
    name: Uint8Array,
    target: Uint8Array,
    options: SymlinkOptions,
  ) {
    const operation: DiskOperation = {
      kind: OperationKind.INSTALL_SYMLINK,
      parent,
      name,
      target: new Uint8Array(target),
      opId: options.opId,
      isConditional: isConditional(options),
    }
    return this.publish(operation, options, () =>
      this.driver.replaceSymlinkWithReceipt(parent, name, target, options),
    )
  }

  async publishSealedTree(
    parent: InodeId,
    name: Uint8Array,
    source: TmpfsDriver,
    options: PublishTreeOptions,
  ) {
    const links = new Map(
      Array.from(options.externalLinks ?? [], ([ino, { targetIno }]) => [ino, targetIno] as const),
    )
    const operation: DiskOperation = {
      kind: OperationKind.PUBLISH_TREE,
      parent,
      name,
      opId: options.opId,
      isConditional: true,
      tree: await readSource(source, source.rootInode, links, new Map()),
    }
    return this.publish(operation, options, () =>
      this.driver.publishSealedTree(parent, name, source, options),
    )
  }

  unpublishSealedTree(parent: InodeId, name: Uint8Array, options: UnpublishTreeOptions) {
    const operation: DiskOperation = {
      kind: OperationKind.UNPUBLISH_TREE,
      parent,
      name,
      opId: options.opId,
      isConditional: true,
    }
    return this.publish(operation, { turn: options.turn }, () =>
      this.driver.unpublishSealedTree(parent, name, options),
    )
  }

  private async publish<T extends PublicationResult>(
    operation: DiskOperation,
    { durable, turn }: DiskfsPublishOptions,
    call: () => Promise<T>,
  ): Promise<T> {
    const requested = this.history.request(operation)
    let result: T
    try {
      result = await this.ask(call)
    } catch (error) {
      // The root of a durable publication may have landed although the disk failed after it.
      const mayHaveLanded = durable !== false && this.driver.isFaulted
      if (error instanceof BusyPublication) this.history.withdraw(requested)
      else this.history.refuse(requested, error, mayHaveLanded)
      throw error
    }
    const { mutationSeq, targetIno: ino, replayed: unchanged } = result
    const isTree = operation.kind === OperationKind.PUBLISH_TREE
    const treeInos = isTree ? await this.readInos(ino) : undefined
    this.history.answer(requested, { mutationSeq, ino, unchanged, treeInos })
    if (durable !== false || result.replayedDurable) {
      this.acknowledge(result, turn, requested.faultsBefore)
    }
    return result
  }

  /** Run a save that nobody asked for. A request that overlaps with it is not alone. */
  async alongside<T>(save: () => Promise<T>): Promise<T> {
    this.started++
    this.running++
    try {
      return await save()
    } finally {
      this.running--
    }
  }

  /**
   * A request that is refused, with nothing else going on, takes no space. While a failed save waits
   * for its next attempt, each request may first give the unsaved blocks other places, so the count
   * says nothing then.
   */
  private async ask<T>(call: () => Promise<T>): Promise<T> {
    const { driver } = this
    const isAlone = this.running === 0 && !driver.awaitsRetry
    const number = ++this.started
    const used = blocksInUse(driver)
    const commit = driver.currentCommitSequence
    this.running++
    try {
      return await call()
    } catch (error) {
      const taken = blocksInUse(driver) - used
      const isQuiet = isAlone && this.started === number && driver.currentCommitSequence === commit
      if (isQuiet && taken > 0n && !driver.isFaulted) {
        const detail = `a refused request kept ${taken} blocks: ${reasonOf(error)}`
        this.history.report(DiskProperty.ALLOCATION, detail)
      }
      throw error
    } finally {
      this.running--
    }
  }

  /** Inside a namespace turn the volume answers before its root lands, and the turn waits for it. */
  private acknowledge(
    { receipt, mutationSeq }: PublicationResult,
    turn: PublicationTurn | undefined,
    faultsBefore: number,
  ): void {
    const land = turn?.complete
    if (!turn || !land) return this.history.acknowledge(receipt, mutationSeq)
    turn.complete = async () => {
      const landed = await this.blaming("a publication", land(), faultsBefore)
      this.history.acknowledge(landed, mutationSeq)
      return landed
    }
  }

  /** Pass on what `call` gives. An error that blames the disk is only right if the disk failed. */
  private async blaming<T>(
    what: string,
    call: Promise<T>,
    faultsBefore = this.history.faultCountAtSave,
  ): Promise<T> {
    try {
      return await call
    } catch (error) {
      this.history.blameDisk(error, what, faultsBefore)
      throw error
    }
  }

  private contentOf(stage: FileStageHandle): { readonly owner: Owner; readonly bytes: Uint8Array } {
    const { owner, chunks } = this.stages.get(stage) ?? { owner: ownerOf({}), chunks: [] }
    return { owner, bytes: concatBytes(chunks) }
  }

  /**
   * A sealed directory cannot change, so what it holds now is what was published. A disk that fails
   * meanwhile leaves the numbers unknown, as for a request without an answer.
   */
  private async readInos(top: InodeId): Promise<ReadonlyMap<string, bigint>> {
    const inos = new Map<string, bigint>()
    const queue = [{ path: "", ino: top }]
    for (const { path, ino } of queue) {
      const listing = readEntries(this.driver, ino)
      const reading = this.blaming("a read", listing, this.history.faultCount)
      const entries = await reading.catch(unlessRefused)
      for (const entry of entries) {
        const childPath = joinPath(path, bytesToKey(entry.name))
        inos.set(childPath, entry.ino)
        if (entry.kind === NodeKinds.DIRECTORY) queue.push({ path: childPath, ino: entry.ino })
      }
    }
    return inos
  }
}

export function blocksInUse(driver: DiskfsDriver): bigint {
  return driver.currentAllocatedBlocks - driver.freeBlockCount
}

function unlessRefused(error: unknown): readonly DirectoryEntry[] {
  if (isVfsErrnoError(error)) return []
  throw error
}

/** Who a new file belongs to, unless its creator says otherwise. */
function ownerOf({ mode = 0o644, uid = 0, gid = 0 }: StageOptions): Owner {
  return { mode, uid, gid }
}

function isConditional(options: PublishConditions): boolean {
  const { exclusive = false, expectEntry, ifSize, ifSingleLink = false } = options
  return exclusive || ifSingleLink || expectEntry !== undefined || ifSize !== undefined
}

function installFile(
  bytes: Uint8Array,
  parent: InodeId,
  name: Uint8Array,
  options: InstallOptions,
): DiskOperation {
  const { sealed = false, opId, fingerprint } = options
  return {
    kind: OperationKind.INSTALL_FILE,
    parent,
    name,
    opId,
    fingerprint,
    sealed,
    bytes,
    isConditional: isConditional(options),
    ...ownerOf(options),
  }
}

function replaceContent(
  bytes: Uint8Array,
  parent: InodeId,
  name: Uint8Array,
  options: ReplaceOptions,
): DiskOperation {
  const fill = options.fill !== undefined
  return {
    kind: OperationKind.REPLACE_CONTENT,
    parent,
    name,
    bytes,
    fill,
    opId: options.opId,
    // The bytes are only for the file that waited for them.
    isConditional: fill || isConditional(options),
  }
}

/** The caller may reuse its buffer once the volume has answered. */
function ownBytes(tx: PreparedMutation): PreparedMutation {
  if (tx.kind === MutationKind.WRITE) return { ...tx, bytes: new Uint8Array(tx.bytes) }
  if (tx.kind === MutationKind.SYMLINK || tx.kind === MutationKind.REPLACE_SYMLINK) {
    return { ...tx, target: new Uint8Array(tx.target) }
  }
  return tx
}
