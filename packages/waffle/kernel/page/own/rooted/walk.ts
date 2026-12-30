/**
 * Where a path leads that must not leave a folder. The kernel's own lookup begins at the root of everything, and `..` and
 * links lead it anywhere. So this goes name by name, as Linux does for `openat2` with `RESOLVE_IN_ROOT` and
 * `RESOLVE_NO_XDEV`: the folder is the root of the path and of every link in it, and no name leads into another volume.
 *
 * The page is root in there. It stays root behind a link only when nobody else can have put that there: the link is root's,
 * and so are all directories on the way to it, which others cannot change. That is so for `/bin`, for example, when it leads
 * to `/usr/bin`. Behind any other link the page is the programs' user, because it can lead to what belongs to the system.
 *
 * Linux looks without a lock and begins again when a name was moved meanwhile. The page has the lock for one change anyway,
 * so it looks and changes in the same hold, and nobody can put a link where a folder was. All of this is for the first half
 * of `Steps.inOneHold`. Answers below zero are errnos, or `BLOCK` when names have to come from the disk.
 *
 * With the core in Rust, that one follows the same rule, see `core/src/rooted.rs`. The page looks with `walk-in-rust.ts` then, and the
 * call that makes a change gets what was found, and does nothing when it finds something else.
 */
import type { Files } from "../../../core.ts"
import {
  FileType,
  newStat,
  Errno as StoreErrno,
  type Stat as StoreStat,
} from "../../../tables/files.ts"
import { USER } from "../../../tables/layout.ts"
import { ModeBit } from "../../../abi/wire.ts"
import { ROOT } from "../files/rights.ts"
import type { Walker } from "./walker.ts"

/** As in the kernel's lookup: how many links one path may have, and how much text in all of them. */
const Most = { LINKS: 40, LINK_TEXT: 16 * 1024 } as const
const HERE = "."
export const UP = ".."
/** Bits of a directory's mode. */
const Mode = {
  /** Not only its owner can change it. */
  WRITABLE_BY_OTHERS: 0o022,
  /** Whoever has both can change its names. The owner's bits come first, then the group's. */
  CHANGE: 0o3,
  OWNER_SHIFT: 6,
  GROUP_SHIFT: 3,
} as const

export const Links = {
  /** One that begins with a slash begins at the folder. */
  FOLLOWED: "followed",
  /** Only those that begin where they are. */
  RELATIVE: "relative",
  NONE: "none",
} as const
export type Links = (typeof Links)[keyof typeof Links]

/** What a caller wants of the last name of a path. */
export const End = {
  /** The file, also behind a link. */
  FILE: "file",
  /** What has the name, also when that is a link. */
  ITSELF: "itself",
  /** The same, to give the name to something else or take it away. */
  NAME: "name",
} as const
export type End = (typeof End)[keyof typeof End]

/** Where paths begin, and what they may do. */
export interface Start {
  /** The row of the folder. */
  readonly row: number
  /** Its number, which does not change. */
  readonly ino: number
  readonly links: Links
  /** For whom the page acts there. */
  readonly user: number
  /** The one that no path may leave. Without it, paths lead from one volume into the next. */
  readonly volume?: number
  /** Only as long as the folder is where it was when the path began. */
  readonly keepsName?: boolean
  /** What `Head.MOVED` was when it was seen there. Only Rust asks for it: TypeScript looks at both in one hold. */
  readonly moved?: number
}
interface Level {
  readonly row: number
  readonly ino: number
  /** Only root can have given anything in it its name. */
  readonly isSafe: boolean
}

type Entries = Pick<Files, "actFor" | "stat" | "pathOf" | "readlink"> & {
  readonly paths: Pick<Files["paths"], "isComputed">
}

export class Walk implements Walker {
  private levels: Level[] = []
  /** The names that are still to come, the next one last. */
  private rest: string[] = []
  private links = 0
  private text = 0
  /** With so many names or more to come, they are those of a link. */
  private linked = Infinity

  readonly found: StoreStat = newStat()
  isThere = false
  directory = 0
  directoryIno = 0
  name = ""
  isOwnName = true
  hasSlash = false
  user = ROOT

  constructor(private readonly files: Entries) {}

