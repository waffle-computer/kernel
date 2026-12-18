import type { BTreeEntry, CowBTree } from "../btree.js"
import { decodeFileBlock, encodeFileBlock } from "../codec.js"
import type { PhysicalRef } from "../format.js"
import { CONTENT_TREE_KEYS } from "../gc.js"
import type { DiskfsRoots } from "../root-record.js"

export interface MoveHost {
  readonly btree: CowBTree
  readonly roots: DiskfsRoots
  /** Asked once for each page below which blocks may move: whether no commit holds it yet. */
  enter(pbn: bigint): boolean
  /** Puts what a data block holds in another one. */
  moveData(ref: PhysicalRef): Promise<PhysicalRef>
}

/**
 * Give the blocks in `moves` another place. None is in a commit yet, so every page above them is
 * new too and can be changed where it is.
 */
export async function moveWaitingBlocks(host: MoveHost, moves: ReadonlySet<bigint>): Promise<void> {
  const { btree, roots } = host
  const rewrite = {
    moves: (pbn: bigint) => moves.has(pbn),
    enter: (pbn: bigint) => host.enter(pbn),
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
    next[index] = { key, value: encodeFileBlock({ ref: await host.moveData(ref) }) }
  }
  return moved ? next : undefined
}
