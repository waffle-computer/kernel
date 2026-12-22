/**
 * The five calls in the fastest TypeScript that I know. They work on the shared words directly: no string, no object
 * and no closure per call, the lock only for changes, and in the undo log only words that others rely on.
 *
 * What is rare stays with the general code: long names for new files, emptying a file that has something in it, a file
 * that has to be freed, pipes that close, the own terminal, errors of `open` that depend on the file, and whatever
 * happens while another Worker has the lock.
 */
import { SLOW } from "../../abi/gate.ts"
import { Access, accessOf, ENAMETOOLONG, ENOENT, ENOTDIR, FdFlag, Open, writeNs } from "../../abi/wire.ts"
import { DentryField as D, DiskState, HandleField as H, Head, InodeField as I } from "../../files/src/shared/layout.ts"
import { FileType, OpenFlag } from "../../files/src/store.ts"
import { type CombinedCalls, Device } from "../calls.ts"
import { MaskChange } from "../kernel/kernel.ts"
import { Errno, F, FileKind, G, P, Signal } from "../kernel/layout.ts"
import { At, Of, sameAsLayout } from "./at.ts"
import { type Caller, DupFlag, FOLLOW, type FiveCalls, general, LONGEST_PATH, MASK_BYTES, NO_DISPATCH, STAT_BYTES, StatHas, type Version } from "./five.ts"
import { makePaths, NOT_HERE, Who } from "./paths.ts"

const AT_CWD = -2
const SLASH = 47
/** Bits of the call that a handle remembers. They are the same ones there. */
const HANDLE_FLAGS = Open.CREAT | Open.DIRECTORY | Open.EXCL | Open.TRUNC | Open.PATH
const PERMISSIONS = 0o777
/** Entries of the log for a new description. */
const OPENING = 5
/** The first two places in a directory are `.` and `..`. */
const FIRST_COOKIE = 3
/** As in the last digit of a mode. */
enum May {
  SEARCH = 1,
  WRITE = 2,
  READ = 4,
}
const FILE_BLOCK = 512
const TWO_32 = 0x1_0000_0000
/** Signals 9 and 19 cannot be blocked. The tables have each signal at the bit of its number. */
const NEVER_BLOCKED = (1 << Signal.KILL) | (1 << Signal.STOP)
/** So many changes of the mask may pass before the program has to give way once. */
const MASKS_A_TURN = 256

/** What `stat` answers for one inode, as the program wants it, and for which version of the inode. */
enum Record {
  INO = 24,
  SEQ = 25,
  WORDS = 32,
}
const RECORDS = 512

