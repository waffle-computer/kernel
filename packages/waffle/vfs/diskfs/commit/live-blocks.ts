import type { CowBTree } from "../btree.js"
import { decodeFileBlock } from "../codec.js"
import type { PhysicalRef } from "../format.js"
import { ALL_TREE_KEYS, PagedMarkSet, type GcPinnedRevision } from "../gc.js"
import type { DiskfsRoots } from "../root-record.js"

const DATA_TREE = "fileBlocks" satisfies keyof DiskfsRoots
/** Without the list of deleted files that are still open: it goes away with them. */
const COMPARED_TREES = ALL_TREE_KEYS.filter((key) => key !== "openOrphans")

/** How a tree differs from the saved one, in blocks of file data and of tree pages together. */
export interface TreeChange {
  readonly added: number
  /** What the saved tree has beyond it, less what an open revision still holds. */
  readonly dropped: number
}

/** How many blocks the trees at `roots` hold. Reads all their pages. */
export async function countLiveBlocks(btree: CowBTree, roots: DiskfsRoots): Promise<number> {
  const marks = new PagedMarkSet()
  let live = 0
  for (const key of ALL_TREE_KEYS) {
    await visitTree(btree, roots, key, (pbn) => {
      if (marks.mark(pbn)) live++
      return true
    })
  }
  return live
}

/**
 * Compare the working trees with the saved ones they were copied from. A change rewrites every page
 * above the one it touches, so this reads only pages that one of them has alone: what it takes
 * follows from the size of the change, not from that of the volume.
 */
export async function compareTrees(
  btree: CowBTree,
  saved: DiskfsRoots,
  working: DiskfsRoots,
  isNew: (pbn: bigint) => boolean,
  revisions: Iterable<GcPinnedRevision>,
): Promise<TreeChange> {
  const added = new Set<bigint>()
  const shared = new Set<bigint>()
  const dropped = new Set<bigint>()
  for (const key of COMPARED_TREES) {
    await visitTree(btree, working, key, (pbn) => {
      const found = isNew(pbn) ? added : shared
      found.add(pbn)
      return found === added
    })
  }
  const dropUnshared = (pbn: bigint) => {
    if (shared.has(pbn)) return false
    dropped.add(pbn)
    return true
  }
  for (const key of COMPARED_TREES) await visitTree(btree, saved, key, dropUnshared)
  await keepPinned(revisions, dropped, shared)
  return { added: added.size, dropped: dropped.size }
}

/** Blocks of an open revision stay allocated until it closes. */
async function keepPinned(
  revisions: Iterable<GcPinnedRevision>,
  dropped: Set<bigint>,
  shared: ReadonlySet<bigint>,
): Promise<void> {
  const visitedNodes = new Set<bigint>()
  for (const { btree, fileBlocksRoot } of revisions) {
    if (dropped.size === 0) return
    if (!btree) continue
    await visitRefs(btree, fileBlocksRoot, true, visitedNodes, (pbn) => {
      dropped.delete(pbn)
      return !shared.has(pbn)
    })
  }
}

function visitTree(
  btree: CowBTree,
  roots: DiskfsRoots,
  key: keyof DiskfsRoots,
  visit: (pbn: bigint) => boolean,
): Promise<number> {
  return visitRefs(btree, roots[key], key === DATA_TREE, undefined, visit)
}

/** Call `visit` with each page and data block named under `root`. Answering false skips a page. */
function visitRefs(
  btree: CowBTree,
  root: PhysicalRef,
  namesData: boolean,
  visitedNodes: Set<bigint> | undefined,
  visit: (pbn: bigint) => boolean,
): Promise<number> {
  return btree.visitAllNodes(
    root,
    (_ref, entries) => {
      if (!namesData || !entries) return
      for (const entry of entries) visit(decodeFileBlock(entry.value).ref.pbn)
    },
    { enter: ({ pbn }) => visit(pbn), visitedNodes },
  )
}
