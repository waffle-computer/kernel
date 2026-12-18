import type { CowBTree } from "./btree.js"
import type { PendingBlockStore } from "./revision-pins.js"

/** The pending-block writes one operation made, kept so a failed operation can undo them. */
export interface OpUndoLog {
  readonly newPbns: bigint[]
  readonly newPbnSet: Set<bigint>
  readonly prevBlocks: Map<bigint, Uint8Array>
}

export function openOpUndo(): OpUndoLog {
  return { newPbns: [], newPbnSet: new Set(), prevBlocks: new Map() }
}

/** Before the operation writes block `pbn`: remember what `prev` held, or that it was new. */
export function noteBlockWrite(undo: OpUndoLog, pbn: bigint, prev: Uint8Array | undefined): void {
  if (undo.newPbnSet.has(pbn)) return
  if (prev === undefined) {
    undo.newPbnSet.add(pbn)
    undo.newPbns.push(pbn)
    return
  }
  if (!undo.prevBlocks.has(pbn)) undo.prevBlocks.set(pbn, prev)
}

/** Fold a nested operation's undo log into its parent's, once the nested operation succeeded. */
export function mergeNestedUndo(parent: OpUndoLog | undefined, child: OpUndoLog): void {
  if (!parent) return
  if (child.newPbns.length === 0 && child.prevBlocks.size === 0) return
  const childNew: bigint[] = []
  for (const pbn of child.newPbns) {
    if (parent.newPbnSet.has(pbn) || parent.prevBlocks.has(pbn)) continue
    parent.newPbnSet.add(pbn)
    childNew.push(pbn)
  }
  for (const pbn of child.prevBlocks.keys()) {
    // Blocks newly allocated by the parent op must be deleted on rollback, never restored.
    if (parent.newPbnSet.has(pbn)) child.prevBlocks.delete(pbn)
  }
  mergeNestedUndoLog(parent.newPbns, parent.prevBlocks, childNew, child.prevBlocks)
}

function mergeNestedUndoLog(
  prevUndoNew: bigint[] | undefined,
  prevUndoReplaced: Map<bigint, Uint8Array> | undefined,
  undoNew: readonly bigint[],
  undoReplaced: ReadonlyMap<bigint, Uint8Array>,
): void {
  if (!prevUndoNew || !prevUndoReplaced) return
  for (const pbn of undoNew) prevUndoNew.push(pbn)
  for (const [pbn, bytes] of undoReplaced) {
    if (!prevUndoReplaced.has(pbn)) prevUndoReplaced.set(pbn, bytes)
  }
}

/** Undo one failed operation's pending-block writes and drop stale B+tree page cache entries. */
export function revertPendingBlockUndo(
  pendingBlocks: PendingBlockStore,
  btree: CowBTree,
  undo: OpUndoLog,
): void {
  if (undo.newPbns.length === 0 && undo.prevBlocks.size === 0) return
  const pending = pendingBlocks.mutable()
  for (const pbn of undo.newPbns) {
    pending.delete(pbn)
    btree.evictCachedPage(pbn)
  }
  for (const [pbn, prevBytes] of undo.prevBlocks) {
    pending.set(pbn, prevBytes)
    btree.evictCachedPage(pbn)
  }
}
