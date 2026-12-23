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
  type DirectoryPage,
  type EntryVersion,
  type InodeId,
  type InodeRecord,
  type InodeVersion,
  type PreparedMutation,
} from "../../../../vfs/types.js"
import type { DiskHistory, RequestedOperation } from "./history.js"
import { factsOf, joinPath, versionIn } from "./logical-tree.js"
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

/** What decides how a publication is judged. Whatever else it was given is only compared. */
interface PublishOptions extends DiskfsPublishOptions {
  /** Ends the version of the name that is answered, when links led to it. */
  readonly linkChainTag?: string
}

/** What every publication answers, as far as the history needs it. */
interface PublicationResult {
  readonly mutationSeq: bigint
  readonly targetIno: InodeId
  readonly inode?: InodeRecord
  /** Only a removal has none. */
  readonly entryVersion?: EntryVersion
  readonly replayed?: boolean
  readonly replayedDurable?: boolean
  readonly replayedCommit?: bigint
  readonly receipt: CommitReceipt
  readonly writeWatermark?: Promise<CommitReceipt>
}

/** What a stage was opened with and given since. */
interface RecordedStage {
  readonly owner: Owner
  readonly chunks: Uint8Array[]
}

type Owner = Pick<SealedNode, "mode" | "uid" | "gid">

interface RefusedRead {
  readonly error: unknown
  readonly ino: InodeId
  readonly faultsBefore: number
}

