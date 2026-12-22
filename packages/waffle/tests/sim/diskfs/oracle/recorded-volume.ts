import { NodeKinds } from "../../../../core/node-kinds.js"
import { bytesToKey, concatBytes } from "../../../../vfs/bytes.js"
import type { DiskfsPublishOptions } from "../../../../vfs/diskfs/commit/public-commit.js"
import type { DiskfsDriver, FileStageHandle } from "../../../../vfs/diskfs/engine.js"
import type { PublicationTurn } from "../../../../vfs/shared/publication.js"
import type { TmpfsDriver } from "../../../../vfs/tmpfs.js"
import {
  MutationKind,
  ROOT_CALLER,
  type AppliedMutation,
  type CommitReceipt,
  type DirectoryEntry,
  type DirectoryPage,
  type InodeId,
  type InodeRecord,
  type PreparedMutation,
} from "../../../../vfs/types.js"
import type { DiskHistory } from "./history.js"
import { reasonOf } from "./image-walk.js"
import { joinPath } from "./logical-tree.js"
import { OperationKind, type DiskOperation, type SealedNode } from "./operations.js"
import { DiskProperty } from "./properties.js"

const PAGE_ENTRIES = 128

type InstallOptions = NonNullable<Parameters<DiskfsDriver["commitCompleteFile"]>[3]>
type ReplaceOptions = Parameters<DiskfsDriver["replaceContentComplete"]>[3]
type SymlinkOptions = Parameters<DiskfsDriver["replaceSymlinkWithReceipt"]>[3]
type PublishTreeOptions = Parameters<DiskfsDriver["publishSealedTree"]>[3]
type UnpublishTreeOptions = Parameters<DiskfsDriver["unpublishSealedTree"]>[2]
type StageOptions = NonNullable<Parameters<DiskfsDriver["openFileStage"]>[0]>

/** What every durable publication answers, as far as the history needs it. */
interface PublicationResult {
  readonly mutationSeq: bigint
  readonly targetIno: InodeId
  readonly replayed?: boolean
  readonly replayedDurable?: boolean
  readonly receipt: CommitReceipt
}

/** The calls of `DiskfsDriver` that change or save the volume, each written into a history. */
export class RecordedVolume {
  private readonly stagedBytes = new Map<FileStageHandle, Uint8Array[]>()
  /** The last answered write of each commit to come, by the promise that names the commit. */
  private readonly lastWrites = new WeakMap<Promise<CommitReceipt>, bigint>()
  /** Requests under way, and all that ever started. */
  private running = 0
  private started = 0

  constructor(
    readonly driver: DiskfsDriver,
    readonly history: DiskHistory,
  ) {
    history.opened(driver.currentCommitSequence)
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
      })
      const { writeWatermark, noMutation, mutationSeq } = applied
      if (writeWatermark && !noMutation) this.lastWrites.set(writeWatermark, mutationSeq)
      return applied
    } catch (error) {
      this.history.refuse(requested, false)
      throw error
    }
  }

  /** Save everything, or for a synchronous write what the commit of `writeWatermark` holds. */
  async sync(writeWatermark?: Promise<CommitReceipt>): Promise<CommitReceipt> {
    const answeredBefore = writeWatermark
      ? (this.lastWrites.get(writeWatermark) ?? 0n)
      : this.history.highestAnswered
    const receipt = await this.ask(() => this.driver.sync(0n, writeWatermark))
    this.history.acknowledge(receipt, answeredBefore)
    return receipt
  }

  async openFileStage(options?: StageOptions): Promise<FileStageHandle> {
    const stage = await this.ask(() => this.driver.openFileStage(options))
    this.stagedBytes.set(stage, [])
    return stage
  }

  async appendFileStage(stage: FileStageHandle, chunk: Uint8Array): Promise<void> {
    await this.ask(() => this.driver.appendFileStage(stage, chunk))
    this.stagedBytes.get(stage)?.push(new Uint8Array(chunk))
  }

  abortFileStage(stage: FileStageHandle): Promise<void> {
    this.stagedBytes.delete(stage)
    return this.ask(() => this.driver.abortFileStage(stage))
  }

  commitFileStage(
    stage: FileStageHandle,
    parent: InodeId,
    name: Uint8Array,
    options: Parameters<DiskfsDriver["commitFileStage"]>[3] = {},
  ) {
    const { mode, uid, gid } = stage
    const { sealed = false, opId, fingerprint } = options
    const operation: DiskOperation = {
      kind: OperationKind.INSTALL_FILE,
      parent,
      name,
      opId,
      fingerprint,
      mode,
      uid,
      gid,
      sealed,
      bytes: this.bytesOf(stage),
    }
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
    const { mode = 0o644, uid = 0, gid = 0, sealed = false, opId, fingerprint } = options
    const operation: DiskOperation = {
      kind: OperationKind.INSTALL_FILE,
      parent,
      name,
      opId,
      fingerprint,
      mode,
      uid,
      gid,
      sealed,
      bytes: new Uint8Array(bytes),
    }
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
    const operation = replaceContent(this.bytesOf(stage), parent, name, options)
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
      this.history.refuse(requested, durable !== false && this.driver.isFaulted)
      throw error
    }
    const { mutationSeq, targetIno: ino, replayed: unchanged } = result
    if (unchanged) this.checkReplay(operation, result)
    const isTree = operation.kind === OperationKind.PUBLISH_TREE
    const treeInos = isTree ? await this.readInos(ino) : undefined
    this.history.answer(requested, { mutationSeq, ino, unchanged, treeInos })
    if (durable !== false || result.replayedDurable) this.acknowledge(result.receipt, turn)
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

  /** A request that is refused, with nothing else going on, takes no space. */
  private async ask<T>(call: () => Promise<T>): Promise<T> {
    const { driver } = this
    const isAlone = this.running === 0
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

  /** An operation asked again changes nothing, and answers what it answered the first time. */
  private checkReplay(operation: DiskOperation, result: PublicationResult): void {
    if (operation.kind === OperationKind.MUTATION || operation.opId === undefined) return
    const first = this.history.answeredAs(operation.opId)
    // The first request may still be under way, or its answer was lost with the page.
    if (!first) return
    const { mutationSeq, targetIno } = result
    if (first.mutationSeq === mutationSeq && (first.ino ?? targetIno) === targetIno) return
    const again = `change ${mutationSeq} of inode ${targetIno}`
    const detail = `${operation.opId} was change ${first.mutationSeq} of inode ${first.ino}, then ${again}`
    this.history.report(DiskProperty.REPLIES, detail)
  }

  /** Inside a namespace turn the volume answers before its root lands, and the turn waits for it. */
  private acknowledge(receipt: CommitReceipt, turn: PublicationTurn | undefined): void {
    const land = turn?.complete
    if (!turn || !land) return this.history.acknowledge(receipt)
    turn.complete = async () => {
      const landed = await land()
      this.history.acknowledge(landed)
      return landed
    }
  }

  private bytesOf(stage: FileStageHandle): Uint8Array {
    return concatBytes(this.stagedBytes.get(stage) ?? [])
  }

  /** A sealed directory cannot change, so what it holds now is what was published. */
  private async readInos(top: InodeId): Promise<ReadonlyMap<string, bigint>> {
    const inos = new Map<string, bigint>()
    const queue = [{ path: "", ino: top }]
    for (const { path, ino } of queue) {
      const entries = await readEntries(this.driver, ino).catch(() => [])
      for (const entry of entries) {
        const childPath = joinPath(path, bytesToKey(entry.name))
        inos.set(childPath, entry.ino)
        if (entry.kind === NodeKinds.DIRECTORY) queue.push({ path: childPath, ino: entry.ino })
      }
    }
    return inos
  }
}

