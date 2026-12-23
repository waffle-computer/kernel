/** How the tree keeps a file. The core reads names and places from the disk's pages too. */

/** What the tree holds of a file, in the order it stands there. The argument follows the file's number and this. */
export const Item = {
  /** 0. Words of `Saved`. */
  INODE: 0,
  /** Which piece. What a symbolic link says, or what the contents of a file are that are not in the volume. */
  TEXT: 1,
  /**
   * Which 64 pages. A block and a checksum for each, a block of 0 for a page that has none. When all of them lie one
   * after another, the first block negated, then only the checksums.
   */
  BLOCKS: 2,
  /** A cookie. `SavedName` and the name. */
  NAME: 3,
  /** Under file 0: a file that is open but has no name. Nothing else. */
  ORPHAN: 4,
} as const

/** The pages that an item of kind `BLOCKS` places, counted from the first it can have. */
export function eachPlace(
  words: Int32Array,
  at: number,
  length: number,
  use: (index: number, block: number, sum: number) => void,
): void {
  if (words[at]! < 0) {
    for (let i = 0; i < length - 1; i++) use(i, i - words[at]!, words[at + 1 + i]!)
    return
  }
  for (let i = 0; i < length; i += 2)
    if (words[at + i] !== 0) use(i / 2, words[at + i]!, words[at + i + 1]!)
}
