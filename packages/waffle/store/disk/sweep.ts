/** Frees what no name leads to any more, with all that is in it, some names at a time. */
import { FileType, Record, Saved, SavedName, TYPE_SHIFT, Words } from "../../kernel/core.ts"
import { Damaged } from "./damage.ts"
import { putInode, withoutName } from "./emptied.ts"
import { type Index, readInode } from "./index.ts"
import { Item } from "./items.ts"

/** Memory's side of a file that has a name elsewhere too, see `NameCache`. */
export interface NamesInMemory {
  loseName(file: number, saved: number): boolean | undefined
}
/** A name in a folder, and the inode that it leads to, or `undefined` when the disk does not have all of that. */
interface Child {
  readonly file: number
  readonly cookie: number
  readonly inode: Int32Array | undefined
}
interface Batch {
  readonly children: readonly Child[]
  /** Nothing comes after these, or nothing that can be read. */
  readonly isLast: boolean
  readonly isWhole: boolean
}
const Fate = {
  GONE: 0,
  /** It has to wait for a commit. */
  LATER: 1,
  /** It stays, and nobody can reach it. */
  DAMAGED: 2,
} as const
type Fate = (typeof Fate)[keyof typeof Fate]

const isFolder = (inode: Int32Array): boolean => inode[Saved.MODE]! >>> TYPE_SHIFT === FileType.DIR
const isFilled = (inode: Int32Array): boolean => isFolder(inode) && inode[Saved.COUNT] !== 0

/**
 * Whoever deletes a folder with everything in it only takes its name away. This does the rest between commits. After each step
 * the tree fits together, and every folder that still has something is listed as a file without a name. So the next mount goes on
 * where this one ended, however it ended.
 */
export class Sweep {
  /** In the first folder: where to go on, and what happened to the names before that. */
  private from = 0
  private hasLater = false
  private hasDamage = false
  /** So many folders have only names that wait for a commit. */
  private waiting = 0

  constructor(
    private readonly index: Index,
    /** Nobody has one of them open: they had no name when the volume was opened, or were in one that had none. */
    private readonly nameless: number[],
    private readonly names: NamesInMemory,
  ) {}

  get isBusy(): boolean {
    return this.nameless.length > this.waiting
  }
  committed(): void {
    this.waiting = 0
  }

  private hasFolders: boolean | undefined
  /** `dropPlain` with the same `most` would leave some, because there are more or they have something in them. Asked before it. */
  isMoreThanPlain(most: number): boolean {
    this.hasFolders ??=
      this.nameless.length > most || this.nameless.some((file) => this.isFolderWithNames(file))
    return this.hasFolders
  }
  private isFolderWithNames(file: number): boolean {
    const inode = this.unlessDamaged(() => this.readAll(file))
    return inode !== undefined && isFilled(inode)
  }

  /**
   * The records that free those of the first `most` that have nothing in them, such as a file that was open when it was deleted.
   * Only before the first step.
   */
  dropPlain(most: number): Int32Array {
    const out = new Words()
    const rest = this.nameless.slice(0, most).filter((file) => {
      const inode = this.unlessDamaged(() => this.readAll(file))
      const isPlain = inode !== undefined && !isFilled(inode)
      if (isPlain) out.push(Record.DROP, file)
      return !isPlain
    })
    this.nameless.splice(0, most, ...rest)
    return out.taken()
  }

  /**
   * Go on with the first one, and take at most `most` names away. Returns the records of that. The tree must have them before the
   * next step. Everything is read before anything else happens, because reading can fail when the browser ends the file.
   */
  step(most: number): Int32Array {
    const file = this.nameless[0]!
    const inode = this.unlessDamaged(() => this.readAll(file))
    const batch = inode && isFilled(inode) ? this.read(file, most) : undefined

    const out = new Words()
    if (inode && batch) this.empty(file, inode, batch, out)
    else {
      if (inode) out.push(Record.DROP, file)
      this.leave()
    }
    return out.taken()
  }

  private read(folder: number, most: number): Batch {
    const found: { file: number; cookie: number }[] = []
    const isWhole = this.unlessDamaged(() => {
      this.index.tree.scan(folder, Item.NAME, this.from, (file, kind, cookie, words, at) => {
        if (file !== folder || kind !== Item.NAME) return false
        found.push({ file: words[at + SavedName.CHILD]!, cookie })
        return found.length < most
      })
      return true
    })
    // A file can have several names here.
    const inodes = new Map<number, Int32Array | undefined>()
    for (const { file } of found)
      if (!inodes.has(file))
        inodes.set(
          file,
          this.unlessDamaged(() => this.readAll(file)),
        )
    const children = found.map((name): Child => ({ ...name, inode: inodes.get(name.file) }))
    return { children, isLast: found.length < most, isWhole: isWhole === true }
  }
  /** The inode of a file. Fails when the disk does not have something else of it, so that nothing fails in the middle of a change. */
  private readAll(file: number): Int32Array | undefined {
    const { tree } = this.index
    tree.scan(file, Item.INODE, 0, (other, kind) => other === file && kind < Item.NAME)
    return readInode(tree, file)
  }
  private unlessDamaged<T>(work: () => T): T | undefined {
    try {
      return work()
    } catch (error) {
      if (error instanceof Damaged) return undefined
      throw error
    }
  }

  /** Nothing is read from here on. */
  private empty(folder: number, inode: Int32Array, batch: Batch, out: Words): void {
    const { children, isLast, isWhole } = batch
    let gone = 0
    for (const child of children) {
      const fate = this.release(child, out)
      this.hasLater ||= fate === Fate.LATER
      this.hasDamage ||= fate === Fate.DAMAGED
      if (fate !== Fate.GONE) continue
      out.push(Record.UNENTRY, folder, child.cookie)
      gone++
    }
    if (gone > 0) this.waiting = 0
    this.hasDamage ||= !isWhole
    if (isLast && !this.hasLater && !this.hasDamage) {
      out.push(Record.DROP, folder)
      this.leave()
      return
    }
    inode[Saved.COUNT]! -= gone
    if (gone > 0) putInode(out, folder, inode)
    if (isLast) this.end(folder)
    else this.from = children.at(-1)!.cookie + 1
  }
  /** All names of the first folder were looked at, and some are still there. */
  private end(folder: number): void {
    const { hasLater } = this
    this.leave()
    if (!hasLater) return
    this.nameless.push(folder)
    this.waiting++
  }
  private leave(): void {
    this.nameless.shift()
    this.from = 0
    this.hasLater = false
    this.hasDamage = false
  }

  /** A file loses a name, and goes when that was the last one. */
  private release({ file, inode }: Child, out: Words): Fate {
    if (!inode) return Fate.DAMAGED
    if (isFilled(inode)) {
      putInode(out, file, withoutName(inode))
      this.nameless.push(file)
      return Fate.GONE
    }
    if (isFolder(inode)) {
      out.push(Record.DROP, file)
      return Fate.GONE
    }
    if (this.names.loseName(file, inode[Saved.NLINK]!) === false) return Fate.LATER
    // The next name of the same file in this step finds the new number.
    inode[Saved.NLINK]!--
    if (inode[Saved.NLINK]! < 1) out.push(Record.DROP, file)
    else putInode(out, file, inode)
    return Fate.GONE
  }
}
