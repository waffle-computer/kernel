/** Reads what lies on the way to a path in a tree on disk. */
import { FileType, ROOT_INO, Saved, SavedName } from "../../kernel/core.ts"
import { Damaged } from "./damage.ts"
import { findName } from "./emptied.ts"
import { type Index, readInode } from "./index.ts"
import { Item } from "./items.ts"

/** A name that somebody will look for. */
export interface Wanted {
  readonly path: string
  /** Also a link at the end leads on. One before the end always does. */
  readonly follows: boolean
}

const [DOT, SLASH] = [46, 47]
/** As in the kernel. */
const LINKS_MOST = 40
/** The number of no file. The folder that begins empty is here, whatever it has on disk. */
const EMPTY_FOLDER = 0

/**
 * Fails where the disk doesn't have, or doesn't give, a node that the kernel reads on the way to one of these names. A name that isn't
 * there is no failure. All names of a folder come into memory together, each with its inode and what a link says. So each folder on the
 * way needs all of that. `emptied` is the folder of the top directory that begins without what is in it.
 */
export function readWays(index: Index, wanted: readonly Wanted[], emptied?: string): void {
  const ways = new Ways(index, emptied === undefined ? undefined : bytesOf(emptied))
  for (const { path, follows } of wanted) ways.go(bytesOf(path), follows)
}

class Ways {
  private readonly read = new Set<number>()
  constructor(
    private readonly index: Index,
    private readonly emptied: Uint8Array | undefined,
  ) {}

  go(path: Uint8Array, follows: boolean): void {
    const steps = stepsOf(path).toReversed()
    let [folder, links] = [ROOT_INO, 0]
    for (let step = steps.pop(); step; step = steps.pop()) {
      if (isDots(step, 1)) continue
      if (isDots(step, 2)) {
        folder = this.above(folder)
        continue
      }
      const named = this.find(folder, step)
      if (named?.type === FileType.DIR) {
        folder = named.file
        continue
      }
      const isEnd = steps.length === 0 && !follows
      if (named?.type !== FileType.LINK || isEnd || ++links > LINKS_MOST) return
      const target = this.textOf(named.file)
      if (target[0] === SLASH) folder = ROOT_INO
      steps.push(...stepsOf(target).toReversed())
    }
  }

  private above(folder: number): number {
    if (folder === ROOT_INO || folder === EMPTY_FOLDER) return ROOT_INO
    return readInode(this.index.tree, folder)![Saved.PARENT]!
  }
  /** Nothing when there is no such name. */
  private find(folder: number, name: Uint8Array): { file: number; type: number } | undefined {
    if (folder === EMPTY_FOLDER) return undefined
    this.readFolder(folder)
    const named = findName(this.index, name, folder)
    const isEmptied = folder === ROOT_INO && this.emptied && isSame(name, this.emptied)
    return named && isEmptied ? { file: EMPTY_FOLDER, type: FileType.DIR } : named
  }

  private readFolder(folder: number): void {
    if (this.read.has(folder)) return
    this.read.add(folder)
    const { tree } = this.index
    const files: number[] = []
    tree.scanFile(folder, Item.NAME, 0, (_, kind, _cookie, words, at) => {
      if (kind !== Item.NAME) return false
      files.push(words[at + SavedName.CHILD]!)
      return true
    })
    for (const file of files) {
      if (!tree.find(file, Item.INODE, 0)) throw new Damaged(`file ${file}, which has a name`)
      // The places of its first pages come with the inode, and stand behind the text.
      tree.scanFile(file, Item.INODE, 0, (_, kind) => kind < Item.BLOCKS)
    }
  }

  /** What a link says. */
  private textOf(link: number): Uint8Array {
    const { tree } = this.index
    const size = readInode(tree, link)![Saved.SIZE]!
    const words: number[] = []
    tree.scanFile(link, Item.TEXT, 0, (_, kind, _piece, from, at, length) => {
      if (kind !== Item.TEXT) return false
      words.push(...from.subarray(at, at + length))
      return true
    })
    return new Uint8Array(Int32Array.from(words).buffer).subarray(0, size)
  }
}

export const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text)
const isSame = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((byte, i) => byte === b[i])
const isDots = (step: Uint8Array, count: number): boolean =>
  step.length === count && step.every((byte) => byte === DOT)

/** The names in a path. */
function stepsOf(path: Uint8Array): Uint8Array[] {
  const steps: Uint8Array[] = []
  for (let from = 0; from < path.length;) {
    const next = path.indexOf(SLASH, from)
    const end = next < 0 ? path.length : next
    if (end > from) steps.push(path.subarray(from, end))
    from = end + 1
  }
  return steps
}
