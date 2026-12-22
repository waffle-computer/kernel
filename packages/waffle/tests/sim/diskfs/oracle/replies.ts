import { bytesEqual } from "../../../../vfs/bytes.js"
import { Errno } from "../../../../vfs/errno.js"
import { MutationKind, type PreparedMutation } from "../../../../vfs/types.js"
import { compareFacts, type NodeFacts } from "./logical-tree.js"
import { ImpossibleOperation, type VolumeModel } from "./model.js"
import {
  OperationKind,
  nameOfOperation,
  type AnswerDetails,
  type DiskOperation,
  type OperationReply,
  type PublicOperation,
} from "./operations.js"
import { agrees } from "./plain-data.js"

/**
 * Whether the answers of a volume can be true. The model decides from the request alone, since an
 * answer that says "nothing changed" or "refused" is where a lost change would hide.
 */

/** What is wrong with `reply` whatever the volume holds. */
export function malformedReply(
  operation: DiskOperation,
  { mutationSeq, ino, unchanged, bytesWritten }: OperationReply,
): string | undefined {
  const name = nameOfOperation(operation)
  if (typeof mutationSeq !== "bigint") return `a ${name} was answered without a change number`
  // Only an unlink of a name that was not there has nothing to answer about.
  if (ino === undefined && !(unchanged && name === MutationKind.UNLINK)) {
    return `a ${name} named no inode`
  }
  if (operation.kind !== OperationKind.MUTATION) return undefined
  const { tx } = operation
  const asked = tx.kind === MutationKind.WRITE ? tx.bytes.byteLength : undefined
  if (bytesWritten !== asked) return `a write of ${asked} bytes stored ${bytesWritten}`
  return undefined
}

/** Changes that answer the version of the name they were given. */
const NAMING: ReadonlySet<PreparedMutation["kind"]> = new Set([
  MutationKind.CREATE,
  MutationKind.SYMLINK,
  MutationKind.REPLACE_SYMLINK,
  MutationKind.LINK,
])

/** What is wrong with the version of a name in an answer. `known` is the one it had until then. */
function wrongName(
  operation: DiskOperation,
  { name }: AnswerDetails,
  known: string | undefined,
): string | undefined {
  const isNaming =
    operation.kind === OperationKind.MUTATION
      ? NAMING.has(operation.tx.kind)
      : operation.kind !== OperationKind.UNPUBLISH_TREE
  const what = `a ${nameOfOperation(operation)}`
  if (isNaming !== (name !== undefined)) return `${what} answered the version ${name} of its name`
  const isKept = known === undefined || known === name
  return isKept ? undefined : `${what} answered the version ${name} of its name, not ${known}`
}

/** What is wrong with the answer to a change that met the state `before`. */
export function wrongChange(
  operation: DiskOperation,
  reply: OperationReply,
  before: VolumeModel,
): string | undefined {
  const after = before.clone()
  const { details, ...rest } = reply
  try {
    after.apply(operation, reply.mutationSeq, rest)
  } catch (error) {
    if (error instanceof ImpossibleOperation) return error.message
    throw error
  }
  if (!details) return undefined
  const expected =
    operation.kind === OperationKind.MUTATION
      ? detailsOfMutation(operation.tx, details, { ino: reply.ino, before, after })
      : detailsOfPublication(operation, reply, after)
  return (
    wrongDetails(nameOfOperation(operation), expected, details) ??
    wrongName(operation, details, after.nameVersion(operation))
  )
}

/** Why `operation` must have changed something, or undefined when `state` could stay as it was. */
export function lostChange(
  operation: DiskOperation,
  reply: OperationReply,
  state: VolumeModel,
): string | undefined {
  if (operation.kind !== OperationKind.MUTATION) return lostPublication(operation, reply, state)
  const { tx } = operation
  const subject = subjectOfNoOp(tx, state)
  if (!subject) return `a ${tx.kind} was answered as if it changed nothing`
  const { ino } = subject
  if (ino !== undefined && ino !== reply.ino) {
    return `a ${tx.kind} that changed nothing named inode ${reply.ino}, not ${ino}`
  }
  if (!reply.details) return undefined
  if (tx.kind === MutationKind.UNLINK) {
    return wrongDetails(tx.kind, { removed: false }, reply.details)
  }
  // Nothing is known of an inode whose own creation was never answered.
  if (ino === undefined) return undefined
  return (
    wrongDetails(tx.kind, { inode: state.facts(ino) }, reply.details) ??
    wrongName(operation, reply.details, state.nameVersion(operation))
  )
}