  to(from: Start, path: string, end: End): number {
    const errno = this.begin(from, path)
    if (errno < 0) return errno
    for (;;) {
      const step = this.rest.pop()
      if (step === undefined) return this.endInDirectory()
      const answer = this.go(from, step, end)
      if (answer !== undefined) return answer
    }
  }
  /** One name further. Answers nothing while the path goes on. */
  private go(from: Start, step: string, end: End): number | undefined {
    if (step === UP) this.levels.length = Math.max(1, this.levels.length - 1)
    if (step === UP || step === HERE) return undefined
    const isLast = this.rest.length === 0
    const errno = this.look(from, step)
    if (errno === -StoreErrno.NOENT) return isLast ? this.endAt(step, false) : this.missAt(step)
    // A volume begins there, and the name of its place stays.
    if (errno === -StoreErrno.XDEV && isLast && end === End.NAME) return -StoreErrno.BUSY
    if (errno < 0) return errno
    const { found } = this
    const isFollowed = !isLast || end === End.FILE
    if (found.type === FileType.LINK && isFollowed) return this.enterLink(from, step, isLast)
    if (isLast) return this.endAt(step, true)
    if (found.type !== FileType.DIR) return -StoreErrno.NOTDIR
    this.levels.push(levelOf(found, this.level))
    return undefined
  }
  private begin(from: Start, path: string): number {
    const { row, user } = from
    this.rest = stepsOf(path)
    this.links = 0
    this.text = 0
    this.linked = Infinity
    this.name = ""
    this.hasSlash = path.endsWith("/")
    this.actFor(user)
    const errno = this.files.stat(row, HERE, false, this.found)
    this.levels = [levelOf(this.found)]
    return errno
  }
  private actFor(user: number): void {
    this.user = user
    this.files.actFor(user, user)
  }
  private get level(): Level {
    return this.levels.at(-1)!
  }
  /** Finds one name in the directory that the walk has come to. */
  private look({ volume }: Start, name: string): number {
    const { files, found, level } = this
    const errno = files.stat(level.row, name, false, found)
    if (errno < 0 || volume === undefined) return errno
    return found.volume === volume && !files.paths.isComputed(found.row) ? 0 : -StoreErrno.XDEV
  }
  /** The names in the link come next. An errno when it is not followed. */
  private enterLink({ links }: Start, name: string, isLast: boolean): number | undefined {
    if (links === Links.NONE || ++this.links > Most.LINKS) return -StoreErrno.LOOP
    // What the kernel makes up in `/proc` leads to where a process is, whatever the text says.
    if (this.files.paths.isComputed(this.found.row)) return -StoreErrno.ACCES
    const isSafe = this.level.isSafe && this.found.uid === ROOT
    const target = this.files.readlink(this.level.row, name)
    if (typeof target === "number") return target
    this.text += target.length
    if (this.text > Most.LINK_TEXT) return -StoreErrno.LOOP
    if (target.startsWith("/")) {
      if (links === Links.RELATIVE) return -StoreErrno.ACCES
      this.levels.length = 1
    }
    if (isLast && target.endsWith("/")) this.hasSlash = true
    this.linked = Math.min(this.linked, this.rest.length)
    this.rest = this.rest.concat(stepsOf(target))
    if (!isSafe) this.actFor(USER)
    return undefined
  }

  private endAt(name: string, isThere: boolean): number {
    this.directory = this.level.row
    this.directoryIno = this.level.ino
    this.name = name
    this.isOwnName = this.rest.length < this.linked
    this.isThere = isThere
    return this.user
  }
  private missAt(name: string): number {
    this.endAt(name, false)
    return -StoreErrno.NOENT
  }
  private endInDirectory(): number {
    const errno = this.files.stat(this.level.row, HERE, false, this.found)
    return errno < 0 ? errno : this.endAt("", true)
  }

  /** Only Rust looks again. TypeScript has the lock from its look to its change. */
  again(): undefined {
    return undefined
  }
  get goesUp(): boolean {
    return this.rest.includes(UP)
  }
  get step(): string {
    return this.name || HERE
  }
  target(): string | number {
    return this.files.readlink(this.directory, this.step)
  }
  place(): string | number {
    return this.files.pathOf(this.found.row)
  }
  owner(): number {
    const { files, found, user } = this
    const canBePlanted = found.type !== FileType.DIR && found.uid === ROOT && found.nlink > 1
    if (user !== ROOT || !canBePlanted) return user
    const parent = newStat()
    const errno = files.stat(this.directory, HERE, false, parent)
    if (errno < 0) return errno
    return parent.uid !== ROOT || (parent.mode & Mode.WRITABLE_BY_OTHERS) !== 0 ? USER : ROOT
  }
  mayChangeNames(): number {
    const { files, user } = this
    if (user === ROOT) return 0
    const parent = newStat()
    const errno = files.stat(this.directory, HERE, false, parent)
    if (errno < 0) return errno
    const { CHANGE } = Mode
    if (((parent.mode >> shiftFor(user, parent)) & CHANGE) !== CHANGE) return -StoreErrno.ACCES
    // As in `/tmp`, where everybody can make names, and only who owns the file or the directory takes one away.
    const isKept = this.isThere && (parent.mode & ModeBit.STICKY) !== 0
    const isOwners = user === parent.uid || user === this.found.uid
    return isKept && !isOwners ? -StoreErrno.PERM : 0
  }
}

/** `above` is the directory that has this one. */
const levelOf = ({ row, ino, uid, mode }: StoreStat, above?: Level): Level => {
  const isSafe = uid === ROOT && (mode & Mode.WRITABLE_BY_OTHERS) === 0
  return { row, ino, isSafe: isSafe && above?.isSafe !== false }
}

/** Where in a mode the bits for somebody begin. Users have a group of their own with the same number. */
function shiftFor(user: number, { uid, gid }: StoreStat): number {
  if (user === uid) return Mode.OWNER_SHIFT
  return user === gid ? Mode.GROUP_SHIFT : 0
}

/** Its names, the last one first. */
export const stepsOf = (path: string): string[] => path.split("/").filter(Boolean).toReversed()
