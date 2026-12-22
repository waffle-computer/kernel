import { NodeKinds } from "../../../../core/node-kinds.js"
import { bytesToKey } from "../../../../vfs/bytes.js"
import { MutationKind, type NodeKind, type PreparedMutation } from "../../../../vfs/types.js"
import { joinPath, type LogicalTree, type NodeFacts } from "./logical-tree.js"
import {
  OperationKind,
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
export class ImpossibleOperation extends Error {}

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
  readonly entries: Map<string, ModelNode>
}

const ReceiptEffect = { PUBLISHED: "published", DETACHED: "detached-tree" } as const
type ReceiptEffect = (typeof ReceiptEffect)[keyof typeof ReceiptEffect]

export interface ExpectedReceipt {
  readonly mutationSeq: bigint
  readonly effect: ReceiptEffect
  readonly fingerprint: Uint8Array
  readonly targetIno?: bigint
}

interface ModelReceipt {
  readonly mutationSeq: bigint
  readonly effect: ReceiptEffect
  readonly fingerprint: Uint8Array
  readonly target: ModelNode
  readonly request: PublicOperation
}

/** What a caller may know of an inode. The same object stands for the same inode. */
export type InodeView = Readonly<Pick<ModelNode, "ino" | "kind" | "sealed">>

type Mutation<K extends PreparedMutation["kind"]> = Extract<PreparedMutation, { kind: K }>