/** The inodes of a published tree by path, and the directories that could not be read. */
interface TreeRead {
  readonly inos: ReadonlyMap<string, bigint>
  readonly refusals: readonly RefusedRead[]
}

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
      const isWaiting = tx.kind === MutationKind.WRITE && !applied.noMutation
      this.awaitCommit(applied, isWaiting, requested.faultsBefore)
      return applied
    } catch (error) {
      this.assertUntouched(operation.tx, tx)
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
    const sync = () => this.driver.sync(throughMutation, writeWatermark)
    const saving = this.blaming("a sync", sync, asked.faultsBefore)
    const receipt = await saving.catch((error: unknown) => {
      history.failedToSave(asked)
      throw error
    })
    if (asked.wasBack) {
      history.report(DiskProperty.SYNC_COVERAGE, "a volume that had broken answered a sync")
    }
    history.acknowledge(receipt, writeWatermark ? throughMutation : asked.after)
    history.checkReceipt(receipt, true)
    return receipt
  }

  /** Give back what nothing on the volume needs. */
  async collectGarbage(options?: Parameters<DiskfsDriver["collectGarbage"]>[0]): Promise<void> {
    const { faultCount } = this.history
    await this.blaming("a collection", () => this.driver.collectGarbage(options), faultCount)
  }

  async openFileStage(options: StageOptions = {}): Promise<FileStageHandle> {
    const given = ownCopy(options)
    const stage = await this.blaming("a new stage", () => this.driver.openFileStage(options))
    this.assertUntouched(given, options)
    this.stages.set(stage, { owner: ownerOf(given), chunks: [] })
    return stage
  }

  async appendFileStage(stage: FileStageHandle, chunk: Uint8Array): Promise<void> {
    const bytes = new Uint8Array(chunk)
    await this.blaming("an append", () => this.driver.appendFileStage(stage, chunk))
    this.assertUntouched(bytes, chunk)
    this.stages.get(stage)?.chunks.push(bytes)
  }

  async abortFileStage(stage: FileStageHandle): Promise<void> {
    this.stages.delete(stage)
    const { faultCount } = this.history
    await this.blaming("an abort", () => this.driver.abortFileStage(stage), faultCount)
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
      links: options.linkChainTag,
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
      isConditional: isConditional(options),
      exclusive: options.exclusive,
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
    const result = await this.publish(operation, options, () =>
      this.driver.unpublishSealedTree(parent, name, options),
    )
    if (!agrees(expectEntry, result.removed)) {
      this.history.report(DiskProperty.REPLIES, "another version of the tree was unpublished")
    }
    return result
  }

  private async publish<T extends PublicationResult>(
    given: DiskOperation,
    options: PublishOptions,
    call: () => Promise<T>,
  ): Promise<T> {
    const { history } = this
    const { durable, turn, linkChainTag } = options
    const asked = history.now()
    // The volume may write to the turn, but to nothing else.
    const passed = () => ({ operation: given, options: { ...options, turn: undefined } })
    const copy = ownCopy(passed())
    const { operation } = copy
    const requested = history.request(operation, durable !== false)
    let result: T
    try {
      result = await call()
    } catch (error) {
      this.assertUntouched(copy, passed())
      // The root of a durable publication may have landed although the disk said that it failed.
      const mayHaveLanded = durable !== false && history.hasLostRoot
      if (error instanceof BusyPublication) history.withdraw(requested)
      else history.refuse(requested, error, mayHaveLanded)
      if (mayHaveLanded) history.failedToSave(asked)
      throw error
    }
    // The volume may still write to the receipt until its root lands.
    const receipt = { ...result.receipt }
    this.assertUntouched(copy, passed())
    const { mutationSeq, targetIno: ino, inode, replayed: unchanged, entryVersion } = result
    const isTree = operation.kind === OperationKind.PUBLISH_TREE
    const treeRead = isTree ? await this.readInos(ino, operation.tree) : undefined
    const details = {
      ...this.detailsOf({ inode }),
      version: entryVersion,
      name: entryVersion && versionIn(withoutTag(entryVersion.entry, linkChainTag)),
    }
    history.answer(requested, { mutationSeq, ino, unchanged, treeInos: treeRead?.inos, details })
    // Only now does the history know that the tree is there.
    for (const { error, ino: directory, faultsBefore } of treeRead?.refusals ?? []) {
      history.blameRead(error, directory, { ...history.now(), faultsBefore })
    }
    if (operation.kind !== OperationKind.UNPUBLISH_TREE) this.noteVersion(result)
    if (unchanged) this.checkReplay(result, requested)
    if (durable !== false || result.replayedDurable) {
      this.acknowledge({ ...result, receipt }, turn, requested.faultsBefore)
      return result
    }
    this.awaitCommit(result, !unchanged, requested.faultsBefore)
    if (!unchanged) history.checkVisibleReceipt(result.receipt, mutationSeq, requested)
    return result
  }

  /** What the volume keeps in memory comes with the outcome of the commit that will save it. */
  private awaitCommit(
    { mutationSeq, writeWatermark }: Pick<AppliedMutation, "mutationSeq" | "writeWatermark">,
    isWaiting: boolean,
    faultsBefore: number,
  ): void {
    const { history } = this
    if (isWaiting !== (writeWatermark !== undefined)) {
      const what = isWaiting ? "waits for no commit" : "waits for a commit without cause"
      history.report(DiskProperty.SYNC_COVERAGE, `change ${mutationSeq} ${what}`)
    }
    void writeWatermark?.then(
      (receipt) => {
        history.acknowledge(receipt, mutationSeq)
        history.checkReceipt(receipt, true)
      },
      (error: unknown) => history.blameDisk(error, "a commit", faultsBefore),
    )
  }

  /** An answer that is given again says where the change was saved, if it was. */
  private checkReplay(
    { mutationSeq, receipt, replayedDurable, replayedCommit }: PublicationResult,
    { saved }: RequestedOperation,
  ): void {
    const { history } = this
    const isSaved = replayedDurable ? mutationSeq <= history.savedChange : mutationSeq > saved
    if (isSaved && receipt.commit === replayedCommit) return
    const where = `${replayedDurable ? "saved" : "not saved"} in commit ${replayedCommit}`
    const detail = `change ${mutationSeq} was answered again as ${where}, with ${receipt.commit}`
    history.report(DiskProperty.REPLIES, detail)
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
      history.acknowledge(receipt, mutationSeq)
      return history.checkReceipt(receipt, !replayed)
    }
    turn.complete = async () => {
      const landed = await this.blaming("a publication", land, faultsBefore)
      history.acknowledge(landed, mutationSeq)
      history.checkReceipt(landed, true)
      if (!replayed && !isSameReceipt(receipt, landed)) {
        const detail = `change ${mutationSeq} was answered with another receipt than it landed with`
        history.report(DiskProperty.SYNC_COVERAGE, detail)
      }
      return landed
    }
  }

  private detailsOf({
    inode,
    replacedInode,
    exchangedInode,
    removed,
    newOffset,
    entryVersion,
  }: Omit<AppliedMutation, "mutationSeq">): AnswerDetails {
    const facts = (record?: InodeRecord) => record && factsOf(record, this.driver.devId)
    return {
      inode: facts(inode),
      replaced: facts(replacedInode),
      exchanged: facts(exchangedInode),
      removed,
      newOffset,
      name: entryVersion && versionIn(entryVersion),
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

  /**
   * Pass on what `call` gives. An error that blames the disk is only right if the disk failed, also
   * when `call` throws it at once.
   */
  private async blaming<T>(
    what: string,
    call: () => Promise<T>,
    faultsBefore = this.history.faultCountAtSave,
  ): Promise<T> {
    try {
      return await call()
    } catch (error) {
      this.history.blameDisk(error, what, faultsBefore)
      throw error
    }
  }

  /** Keep inode `ino` when its last name goes. */
  retainOpen(ino: InodeId): void {
    this.atOnce("an open", () => this.driver.retainOpen(ino))
    this.history.hold(ino)
  }

  releaseOpen(ino: InodeId): void {
    this.history.letGo(ino)
    this.atOnce("a close", () => this.driver.releaseOpen(ino))
  }

  /** The disk has no part in these, so nothing can stand in their way. */
  private atOnce(what: string, call: () => void): void {
    try {
      call()
    } catch (error) {
      this.history.blameDisk(error, what, this.history.faultCount)
      throw error
    }
  }

  /** Every entry of a directory. */
  async list(ino: InodeId): Promise<readonly DirectoryEntry[]> {
    const asked = this.history.now()
    const entries = await this.reading(ino, () => readEntries(this.driver, ino))
    this.history.checkListing(ino, entries, asked)
    return entries
  }

  async getattr(ino: InodeId, caller = ROOT_CALLER): Promise<InodeRecord> {
    const asked = this.history.now()
    const record = await this.reading(ino, () => this.driver.getattr(caller, ino))
    this.judging(ino, () => this.history.checkRead(ino, factsOf(record, this.driver.devId), asked))
    return record
  }

  async lookup(
    parent: InodeId,
    name: Uint8Array,
    caller = ROOT_CALLER,
  ): ReturnType<DiskfsDriver["lookup"]> {
    const asked = this.history.now()
    const wanted = new Uint8Array(name)
    const found = await this.reading(parent, () => this.driver.lookup(caller, parent, name))
    this.assertUntouched(wanted, name)
    this.judging(parent, () => {
      const facts = found && factsOf(found.inode, this.driver.devId)
      const seen = facts && { facts, version: versionIn(found.entryVersion) }
      this.history.checkLookup(parent, bytesToKey(wanted), seen, asked)
    })
    return found
  }

  /** An answer that nobody can make sense of is wrong, also when the kernel hides that it failed. */
  private judging(ino: InodeId, judge: () => void): void {
    try {
      judge()
    } catch (error) {
      const detail = `what was read of inode ${ino} makes no sense: ${String(error)}`
      this.history.report(DiskProperty.REPLIES, detail)
      throw error
    }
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
  private async readInos(top: InodeId, tree: SealedNode): Promise<TreeRead> {
    const inos = new Map<string, bigint>()
    const refusals: RefusedRead[] = []
    const queue = [{ path: "", ino: top, node: tree }]
    for (const { path, ino, node } of queue) {
      const { faultsBefore } = this.history.now()
      const entries = await readEntries(this.driver, ino).catch((error: unknown) => {
        if (!isVfsErrnoError(error)) throw error
        refusals.push({ error, ino, faultsBefore })
        return undefined
      })
      if (!entries) continue
      const wanted = new Map(node.entries?.map((entry) => [bytesToKey(entry.name), entry.node]))
      if (entries.length !== wanted.size) this.reportListing(path, entries.length)
      for (const { name, kind, ino: child } of entries) {
        const childPath = joinPath(path, bytesToKey(name))
        const published = wanted.get(bytesToKey(name))
        wanted.delete(bytesToKey(name))
        const isEntry = published?.kind === kind && typeof child === "bigint"
        if (!isEntry) this.reportListing(childPath, `a ${kind} with inode ${child}`)
        inos.set(childPath, child)
        if (published?.entries) queue.push({ path: childPath, ino: child, node: published })
      }
    }
    return { inos, refusals }
  }

  private reportListing(path: string, what: string | number): void {
    const detail = `a published tree does not have ${JSON.stringify(path)} as it was: ${what}`
    this.history.report(DiskProperty.REPLIES, detail)
  }
}

/** Whether both say the same of all that a receipt has to say. One that leaves it out does not. */
function isSameReceipt(first: CommitReceipt, landed: CommitReceipt): boolean {
  return (
    first.kind === landed.kind &&
    first.volume === landed.volume &&
    first.commit === landed.commit &&
    first.throughMutation === landed.throughMutation
  )
}

/** The inode's part of the version of a name. */
function versionOf(inode: InodeRecord): InodeVersion {
  const { fileIdentity: file, contentVersion: content, metadataVersion: metadata } = inode
  return { file, content, metadata }
}

function withoutTag(entry: string, tag = ""): string {
  return entry.endsWith(tag) ? entry.slice(0, entry.length - tag.length) : entry
}

/** Who a new file belongs to, unless its creator says otherwise. */
function ownerOf({ mode = 0o644, uid = 0, gid = 0 }: StageOptions): Owner {
  return { mode, uid, gid }
}

/** Whether it only applies to a certain version. A name that has to be free is no version. */
function isConditional({ expectEntry, ifSize, ifSingleLink }: PublishConditions): boolean {
  return Boolean(ifSingleLink) || expectEntry !== undefined || ifSize !== undefined
}

function installFile(
  bytes: Uint8Array,
  parent: InodeId,
  name: Uint8Array,
  options: InstallOptions,
): DiskOperation {
  const { sealed = false, opId, fingerprint, ifSingleLink } = options
  return {
    kind: OperationKind.INSTALL_FILE,
    parent,
    name,
    opId,
    fingerprint,
    sealed,
    ifSingleLink,
    bytes,
    isConditional: isConditional(options),
    exclusive: options.exclusive,
    links: options.linkChainTag,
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
    links: options.linkChainTag,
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
    if (page.done !== (page.nextCursor === undefined)) {
      throw new Error("A page of a directory says that it is the last, and names the next")
    }
    if (!page.nextCursor) return entries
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