/** The inode a change that does nothing is about. Undefined for a change that does something. */
function subjectOfNoOp(
  tx: PreparedMutation,
  state: VolumeModel,
): { readonly ino?: bigint } | undefined {
  const errno = state.errnoOf({ kind: OperationKind.MUTATION, tx })
  // A sealed directory or file refuses before it looks whether there is anything to do.
  if (errno === Errno.EPERM) return undefined
  switch (tx.kind) {
    case MutationKind.CREATE:
      return tx.exclusive ? undefined : state.lookUp(tx.parent, tx.name)
    case MutationKind.UNLINK: {
      const isExpected = tx.expectEntry !== undefined || tx.expectTargetIno !== undefined
      if (isExpected || !state.named(tx.parent) || state.lookUp(tx.parent, tx.name))
        return undefined
      return {}
    }
    case MutationKind.RENAME: {
      const from = state.lookUp(tx.fromParent, tx.fromName)
      const to = state.lookUp(tx.toParent, tx.toName)
      if (tx.noReplace || from !== to) return undefined
      // Exchanging two names of one file changes their versions, but a name with itself nothing.
      const isSameName = tx.fromParent === tx.toParent && bytesEqual(tx.fromName, tx.toName)
      return tx.exchange && !isSameName ? undefined : from
    }
    case MutationKind.WRITE:
      return tx.bytes.byteLength === 0 && errno === undefined ? { ino: tx.inode } : undefined
    // These leave new versions or times behind even when they set what was there.
    case MutationKind.SYMLINK:
    case MutationKind.REPLACE_SYMLINK:
    case MutationKind.LINK:
    case MutationKind.RMDIR:
    case MutationKind.TRUNCATE:
    case MutationKind.CHMOD:
    case MutationKind.SET_TIMES:
      return undefined
  }
}

/** A receipt may only be answered again for the request it was given for. */
function lostPublication(
  operation: PublicOperation,
  reply: OperationReply,
  state: VolumeModel,
): string | undefined {
  const { opId, kind } = operation
  const receipt = opId === undefined ? undefined : state.receiptOf(opId)
  if (!receipt) return `a ${kind} was answered again, but ${opId} has no receipt`
  if (!isSameRequest(receipt.request, operation)) {
    return `a ${kind} got the answer of another request with the ID ${opId}`
  }
  const { mutationSeq, targetIno = reply.ino, version } = receipt
  if (mutationSeq !== reply.mutationSeq || targetIno !== reply.ino) {
    const answer = `change ${reply.mutationSeq} of inode ${reply.ino}`
    return `${opId} was answered again as ${answer}, not ${mutationSeq} of ${targetIno}`
  }
  if (version && reply.details && !agrees(version, reply.details.version)) {
    return `${opId} was answered again with another version of its name`
  }
  const inode = reply.details?.inode
  // The file may have changed since, so the answer need not say what it is now.
  if (!inode || targetIno === undefined) return undefined
  return wrongDetails(kind, { inode: state.facts(targetIno) }, { inode })
}

const NO_BYTES = new Uint8Array()

/** Whether both ask for the same thing, so that one receipt can stand for both. */
export function isSameRequest(a: PublicOperation, b: PublicOperation): boolean {
  if (a.parent !== b.parent || !bytesEqual(a.name, b.name)) return false
  if (Boolean(a.exclusive) !== Boolean(b.exclusive)) return false
  if (a.kind === OperationKind.INSTALL_FILE && b.kind === a.kind) {
    const isSameOwner = a.mode === b.mode && a.uid === b.uid && a.gid === b.gid
    if (!isSameOwner || a.sealed !== b.sealed) return false
    if (a.ifSingleLink !== b.ifSingleLink) return false
    const isSameMark = bytesEqual(a.fingerprint ?? NO_BYTES, b.fingerprint ?? NO_BYTES)
    return isSameMark && bytesEqual(a.bytes, b.bytes)
  }
  if (a.kind === OperationKind.REPLACE_CONTENT && b.kind === a.kind) {
    return a.fill === b.fill && bytesEqual(a.bytes, b.bytes)
  }
  if (a.kind === OperationKind.INSTALL_SYMLINK && b.kind === a.kind) {
    return bytesEqual(a.target, b.target)
  }
  // A tree is known by its place alone.
  return a.kind === b.kind
}

/**
 * Whether inode `ino` has no name left and nobody keeps it. The model still has such a file, since
 * a program may hold it open.
 */
export function isGone(state: VolumeModel, ino: bigint, held: ReadonlySet<bigint>): boolean {
  if (state.named(ino)) return false
  return !held.has(ino) || state.facts(ino) === undefined
}

/**
 * Whether a volume in `state` may refuse `operation` with `errno`. The inodes in `held` were open
 * in some program from the moment it was asked.
 */
export function mayRefuse(
  operation: DiskOperation,
  errno: number,
  state: VolumeModel,
  held: ReadonlySet<bigint>,
): boolean {
  const first = firstRequest(operation, state)
  if (first && isAnsweredAgain(operation, first)) return false
  if (first && errno === Errno.EINVAL) return true
  if (errno === Errno.ESTALE && isOutdated(operation, state)) return true
  if (errno === Errno.ENOENT && isMissing(operation, state, held)) return true
  if (operation.kind === OperationKind.MUTATION && subjectOfNoOp(operation.tx, state)) return false
  return state.errnoOf(operation) === errno
}

