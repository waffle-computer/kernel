import { bytesEqual } from "../../../../vfs/bytes.js"
import { MutationKind, type PreparedMutation } from "../../../../vfs/types.js"
import { ImpossibleOperation, type VolumeModel } from "./model.js"
import {
  OperationKind,
  type DiskOperation,
  type OperationReply,
  type PublicOperation,
} from "./operations.js"

/**
 * Whether the answers of a volume can be true. The model decides from the request alone, since an
 * answer that says "nothing changed" or "refused" is where a lost change would hide.
 */

/** What is wrong with `reply` whatever the volume holds. */
export function malformedReply(
  operation: DiskOperation,
  { ino, bytesWritten }: OperationReply,
): string | undefined {
  if (operation.kind !== OperationKind.MUTATION) return undefined
  const { tx } = operation
  const asked = tx.kind === MutationKind.WRITE ? tx.bytes.byteLength : undefined
  if (bytesWritten !== asked) return `a write of ${asked} bytes stored ${bytesWritten}`
  // Only an unlink of a name that was not there has nothing to answer about.
  if (ino === undefined && tx.kind !== MutationKind.UNLINK) return `a ${tx.kind} named no inode`
  return undefined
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
  if (subject.ino === undefined || subject.ino === reply.ino) return undefined
  return `a ${tx.kind} that changed nothing named inode ${reply.ino}, not ${subject.ino}`
}

/** The inode a change that does nothing is about. Undefined for a change that does something. */
function subjectOfNoOp(
  tx: PreparedMutation,
  state: VolumeModel,
): { readonly ino?: bigint } | undefined {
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
      return tx.bytes.byteLength === 0 ? { ino: tx.inode } : undefined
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
  const { mutationSeq, targetIno = reply.ino } = receipt
  if (mutationSeq === reply.mutationSeq && targetIno === reply.ino) return undefined
  const answer = `change ${reply.mutationSeq} of inode ${reply.ino}`
  return `${opId} was answered again as ${answer}, not ${mutationSeq} of ${targetIno}`
}

/** Whether both ask for the same thing, so that one receipt can stand for both. */
export function isSameRequest(a: PublicOperation, b: PublicOperation): boolean {
  if (a.parent !== b.parent || !bytesEqual(a.name, b.name)) return false
  if (a.kind === OperationKind.INSTALL_FILE && b.kind === a.kind) {
    const isSameFile = a.mode === b.mode && a.uid === b.uid && a.gid === b.gid
    return isSameFile && bytesEqual(a.bytes, b.bytes)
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

/** Why a volume in `state` may refuse `operation`. Undefined when nothing stands in its way. */
export function reasonToRefuse(operation: DiskOperation, state: VolumeModel): string | undefined {
  // These stand in the way of a change even when it would do nothing.
  for (const ino of inodesOf(operation)) {
    const inode = state.named(ino)
    if (!inode) return `inode ${ino} is gone`
    if (inode.sealed) return `inode ${ino} is sealed`
  }
  if (operation.kind === OperationKind.MUTATION && subjectOfNoOp(operation.tx, state)) {
    return undefined
  }
  if (operation.kind === OperationKind.REPLACE_CONTENT) {
    if (state.lookUp(operation.parent, operation.name)?.sealed) return "the file is sealed"
  }
  // The model still has a file that lost its last name, for whoever holds it open.
  if (operation.kind === OperationKind.MUTATION && operation.tx.kind === MutationKind.LINK) {
    if (!state.named(operation.tx.targetIno)) return "the file to link is gone"
  }
  try {
    state.clone().apply(operation, 0n)
    return undefined
  } catch (error) {
    if (error instanceof ImpossibleOperation) return error.message
    throw error
  }
}

/** The inodes that have to exist and must not be sealed. */
function inodesOf(operation: DiskOperation): readonly bigint[] {
  if (operation.kind !== OperationKind.MUTATION) return [operation.parent]
  const { tx } = operation
  if (tx.kind === MutationKind.RENAME) return [tx.fromParent, tx.toParent]
  return "parent" in tx ? [tx.parent] : [tx.inode]
}