function newNode(
  kind: NodeKind,
  owner: Pick<SealedNode, "mode" | "uid" | "gid">,
  content = SparseBytes.EMPTY,
): ModelNode {
  const { uid, gid } = owner
  const mode = owner.mode & MODE_BITS
  return { kind, mode, uid, gid, sealed: false, content, entries: new Map() }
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
      const copy: ModelNode = { ...node, entries: new Map() }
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
    const named = this.allNamed()
    for (const [ino, node] of this.byIno) if (!named.has(node)) this.byIno.delete(ino)
    this.unnumbered = this.unnumbered.filter((node) => named.has(node))
  }

  /** Apply `operation` as change number `mutationSeq`. An unanswered one names no inodes. */
  apply(
    operation: DiskOperation,
    mutationSeq: bigint,
    { ino, treeInos }: Pick<OperationReply, "ino" | "treeInos"> = {},
  ): void {
    const target = this.change(operation)
    if (ino !== undefined) this.number(target, ino)
    else if (target.ino === undefined) this.unnumbered.push(target)
    if (treeInos) this.numberBelow(target, "", treeInos)
    if (operation.kind === OperationKind.MUTATION || operation.opId === undefined) return
    if (this.receipts.has(operation.opId)) {
      throw new ImpossibleOperation(`operation ${operation.opId} already has a receipt`)
    }
    this.receipts.set(operation.opId, {
      mutationSeq,
      target,
      request: operation,
      effect:
        operation.kind === OperationKind.UNPUBLISH_TREE
          ? ReceiptEffect.DETACHED
          : ReceiptEffect.PUBLISHED,
      fingerprint: fingerprintOf(operation) ?? new Uint8Array(),
    })
  }

  /** What has `name` in the directory `parent`, if both exist. */
  lookUp(parent: bigint, name: Uint8Array): InodeView | undefined {
    return this.byIno.get(parent)?.entries.get(bytesToKey(name))
  }

  /** The inode, unless its last name is gone: then only an open file still keeps it. */
  named(ino: bigint): InodeView | undefined {
    return this.namedNode(ino)
  }

  /** The operation `opId` stands for, with what it was answered. */
  receiptOf(opId: string) {
    const receipt = this.receipts.get(opId)
    return (
      receipt && {
        request: receipt.request,
        mutationSeq: receipt.mutationSeq,
        targetIno: receipt.target.ino,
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

  /** Whether the file was made with a digest alone, and nobody gave it its bytes yet. */
  waitsForBytes(ino: bigint): boolean {
    return this.byIno.get(ino)?.pending !== undefined
  }

  /** The bytes of a file that still has a name. Undefined for anything else, such as a pending file. */
  contentOf(ino: bigint): SparseBytes | undefined {
    const node = this.namedNode(ino)
    if (node?.kind !== NodeKinds.FILE || node.pending !== undefined) return undefined
    return node.content
  }

  /** What a directory lists, each name with its inode number unless nobody was told. */
  entriesOf(ino: bigint): ReadonlyMap<string, bigint | undefined> | undefined {
    const node = this.namedNode(ino)
    if (node?.kind !== NodeKinds.DIRECTORY) return undefined
    return new Map(Array.from(node.entries, ([name, child]) => [name, child.ino]))
  }

  expectedReceipts(): ReadonlyMap<string, ExpectedReceipt> {
    return new Map(
      Array.from(this.receipts, ([opId, { target, ...rest }]) => [
        opId,
        { ...rest, targetIno: target.ino },
      ]),
    )
  }

  private allNamed(): ReadonlySet<ModelNode> {
    const named = new Set([this.root])
    // A set also visits what is added on the way.
    for (const node of named) for (const child of node.entries.values()) named.add(child)
    return named
  }

  private namedNode(ino: bigint): ModelNode | undefined {
    const node = this.byIno.get(ino)
    return node && this.allNamed().has(node) ? node : undefined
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
        this.install(operation.parent, operation.name, node)
        return node
      }
      case OperationKind.REPLACE_CONTENT:
        return this.replaceContent(operation)
      case OperationKind.INSTALL_SYMLINK: {
        const node = newSymlink(operation.target, 0, 0)
        this.install(operation.parent, operation.name, node)
        return node
      }
      case OperationKind.PUBLISH_TREE: {
        const node = this.build(operation.tree, new Map())
        this.attach(operation.parent, operation.name, node)
        return node
      }
      case OperationKind.UNPUBLISH_TREE:
        return this.detach(operation.parent, operation.name, NodeKinds.DIRECTORY)
    }
  }

  private mutate(tx: PreparedMutation): ModelNode {
    switch (tx.kind) {
      case MutationKind.CREATE:
        return this.create(tx)
      case MutationKind.SYMLINK: {
        const node = newSymlink(tx.target, tx.uid, tx.gid)
        this.attach(tx.parent, tx.name, node)
        return node
      }
      case MutationKind.REPLACE_SYMLINK: {
        const node = newSymlink(tx.target, tx.uid, tx.gid)
        this.install(tx.parent, tx.name, node)
        return node
      }
      case MutationKind.LINK: {
        const node = this.node(tx.targetIno)
        if (node.kind === NodeKinds.DIRECTORY) throw new ImpossibleOperation("linked a directory")
        this.attach(tx.parent, tx.name, node)
        return node
      }
      case MutationKind.UNLINK:
        return this.detach(tx.parent, tx.name)
      case MutationKind.RMDIR: {
        const node = this.entry(tx.parent, tx.name)
        if (node.entries.size > 0) throw new ImpossibleOperation("removed a directory with entries")
        return this.detach(tx.parent, tx.name, NodeKinds.DIRECTORY)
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
        if (node.kind !== NodeKinds.FILE) throw new ImpossibleOperation("resized a non-file")
        if (node.pending !== undefined && tx.size !== 0n) {
          throw new ImpossibleOperation("resized a file that still waits for its bytes")
        }
        delete node.pending
        node.content = node.content.resize(Number(tx.size))
        delete node.mtimeNs
        return node
      }
      case MutationKind.CHMOD: {
        const node = this.node(tx.inode)
        node.mode = tx.mode & MODE_BITS
        return node
      }
      case MutationKind.SET_TIMES: {
        const node = this.node(tx.inode)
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
    this.attach(tx.parent, tx.name, node)
    return node
  }

  private replaceContent(
    operation: Extract<DiskOperation, { kind: typeof OperationKind.REPLACE_CONTENT }>,
  ): ModelNode {
    const node = this.entry(operation.parent, operation.name)
    if (node.kind !== NodeKinds.FILE) throw new ImpossibleOperation("replaced bytes of a non-file")
    if (operation.fill && node.pending === undefined) {
      throw new ImpossibleOperation("filled a file that was not pending")
    }
    node.content = SparseBytes.of(operation.bytes)
    delete node.pending
    if (!operation.fill) delete node.mtimeNs
    return node
  }

  private rename(tx: Mutation<typeof MutationKind.RENAME>): ModelNode {
    const from = this.entry(tx.fromParent, tx.fromName)
    this.assertOutside(from, tx.toParent)
    const replaced = this.directory(tx.toParent).entries.get(bytesToKey(tx.toName))
    if (replaced && tx.noReplace) throw new ImpossibleOperation("replaced a name that had to stay")
    if (tx.exchange) {
      const to = this.entry(tx.toParent, tx.toName)
      this.assertOutside(to, tx.fromParent)
      this.setEntry(tx.fromParent, tx.fromName, to)
      this.setEntry(tx.toParent, tx.toName, from)
      return from
    }
    if (replaced && replaced.entries.size > 0) {
      throw new ImpossibleOperation("renamed over a directory with entries")
    }
    if (replaced && isDirectory(replaced) !== isDirectory(from)) {
      throw new ImpossibleOperation(`renamed a ${from.kind} over a ${replaced.kind}`)
    }
    this.setEntry(tx.fromParent, tx.fromName, undefined)
    this.setEntry(tx.toParent, tx.toName, from)
    return from
  }

  /** A directory moved below itself would hang from nothing. */
  private assertOutside(moved: ModelNode, parent: bigint): void {
    const below = [moved]
    for (const node of below) {
      if (node.ino === parent) throw new ImpossibleOperation("moved a directory into itself")
      below.push(...node.entries.values())
    }
  }

  private build(source: SealedNode, built: Map<SealedNode, ModelNode>): ModelNode {
    const known = built.get(source)
    if (known) return known
    if (source.linkTo !== undefined) return this.node(source.linkTo)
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

  private attach(parent: bigint, name: Uint8Array, node: ModelNode): void {
    if (this.directory(parent).entries.has(bytesToKey(name))) {
      throw new ImpossibleOperation(`${bytesToKey(name)} already existed`)
    }
    this.setEntry(parent, name, node)
  }

  /** Attach `node`, replacing whatever file or link has the name. */
  private install(parent: bigint, name: Uint8Array, node: ModelNode): void {
    if (this.directory(parent).entries.get(bytesToKey(name))?.kind === NodeKinds.DIRECTORY) {
      throw new ImpossibleOperation(`replaced the directory ${bytesToKey(name)}`)
    }
    this.setEntry(parent, name, node)
  }

  private detach(parent: bigint, name: Uint8Array, kind?: NodeKind): ModelNode {
    const node = this.entry(parent, name)
    const isDirectory = node.kind === NodeKinds.DIRECTORY
    if (isDirectory !== (kind === NodeKinds.DIRECTORY)) {
      throw new ImpossibleOperation(`removed a ${node.kind} as if it were something else`)
    }
    this.setEntry(parent, name, undefined)
    return node
  }

  /** The one place a directory changes, which also ends a time a program had set on it. */
  private setEntry(parent: bigint, name: Uint8Array, node: ModelNode | undefined): void {
    const directory = this.directory(parent)
    delete directory.mtimeNs
    if (node) directory.entries.set(bytesToKey(name), node)
    else directory.entries.delete(bytesToKey(name))
  }

  private entry(parent: bigint, name: Uint8Array): ModelNode {
    const node = this.directory(parent).entries.get(bytesToKey(name))
    if (!node) throw new ImpossibleOperation(`${bytesToKey(name)} did not exist`)
    return node
  }

  private file(ino: bigint): ModelNode {
    const node = this.node(ino)
    if (node.kind === NodeKinds.DIRECTORY || node.pending !== undefined) {
      throw new ImpossibleOperation(`wrote to inode ${ino}, which has no bytes`)
    }
    return node
  }

  private directory(ino: bigint): ModelNode {
    const node = this.node(ino)
    if (node.kind !== NodeKinds.DIRECTORY) {
      throw new ImpossibleOperation(`inode ${ino} is not a directory`)
    }
    return node
  }

  /**
   * An inode number nobody was told of can only come from a lookup of a file whose creation is
   * still unanswered. With one such file, that is the one.
   */
  private node(ino: bigint): ModelNode {
    const node = this.byIno.get(ino)
    if (node) return node
    if (this.unnumbered.length !== 1) throw new ImpossibleOperation(`inode ${ino} is unknown`)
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

function isDirectory({ kind }: ModelNode): boolean {
  return kind === NodeKinds.DIRECTORY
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
    size: content.size,
    content: hasContent && pending === undefined ? content : undefined,
  }
}
