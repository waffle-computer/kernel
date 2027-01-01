/**
 * What the few rows of the tables allow. A folder is in memory with all of its names or with none, so a call fails when the folders on
 * its way don't fit together. This is the only place that says so: once single names can leave, it changes here.
 */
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
  /** The names of these stay too: the disk takes no changes of them, or another call has pushed out what this one needs for them. */
  readonly whole: readonly Node[]
  /** The top of the volume in memory, when there is one. */
  readonly mounted: FolderNode | undefined
}

/** Whether all rows are there that the call needs. */
export function hasRows({ needs, makesIn }: Needs, { kept, whole, mounted }: InUse): boolean {
  // A call that needs no names and makes none can't miss a row for one.
  if (needs.length === 0 && makesIn === undefined) return true
  const all = needs.concat(kept.flatMap(wayTo), whole.flatMap(wayInto))
  const folders = Array.from(new Set(all)).filter(({ place }) => place === Place.DISK)
  const names = folders.reduce((sum, { names }) => sum + names.size, 0)
  const nameless = new Set(kept.concat(whole).filter(isNameless))
  const more = makesIn === undefined ? 0 : 1
  const inMemory = mounted ? sizeOfVolume(mounted) : 0
  const inMemoryToo = Array.from(nameless).filter(({ place }) => place === Place.MEMORY).length
  const isShareSpent = inMemory + inMemoryToo + more > ROWS / MEMORY_PARTS
  if (makesIn === Place.MEMORY && isShareSpent) return false
  return TOP_ROW + names + nameless.size + inMemory + more <= USABLE
}

const sizeOfVolume = ({ names }: FolderNode): number =>
  Array.from(names.values()).reduce(
    (sum, node) => sum + (node instanceof FileNode ? 1 : sizeOfVolume(node)),
    1,
  )
/** Its row stays as long as somebody uses it, and no folder counts it. */
export const isNameless = (node: Node): boolean =>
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
const wayInto = (node: Node): readonly FolderNode[] =>
  node instanceof FileNode || node.isRemoved ? wayTo(node) : above(node)