/** The request that the ID of `operation` already stands for. */
function firstRequest(operation: DiskOperation, state: VolumeModel): PublicOperation | undefined {
  if (operation.kind === OperationKind.MUTATION || operation.opId === undefined) return undefined
  return state.receiptOf(operation.opId)?.request
}

/**
 * Whether `operation` has to get the answer of `first`, saved or not and whatever changed since.
 * With a condition on either, it may be another request: what they ask for is not known here.
 */
function isAnsweredAgain(operation: DiskOperation, first: PublicOperation): boolean {
  switch (operation.kind) {
    case OperationKind.INSTALL_FILE:
    case OperationKind.REPLACE_CONTENT:
    case OperationKind.INSTALL_SYMLINK:
      if (operation.isConditional || first.isConditional) return false
      if ((operation.links ?? "") !== (first.links ?? "")) return false
      return isSameRequest(first, operation)
    case OperationKind.MUTATION:
    case OperationKind.PUBLISH_TREE:
    case OperationKind.UNPUBLISH_TREE:
      return false
  }
}

/** Whether something else has the name than the version that the operation expects there. */
function isOutdated(operation: DiskOperation, state: VolumeModel): boolean {
  if (operation.kind === OperationKind.MUTATION || operation.expects === undefined) return false
  return state.lookUp(operation.parent, operation.name)?.ino !== operation.expects
}

/** Whether an inode that has to exist does not. A file without a name can still be written. */
function isMissing(
  operation: DiskOperation,
  state: VolumeModel,
  held: ReadonlySet<bigint>,
): boolean {
  if (operation.kind !== OperationKind.MUTATION) return !state.named(operation.parent)
  const { tx } = operation
  if ("inode" in tx) return isGone(state, tx.inode, held)
  if (tx.kind === MutationKind.RENAME)
    return !state.named(tx.fromParent) || !state.named(tx.toParent)
  if (tx.kind === MutationKind.LINK && !state.named(tx.targetIno)) return true
  return !state.named(tx.parent)
}

/** One change of an inode, and the volume on both sides of it. */
interface Change {
  readonly ino: bigint | undefined
  readonly before: VolumeModel
  readonly after: VolumeModel
}

function detailsOfMutation(
  tx: PreparedMutation,
  given: AnswerDetails,
  { ino, before, after }: Change,
): AnswerDetails {
  const inode = ino === undefined ? undefined : after.facts(ino)
  // Nothing is known of an inode whose own creation was never answered.
  const displaced = (parent: bigint, name: Uint8Array): NodeFacts | undefined => {
    const view = before.lookUp(parent, name)
    if (view && view.ino === undefined) return given.replaced ?? given.exchanged
    return view && after.facts(view.ino!)
  }
  switch (tx.kind) {
    case MutationKind.UNLINK:
    case MutationKind.RMDIR:
      return { inode, removed: true }
    case MutationKind.REPLACE_SYMLINK:
      return { inode, replaced: displaced(tx.parent, tx.name) }
    case MutationKind.RENAME: {
      const other = displaced(tx.toParent, tx.toName)
      return tx.exchange ? { inode, exchanged: other } : { inode, replaced: other }
    }
    case MutationKind.WRITE: {
      const start = tx.append ? BigInt(before.facts(tx.inode)?.size ?? 0) : tx.offset
      return { inode, newOffset: start + BigInt(tx.bytes.byteLength) }
    }
    case MutationKind.CREATE:
    case MutationKind.SYMLINK:
    case MutationKind.LINK:
    case MutationKind.TRUNCATE:
    case MutationKind.CHMOD:
    case MutationKind.SET_TIMES:
      return { inode }
  }
}

function detailsOfPublication(
  { kind }: PublicOperation,
  { ino }: OperationReply,
  after: VolumeModel,
): AnswerDetails {
  if (kind === OperationKind.UNPUBLISH_TREE || ino === undefined) return {}
  return { inode: after.facts(ino) }
}

function wrongDetails(
  name: string,
  expected: AnswerDetails,
  given: AnswerDetails,
): string | undefined {
  for (const field of ["inode", "replaced", "exchanged"] as const) {
    const [want, have] = [expected[field], given[field]]
    if (!want !== !have) {
      return `a ${name} answered ${have ? "an" : "no"} ${field} without cause`
    }
    const problem = want && have && compareFacts(want, have)
    if (problem) return `the ${field} that a ${name} answered is wrong: ${problem}`
  }
  for (const field of ["removed", "newOffset"] as const) {
    if (expected[field] === given[field]) continue
    return `a ${name} answered ${field} ${given[field]}, not ${expected[field]}`
  }
  return undefined
}
