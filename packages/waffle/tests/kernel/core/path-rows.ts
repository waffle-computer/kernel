/**
 * Inputs to the page's reference walk. The tests stop changes while reading these rows. Each step
 * scans one directory, even when the directory has no path short enough for a program to open.
 * The walk itself decides what to do with a link, a volume or a missing name.
 */
import { copyOverflow, nameReader } from "../audit/names.ts"
import {
  COMPUTED,
  DentryField as D,
  Errno,
  fileAt,
  FileType,
  HAS_SOURCE,
  Head,
  InodeField as I,
  LONGEST_NAME,
  ModeFlag,
  newStat,
  PERMISSIONS,
  ROOT_INO,
  StoreErrno,
  type StoreStat,
  Time,
  TYPE_SHIFT,
  WORD_BYTES,
} from "../core.ts"
import type { World } from "../world.ts"

const SEARCH = { OWNER: 0o100, GROUP: 0o010, OTHER: 0o001 } as const

export class PathRows {
  readonly w: Int32Array
  readonly at: World["at"]
  private readonly sizes: Float64Array
  private readonly name: (entry: number) => string
  private user = 0

  constructor(private readonly world: World) {
    const { store, at, kernel } = world
    this.w = store
    this.at = at
    this.sizes = new Float64Array(store.buffer, store.byteOffset, store.length / 2)
    this.name = nameReader({ w: store, at, memory: kernel.memory })
  }

  /** Rights needs a whole path as root, including links in earlier components. */
  readonly asRoot = {
    stat: (from: number, path: string, follow: boolean, into: StoreStat): number => {
      if (from !== ROOT_INO) throw new Error(`not an absolute look at ${path}`)
      const seen = this.world.root.stat(path, follow)
      if (typeof seen === "number") return seen
      this.fill(this.world.rowOf(seen), into)
      return 0
    },
    pathOf: (row: number) => this.pathOf(row),
  }
  look(path: string, follow: boolean): StoreStat {
    const stat = newStat()
    const errno = this.asRoot.stat(ROOT_INO, path, follow, stat)
    if (errno !== 0) throw new Error(`${path} isn't there: ${errno}`)
    return stat
  }
  readonly paths = {
    isComputed: (row: number) => row >= COMPUTED || this.hasFlag(row, ModeFlag.NAMES_COMPUTED),
  }
  hasFlag(row: number, flag: ModeFlag): boolean {
    return (this.inode(row, I.MODE) & flag) !== 0
  }
  actFor(uid: number, gid: number): void {
    if (uid !== gid) throw new Error("the walk expects each user in their own group")
    this.user = uid
  }
  maySearch(row: number, user: number): boolean {
    if (user === 0) return true
    const mode = this.inode(row, I.MODE)
    if (this.inode(row, I.UID) === user) return (mode & SEARCH.OWNER) !== 0
    return (mode & (this.inode(row, I.GID) === user ? SEARCH.GROUP : SEARCH.OTHER)) !== 0
  }
  stat(directory: number, name: string, follow: boolean, into: StoreStat): number {
    if (follow || name.includes("/")) throw new Error(`expected a single step: ${name}`)
    if (name !== "." && !this.maySearch(directory, this.user)) return -Errno.ACCES
    if (name.length > LONGEST_NAME) return -StoreErrno.NAMETOOLONG
    const row = name === "." ? directory : this.child(directory, name)
    if (!row) return -Errno.NOENT
    this.fill(row, into)
    return 0
  }
  readlink(directory: number, name: string): string | number {
    const row = this.child(directory, name)
    if (!row) return -Errno.NOENT
    const size = this.size(row)
    const words = new Int32Array(Math.ceil(size / WORD_BYTES))
    copyOverflow(this.w, this.at, this.inode(row, I.DIRECT), words)
    return String.fromCharCode(...new Uint8Array(words.buffer, 0, size))
  }

  /** A directory has one parent and one name. Follow those instead of normalizing the input. */
  pathOf(row: number): string | number {
    const names: string[] = []
    while (row !== ROOT_INO) {
      if (names.length >= this.w[Head.INODE_HIGH]!) throw new Error("cycle in directory parents")
      const parent = this.inode(row, I.PARENT)
      const entry = this.find(parent, (entry) => this.w[entry + D.CHILD] === row)
      if (!entry) return -Errno.NOENT
      names.push(this.name(entry))
      row = parent
    }
    return `/${names.toReversed().join("/")}`
  }
  private child(directory: number, name: string): number {
    const entry = this.find(directory, (entry) => this.name(entry) === name)
    // Mount and unmount replace the child of this very entry.
    return entry ? this.w[entry + D.CHILD]! : 0
  }
  private find(directory: number, matches: (entry: number) => boolean): number {
    let slot = this.inode(directory, I.FIRST)
    for (let left = this.at.dentries; slot > 0; left--) {
      if (!left) throw new Error("cycle in directory entries")
      const entry = this.at.dentry + slot * D.WORDS
      if (matches(entry)) return entry
      slot = this.w[entry + D.NEXT]!
    }
    return 0
  }
  private inode(row: number, field: I): number {
    return this.w[this.at.inode + row * I.WORDS + field]!
  }
  private size(row: number): number {
    return this.sizes[(this.at.inode + row * I.WORDS + I.SIZE) / 2]!
  }
  /** Includes the contents version and the source of an image file, which program stat omits. */
  fill(row: number, into: StoreStat): void {
    const { w, at } = this
    const mode = this.inode(row, I.MODE)
    into.ino = fileAt(w, at, row)
    into.row = row
    into.volume = this.inode(row, I.VOLUME)
    into.mode = mode & PERMISSIONS
    into.type = mode >>> TYPE_SHIFT
    into.uid = this.inode(row, I.UID)
    into.gid = this.inode(row, I.GID)
    into.nlink = this.inode(row, I.NLINK)
    into.size = this.size(row)
    const directory = into.type === FileType.DIR
    const start = at.inode + row * I.WORDS + I.ATIME
    into.times.set(w.subarray(start, start + Time.CONTENTS))
    into.times[Time.CONTENTS] = directory ? 0 : this.inode(row, I.CONTENTS)
    into.times[Time.CONTENTS + 1] = directory ? 0 : this.inode(row, I.CONTENTS + 1)
    into.source.fill(0)
    into.aux = directory ? 0 : this.inode(row, I.AUX)
    if (into.type !== FileType.FILE || !into.aux) return
    copyOverflow(w, at, into.aux, into.source)
    into.aux = HAS_SOURCE
  }
}
