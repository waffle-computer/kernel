/** What the tree has of the names in a directory, and of the files that they lead to. */
import { hashOf } from "../../kernel/tables/name-hash.ts"
import { AWAY_COOKIE, AWAY_HASH, AWAY_WORDS, DIRECT_PAGES } from "../../kernel/tables/store.ts"
import { FileType, SOURCE_WORDS } from "../../kernel/tables/files.ts"
import { Saved, SavedName, TYPE_SHIFT } from "../log/records.ts"
import { Damaged } from "./damage.ts"
import { HandleLost, isMissing } from "./disk-file.ts"
import type { Index } from "./index.ts"
import { eachPlace, Item } from "./items.ts"

const NAME_BYTES = (1 << TYPE_SHIFT) - 1
const WORD_BYTES = Int32Array.BYTES_PER_ELEMENT
const NO_TEXT = new Int32Array(0)

export interface SavedLink {
  readonly file: number
  /** As in `FileType`. */
  readonly type: number
  readonly cookie: number
  /** In bytes. */
  readonly length: number
  readonly name: Int32Array
}
/** What the tree has of a file, but not where all of its pages are. */
export interface SavedEntry extends Omit<SavedLink, "type"> {
  /** As in `Saved`. */
  readonly inode: Int32Array
  /** Where the first pages are, as its row in memory says it. */
  readonly places: Int32Array
  /** What a link says, or where the contents of a file are. */
  readonly text: Int32Array
}

/**
 * All names of a directory with their files. Throws where the disk doesn't have, or doesn't give, what was written there. Whether there
 * is such a directory is not said: one that nobody has written has no names.
 */
export const readNames = (index: Index, directory: number): SavedEntry[] =>
  linksIn(index, directory).map((link) => entryOf(index, link))
/** The same, and undefined when something of it is missing. */
export function namesIn(index: Index, directory: number): SavedEntry[] | undefined {
  try {
    return readNames(index, directory)
  } catch (error) {
    if (error instanceof HandleLost) throw error
    return undefined
  }
}
/**
 * Only the hash and the cookie of each name, as the table of a directory in memory has them. Undefined when something of it is missing,
 * or when these are not `count` names.
 */
export function hashesIn(index: Index, directory: number, count: number): Int32Array | undefined {
  const hashes = new Int32Array(count * AWAY_WORDS)
  try {
    return readHashes(index, directory, hashes) === count ? hashes : undefined
  } catch (error) {
    if (error instanceof HandleLost) throw error
    return undefined
  }
}
/** Answers how many names there are. Those that `hashes` has no room for are left out. */
function readHashes({ tree }: Index, directory: number, hashes: Int32Array): number {
  let count = 0
  tree.scanFile(directory, Item.NAME, 0, (_, kind, cookie, words, at) => {
    if (kind !== Item.NAME) return false
    const length = words[at + SavedName.LENGTH]! & NAME_BYTES
    const to = count * AWAY_WORDS
    hashes[to + AWAY_HASH] = hashOf(words, length, at + SavedName.NAME)
    hashes[to + AWAY_COOKIE] = cookie
    count++
    return true
  })
  return count
}
const linksIn = (index: Index, directory: number): SavedLink[] =>
  linksBehind(index, directory, 0, Infinity)
/** The next `most` names of a directory behind this cookie, and nothing of their files. Throws as `readNames`. */
export function linksBehind(
  { tree }: Index,
  directory: number,
  cookie: number,
  most: number,
): SavedLink[] {
  const links: SavedLink[] = []
  tree.scanFile(directory, Item.NAME, cookie + 1, (_, kind, cookie, words, at, length) => {
    if (kind !== Item.NAME) return false
    const typeAndLength = words[at + SavedName.LENGTH]!
    links.push({
      file: words[at + SavedName.CHILD]!,
      type: typeAndLength >>> TYPE_SHIFT,
      cookie,
      length: typeAndLength & NAME_BYTES,
      name: words.slice(at + SavedName.NAME, at + length),
    })
    return links.length < most
  })
  return links
}
/** Only the name with this cookie can come. A readable tree without it contradicts the
 * directory table (null). An unreadable tree is an I/O error (undefined). */
export function namedBy(
  index: Index,
  directory: number,
  cookie: number,
  hash: number,
): SavedEntry | null | undefined {
  try {
    const [link] = linksBehind(index, directory, cookie - 1, 1)
    if (link?.cookie !== cookie || hashOf(link.name, link.length) !== hash) return null
    return entryOf(index, link)
  } catch (error) {
    if (error instanceof HandleLost) throw error
    return undefined
  }
}
/** A failed optional read leaves the whole batch on disk. The requested
 * name has already arrived, even if the handle must now be reopened. */
export function following(
  index: Index,
  directory: number,
  cookie: number,
  most: number,
): SavedEntry[] | undefined {
  try {
    return linksBehind(index, directory, cookie, most).map((link) => entryOf(index, link))
  } catch (error) {
    if (error instanceof HandleLost || isMissing(error)) return undefined
    throw error
  }
}

function entryOf({ tree }: Index, link: SavedLink): SavedEntry {
  const { file, cookie, length: bytes, name } = link
  const inode = new Int32Array(Saved.WORDS)
  const places = new Int32Array(DIRECT_PAGES)
  const texts: Int32Array[] = []
  let isFound = false
  const place = (page: number, block: number): void => {
    if (page < DIRECT_PAGES) places[page] = -block
  }
  tree.scanFile(file, Item.INODE, 0, (_, kind, arg, words, at, length) => {
    if (kind > Item.BLOCKS) return false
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
  if (!isFound || text.length !== textWords(inode))
    throw new Damaged(`file ${file}, which has a name`)
  return { file, cookie, length: bytes, name, inode, places, text }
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