/** Once in each Worker, see `makePaths`. For tests, `step` runs around every store to the tables. */
function makeCore({ kernel }: CombinedCalls, step?: () => void) {
  const words = kernel.words
  const w = step ? stepped(words, step) : words
  const f = step ? stepped(new Float64Array(words.buffer), step) : new Float64Array(words.buffer)
  /** Its number in the lock. */
  const owner = kernel.worker + 1
  const { who, name, find, parent: parentOf, namedIn, bucketOf, may } = makePaths(words)
  const records = new Int32Array(RECORDS * Record.WORDS)
  const recordView = new DataView(records.buffer)
  const nothing = new Int32Array(new SharedArrayBuffer(4))
  let masks = MASKS_A_TURN
  return { open, dup, close, stat, quickMask }

  /** From here on the first `count` entries of the log are undone if this Worker ends. */
  function mark(count: number): void {
    w[At.HEAD + Head.UNDO] = count
  }
  /** A store that others see before this Worker looks at anything else. */
  function publish(address: number, value: number): void {
    step?.()
    Atomics.store(words, address, value)
    step?.()
  }
  /** A store that others see after all before it and before all after it, on ARM too. */
  function fence(address: number, value: number): void {
    step?.()
    Atomics.store(words, address, value)
    Atomics.load(words, address)
    step?.()
  }

  /** The lock, if nobody has it. */
  function take(): boolean {
    if (Atomics.compareExchange(words, At.HEAD + Head.LOCK, 0, owner) !== 0) return false
    if (w[At.HEAD + Head.RETIRED + owner] === 0) return true
    drop()
    return false
  }
  function drop(): void {
    if ((Atomics.exchange(words, At.HEAD + Head.LOCK, 0) & Of.LOCK_WAITERS) !== 0) Atomics.notify(words, At.HEAD + Head.LOCK, 1)
  }
  /**
   * The change is done. The load looks useless, but without one between `mark` and here a compiler may leave out what
   * `mark` stored, because it is overwritten and this thread never reads it.
   */
  function end(): void {
    if (w[At.HEAD + Head.UNDO] !== 0) w[At.HEAD + Head.UNDO] = 0
    drop()
  }

  /** The directory where a path starts, or -errno. What follows is done for this process. */
  function base(row: number, dirfd: number, first: number): number {
    who[Who.UID] = w[row + P.Uid]!
    who[Who.GID] = w[row + P.Gid]!
    if (first === SLASH) return Of.ROOT
    const file = dirfd === AT_CWD ? w[row + P.Cwd]! : dirfd >= 0 && dirfd < Of.FDS ? w[row + P.Fds + dirfd]! & Of.FD_FILE : 0
    if (file === 0) return -Errno.BADF
    const at = At.FILES + (file - 1) * F.WORDS
    if (w[at + F.Kind]! < FileKind.Regular) return -ENOTDIR
    return w[At.HANDLES + w[at + F.Object]! * H.WORDS + H.INODE]!
  }

  function open(slot: number, view: DataView, limit: number, dirfd: number, dirflags: number, at: number, length: number, oflags: number, rights: number, fdflags: number, mode: number, out: number): number {
    if (at + length > limit || out + 4 > limit || length === 0 || length > LONGEST_PATH) return NOT_HERE
    const row = At.PROCS + slot * P.WORDS
    const dir = base(row, dirfd, view.getUint8(at))
    if (dir < 0) return -dir
    const access = accessOf(rights) | (oflags & Open.WRITE_INTENT ? Access.WRITE : 0)
    const flags = (oflags & HANDLE_FLAGS) | (access & Access.READ ? OpenFlag.READ : 0) | (access & Access.WRITE ? OpenFlag.WRITE : 0)
      | (fdflags & FdFlag.APPEND ? OpenFlag.APPEND : 0) | (dirflags & FOLLOW ? 0 : OpenFlag.NOFOLLOW)
    const fileFlags = (fdflags & Of.FILE_FLAGS) | (access << Of.FILE_ACCESS) | (oflags & Open.PATH ? Of.FILE_PATH_ONLY : 0)
    const fdBits = oflags & Open.CLOEXEC ? Of.FD_CLOEXEC : 0

    const ino = find(view, limit, dir, at, length, dirflags & FOLLOW)
    let fd = NOT_HERE
    if (ino > 0) fd = openKnown(row, ino, access, flags, fileFlags, fdBits)
    else if (ino === -Errno.NOENT && (oflags & Open.CREAT) !== 0) {
      if ((oflags & (Open.DIRECTORY | Open.PATH)) !== 0) return NOT_HERE
      const parent = parentOf(view, limit, dir, at, length)
      if (parent > 0) fd = openNew(row, parent, mode & ~w[row + P.Umask]! & PERMISSIONS, flags, fileFlags, fdBits)
    } else if (ino !== NOT_HERE && (oflags & Open.CREAT) === 0 && hasRoom(row)) return -ino
    if (fd === NOT_HERE) return NOT_HERE
    view.setInt32(out, fd, true)
    return 0
  }
  /** A file that is there. `O_CREAT` changes nothing then, and `O_TRUNC` nothing when it is empty. */
  function openKnown(row: number, ino: number, access: number, flags: number, fileFlags: number, fdBits: number): number {
    const fd = freeFd(row)
    if (fd < 0 || (flags & OpenFlag.EXCL) !== 0 || !take()) return NOT_HERE
    const r = At.INODES + ino * I.WORDS
    const mode = w[r + I.MODE]!
    const aux = mode >>> 16 === FileType.DIR ? 0 : w[r + I.AUX]!
    const kind = kindToOpen(ino, mode, aux, access, flags)
    const file = freeFile()
    const handle = w[At.HEAD + Head.HANDLE_FREE] || w[At.HEAD + Head.HANDLE_HIGH]!
    // The path was looked up without the lock.
    if (kind === FileKind.Free || w[At.HEAD + Head.MOVED] !== who[Who.MOVED] || file < 0 || handle === Of.HANDLES) {
      drop()
      return NOT_HERE
    }
    noteOpening(0, row + P.Fds + fd, file, handle, r + I.OPENS)
    mark(OPENING)
    fillOpening(row + P.Fds + fd, fdBits, file, kind, fileFlags, aux, handle, flags, ino, r + I.OPENS)
    end()
    return fd
  }
  /** Note what a new description changes, from entry `n` of the log on. The other words of a free row mean nothing. */
  function noteOpening(n: number, fdAt: number, file: number, handle: number, opensAt: number): void {
    const log = At.LOG + n * 2
    w[log] = At.HEAD + (w[At.HEAD + Head.HANDLE_FREE] !== 0 ? Head.HANDLE_FREE : Head.HANDLE_HIGH)
    w[log + 1] = handle
    w[log + 2] = At.HANDLES + handle * H.WORDS + H.INODE
    w[log + 3] = 0
    w[log + 4] = opensAt
    w[log + 5] = w[opensAt]!
    w[log + 6] = At.FILES + file * F.WORDS + F.Kind
    w[log + 7] = FileKind.Free
    w[log + 8] = fdAt
    w[log + 9] = 0
  }
  function fillOpening(fdAt: number, fdBits: number, file: number, kind: FileKind, fileFlags: number, aux: number, handle: number, flags: number, ino: number, opensAt: number): void {
    const f = At.FILES + file * F.WORDS
    const h = At.HANDLES + handle * H.WORDS
    if (w[At.HEAD + Head.HANDLE_FREE] !== 0) w[At.HEAD + Head.HANDLE_FREE] = w[h + H.NEXT]!
    else w[At.HEAD + Head.HANDLE_HIGH] = handle + 1
    w[h + H.FLAGS] = flags
    w[h + H.OWNER] = file + 1
    w[h + H.FLOCK] = 0
    w[h + H.DIR_AT] = 0
    w[h + H.POSITION] = 0
    w[h + H.POSITION + 1] = 0
    w[h + H.INODE] = ino
    w[opensAt] = w[opensAt]! + 1
    w[f + F.Refs] = 1
    w[f + F.Flags] = fileFlags
    w[f + F.Object] = handle
    w[f + F.Aux] = aux
    w[f + F.Kind] = kind
    w[fdAt] = (file + 1) | fdBits
    w[G.FileHint] = (file + 1) % Of.FILES
  }
  /** A new file with the name that `parent` read, in that directory. */
  function openNew(row: number, parent: number, permissions: number, flags: number, fileFlags: number, fdBits: number): number {
    const fd = freeFd(row)
    // Reading the clock takes longer than many of the lines below, so not under the lock.
    const now = Date.now()
    if (fd < 0 || !take()) return NOT_HERE
    const p = At.INODES + parent * I.WORDS
    const file = freeFile()
    const handle = w[At.HEAD + Head.HANDLE_FREE] || w[At.HEAD + Head.HANDLE_HIGH]!
    const inodeList = At.HEAD + (w[At.HEAD + Head.INODE_FREE] !== 0 ? Head.INODE_FREE : Head.INODE_HIGH)
    const ino = w[inodeList]!
    const nameList = At.HEAD + (w[At.HEAD + Head.DENTRY_FREE] !== 0 ? Head.DENTRY_FREE : Head.DENTRY_HIGH)
    const d = w[nameList]!
    const isPlace = w[At.HEAD + Head.MOVED] === who[Who.MOVED] && w[p + I.NLINK] !== 0 && may(parent, w[p + I.MODE]!, May.WRITE | May.SEARCH)
    const isRoom = file >= 0 && handle !== Of.HANDLES && ino !== Of.INODES && d !== Of.DENTRIES && w[At.HEAD + Head.FULL] === 0
    if (!isPlace || !isRoom || namedIn(parent) !== 0) {
      drop()
      return NOT_HERE
    }

    const isDurable = w[At.HEAD + Head.DURABLE] !== 0
    const r = At.INODES + ino * I.WORDS
    const n = At.DENTRIES + d * D.WORDS
    const bucket = bucketOf(parent)
    const last = w[p + I.LAST]!
    const link = last === 0 ? p + I.FIRST : At.DENTRIES + last * D.WORDS + D.NEXT
    const names = w[At.HEAD + Head.NAMES]!
    const seq = w[r + I.SEQ]!
    const parentSeq = w[p + I.SEQ]!
    let count = note(OPENING, At.HEAD + Head.NAMES)
    count = note(count, r + I.SEQ)
    count = note(count, p + I.SEQ)
    count = note(count, inodeList)
    count = note(count, r + I.MODE)
    count = note(count, r + I.DIRTY)
    count = note(count, nameList)
    count = note(count, n + D.PARENT)
    count = note(count, n + D.NEXT)
    count = note(count, bucket)
    count = note(count, link)
    count = note(count, p + I.LAST)
    count = note(count, p + I.COOKIE)
    count = note(count, p + I.COUNT)
    count = note(count, p + I.MTIME)
    count = note(count, p + I.MTIME + 1)
    count = note(count, p + I.CTIME)
    count = note(count, p + I.CTIME + 1)
    if (isDurable) {
      count = note(count, p + I.DIRTY)
      count = note(count, At.HEAD + Head.DIRTY_INODES)
      count = note(count, At.HEAD + Head.DIRTY_DENTRIES)
    }
    noteOpening(0, row + P.Fds + fd, file, handle, r + I.OPENS)
    mark(count)
    // Readers wait from here on.
    w[r + I.SEQ] = seq + 1
    w[p + I.SEQ] = parentSeq + 1
    fence(At.HEAD + Head.NAMES, names + 1)

    w[inodeList] = inodeList === At.HEAD + Head.INODE_FREE ? w[r + I.DIRTY]! : ino + 1
    w[r + I.MODE] = (FileType.FILE << 16) | permissions
    w[r + I.UID] = who[Who.UID]!
    w[r + I.GID] = who[Who.GID]!
    w[r + I.NLINK] = 1
    f[(r + I.SIZE) >> 1] = 0
    f[(r + I.ATIME) >> 1] = now
    f[(r + I.MTIME) >> 1] = now
    f[(r + I.CTIME) >> 1] = now
    w[r + I.DIRTY] = 0
    w[r + I.COOKIE] = FIRST_COOKIE
    w[r + I.AUX] = 0

    w[nameList] = nameList === At.HEAD + Head.DENTRY_FREE ? w[n + D.NEXT]! : d + 1
    for (let i = 0; i < Of.INLINE_NAME_WORDS && i < who[Who.NAME_WORDS]!; i++) w[n + D.NAME + i] = name[i]!
    w[n + D.PARENT] = parent
    w[n + D.CHILD] = ino
    w[n + D.HASH] = who[Who.NAME_HASH]!
    w[n + D.LENGTH] = who[Who.NAME_LENGTH]!
    w[n + D.COOKIE] = w[p + I.COOKIE]!
    w[n + D.NEXT] = 0
    w[n + D.PREVIOUS] = last
    w[n + D.DIRTY] = 0
    w[n + D.BUCKET_NEXT] = w[bucket]!
    w[bucket] = d
    w[link] = d
    w[p + I.LAST] = d
    w[p + I.COOKIE] = w[p + I.COOKIE]! + 1
    w[p + I.COUNT] = w[p + I.COUNT]! + 1
    f[(p + I.MTIME) >> 1] = now
    f[(p + I.CTIME) >> 1] = now
    if (isDurable) listForDisk(r, ino, n, d, p, parent)
    fillOpening(row + P.Fds + fd, fdBits, file, FileKind.Regular, fileFlags, 0, handle, flags, ino, r + I.OPENS)

    // From here on it is finished rather than undone.
    fence(At.HEAD + Head.UNDO, -count)
    w[r + I.SEQ] = seq + 2
    w[p + I.SEQ] = parentSeq + 2
    w[At.HEAD + Head.NAMES] = names + 2
    w[At.HEAD + Head.UNDO] = 0
    if (isDurable) tellDisk()
    drop()
    return fd
  }
  /** Entry `n` of the log: what is in `address` now. */
  function note(n: number, address: number): number {
    w[At.LOG + n * 2] = address
    w[At.LOG + n * 2 + 1] = w[address]!
    return n + 1
  }
  /** The order is that of the general code. */
  function listForDisk(r: number, ino: number, n: number, d: number, p: number, parent: number): void {
    w[r + I.DIRTY] = w[At.HEAD + Head.DIRTY_INODES]!
    w[At.HEAD + Head.DIRTY_INODES] = ino
    w[n + D.DIRTY] = w[At.HEAD + Head.DIRTY_DENTRIES]!
    w[At.HEAD + Head.DIRTY_DENTRIES] = d
    if (w[p + I.DIRTY] === 0) {
      w[p + I.DIRTY] = w[At.HEAD + Head.DIRTY_INODES]!
      w[At.HEAD + Head.DIRTY_INODES] = parent
    }
    // Before the change is done: one too many does no harm.
    w[At.HEAD + Head.CHANGES] = w[At.HEAD + Head.CHANGES]! + 1
  }
  function tellDisk(): void {
    const disk = Atomics.load(words, At.HEAD + Head.DISK_IDLE)
    const isFull = w[At.HEAD + Head.DIRTY_PAGE_COUNT]! > w[At.HEAD + Head.PAGES]! >> 2
    if (disk !== DiskState.IDLE && !(disk === DiskState.GATHERING && isFull)) return
    if (Atomics.compareExchange(words, At.HEAD + Head.DISK_IDLE, disk, DiskState.AWAKE) !== disk) return
    Atomics.add(words, At.HEAD + Head.DISK_WAKE, 1)
    Atomics.notify(words, At.HEAD + Head.DISK_WAKE)
  }
  function freeFd(row: number): number {
    const limit = Math.min(Of.FDS, w[row + P.FileLimit]! || Of.FDS)
    for (let fd = 0; fd < limit; fd++) if (w[row + P.Fds + fd] === 0) return fd
    return -1
  }
  /** The free row that the general code would take, or -1 when that one is before the hint. */
  function freeFile(): number {
    for (let file = w[G.FileHint]!; file < Of.FILES; file++) if (w[At.FILES + file * F.WORDS + F.Kind] === FileKind.Free) return file
    return -1
  }
  /** A full table is told before a wrong path. */
  function hasRoom(row: number): boolean {
    return freeFd(row) >= 0 && freeFile() >= 0 && (w[At.HEAD + Head.HANDLE_FREE] !== 0 || w[At.HEAD + Head.HANDLE_HIGH] !== Of.HANDLES)
  }
  /** What a descriptor for this inode is, or `Free` when the general code has to look. */
  function kindToOpen(ino: number, mode: number, aux: number, access: number, flags: number): FileKind {
    const type = mode >>> 16
    const isPathOnly = (flags & OpenFlag.PATH) !== 0
    const isWriting = (access & Access.WRITE) !== 0
    if (!isPathOnly && !may(ino, mode, (access & Access.READ ? May.READ : 0) | (isWriting ? May.WRITE : 0))) return FileKind.Free
    if ((flags & OpenFlag.TRUNC) !== 0 && (!isWriting || f[(At.INODES + ino * I.WORDS + I.SIZE) >> 1] !== 0)) return FileKind.Free
    if (type === FileType.DIR) return isWriting || (flags & OpenFlag.CREAT) !== 0 ? FileKind.Free : FileKind.Directory
    if ((flags & OpenFlag.DIRECTORY) !== 0) return FileKind.Free
    if (type === FileType.CHAR) return aux === Device.TTY && !isPathOnly ? FileKind.Free : FileKind.Device
    if (type !== FileType.FILE) return FileKind.Free
    if (aux === 0) return FileKind.Regular
    return isWriting ? FileKind.Free : FileKind.Image
  }

  function dup(slot: number, fd: number, target: number, flags: number): number {
    const fds = At.PROCS + slot * P.WORDS + P.Fds
    const file = fd >= 0 && fd < Of.FDS ? w[fds + fd]! & Of.FD_FILE : 0
    const limit = Math.min(Of.FDS, w[fds - P.Fds + P.FileLimit]! || Of.FDS)
    if (file === 0 || target < 0 || target >= limit) return NOT_HERE
    const exact = (flags & DupFlag.EXACT) !== 0
    if (!exact) while (target < limit && w[fds + target] !== 0) target++
    if (target === limit || (exact && target === fd)) return NOT_HERE
    const old = w[fds + target]!
    if (!take()) return NOT_HERE
    const word = file | (flags & DupFlag.CLOEXEC ? Of.FD_CLOEXEC : 0)
    const refs = At.FILES + (file - 1) * F.WORDS + F.Refs
    const oldRefs = At.FILES + ((old & Of.FD_FILE) - 1) * F.WORDS + F.Refs
    if (old !== 0 && w[oldRefs] === 1) {
      drop()
      return NOT_HERE
    }
    w[At.LOG] = fds + target
    w[At.LOG + 1] = old
    w[At.LOG + 2] = refs
    w[At.LOG + 3] = w[refs]!
    if (old === 0) {
      mark(2)
      w[refs] = w[refs]! + 1
      w[fds + target] = word
      end()
      return target
    }
    w[At.LOG + 4] = oldRefs
    w[At.LOG + 5] = w[oldRefs]!
    mark(3)
    // Both may be the same file.
    w[refs] = w[refs]! + 1
    w[oldRefs] = w[oldRefs]! - 1
    w[fds + target] = word
    end()
    return target
  }

  function close(slot: number, fd: number): number {
    const at = At.PROCS + slot * P.WORDS + P.Fds + fd
    const word = fd >= 0 && fd < Of.FDS ? w[at]! : 0
    if (word === 0) return Errno.BADF
    if (!take()) return NOT_HERE
    const file = (word & Of.FD_FILE) - 1
    const f = At.FILES + file * F.WORDS
    const refs = w[f + F.Refs]!
    w[At.LOG] = at
    w[At.LOG + 1] = word
    w[At.LOG + 2] = f + F.Refs
    w[At.LOG + 3] = refs
    if (refs > 1) {
      mark(2)
      w[at] = 0
      w[f + F.Refs] = refs - 1
      end()
      return 0
    }
    const kind = w[f + F.Kind]!
    const handle = w[f + F.Object]!
    const h = At.HANDLES + handle * H.WORDS
    const r = At.INODES + w[h + H.INODE]! * I.WORDS
    const opens = w[r + I.OPENS]!
    if (kind < FileKind.Regular || w[h + H.FLOCK] !== 0 || (opens === 1 && w[r + I.NLINK] === 0)) {
      drop()
      return NOT_HERE
    }
    const free = w[At.HEAD + Head.HANDLE_FREE]!
    w[At.LOG + 4] = f + F.Kind
    w[At.LOG + 5] = kind
    w[At.LOG + 6] = h + H.INODE
    w[At.LOG + 7] = w[h + H.INODE]!
    w[At.LOG + 8] = At.HEAD + Head.HANDLE_FREE
    w[At.LOG + 9] = free
    w[At.LOG + 10] = r + I.OPENS
    w[At.LOG + 11] = opens
    mark(6)
    w[at] = 0
    w[f + F.Refs] = 0
    w[f + F.Kind] = FileKind.Free
    w[h + H.INODE] = 0
    w[h + H.NEXT] = free
    w[At.HEAD + Head.HANDLE_FREE] = handle
    w[r + I.OPENS] = opens - 1
    w[G.FileHint] = file
    end()
    return 0
  }

  function stat(slot: number, view: DataView, limit: number, dirfd: number, flags: number, at: number, length: number, out: number, size: number): number {
    if (size !== STAT_BYTES || at + length > limit || out + STAT_BYTES > limit) return NOT_HERE
    if (length === 0) return ENOENT
    if (length > LONGEST_PATH) return ENAMETOOLONG
    const dir = base(At.PROCS + slot * P.WORDS, dirfd, view.getUint8(at))
    if (dir < 0) return -dir
    const ino = find(view, limit, dir, at, length, flags & FOLLOW)
    if (ino < 0) return ino === NOT_HERE ? NOT_HERE : -ino
    const record = (ino % RECORDS) * Record.WORDS
    // An inode that was freed and used again has another version too.
    const isKnown = records[record + Record.INO] === ino && records[record + Record.SEQ] === w[At.INODES + ino * I.WORDS + I.SEQ]
    if (!isKnown && !read(ino, record)) return NOT_HERE
    // Without a loop this takes a third of the time in Firefox and WebKit, and the same in Chromium.
    view.setInt32(out, records[record]!, true)
    view.setInt32(out + 4, records[record + 1]!, true)
    view.setInt32(out + 8, records[record + 2]!, true)
    view.setInt32(out + 12, records[record + 3]!, true)
    view.setInt32(out + 16, records[record + 4]!, true)
    view.setInt32(out + 20, records[record + 5]!, true)
    view.setInt32(out + 24, records[record + 6]!, true)
    view.setInt32(out + 28, records[record + 7]!, true)
    view.setInt32(out + 32, records[record + 8]!, true)
    view.setInt32(out + 36, records[record + 9]!, true)
    view.setInt32(out + 40, records[record + 10]!, true)
    view.setInt32(out + 44, records[record + 11]!, true)
    view.setInt32(out + 48, records[record + 12]!, true)
    view.setInt32(out + 52, records[record + 13]!, true)
    view.setInt32(out + 56, records[record + 14]!, true)
    view.setInt32(out + 60, records[record + 15]!, true)
    view.setInt32(out + 64, records[record + 16]!, true)
    view.setInt32(out + 68, records[record + 17]!, true)
    view.setInt32(out + 72, records[record + 18]!, true)
    view.setInt32(out + 76, records[record + 19]!, true)
    view.setInt32(out + 80, records[record + 20]!, true)
    view.setInt32(out + 84, records[record + 21]!, true)
    view.setInt32(out + 88, records[record + 22]!, true)
    view.setInt32(out + 92, records[record + 23]!, true)
    return 0
  }
  /** Fill a record from the tables. False when the inode or its name changed meanwhile. */
  function read(ino: number, record: number): boolean {
    const r = At.INODES + ino * I.WORDS
    const before = Atomics.load(words, r + I.SEQ)
    const mode = w[r + I.MODE]!
    const type = mode >>> 16
    const size = f[(r + I.SIZE) >> 1]!
    const rdev = type === FileType.CHAR ? w[r + I.AUX]! : 0
    const blocks = Math.ceil(size / FILE_BLOCK)
    const at = record * 4
    records[record + Record.INO] = 0
    records[record] = 1
    records[record + 1] = 0
    records[record + 2] = ino
    records[record + 3] = 0
    records[record + 4] = type
    records[record + 5] = 0
    records[record + 6] = w[r + I.NLINK]!
    records[record + 7] = 0
    records[record + 8] = size % TWO_32
    records[record + 9] = Math.floor(size / TWO_32)
    writeNs(recordView, at + 40, f[(r + I.ATIME) >> 1]!)
    writeNs(recordView, at + 48, f[(r + I.MTIME) >> 1]!)
    writeNs(recordView, at + 56, f[(r + I.CTIME) >> 1]!)
    records[record + 16] = StatHas.MODE | StatHas.OWNER | StatHas.BLOCKS | (rdev !== 0 ? StatHas.RDEV : 0)
    records[record + 17] = mode & 0xffff
    records[record + 18] = w[r + I.UID]!
    records[record + 19] = w[r + I.GID]!
    records[record + 20] = blocks % TWO_32
    records[record + 21] = Math.floor(blocks / TWO_32)
    records[record + 22] = rdev
    records[record + 23] = 0
    // The plain loads above must not move below the next one.
    Atomics.store(nothing, 0, 0)
    if ((before & 1) !== 0 || mode === 0 || Atomics.load(words, r + I.SEQ) !== before || w[At.HEAD + Head.MOVED] !== who[Who.MOVED]) return false
    records[record + Record.INO] = ino
    records[record + Record.SEQ] = before
    return true
  }
  /**
   * Whether somebody may have looked at the mask before it changed, and end the process for it. The lock comes first: who
   * has given it back has written `Kill` before.
   */
  function isSending(row: number): boolean {
    return Atomics.load(words, At.HEAD + Head.LOCK) !== 0 || Atomics.load(words, row + P.Kill) !== 0
  }
  /**
   * Only this Worker changes the mask of this process, so it needs no lock. Whoever sends a signal has the lock from its
   * look at the mask until it has written down what follows, in `Pending` or in `Kill`. This stores the mask first and
   * looks then, so that one of them sees the other.
   */
  function quickMask(slot: number, view: DataView, limit: number, how: number, set: number, old: number): number {
    const row = At.PROCS + slot * P.WORDS
    if (--masks <= 0 || w[row + P.Kill] !== 0) {
      masks = MASKS_A_TURN
      return SLOW
    }
    if (set + MASK_BYTES > limit || old + MASK_BYTES > limit) return SLOW
    const change = how & ~NO_DISPATCH
    const blocked = w[row + P.Blocked]!
    let next = blocked
    if (set !== 0) {
      const wanted = view.getInt32(set, true) << 1
      if (change === MaskChange.Block) next = blocked | wanted
      else if (change === MaskChange.Unblock) next = blocked & ~wanted
      else if (change === MaskChange.Set) next = wanted
      else return SLOW
      next &= ~NEVER_BLOCKED
    }
    if ((w[row + P.Pending]! & ~next) !== 0) return SLOW
    if (next !== blocked) {
      publish(row + P.Blocked, next)
      const letsIn = (blocked & ~next) !== 0
      const holdsBack = (next & ~blocked) !== 0
      if ((letsIn && (Atomics.load(words, row + P.Pending) & ~next) !== 0) || (holdsBack && isSending(row))) {
        publish(row + P.Blocked, blocked)
        return SLOW
      }
    }
    if (old !== 0) {
      view.setInt32(old, blocked >>> 1, true)
      view.setInt32(old + 4, 0, true)
    }
    return 0
  }
}

