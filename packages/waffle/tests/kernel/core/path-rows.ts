/**
 * Inputs to the page's reference walk. The tests stop changes while reading these rows. Each step
 * scans one directory, even when the directory has no path short enough for a program to open.
 * The walk itself decides what to do with a link, a volume or a missing name.
 */
import { FileRows } from "./file-rows.ts"
import {
  Absent,
  COMPUTED,
  DentryField as D,
  Head,
  InodeField as I,
  LONGEST_NAME,
  ModeFlag,
  MountField,
  MountState,
} from "../../../kernel/tables/store.ts"
import { mountRow, volumesOf } from "../../../kernel/tables/mounts.ts"
import { Errno } from "../../../kernel/tables/layout.ts"
import { TYPE_SHIFT } from "../../../store/log/records.ts"
import {
  FileType,
  newStat,
  ROOT_INO,
  Errno as StoreErrno,
  type Stat as StoreStat,
} from "../../../kernel/tables/files.ts"
import type { World } from "../world.ts"

/**
 * Whether the directory in this row is the top of a mounted volume, or has one below it. By the rows and not by the paths, because a
 * volume can hide a directory that has the same path as one of its own.
 */
export function hasVolumes({ at, w }: Pick<FileRows, "at" | "w">, row: number): boolean {
  const parentOf = (directory: number): number => w[at.inode + directory * I.WORDS + I.PARENT]!
  const isIn = (volume: number): boolean => {
    let directory = w[mountRow(volume) + MountField.ROOT]!
    while (directory !== row && directory !== ROOT_INO) directory = parentOf(directory)
    return directory === row
  }
  // The top of one that is ending still says where it was, but no name leads there.
  const isMounted = (volume: number): boolean =>
    w[mountRow(volume) + MountField.STATE] === MountState.MOUNTED
  return volumesOf(w).filter(isMounted).some(isIn)
}

const SEARCH = { OWNER: 0o100, GROUP: 0o010, OTHER: 0o001 } as const

export class PathRows extends FileRows {
  private user = 0

  constructor(private readonly world: World) {
    super({ w: world.store, at: world.at, memory: world.kernel.memory })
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
    isComputed: (row: number) => row >= COMPUTED || this.hasComputedNames(row),
  }
  /** On a file the same bit says something else. */
  private hasComputedNames(row: number): boolean {
    const isDirectory = this.inode(row, I.MODE) >>> TYPE_SHIFT === FileType.DIR
    return isDirectory && this.hasFlag(row, ModeFlag.NAMES_COMPUTED)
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
    return this.linkText(row)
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
    for (const entry of this.entries(directory)) if (matches(entry)) return entry
    if (this.inode(directory, I.ABSENT) === Absent.ALL || this.inode(directory, I.AWAY_COUNT) > 0)
      throw new Error(`names of directory ${directory} not loaded`)
    return 0
  }
}
