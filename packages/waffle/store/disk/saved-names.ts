/** What the tree has of the names in a directory, and of the files that they lead to. */
import {
  DIRECT_PAGES,
  FileType,
  Saved,
  SavedName,
  SOURCE_WORDS,
  TYPE_SHIFT,
} from "../../kernel/core.ts"
import { HandleLost } from "./disk-file.ts"
import type { Index } from "./index.ts"
import { eachPlace, Item } from "./items.ts"

const NAME_BYTES = (1 << TYPE_SHIFT) - 1
const WORD_BYTES = Int32Array.BYTES_PER_ELEMENT
const NO_TEXT = new Int32Array(0)

/** What the tree has of a file, but not where all of its pages are. */
export interface SavedFile {
  /** As in `Saved`. */
  readonly inode: Int32Array
  /** Where the first pages are, as its row in memory says it. */
  readonly places: Int32Array
  /** What a link says, or where the contents of a file are. */
  readonly text: Int32Array
}
/** A name, and what it leads to. */
export interface SavedEntry extends SavedFile {
  readonly file: number
  readonly cookie: number
  /** In bytes. */
  readonly length: number
  readonly name: Int32Array
}
type SavedLink = Omit<SavedEntry, keyof SavedFile>

/**
 * All names of a directory with their files. Undefined when the disk does not have what was written there. Whether there is such a
 * directory is not said: one that nobody has written has no names.
 */
export function namesIn(index: Index, directory: number): SavedEntry[] | undefined {
  try {
    const names: SavedEntry[] = []
    for (const link of linksIn(index, directory)) {
      const file = fileOf(index, link.file)
      if (!file) return undefined
      names.push({ ...link, ...file })
    }
    return names
  } catch (error) {
    if (error instanceof HandleLost) throw error
    return undefined
  }
}
function linksIn({ tree }: Index, directory: number): SavedLink[] {
  const links: SavedLink[] = []
  tree.scan(directory, Item.NAME, 0, (file, kind, cookie, words, at, length) => {
    if (file !== directory || kind !== Item.NAME) return false
    links.push({
      file: words[at + SavedName.CHILD]!,
      cookie,
      length: words[at + SavedName.LENGTH]! & NAME_BYTES,
      name: words.slice(at + SavedName.NAME, at + length),
    })
    return true
  })
  return links
}
function fileOf({ tree }: Index, file: number): SavedFile | undefined {
  const inode = new Int32Array(Saved.WORDS)
  const places = new Int32Array(DIRECT_PAGES)
  const texts: Int32Array[] = []
  let isFound = false
  const place = (page: number, block: number): void => {
    if (page < DIRECT_PAGES) places[page] = -block
  }
  tree.scan(file, Item.INODE, 0, (of, kind, arg, words, at, length) => {
    if (of !== file || kind > Item.BLOCKS) return false
    if (kind === Item.INODE) {
      isFound = true
      inode.set(words.subarray(at, at + length))
    }
    if (kind === Item.TEXT) texts.push(words.slice(at, at + length))
    if (kind !== Item.BLOCKS) return true
    // The places of others are looked up when they are needed.
    if (arg === 0) eachPlace(words, at, length, place)
    return false
  })
  const text = joined(texts)
  return isFound && text.length === textWords(inode) ? { inode, places, text } : undefined
}
/** How long the text of a file is that has one. */
function textWords(inode: Int32Array): number {
  const type = typeOf(inode)
  if (type === FileType.LINK) return Math.ceil(linkBytes(inode) / WORD_BYTES)
  return type === FileType.FILE && inode[Saved.AUX] !== 0 ? SOURCE_WORDS : 0
}
export const typeOf = (inode: Int32Array): number => inode[Saved.MODE]! >>> TYPE_SHIFT
/** How long the path is that a link says. */
export const linkBytes = (inode: Int32Array): number => inode[Saved.SIZE]! >>> 0
function joined(pieces: readonly Int32Array[]): Int32Array {
  if (pieces.length < 2) return pieces[0] ?? NO_TEXT
  const all = new Int32Array(pieces.reduce((sum, piece) => sum + piece.length, 0))
  let at = 0
  for (const piece of pieces) {
    all.set(piece, at)
    at += piece.length
  }
  return all
}
