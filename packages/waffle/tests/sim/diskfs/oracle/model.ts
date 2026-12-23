import { NodeKinds } from "../../../../core/node-kinds.js"
import { bytesToKey } from "../../../../vfs/bytes.js"
import { Errno } from "../../../../vfs/errno.js"
import {
  MutationKind,
  type EntryVersion,
  type NodeKind,
  type PreparedMutation,
} from "../../../../vfs/types.js"
import { joinPath, type InodeStamp, type LogicalTree, type NodeFacts } from "./logical-tree.js"
import {
  OperationKind,
  type AnswerDetails,
  type DiskOperation,
  type OperationReply,
  type PublicOperation,
  type SealedNode,
} from "./operations.js"
import { SparseBytes } from "./sparse-bytes.js"

const ROOT_INO = 1n
const MODE_BITS = 0o7777
const SYMLINK_MODE = 0o777

/** An answered operation that cannot have happened on this state. */
export class ImpossibleOperation extends Error {
  /** `errno` is what a volume in this state refuses it with. */
  constructor(
    message: string,
    readonly errno?: number,
  ) {
    super(message)
  }
}

interface ModelNode {
  readonly kind: NodeKind
  ino?: bigint
  mode: number
  readonly uid: number
  readonly gid: number
  sealed: boolean
  content: SparseBytes
  pending?: string
  atimeNs?: bigint
  mtimeNs?: bigint
  /** What an answer said of it. Its next change makes it unknown again. */
  stamp?: InodeStamp
  readonly entries: Map<string, ModelNode>
  /** The versions of its names, as far as an answer told them. */
  readonly nameVersions: Map<string, string>
}

const ReceiptEffect = { PUBLISHED: "published", DETACHED: "detached-tree" } as const
type ReceiptEffect = (typeof ReceiptEffect)[keyof typeof ReceiptEffect]

export interface ExpectedReceipt {
  readonly mutationSeq: bigint
  readonly effect: ReceiptEffect
  readonly fingerprint: Uint8Array
  readonly targetIno?: bigint
  readonly version?: EntryVersion
}

interface ModelReceipt {
  readonly mutationSeq: bigint
  readonly effect: ReceiptEffect
  readonly fingerprint: Uint8Array
  readonly target: ModelNode
  readonly request: PublicOperation
  readonly version?: EntryVersion
}

/** What a caller may know of an inode. The same object stands for the same inode. */
export type InodeView = Readonly<Pick<ModelNode, "ino" | "kind" | "sealed">>

interface Name {
  readonly parent: bigint
  readonly name: Uint8Array
}

type Mutation<K extends PreparedMutation["kind"]> = Extract<PreparedMutation, { kind: K }>

/** The one name that `operation` is about. A rename has two, and other changes none. */
function placeOf(operation: DiskOperation): Name | undefined {
  const place = operation.kind === OperationKind.MUTATION ? operation.tx : operation
  return "parent" in place ? place : undefined
}

function newNode(
  kind: NodeKind,
  owner: Pick<SealedNode, "mode" | "uid" | "gid">,
  content = SparseBytes.EMPTY,
): ModelNode {
  const { uid, gid } = owner
  const mode = owner.mode & MODE_BITS
  return {
    kind,
    mode,
    uid,
    gid,
    sealed: false,
    content,
    entries: new Map(),
    nameVersions: new Map(),
  }
}

/**
 * The namespace and bytes of one volume, computed from the requests alone. It knows no blocks,
 * roots or commits, so it cannot repeat a mistake the volume makes with them.
 */
export class VolumeModel {
  private readonly root: ModelNode
  /** Files stay here after their last name is gone, since an open file can still be written. */
  private readonly byIno = new Map<bigint, ModelNode>()
  /** Created by an operation whose reply, and so whose inode number, is not known. */
  private unnumbered: ModelNode[] = []
  private readonly receipts = new Map<string, ModelReceipt>()

