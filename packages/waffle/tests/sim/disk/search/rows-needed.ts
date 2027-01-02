/** An open or changed file keeps its own row and the way there. Other names can leave. */
import { ROWS } from "./many-names-input.ts"
import {
  above,
  type Expected,
  FileNode,
  type FolderNode,
  type Node,
  Place,
} from "./many-names-model.ts"

/** The first row is for no file. */
const USABLE = ROWS - 1
/** Files that are on no disk may have one part of the rows. `MEMORY_PARTS` in the core says the same. */
const MEMORY_PARTS = 2
/** The top folder has one that no name leads to. */
const TOP_ROW = 1

/** What a call needs rows for. */
export type Needs = Pick<Expected, "needs" | "makesIn">
/** What can't leave memory while a call is made. */
export interface InUse {
  /** Somebody has these open, or watches them. Only the names that lead there stay. */
  readonly kept: readonly Node[]
  /** A disk that refuses writes cannot release these changes. */
  readonly unsaved: readonly Node[]
  /** The top of the volume in memory, when there is one. */
  readonly mounted: FolderNode | undefined
}

/** Whether all rows are there that the call needs. */
export function hasRows({ needs, makesIn }: Needs, { kept, unsaved, mounted }: InUse): boolean {
  // A call that needs no names and makes none can't miss a row for one.
  if (needs.length === 0 && makesIn === undefined) return true
  const held = kept.concat(unsaved)
  const rows = new Set<Node>(
    needs.concat(held.flatMap(wayTo)).filter((node) => node.place === Place.DISK),
  )
  for (const node of held) if (node.place === Place.DISK) rows.add(node)
  const nameless = new Set(held.filter(isNameless))
  const more = makesIn === undefined ? 0 : 1
  const inMemory = mounted ? sizeOfVolume(mounted) : 0
  const inMemoryToo = Array.from(nameless).filter(({ place }) => place === Place.MEMORY).length
  const isShareSpent = inMemory + inMemoryToo + more > ROWS / MEMORY_PARTS
  if (makesIn === Place.MEMORY && isShareSpent) return false
  // The top row counts even when neither call has to walk through it.
  const top = Array.from(rows).some((node) => !(node instanceof FileNode) && !node.parent)
  return rows.size + (top ? 0 : TOP_ROW) + inMemory + more <= USABLE
}

const sizeOfVolume = ({ names }: FolderNode): number =>
  Array.from(names.values()).reduce(
    (sum, node) => sum + (node instanceof FileNode ? 1 : sizeOfVolume(node)),
    1,
  )
/** Its row stays as long as somebody uses it, and no folder counts it. */
const isNameless = (node: Node): boolean =>
  node instanceof FileNode ? node.homes.length === 0 : node.isRemoved
/**
 * The folders with a name that leads there, and all above them. A folder stays as long as one of its names does. That is generous for
 * a file with several names: a folder that has one of them and is not in memory takes no row, and nobody here knows which ones are.
 */
const wayTo = (node: Node): readonly FolderNode[] => {
  if (isNameless(node)) return []
  if (node instanceof FileNode) return node.homes.flatMap(above)
  return node.parent ? above(node.parent) : []
}
