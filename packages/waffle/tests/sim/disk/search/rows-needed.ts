/**
 * What the few rows of the tables allow. A folder is in memory with all of its names or with none, so a call fails when the folders on
 * its way don't fit together. This is the only place that says so: once single names can leave, it changes here.
 */
import { ROWS } from "./many-names-input.ts"
import { above, FileNode, type FolderNode, type Node } from "./many-names-model.ts"

/** The first row is for no file. */
const USABLE = ROWS - 1
/**
 * Whenever a folder leaves, others go with it until one more of so many rows is free. With less than that left over, the folders of
 * a call can push each other out without end.
 */
const SPARE = ROWS / 8
/** What a call makes itself, and the top folder. */
const OWN = 2

const sizeOfVolume = ({ names }: FolderNode): number =>
  Array.from(names.values()).reduce(
    (sum, node) => sum + (node instanceof FileNode ? 1 : sizeOfVolume(node)),
    1,
  )

/** Whether all rows are there that a call needs for the names in these folders. `kept` is in use, with every folder above it. */
export function hasRows(
  needs: readonly FolderNode[],
  kept: readonly Node[],
  inMemory: FolderNode | undefined,
): boolean {
  const folders = new Set(needs)
  for (const folder of kept.flatMap(aboveOf)) folders.add(folder)
  const names = Array.from(folders).reduce((sum, { names }) => sum + names.size, 0)
  const ofVolume = inMemory ? sizeOfVolume(inMemory) : 0
  // One without a name has a row that no folder counts.
  return names + kept.length + ofVolume + OWN + SPARE <= USABLE
}
/** Every folder with a name of it stays, and so does all that leads there. */
const aboveOf = (node: Node): readonly FolderNode[] =>
  node instanceof FileNode ? node.homes.flatMap(above) : above(node)