  constructor(root: { readonly mode?: number; readonly uid?: number; readonly gid?: number } = {}) {
    const { mode = 0o755, uid = 0, gid = 0 } = root
    this.root = newNode(NodeKinds.DIRECTORY, { mode, uid, gid })
    this.number(this.root, ROOT_INO)
  }

  clone(): VolumeModel {
    const copies = new Map<ModelNode, ModelNode>()
    const copyOf = (node: ModelNode): ModelNode => {
      const known = copies.get(node)
      if (known) return known
      const nameVersions = new Map(node.nameVersions)
      const copy: ModelNode = { ...node, entries: new Map(), nameVersions }
      copies.set(node, copy)
      for (const [name, child] of node.entries) copy.entries.set(name, copyOf(child))
      return copy
    }
    const next = new VolumeModel()
    next.byIno.clear()
    for (const [ino, node] of this.byIno) next.byIno.set(ino, copyOf(node))
    next.unnumbered = this.unnumbered.map(copyOf)
    for (const [opId, receipt] of this.receipts) {
      next.receipts.set(opId, { ...receipt, target: copyOf(receipt.target) })
    }
    return Object.assign(next, { root: copyOf(this.root) })
  }

  /** Forget files without a name. No program holds one open across a crash. */
  dropUnlinked(): void {
    const named = this.countLinks()
    for (const [ino, node] of this.byIno) if (!named.has(node)) this.byIno.delete(ino)
    this.unnumbered = this.unnumbered.filter((node) => named.has(node))
  }

  /** Apply `operation` as change number `mutationSeq`. An unanswered one names no inodes. */
  apply(
    operation: DiskOperation,
    mutationSeq: bigint,
    { ino, treeInos, details = {} }: Partial<OperationReply> = {},
  ): void {
    const target = this.change(operation)
    delete target.stamp
    if (ino !== undefined) this.number(target, ino)
    else if (target.ino === undefined) this.unnumbered.push(target)
    if (treeInos) this.numberBelow(target, "", treeInos)
    this.learnFrom(operation, details)
    if (operation.kind === OperationKind.MUTATION || operation.opId === undefined) return
    if (this.receipts.has(operation.opId)) {
      const message = `operation ${operation.opId} already has a receipt`
      throw new ImpossibleOperation(message, Errno.EINVAL)
    }
    this.receipts.set(operation.opId, {
      mutationSeq,
      target,
      request: operation,
      version: details.version,
      effect:
        operation.kind === OperationKind.UNPUBLISH_TREE
          ? ReceiptEffect.DETACHED
          : ReceiptEffect.PUBLISHED,
      fingerprint: fingerprintOf(operation) ?? new Uint8Array(),
    })
  }

  /** Take over what an answer to `operation` says that no request can tell. */
  private learnFrom(operation: DiskOperation, details: AnswerDetails): void {
    for (const facts of [details.inode, details.replaced, details.exchanged]) {
      if (facts) this.learn(facts)
    }
    const place = placeOf(operation)
    if (details.name === undefined || !place) return
    this.learnName(place.parent, bytesToKey(place.name), details.name)
  }

  /**
   * The same for the version of a name in the directory `parent`.
   *
   * Known gap: a version that the name had before its last change is taken too. A lookup that gives
   * such an old version passes, and `sweep/accepted.ts` accepts it. Whoever reuses this has to close
   * the gap first: remember the versions that a change ended.
   */
  learnName(parent: bigint, name: string, version: string): void {
    this.byIno.get(parent)?.nameVersions.set(name, version)
  }

  /** The volume says this of an inode that nothing has changed since. */
  learn({ ino, atimeNs, mtimeNs, stamp, nameVersions = new Map() }: NodeFacts): void {
    const node = ino === undefined ? undefined : this.byIno.get(ino)
    if (!node) return
    Object.assign(node, { atimeNs, mtimeNs, stamp })
    for (const [name, version] of nameVersions) node.nameVersions.set(name, version)
  }

  /** The version of the name that `operation` is about, if an answer told it. */
  nameVersion(operation: DiskOperation): string | undefined {
    const place = placeOf(operation)
    return place && this.byIno.get(place.parent)?.nameVersions.get(bytesToKey(place.name))
  }

