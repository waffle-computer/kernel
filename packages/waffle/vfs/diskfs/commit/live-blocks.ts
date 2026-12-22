import type { CowBTree } from "../btree.js"
import { decodeFileBlock } from "../codec.js"
import type { PhysicalRef } from "../format.js"
import { ALL_TREE_KEYS, PagedMarkSet, type GcPinnedRevision } from "../gc/gc.js"
import type { DiskfsRoots } from "../root-record.js"

const DATA_TREE = "fileBlocks" satisfies keyof DiskfsRoots
/** Without the list of deleted files that are still open: it goes away with them. */
const COMPARED_TREES = ALL_TREE_KEYS.filter((key) => key !== "openOrphans")

/** How a tree differs from the saved one, in blocks of file data and of tree pages together. */
export interface TreeChange {
  /** What the working tree has beyond the saved one, and what else an open revision holds of it. */
  readonly added: number
  /** What the saved tree has beyond it, less what an open revision still holds. */
  readonly dropped: number
}

/** Blocks that are in use, and how many. */
export interface LiveBlocks {
  readonly marks: PagedMarkSet
  readonly count: number
}

/** The blocks that the trees at `roots` hold. Reads all their pages. */
export async function findLiveBlocks(btree: CowBTree, roots: DiskfsRoots): Promise<LiveBlocks> {
  const marks = new PagedMarkSet()
  let count = 0
  for (const key of ALL_TREE_KEYS) {
    await visitTree(btree, roots, key, (pbn) => {
      if (marks.mark(pbn)) count++
      return true
    })
  }
  return { marks, count }
}

/**
 * How many of the blocks that `counts` picks only open revisions keep from being collected. Reads no page
 * that the saved trees have too.
 */
export async function countHeldBlocks(
  revisions: Iterable<GcPinnedRevision>,
  saved: PagedMarkSet,
  counts: (pbn: bigint) => boolean,
): Promise<number> {
  const held = new Set<bigint>()
  await visitRevisions(revisions, (pbn) => {
    if (saved.has(pbn) || held.has(pbn)) return false
    held.add(pbn)
    return true
  })
  return Array.from(held).filter(counts).length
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
  // Blocks of an open revision stay allocated until it closes.
  await visitRevisions(revisions, (pbn) => {
    if (shared.has(pbn) || added.has(pbn)) return false
    dropped.delete(pbn)
    if (isNew(pbn)) added.add(pbn)
    return true
  })
  return { added: added.size, dropped: dropped.size }
}

/** A revision holds the tree of all files as it was, and every block that waited then. */
async function visitRevisions(
  revisions: Iterable<GcPinnedRevision>,
  visit: (pbn: bigint) => boolean,
): Promise<void> {
  const visitedNodes = new Set<bigint>()
  for (const { btree, fileBlocksRoot, pinnedPending } of revisions) {
    if (!btree) continue
    await visitRefs(btree, fileBlocksRoot, true, visitedNodes, visit)
    for (const pbn of pinnedPending.keys()) visit(pbn)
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