function blocksInUse(driver: DiskfsDriver): bigint {
  return driver.currentAllocatedBlocks - driver.freeBlockCount
}

function replaceContent(
  bytes: Uint8Array,
  parent: InodeId,
  name: Uint8Array,
  options: ReplaceOptions,
): DiskOperation {
  const fill = options.fill !== undefined
  return { kind: OperationKind.REPLACE_CONTENT, parent, name, bytes, fill, opId: options.opId }
}

/** The caller may reuse its buffer once the volume has answered. */
function ownBytes(tx: PreparedMutation): PreparedMutation {
  if (tx.kind === MutationKind.WRITE) return { ...tx, bytes: new Uint8Array(tx.bytes) }
  if (tx.kind === MutationKind.SYMLINK || tx.kind === MutationKind.REPLACE_SYMLINK) {
    return { ...tx, target: new Uint8Array(tx.target) }
  }
  return tx
}

/** The directory reads that every filesystem driver has. */
interface DirectoryReader {
  readDirectory(
    context: typeof ROOT_CALLER,
    inode: InodeId,
    cursor: Parameters<DiskfsDriver["readDirectory"]>[2],
    limit: number,
  ): Promise<DirectoryPage>
}

export async function readEntries(
  driver: DirectoryReader,
  inode: InodeId,
): Promise<readonly DirectoryEntry[]> {
  const entries: DirectoryEntry[] = []
  let cursor: Parameters<DiskfsDriver["readDirectory"]>[2] = {}
  for (;;) {
    const page = await driver.readDirectory(ROOT_CALLER, inode, cursor, PAGE_ENTRIES)
    entries.push(...page.entries)
    if (page.done || !page.nextCursor) return entries
    cursor = page.nextCursor
  }
}

async function readSource(
  source: TmpfsDriver,
  ino: InodeId,
  links: ReadonlyMap<InodeId, InodeId>,
  known: Map<InodeId, SealedNode>,
): Promise<SealedNode> {
  const seen = known.get(ino)
  if (seen) return seen
  const record = await source.getattr(ROOT_CALLER, ino)
  const { kind, mode, uid, gid } = record
  const base = { kind, mode, uid, gid, linkTo: links.get(ino) }
  const node = { ...base, bytes: await readSourceBytes(source, record) }
  if (kind !== NodeKinds.DIRECTORY) {
    known.set(ino, node)
    return node
  }
  const entries: { readonly name: Uint8Array; readonly node: SealedNode }[] = []
  for (const entry of await readEntries(source, ino)) {
    entries.push({ name: entry.name, node: await readSource(source, entry.ino, links, known) })
  }
  return { ...base, entries }
}

async function readSourceBytes(
  source: TmpfsDriver,
  record: InodeRecord,
): Promise<Uint8Array | undefined> {
  if (record.kind === NodeKinds.SYMLINK) {
    return (await source.readlink(ROOT_CALLER, record.ino)).target
  }
  if (record.kind !== NodeKinds.FILE) return undefined
  const bytes = new Uint8Array(Number(record.size))
  await source.readRange(ROOT_CALLER, record.ino, 0n, bytes)
  return bytes
}