  /** What has `name` in the directory `parent`, if both exist. */
  lookUp(parent: bigint, name: Uint8Array): InodeView | undefined {
    return this.byIno.get(parent)?.entries.get(bytesToKey(name))
  }

  /** What the directory holds, by name. */
  entriesOf(ino: bigint): ReadonlyMap<string, InodeView> | undefined {
    const node = this.byIno.get(ino)
    return node?.kind === NodeKinds.DIRECTORY ? node.entries : undefined
  }

  /** The inode, unless its last name is gone: then only an open file still keeps it. */
  named(ino: bigint): InodeView | undefined {
    const node = this.byIno.get(ino)
    return node && this.countLinks().has(node) ? node : undefined
  }

  /** What a program can see of the inode. Without a name left it has no links. */
  facts(ino: bigint): NodeFacts | undefined {
    const node = this.byIno.get(ino)
    return node && describe(node, this.countLinks().get(node) ?? 0)
  }

  /**
   * What a volume in this state has to refuse `operation` with, apart from its receipts. Undefined
   * when nothing stands in its way.
   */
  errnoOf(operation: DiskOperation): number | undefined {
    try {
      this.clone().change(operation)
      return undefined
    } catch (error) {
      if (error instanceof ImpossibleOperation) return error.errno
      throw error
    }
  }

  /** The operation `opId` stands for, with what it was answered. */
  receiptOf(opId: string) {
    const receipt = this.receipts.get(opId)
    return (
      receipt && {
        request: receipt.request,
        mutationSeq: receipt.mutationSeq,
        targetIno: receipt.target.ino,
        version: receipt.version,
      }
    )
  }

  tree(): LogicalTree {
    const facts = new Map<ModelNode, NodeFacts>()
    const links = this.countLinks()
    const tree = new Map<string, NodeFacts>()
    const visit = (path: string, node: ModelNode): void => {
      const known = facts.get(node) ?? describe(node, links.get(node) ?? 0)
      facts.set(node, known)
      tree.set(path, known)
      for (const [name, child] of node.entries) visit(joinPath(path, name), child)
    }
    visit("", this.root)
    return tree
  }

  expectedReceipts(): ReadonlyMap<string, ExpectedReceipt> {
    return new Map(
      Array.from(this.receipts, ([opId, { target, ...rest }]) => [
        opId,
        { ...rest, targetIno: target.ino },
      ]),
    )
  }

  private countLinks(): ReadonlyMap<ModelNode, number> {
    const links = new Map<ModelNode, number>([[this.root, 2]])
    const visit = (directory: ModelNode): void => {
      for (const child of directory.entries.values()) {
        if (child.kind !== NodeKinds.DIRECTORY) {
          links.set(child, (links.get(child) ?? 0) + 1)
          continue
        }
        links.set(directory, links.get(directory)! + 1)
        links.set(child, 2)
        visit(child)
      }
    }
    visit(this.root)
    return links
  }

  /** Every operation answers the node its receipt or reply is about. */
  private change(operation: DiskOperation): ModelNode {
    switch (operation.kind) {
      case OperationKind.MUTATION:
        return this.mutate(operation.tx)
      case OperationKind.INSTALL_FILE: {
        const node = newNode(NodeKinds.FILE, operation, SparseBytes.of(operation.bytes))
        node.sealed = operation.sealed
        this.install(operation, node)
        return node
      }
      case OperationKind.REPLACE_CONTENT:
        return this.replaceContent(operation)
      case OperationKind.INSTALL_SYMLINK: {
        const node = newSymlink(operation.target, 0, 0)
        this.install(operation, node)
        return node
      }
      case OperationKind.PUBLISH_TREE:
        return this.attach(operation, () => this.build(operation.tree, new Map()))
      case OperationKind.UNPUBLISH_TREE:
        return this.unpublish(operation)
    }
  }