/** The same array, but `step` runs around every store. */
function stepped<Numbers extends Int32Array | Float64Array>(numbers: Numbers, step: () => void): Numbers {
  return new Proxy(numbers, {
    get: (target, key) => Reflect.get(target, key),
    set(target, key, value) {
      step()
      Reflect.set(target, key, value)
      step()
      return true
    },
  })
}

export const fast: Version = {
  name: "ts",
  start(calls, step) {
    sameAsLayout()
    const core = makeCore(calls, step)
    const rest = general.start(calls, step)
    return (caller) => callsOf(core, caller, rest(caller))
  },
}
function callsOf(core: ReturnType<typeof makeCore>, { seat, guest }: Caller, rest: FiveCalls): FiveCalls {
  return {
    open(dirfd, dirflags, path, length, oflags, rights, fdflags, mode, out) {
      const result = core.open(seat.proc.slot, guest.view, guest.bytes.length, dirfd, dirflags, path >>> 0, length >>> 0, oflags, rights, fdflags, mode, out >>> 0)
      return result === NOT_HERE ? rest.open(dirfd, dirflags, path, length, oflags, rights, fdflags, mode, out) : result
    },
    dup(fd, target, flags) {
      const result = core.dup(seat.proc.slot, fd, target, flags)
      return result === NOT_HERE ? rest.dup(fd, target, flags) : result
    },
    close(fd) {
      const result = core.close(seat.proc.slot, fd)
      return result === NOT_HERE ? rest.close(fd) : result
    },
    stat(dirfd, flags, path, length, out, size) {
      const result = core.stat(seat.proc.slot, guest.view, guest.bytes.length, dirfd, flags, path >>> 0, length >>> 0, out >>> 0, size)
      return result === NOT_HERE ? rest.stat(dirfd, flags, path, length, out, size) : result
    },
    mask: rest.mask,
    quickMask: (how, set, old) => core.quickMask(seat.proc.slot, guest.view, guest.bytes.length, how, set >>> 0, old >>> 0),
  }
}
