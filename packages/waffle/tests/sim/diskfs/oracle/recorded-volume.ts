import { NodeKinds } from "../../../../core/node-kinds.js"
import { bytesToKey, concatBytes } from "../../../../vfs/bytes.js"
import type { DiskfsPublishOptions } from "../../../../vfs/diskfs/commit/public-commit.js"
import type { DiskfsDriver, FileStageHandle } from "../../../../vfs/diskfs/engine.js"
import { isVfsErrnoError } from "../../../../vfs/errno.js"
import { BusyPublication, type PublicationTurn } from "../../../../vfs/shared/publication.js"
import type { TmpfsDriver } from "../../../../vfs/tmpfs.js"
import {
  ROOT_CALLER,
  type AppliedMutation,
  type CommitReceipt,
  type DirectoryEntry,
  type DirectoryPage,
  type EntryVersion,
  type InodeId,
  type InodeRecord,
  type InodeVersion,
  type PreparedMutation,
} from "../../../../vfs/types.js"
import type { DiskHistory } from "./history.js"
import { factsOf, joinPath } from "./logical-tree.js"
import {
  OperationKind,
  type AnswerDetails,
  type DiskOperation,
  type SealedNode,
} from "./operations.js"
import { agrees, ownCopy } from "./plain-data.js"
import { DiskProperty } from "./properties.js"