  private mutate(tx: PreparedMutation): ModelNode {
    switch (tx.kind) {
      case MutationKind.CREATE:
        return this.create(tx)
      case MutationKind.SYMLINK:
        return this.attach(tx, () => newSymlink(tx.target, tx.uid, tx.gid))
      case MutationKind.REPLACE_SYMLINK: {
        const node = newSymlink(tx.target, tx.uid, tx.gid)
        this.install(tx, node)
        return node
      }
      case MutationKind.LINK:
        return this.attach(tx, () => {
          const node = this.node(tx.targetIno)
          if (isDirectory(node)) refuse(Errno.EPERM, "linked a directory")
          return node
        })
      case MutationKind.UNLINK:
        return this.unlink(tx)
      case MutationKind.RMDIR: {
        const node = this.entry(tx.parent, tx.name)
        if (!isDirectory(node)) refuse(Errno.ENOTDIR, `removed a ${node.kind} as a directory`)
        if (node.entries.size > 0) refuse(Errno.ENOTEMPTY, "removed a directory with entries")
        this.setEntry(tx.parent, tx.name, undefined)
        return node
      }
      case MutationKind.RENAME:
        return this.rename(tx)
      case MutationKind.WRITE: {
        const node = this.file(tx.inode)
        const offset = tx.append ? node.content.size : Number(tx.offset)
        node.content = node.content.write(offset, tx.bytes)
        delete node.mtimeNs
        return node
      }
      case MutationKind.TRUNCATE: {
        const node = this.node(tx.inode)
        if (node.kind !== NodeKinds.FILE) refuse(Errno.EINVAL, "resized a non-file")
        assertUnsealed(node)
        if (node.pending !== undefined && tx.size !== 0n) {
          refuse(Errno.EIO, "resized a file that still waits for its bytes")
        }
        delete node.pending
        node.content = node.content.resize(Number(tx.size))
        delete node.mtimeNs
        return node
      }
      case MutationKind.CHMOD: {
        const node = this.node(tx.inode)
        assertUnsealed(node)
        node.mode = tx.mode & MODE_BITS
        return node
      }
      case MutationKind.SET_TIMES: {
        const node = this.node(tx.inode)
        assertUnsealed(node)
        if (tx.atimeNs !== undefined) node.atimeNs = tx.atimeNs
        if (tx.mtimeNs !== undefined) node.mtimeNs = tx.mtimeNs
        return node
      }
    }
  }

  private create(tx: Mutation<typeof MutationKind.CREATE>): ModelNode {
    const node = newNode(tx.nodeKind, tx)
    if (tx.pending) {
      node.pending = tx.pending.sha256
      node.content = SparseBytes.EMPTY.resize(Number(tx.pending.size))
    }
    return this.attach(tx, () => node)
  }

  private replaceContent(
    operation: Extract<DiskOperation, { kind: typeof OperationKind.REPLACE_CONTENT }>,
  ): ModelNode {
    // The bytes of a file are its own, so its directory may be sealed.
    const node = this.directory(operation.parent).entries.get(bytesToKey(operation.name))
    if (!node) refuse(Errno.ENOENT, "replaced the bytes of nothing")
    if (node.kind !== NodeKinds.FILE) refuse(Errno.EISDIR, "replaced bytes of a non-file")
    assertUnsealed(node)
    if (operation.fill && node.pending === undefined) {
      refuse(Errno.ESTALE, "filled a file that was not pending")
    }
    node.content = SparseBytes.of(operation.bytes)
    delete node.pending
    if (!operation.fill) delete node.mtimeNs
    return node
  }

  private rename(tx: Mutation<typeof MutationKind.RENAME>): ModelNode {
    this.directory(tx.fromParent)
    this.changeable(tx.toParent)
    const from = this.entry(tx.fromParent, tx.fromName)
    const replaced = this.directory(tx.toParent).entries.get(bytesToKey(tx.toName))
    if (replaced && tx.noReplace) refuse(Errno.EEXIST, "replaced a name that had to stay")
    if (tx.exchange) return this.exchange(tx, from)
    this.assertOutside(from, tx.toParent)
    if (replaced) assertReplaceable(replaced, from)
    this.setEntry(tx.fromParent, tx.fromName, undefined)
    this.setEntry(tx.toParent, tx.toName, from)
    return from
  }

