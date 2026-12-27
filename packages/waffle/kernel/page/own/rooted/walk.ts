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
 * Rust follows the same rule in the call that makes a change, see `core/src/rooted.rs`. Such a call gets what was found here, and
 * does nothing when it finds something else.
 */
import {
  type AskedPath,
  type Files,
  FileType,
  Head,
  LONGEST_PATH,
  newStat,
  PathHow,
  StoreErrno,
  type StoreStat,
  USER,
} from "../../../core.ts"
import { ModeBit } from "../../../abi/wire.ts"
import { ROOT } from "../files/rights.ts"

/** As in the kernel's lookup: how many links one path may have, and how much text in all of them. */
const Most = { LINKS: 40, LINK_TEXT: 16 * 1024 } as const
const HERE = "."
const UP = ".."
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
}
interface Level {
  readonly row: number
  readonly ino: number
  /** Only root can have given anything in it its name. */
  readonly isSafe: boolean
}

const HOW_LINKS: Readonly<Record<Links, number>> = {
  [Links.FOLLOWED]: 0,
  [Links.RELATIVE]: PathHow.LINKS_RELATIVE,
  [Links.NONE]: PathHow.LINKS_NONE,
}
/** The rule for Rust, in bits of `PathHow`. */
function howOf({ links, user, volume, keepsName }: Start, end: End): number {
  const bits = [
    PathHow.IS_ROOTED,
    HOW_LINKS[links],
    end === End.FILE ? PathHow.FOLLOWED : 0,
    user === ROOT ? 0 : PathHow.AS_USER,
    volume === undefined ? 0 : PathHow.ONE_VOLUME,
    keepsName ? PathHow.KEEPS_NAME : 0,
  ]
  return bits.reduce((all, bit) => all | bit)
}

export class Walk {
  /** What was asked, and what `Head.MOVED` was then. */
  private from: Start | undefined
  private path = ""
  private how = 0
  private moved = 0
  private levels: Level[] = []
  /** The names that are still to come, the next one last. */
  private rest: string[] = []
  private links = 0
  private text = 0
  /** With so many names or more to come, they are those of a link. */
  private linked = Infinity

  /** What the path names, when `isThere`. */
  readonly found: StoreStat = newStat()
  isThere = false
  /** The directory that has it, and its name in there. The name is empty when the path ends in the folder itself or in dots. */
  directory = 0
  directoryIno = 0
  name = ""
  /** The path itself has this name. Otherwise a link on the way says it. */
  isOwnName = true
  /** A slash at the end asks for a directory. */
  hasSlash = false
  /** Root, unless a link on the way can be a program's. Behind that, the page may do what a program may. */
  user = ROOT

  constructor(private readonly files: Files) {}

  /**
   * Follows `path` from the start of `from` on. Links on the way are followed in any case. Answers for whom the page acts
   * there, also when only the last name is missing. When there is no such name earlier, that is `ENOENT`, and `name` says
   * which.
   */
  to(from: Start, path: string, end: End): number {
    this.how = howOf(from, end)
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
    this.from = from
    this.path = path
    this.moved = Atomics.load(this.files.w, Head.MOVED)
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

  /**
   * Has Rust follow the path once more and change what has the name, in one call. That does nothing and answers `EAGAIN` when it
   * finds something else than this walk did, and with `isUnchanged` also when anything about the file has changed. `undefined`
   * when the path is not for a call.
   */
  again(
    call: (path: string, asked: AskedPath) => number | undefined,
    isUnchanged = false,
  ): number | undefined {
    const { directoryIno, from, isOwnName, isThere, moved } = this
    const path = this.upToName()
    if (!from || path.length > LONGEST_PATH || (this.rest.length > 0 && !isOwnName))
      return undefined
    const expected = isThere ? { ...this.found } : undefined
    const seen = isUnchanged ? expected : undefined
    const how = this.how | (isThere ? 0 : PathHow.IS_NEW)
    const rooted = { how, parent: directoryIno, moved }
    return call(path, { from: from.row, expected, unchanged: seen, changed: seen, rooted })
  }
  /** The path as far as the walk has come. */
  private upToName(): string {
    const { path, rest } = this
    if (rest.length === 0) return path || HERE
    return stepsOf(path).slice(rest.length).toReversed().join("/")
  }

  /** Whether the path goes up again after the name that is missing. */
  get goesUp(): boolean {
    return this.rest.includes(UP)
  }
  /** The name for calls that need one: the directory itself is `.`. */
  get step(): string {
    return this.name || HERE
  }
  /**
   * For whom the page may change or read the file that was found. A program can have given a file of the system this name,
   * with a hard link in a directory that it may change.
   */
  owner(): number {
    const { files, found, user } = this
    const canBePlanted = found.type !== FileType.DIR && found.uid === ROOT && found.nlink > 1
    if (user !== ROOT || !canBePlanted) return user
    const parent = newStat()
    const errno = files.stat(this.directory, HERE, false, parent)
    if (errno < 0) return errno
    return parent.uid !== ROOT || (parent.mode & Mode.WRITABLE_BY_OTHERS) !== 0 ? USER : ROOT
  }
  /** For a change that root makes in the end: 0 when `user` could make it too, or an errno. */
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

const stepsOf = (path: string): string[] => path.split("/").filter(Boolean).toReversed()