const PAGE_ENTRIES = 128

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
  readonly inode?: InodeRecord
  /** Only a removal has none. */
  readonly entryVersion?: EntryVersion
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
  /** The inode that had the name, for each version of a name that a publication answered. */
  private readonly versions = new Map<string, InodeId>()

  /** `maxBlocks` when the volume was mounted with less room than the shipped limit. */
  constructor(
    readonly driver: DiskfsDriver,
    readonly history: DiskHistory,
    maxBlocks?: bigint,
  ) {
    history.opened(driver.currentCommitSequence, maxBlocks !== undefined, driver.volumeId)
    driver.onRollback(() => history.wentBack())
  }

  async apply(tx: PreparedMutation): Promise<AppliedMutation> {
    const operation: DiskOperation = { kind: OperationKind.MUTATION, tx: ownCopy(tx) }
    const requested = this.history.request(operation)
    try {
      const applied = await this.driver.apply(ROOT_CALLER, tx)
      this.assertUntouched(operation.tx, tx)
      this.history.answer(requested, {
        mutationSeq: applied.mutationSeq,
        ino: applied.inode?.ino,
        unchanged: applied.noMutation,
        bytesWritten: applied.bytesWritten,
        details: this.detailsOf(applied),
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
    const { history } = this
    const asked = history.now()
    const syncing = this.driver.sync(throughMutation, writeWatermark)
    const saving = this.blaming("a sync", syncing, asked.faultsBefore)
    const receipt = await saving.catch((error: unknown) => {
      history.failedToSave(asked)
      throw error
    })
    if (asked.wasBack) {
      history.report(DiskProperty.SYNC_COVERAGE, "a volume that had broken answered a sync")
    }
    history.checkReceipt(receipt, true)
    history.acknowledge(receipt, writeWatermark ? throughMutation : asked.after)
    return receipt
  }

  /** Give back what nothing on the volume needs. */
  async collectGarbage(options?: Parameters<DiskfsDriver["collectGarbage"]>[0]): Promise<void> {
    const { faultCount } = this.history
    await this.blaming("a collection", this.driver.collectGarbage(options), faultCount)
  }

  async openFileStage(options: StageOptions = {}): Promise<FileStageHandle> {
    const given = ownCopy(options)
    const stage = await this.blaming("a new stage", this.driver.openFileStage(options))
    this.assertUntouched(given, options)
    this.stages.set(stage, { owner: ownerOf(given), chunks: [] })
    return stage
  }

  async appendFileStage(stage: FileStageHandle, chunk: Uint8Array): Promise<void> {
    const bytes = new Uint8Array(chunk)
    await this.blaming("an append", this.driver.appendFileStage(stage, chunk))
    this.assertUntouched(bytes, chunk)
    this.stages.get(stage)?.chunks.push(bytes)
  }

  async abortFileStage(stage: FileStageHandle): Promise<void> {
    this.stages.delete(stage)
    const { faultCount } = this.history
    await this.blaming("an abort", this.driver.abortFileStage(stage), faultCount)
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
    const operation = installFile(bytes, parent, name, options)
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
    const operation = replaceContent(bytes, parent, name, options)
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
      target,
      opId: options.opId,
      isConditional: isConditional(options),
      exclusive: options.exclusive,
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

  async unpublishSealedTree(parent: InodeId, name: Uint8Array, options: UnpublishTreeOptions) {
    const operation: DiskOperation = {
      kind: OperationKind.UNPUBLISH_TREE,
      parent,
      name,
      opId: options.opId,
      isConditional: true,
      expects: this.versions.get(options.expectEntry.entry),
    }
    const { expectEntry } = ownCopy(options)
    const result = await this.publish(operation, { turn: options.turn }, () =>
      this.driver.unpublishSealedTree(parent, name, options),
    )
    if (!agrees(expectEntry, result.removed)) {
      this.history.report(DiskProperty.REPLIES, "another version of the tree was unpublished")
    }
    return result
  }

  private async publish<T extends PublicationResult>(
    given: DiskOperation,
    { turn, ...options }: DiskfsPublishOptions,
    call: () => Promise<T>,
  ): Promise<T> {
    const { history } = this
    const { durable } = options
    const asked = history.now()
    const { operation, ...passed } = ownCopy({ operation: given, options })
    const requested = history.request(operation, durable !== false)
    let result: T
    try {
      result = await call()
    } catch (error) {
      // The root of a durable publication may have landed although the disk said that it failed.
      const mayHaveLanded = durable !== false && history.hasLostRoot
      if (error instanceof BusyPublication) history.withdraw(requested)
      else history.refuse(requested, error, mayHaveLanded)
      if (mayHaveLanded) history.failedToSave(asked)
      throw error
    }
    this.assertUntouched({ operation, ...passed }, { operation: given, options })
    const { mutationSeq, targetIno: ino, inode, replayed: unchanged } = result
    const isTree = operation.kind === OperationKind.PUBLISH_TREE
    const treeInos = isTree ? await this.readInos(ino) : undefined
    const details = this.detailsOf({ inode })
    history.answer(requested, { mutationSeq, ino, unchanged, treeInos, details })
    if (operation.kind !== OperationKind.UNPUBLISH_TREE) this.noteVersion(result)
    if (durable !== false || result.replayedDurable) {
      this.acknowledge(result, turn, requested.faultsBefore)
    }
    return result
  }

  /** Inside a namespace turn the volume answers before its root lands, and the turn waits for it. */
  private acknowledge(
    { receipt, mutationSeq, replayed }: PublicationResult,
    turn: PublicationTurn | undefined,
    faultsBefore: number,
  ): void {
    const { history } = this
    const land = turn?.complete
    if (!turn || !land) {
      history.checkReceipt(receipt, !replayed)
      return history.acknowledge(receipt, mutationSeq)
    }
    turn.complete = async () => {
      const landed = await this.blaming("a publication", land(), faultsBefore)
      history.checkReceipt(landed, true)
      history.acknowledge(landed, mutationSeq)
      return landed
    }
  }

  private detailsOf({
    inode,
    replacedInode,
    exchangedInode,
    removed,
    newOffset,
  }: Omit<AppliedMutation, "mutationSeq">): AnswerDetails {
    const facts = (record?: InodeRecord) => record && factsOf(record, this.driver.devId)
    return {
      inode: facts(inode),
      replaced: facts(replacedInode),
      exchanged: facts(exchangedInode),
      removed,
      newOffset,
    }
  }

  /** What a publication says of the name has to say the same of the inode. */
  private noteVersion({ targetIno: ino, inode, entryVersion }: PublicationResult): void {
    const { history } = this
    if (!entryVersion) return history.report(DiskProperty.REPLIES, `inode ${ino} has no version`)
    this.versions.set(entryVersion.entry, ino)
    if (!inode || agrees(versionOf(inode), entryVersion)) return
    history.report(DiskProperty.REPLIES, `inode ${ino} has another version than its name`)
  }

  /** The caller still owns what it passed, and may ask with it again. */
  private assertUntouched(asked: unknown, given: unknown): void {
    if (agrees(asked, given)) return
    this.history.report(DiskProperty.REPLIES, "the volume wrote to what its caller had passed")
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

  /** Keep inode `ino` when its last name goes. */
  retainOpen(ino: InodeId): void {
    this.driver.retainOpen(ino)
    this.history.hold(ino)
  }

  releaseOpen(ino: InodeId): void {
    this.history.letGo(ino)
    this.driver.releaseOpen(ino)
  }

  /** Every entry of a directory. */
  list(ino: InodeId): Promise<readonly DirectoryEntry[]> {
    return this.reading(ino, () => readEntries(this.driver, ino))
  }

  /** Pass on what `read` gives of inode `ino`. An error has to have a cause. */
  async reading<T>(ino: InodeId, read: () => Promise<T>): Promise<T> {
    const asked = this.history.now()
    try {
      return await read()
    } catch (error) {
      this.history.blameRead(error, ino, asked)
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
      const entries = await this.list(ino).catch(unlessRefused)
      for (const entry of entries) {
        const childPath = joinPath(path, bytesToKey(entry.name))
        inos.set(childPath, entry.ino)
        if (entry.kind === NodeKinds.DIRECTORY) queue.push({ path: childPath, ino: entry.ino })
      }
    }
    return inos
  }
}

/** The inode's part of the version of a name. */
function versionOf(inode: InodeRecord): InodeVersion {
  const { fileIdentity: file, contentVersion: content, metadataVersion: metadata } = inode
  return { file, content, metadata }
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
    exclusive: options.exclusive,
    ...ownerOf(options),
  }
}

function replaceContent(
  bytes: Uint8Array,
  parent: InodeId,
  name: Uint8Array,
  options: ReplaceOptions,
): DiskOperation {
  return {
    kind: OperationKind.REPLACE_CONTENT,
    parent,
    name,
    bytes,
    fill: options.fill !== undefined,
    opId: options.opId,
    isConditional: isConditional(options),
  }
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