  private exchange(tx: Mutation<typeof MutationKind.RENAME>, from: ModelNode): ModelNode {
    const to = this.entry(tx.toParent, tx.toName)
    this.assertOutside(from, tx.toParent)
    this.assertOutside(to, tx.fromParent)
    this.setEntry(tx.fromParent, tx.fromName, to)
    this.setEntry(tx.toParent, tx.toName, from)
    return from
  }

  /** A directory moved below itself would hang from nothing. */
  private assertOutside(moved: ModelNode, parent: bigint): void {
    const below = [moved]
    for (const node of below) {
      if (node.ino === parent) refuse(Errno.EINVAL, "moved a directory into itself")
      below.push(...node.entries.values())
    }
  }

  private build(source: SealedNode, built: Map<SealedNode, ModelNode>): ModelNode {
    const known = built.get(source)
    if (known) return known
    if (source.linkTo !== undefined) {
      const linked = this.node(source.linkTo)
      delete linked.stamp
      return linked
    }
    const content = source.bytes ? SparseBytes.of(source.bytes) : undefined
    const mode = source.kind === NodeKinds.SYMLINK ? SYMLINK_MODE : source.mode
    const node = newNode(source.kind, { ...source, mode }, content)
    node.sealed = true
    built.set(source, node)
    for (const { name, node: child } of source.entries ?? []) {
      node.entries.set(bytesToKey(name), this.build(child, built))
    }
    return node
  }

  /** Give the node that `make` answers a name that has to be free. */
  private attach({ parent, name }: Name, make: () => ModelNode): ModelNode {
    this.assertFree({ parent, name })
    const node = make()
    this.setEntry(parent, name, node)
    return node
  }

  /** Attach `node`, replacing whatever file or link has the name. */
  private install(place: Name & { readonly exclusive?: boolean }, node: ModelNode): void {
    const { parent, name } = place
    if (place.exclusive) this.assertFree(place)
    if (this.changeable(parent).entries.get(bytesToKey(name))?.kind === NodeKinds.DIRECTORY) {
      refuse(Errno.EISDIR, `replaced the directory ${bytesToKey(name)}`)
    }
    this.setEntry(parent, name, node)
  }

  private assertFree({ parent, name }: Name): void {
    if (!this.changeable(parent).entries.has(bytesToKey(name))) return
    refuse(Errno.EEXIST, `${bytesToKey(name)} already existed`)
  }

  private unlink({ parent, name }: Name): ModelNode {
    const node = this.entry(parent, name)
    if (isDirectory(node)) refuse(Errno.EISDIR, "unlinked a directory")
    this.setEntry(parent, name, undefined)
    return node
  }

  private unpublish({ parent, name }: Name): ModelNode {
    const node = this.changeable(parent).entries.get(bytesToKey(name))
    // Whoever asks names the version it wants gone.
    if (!node) refuse(Errno.ESTALE, "unpublished nothing")
    if (!isDirectory(node)) refuse(Errno.ENOTDIR, `unpublished a ${node.kind}`)
    if (!node.sealed) refuse(Errno.EPERM, "unpublished a directory that was not published")
    this.setEntry(parent, name, undefined)
    return node
  }

  /** The one place a directory changes, which also ends a time a program had set on it. */
  private setEntry(parent: bigint, name: Uint8Array, node: ModelNode | undefined): void {
    const directory = this.directory(parent)
    const key = bytesToKey(name)
    delete directory.mtimeNs
    directory.nameVersions.delete(key)
    for (const changed of [directory, node, directory.entries.get(key)]) delete changed?.stamp
    if (node) directory.entries.set(key, node)
    else directory.entries.delete(key)
  }

  private entry(parent: bigint, name: Uint8Array): ModelNode {
    const node = this.changeable(parent).entries.get(bytesToKey(name))
    if (!node) refuse(Errno.ENOENT, `${bytesToKey(name)} did not exist`)
    return node
  }

