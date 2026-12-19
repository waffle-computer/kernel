import type { BTreeEntry, CowBTree } from "../btree.js"
import { decodeFileBlock, encodeFileBlock } from "../codec.js"
import { CONTENT_TREE_KEYS, evictUnreachableBlocks } from "../gc.js"
import type { ReadEpochs } from "../gc-pacer.js"
import type { DiskReadView } from "../read-view.js"
import type { DiskRevisions, PendingBlockStore } from "../revision-pins.js"
import type { DiskfsRoots } from "../root-record.js"
import type { EpochBlocks } from "./epoch-blocks.js"
import { type FailedCommit, isNoSpace } from "./failed-commit.js"

interface MoveHost {
  readonly btree: CowBTree
  readonly roots: DiskfsRoots
  readonly blocks: EpochBlocks
  readonly pendingBlocks: PendingBlockStore
  readonly revisions: DiskRevisions
  readonly reads: ReadEpochs
  readonly view: DiskReadView
  withRollback(move: () => Promise<void>): Promise<void>
}

/** Only pending blocks are candidates. Saved roots and revision pins still own their blocks. */
export async function dropWaitingBlocks(
  host: MoveHost,
  failure: FailedCommit | undefined,
  siteIsFull: boolean | undefined,
): Promise<number> {
  const { btree, roots, pendingBlocks, revisions, blocks, reads } = host
  // A read in flight may still walk older roots.
  await reads.drain()
  const freed = await evictUnreachableBlocks(btree, roots, pendingBlocks, revisions)
  blocks.release(freed)
  if (failure && siteIsFull) await moveWaitingBlocks(host)
  failure?.noteDropped(pendingBlocks.size)
  return freed.length
}

/**
 * On a full site, a write that once needed a longer file may fit in a gap now. Do the rewrite
 * as one operation. Keep the old locations until it succeeds and all revisions let them go.
 */
async function moveWaitingBlocks(host: MoveHost): Promise<void> {
  const { blocks, btree, pendingBlocks, revisions } = host
  const moves = blocks.blocksToMove()
  if (moves.size === 0) return
  try {
    await host.withRollback(() => rewriteWaitingPages(host, moves))
  } catch (error) {
    // Near the volume limit, even the temporary allocations can fail. Leave the blocks in place.
    if (!isNoSpace(error)) throw error
    return
  }
  const left = pendingBlocks.drop(Array.from(moves), revisions.pinnedPendingPbns(), (pbn) =>
    btree.evictCachedPage(pbn),
  )
  blocks.release(left)
}

/**
 * Give the blocks in `moves` another place. None is in a commit yet, so every page above them is
 * new too and can be changed where it is.
 */
async function rewriteWaitingPages(host: MoveHost, moves: ReadonlySet<bigint>): Promise<void> {
  const { btree, roots, reads } = host
  reads.holdNewReads()
  await reads.drain()
  const rewrite = {
    moves: (pbn: bigint) => moves.has(pbn),
    enter(pbn: bigint) {
      if (!host.pendingBlocks.has(pbn)) return false
      host.view.noteOpPage(pbn)
      return true
    },
  }
  const updateLeaf = (entries: readonly BTreeEntry[]) => moveFileBlocks(host, moves, entries)
  for (const key of CONTENT_TREE_KEYS) {
    const namesData = key === "fileBlocks"
    const { root } = await btree.rewriteNodes(
      roots[key],
      namesData ? { ...rewrite, updateLeaf } : rewrite,
    )
    roots[key] = root
  }
}

async function moveFileBlocks(
  host: MoveHost,
  moves: ReadonlySet<bigint>,
  entries: readonly BTreeEntry[],
): Promise<BTreeEntry[] | undefined> {
  let moved = false
  const next = entries.slice()
  for (const [index, { key, value }] of entries.entries()) {
    const { ref } = decodeFileBlock(value)
    if (!moves.has(ref.pbn)) continue
    moved = true
    const movedRef = await host.blocks.addData(host.pendingBlocks.get(ref.pbn)!, true)
    next[index] = { key, value: encodeFileBlock({ ref: movedRef }) }
  }
  return moved ? next : undefined
}