  private file(ino: bigint): ModelNode {
    const node = this.node(ino)
    if (isDirectory(node)) refuse(Errno.EISDIR, "wrote to a directory")
    assertUnsealed(node)
    if (node.pending !== undefined) refuse(Errno.EIO, "wrote to a file that waits for its bytes")
    return node
  }

  private directory(ino: bigint): ModelNode {
    const node = this.node(ino)
    if (!isDirectory(node)) refuse(Errno.ENOTDIR, `inode ${ino} is not a directory`)
    return node
  }

  /** The directory, if names in it may come and go. */
  private changeable(ino: bigint): ModelNode {
    const node = this.directory(ino)
    if (!this.countLinks().has(node)) refuse(Errno.ENOENT, `inode ${ino} was removed`)
    assertUnsealed(node)
    return node
  }

  /**
   * An inode number nobody was told of can only come from a lookup of a file whose creation is
   * still unanswered. With one such file, that is the one.
   */
  private node(ino: bigint): ModelNode {
    const node = this.byIno.get(ino)
    if (node) return node
    if (this.unnumbered.length !== 1) refuse(Errno.ENOENT, `inode ${ino} is unknown`)
    const created = this.unnumbered[0]!
    this.number(created, ino)
    return created
  }

  private numberBelow(directory: ModelNode, path: string, inos: ReadonlyMap<string, bigint>): void {
    for (const [name, child] of directory.entries) {
      const childPath = joinPath(path, name)
      const ino = inos.get(childPath)
      if (ino !== undefined) this.number(child, ino)
      this.numberBelow(child, childPath, inos)
    }
  }

  private number(node: ModelNode, ino: bigint): void {
    if (node.ino !== undefined && node.ino !== ino) {
      throw new ImpossibleOperation(`inode ${node.ino} was answered as ${ino}`)
    }
    if ((this.byIno.get(ino) ?? node) !== node) {
      throw new ImpossibleOperation(`inode ${ino} was handed out twice`)
    }
    node.ino = ino
    this.byIno.set(ino, node)
    this.unnumbered = this.unnumbered.filter((other) => other !== node)
  }
}

function refuse(errno: number, message: string): never {
  throw new ImpossibleOperation(message, errno)
}

function isDirectory({ kind }: ModelNode): boolean {
  return kind === NodeKinds.DIRECTORY
}

function assertUnsealed({ ino, sealed }: ModelNode): void {
  if (sealed) refuse(Errno.EPERM, `inode ${ino} is sealed`)
}

/** Whether a rename may take the name of `replaced` away for `moved`. */
function assertReplaceable(replaced: ModelNode, moved: ModelNode): void {
  if (isDirectory(moved) && !isDirectory(replaced)) {
    refuse(Errno.ENOTDIR, `renamed a directory over a ${replaced.kind}`)
  }
  if (!isDirectory(moved) && isDirectory(replaced)) {
    refuse(Errno.EISDIR, `renamed a ${moved.kind} over a directory`)
  }
  if (replaced.entries.size > 0) refuse(Errno.ENOTEMPTY, "renamed over a directory with entries")
}

/** Only installing a file lets its caller add one. */
function fingerprintOf(operation: DiskOperation): Uint8Array | undefined {
  return operation.kind === OperationKind.INSTALL_FILE ? operation.fingerprint : undefined
}

function newSymlink(target: Uint8Array, uid: number, gid: number): ModelNode {
  return newNode(NodeKinds.SYMLINK, { mode: SYMLINK_MODE, uid, gid }, SparseBytes.of(target))
}

function describe(node: ModelNode, nlink: number): NodeFacts {
  const { kind, ino, mode, uid, gid, sealed, pending, atimeNs, mtimeNs, content } = node
  const { stamp, nameVersions } = node
  const hasContent = kind === NodeKinds.FILE || kind === NodeKinds.SYMLINK
  return {
    kind,
    ino,
    mode,
    uid,
    gid,
    nlink,
    sealed,
    pending,
    atimeNs,
    mtimeNs,
    stamp,
    nameVersions,
    size: content.size,
    content: hasContent && pending === undefined ? content : undefined,
  }
}
