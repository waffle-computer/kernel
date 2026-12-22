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
import { NOT_HERE, Paths } from "./paths.ts"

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
  WORDS_FOR_PROGRAM = 24,
  INO = 24,
  SEQ = 25,
  WORDS = 32,
}
const RECORDS = 512

class Core {
  private readonly w: Int32Array
  private readonly f: Float64Array
  private readonly paths: Paths
  /** Its number in the lock. */
  private readonly owner: number
  private readonly records = new Int32Array(RECORDS * Record.WORDS)
  private readonly recordView = new DataView(this.records.buffer)
  private readonly fence = new Int32Array(new SharedArrayBuffer(4))
  private masks = MASKS_A_TURN

  constructor(calls: CombinedCalls) {
    this.w = calls.kernel.words
    this.f = new Float64Array(this.w.buffer)
    this.owner = calls.kernel.worker + 1
    this.paths = new Paths(this.w)
  }

  /** Every store to the tables of a change, so that a test can stop at each. */
  protected put(address: number, value: number): void {
    this.w[address] = value
  }
  protected putDouble(address: number, value: number): void {
    this.f[address >> 1] = value
  }
  /** Before every store that follows. */
  protected putNow(address: number, value: number): void {
    Atomics.store(this.w, address, value)
    Atomics.load(this.w, address)
  }
  /** From here on the first `count` words of the log are undone if this Worker ends. */
  protected mark(count: number): void {
    // Atomic, so that no engine leaves it out because the count is overwritten soon.
    Atomics.store(this.w, At.HEAD + Head.UNDO, count)
  }

  /** The lock, if nobody has it. */
  private take(): boolean {
    const { w, owner } = this
    if (Atomics.compareExchange(w, At.HEAD + Head.LOCK, 0, owner) !== 0) return false
    if (w[At.HEAD + Head.RETIRED + owner] === 0) return true
    this.drop()
    return false
  }
  private drop(): void {
    if ((Atomics.exchange(this.w, At.HEAD + Head.LOCK, 0) & Of.LOCK_WAITERS) !== 0) Atomics.notify(this.w, At.HEAD + Head.LOCK, 1)
  }
  /** The change is done. */
  private end(): void {
    this.put(At.HEAD + Head.UNDO, 0)
    this.drop()
  }

  /** The directory where a path starts, or -errno. What follows is done for this process. */
  private base(row: number, dirfd: number, first: number): number {
    const { w, paths } = this
    paths.uid = w[row + P.Uid]!
    paths.gid = w[row + P.Gid]!
    if (first === SLASH) return Of.ROOT
    const file = dirfd === AT_CWD ? w[row + P.Cwd]! : dirfd >= 0 && dirfd < Of.FDS ? w[row + P.Fds + dirfd]! & Of.FD_FILE : 0
    if (file === 0) return -Errno.BADF
    const at = At.FILES + (file - 1) * F.WORDS
    if (w[at + F.Kind]! < FileKind.Regular) return -ENOTDIR
    return w[At.HANDLES + w[at + F.Object]! * H.WORDS + H.INODE]!
  }

  open(slot: number, view: DataView, limit: number, dirfd: number, dirflags: number, at: number, length: number, oflags: number, rights: number, fdflags: number, mode: number, out: number): number {
    if (at + length > limit || out + 4 > limit || length === 0 || length > LONGEST_PATH) return NOT_HERE
    const { w, paths } = this
    const row = At.PROCS + slot * P.WORDS
    const dir = this.base(row, dirfd, view.getUint8(at))
    if (dir < 0) return -dir
    const access = accessOf(rights) | (oflags & Open.WRITE_INTENT ? Access.WRITE : 0)
    const flags = (oflags & HANDLE_FLAGS) | (access & Access.READ ? OpenFlag.READ : 0) | (access & Access.WRITE ? OpenFlag.WRITE : 0)
      | (fdflags & FdFlag.APPEND ? OpenFlag.APPEND : 0) | (dirflags & FOLLOW ? 0 : OpenFlag.NOFOLLOW)
    const fileFlags = (fdflags & Of.FILE_FLAGS) | (access << Of.FILE_ACCESS) | (oflags & Open.PATH ? Of.FILE_PATH_ONLY : 0)
    const fdBits = oflags & Open.CLOEXEC ? Of.FD_CLOEXEC : 0

    const ino = paths.find(view, limit, dir, at, length, dirflags & FOLLOW)
    let fd = NOT_HERE
    if (ino > 0) fd = this.openKnown(row, ino, access, flags, fileFlags, fdBits)
    else if (ino === -Errno.NOENT && (oflags & Open.CREAT) !== 0) {
      if ((oflags & (Open.DIRECTORY | Open.PATH)) !== 0) return NOT_HERE
      const parent = paths.parent(view, limit, dir, at, length)
      if (parent > 0) fd = this.openNew(row, parent, mode & ~w[row + P.Umask]! & PERMISSIONS, flags, fileFlags, fdBits)
    } else if (ino !== NOT_HERE && (oflags & Open.CREAT) === 0 && this.hasRoom(row)) return -ino
    if (fd === NOT_HERE) return NOT_HERE
    view.setInt32(out, fd, true)
    return 0
  }
  /** A file that is there. `O_CREAT` changes nothing then, and `O_TRUNC` nothing when it is empty. */
  private openKnown(row: number, ino: number, access: number, flags: number, fileFlags: number, fdBits: number): number {
    const { w } = this
    const fd = this.freeFd(row)
    if (fd < 0 || (flags & OpenFlag.EXCL) !== 0 || !this.take()) return NOT_HERE
    const r = At.INODES + ino * I.WORDS
    const mode = w[r + I.MODE]!
    const aux = mode >>> 16 === FileType.DIR ? 0 : w[r + I.AUX]!
    const kind = this.kindToOpen(ino, mode, aux, access, flags)
    const file = this.freeFile()
    const handle = w[At.HEAD + Head.HANDLE_FREE] || w[At.HEAD + Head.HANDLE_HIGH]!
    // The path was looked up without the lock.
    if (kind === FileKind.Free || w[At.HEAD + Head.MOVED] !== this.paths.moved || file < 0 || handle === Of.HANDLES) {
      this.drop()
      return NOT_HERE
    }
    this.noteOpening(0, row + P.Fds + fd, file, handle, r + I.OPENS)
    this.mark(OPENING)
    this.fillOpening(row + P.Fds + fd, fdBits, file, kind, fileFlags, aux, handle, flags, ino, r + I.OPENS)
    this.end()
    return fd
  }
  /** Note what a new description changes, from entry `n` of the log on. The other words of a free row mean nothing. */
  private noteOpening(n: number, fdAt: number, file: number, handle: number, opensAt: number): void {
    const { w } = this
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
  private fillOpening(fdAt: number, fdBits: number, file: number, kind: FileKind, fileFlags: number, aux: number, handle: number, flags: number, ino: number, opensAt: number): void {
    const { w } = this
    const f = At.FILES + file * F.WORDS
    const h = At.HANDLES + handle * H.WORDS
    if (w[At.HEAD + Head.HANDLE_FREE] !== 0) this.put(At.HEAD + Head.HANDLE_FREE, w[h + H.NEXT]!)
    else this.put(At.HEAD + Head.HANDLE_HIGH, handle + 1)
    this.put(h + H.FLAGS, flags)
    this.put(h + H.OWNER, file + 1)
    this.put(h + H.FLOCK, 0)
    this.put(h + H.DIR_AT, 0)
    this.put(h + H.POSITION, 0)
    this.put(h + H.POSITION + 1, 0)
    this.put(h + H.INODE, ino)
    this.put(opensAt, w[opensAt]! + 1)
    this.put(f + F.Refs, 1)
    this.put(f + F.Flags, fileFlags)
    this.put(f + F.Object, handle)
    this.put(f + F.Aux, aux)
    this.put(f + F.Kind, kind)
    this.put(fdAt, (file + 1) | fdBits)
    this.put(G.FileHint, (file + 1) % Of.FILES)
  }
  /** A new file with the name that `paths.parent` read, in that directory. */
  private openNew(row: number, parent: number, permissions: number, flags: number, fileFlags: number, fdBits: number): number {
    const { w, f, paths } = this
    const fd = this.freeFd(row)
    if (fd < 0 || !this.take()) return NOT_HERE
    const p = At.INODES + parent * I.WORDS
    const file = this.freeFile()
    const handle = w[At.HEAD + Head.HANDLE_FREE] || w[At.HEAD + Head.HANDLE_HIGH]!
    const inodeList = At.HEAD + (w[At.HEAD + Head.INODE_FREE] !== 0 ? Head.INODE_FREE : Head.INODE_HIGH)
    const ino = w[inodeList]!
    const nameList = At.HEAD + (w[At.HEAD + Head.DENTRY_FREE] !== 0 ? Head.DENTRY_FREE : Head.DENTRY_HIGH)
    const d = w[nameList]!
    const isPlace = w[At.HEAD + Head.MOVED] === paths.moved && w[p + I.NLINK] !== 0 && paths.may(parent, w[p + I.MODE]!, May.WRITE | May.SEARCH)
    const isRoom = file >= 0 && handle !== Of.HANDLES && ino !== Of.INODES && d !== Of.DENTRIES && w[At.HEAD + Head.FULL] === 0
    if (!isPlace || !isRoom || paths.namedIn(parent) !== 0) {
      this.drop()
      return NOT_HERE
    }

    const isDurable = w[At.HEAD + Head.DURABLE] !== 0
    const r = At.INODES + ino * I.WORDS
    const n = At.DENTRIES + d * D.WORDS
    const bucket = paths.bucketOf(parent)
    const last = w[p + I.LAST]!
    const link = last === 0 ? p + I.FIRST : At.DENTRIES + last * D.WORDS + D.NEXT
    const names = w[At.HEAD + Head.NAMES]!
    const seq = w[r + I.SEQ]!
    const parentSeq = w[p + I.SEQ]!
    let count = this.note(OPENING, At.HEAD + Head.NAMES)
    count = this.note(count, r + I.SEQ)
    count = this.note(count, p + I.SEQ)
    count = this.note(count, inodeList)
    count = this.note(count, r + I.MODE)
    count = this.note(count, r + I.DIRTY)
    count = this.note(count, nameList)
    count = this.note(count, n + D.PARENT)
    count = this.note(count, n + D.NEXT)
    count = this.note(count, bucket)
    count = this.note(count, link)
    count = this.note(count, p + I.LAST)
    count = this.note(count, p + I.COOKIE)
    count = this.note(count, p + I.COUNT)
    count = this.note(count, p + I.MTIME)
    count = this.note(count, p + I.MTIME + 1)
    count = this.note(count, p + I.CTIME)
    count = this.note(count, p + I.CTIME + 1)
    if (isDurable) {
      count = this.note(count, p + I.DIRTY)
      count = this.note(count, At.HEAD + Head.DIRTY_INODES)
      count = this.note(count, At.HEAD + Head.DIRTY_DENTRIES)
    }
    this.noteOpening(0, row + P.Fds + fd, file, handle, r + I.OPENS)
    this.mark(count)
    // Readers wait from here on. The atomic pair keeps what follows behind all three, on ARM too.
    this.put(r + I.SEQ, seq + 1)
    this.put(p + I.SEQ, parentSeq + 1)
    this.putNow(At.HEAD + Head.NAMES, names + 1)

    const now = Date.now()
    this.put(inodeList, inodeList === At.HEAD + Head.INODE_FREE ? w[r + I.DIRTY]! : ino + 1)
    this.put(r + I.MODE, (FileType.FILE << 16) | permissions)
    this.put(r + I.UID, paths.uid)
    this.put(r + I.GID, paths.gid)
    this.put(r + I.NLINK, 1)
    this.putDouble(r + I.SIZE, 0)
    this.putDouble(r + I.ATIME, now)
    this.putDouble(r + I.MTIME, now)
    this.putDouble(r + I.CTIME, now)
    this.put(r + I.DIRTY, 0)
    this.put(r + I.COOKIE, FIRST_COOKIE)
    this.put(r + I.AUX, 0)

    this.put(nameList, nameList === At.HEAD + Head.DENTRY_FREE ? w[n + D.NEXT]! : d + 1)
    for (let i = 0; i < Of.INLINE_NAME_WORDS && i < paths.nameWords; i++) this.put(n + D.NAME + i, paths.name[i]!)
    this.put(n + D.PARENT, parent)
    this.put(n + D.CHILD, ino)
    this.put(n + D.HASH, paths.nameHash)
    this.put(n + D.LENGTH, paths.nameLength)
    this.put(n + D.COOKIE, w[p + I.COOKIE]!)
    this.put(n + D.NEXT, 0)
    this.put(n + D.PREVIOUS, last)
    this.put(n + D.DIRTY, 0)
    this.put(n + D.BUCKET_NEXT, w[bucket]!)
    this.put(bucket, d)
    this.put(link, d)
    this.put(p + I.LAST, d)
    this.put(p + I.COOKIE, w[p + I.COOKIE]! + 1)
    this.put(p + I.COUNT, w[p + I.COUNT]! + 1)
    this.putDouble(p + I.MTIME, now)
    this.putDouble(p + I.CTIME, now)
    if (isDurable) this.listForDisk(r, ino, n, d, p, parent)
    this.fillOpening(row + P.Fds + fd, fdBits, file, FileKind.Regular, fileFlags, 0, handle, flags, ino, r + I.OPENS)

    // From here on it is finished rather than undone. The atomic load keeps the three behind everything above.
    this.mark(-count)
    Atomics.load(w, At.HEAD + Head.UNDO)
    this.put(r + I.SEQ, seq + 2)
    this.put(p + I.SEQ, parentSeq + 2)
    this.put(At.HEAD + Head.NAMES, names + 2)
    this.put(At.HEAD + Head.UNDO, 0)
    if (isDurable) this.tellDisk()
    this.drop()
    return fd
  }
  /** Entry `n` of the log: what is in `address` now. */
  private note(n: number, address: number): number {
    const { w } = this
    w[At.LOG + n * 2] = address
    w[At.LOG + n * 2 + 1] = w[address]!
    return n + 1
  }
  /** The order is that of the general code. */
  private listForDisk(r: number, ino: number, n: number, d: number, p: number, parent: number): void {
    const { w } = this
    this.put(r + I.DIRTY, w[At.HEAD + Head.DIRTY_INODES]!)
    this.put(At.HEAD + Head.DIRTY_INODES, ino)
    this.put(n + D.DIRTY, w[At.HEAD + Head.DIRTY_DENTRIES]!)
    this.put(At.HEAD + Head.DIRTY_DENTRIES, d)
    if (w[p + I.DIRTY] === 0) {
      this.put(p + I.DIRTY, w[At.HEAD + Head.DIRTY_INODES]!)
      this.put(At.HEAD + Head.DIRTY_INODES, parent)
    }
    // Before the change is done: one too many does no harm.
    this.put(At.HEAD + Head.CHANGES, w[At.HEAD + Head.CHANGES]! + 1)
  }
  private tellDisk(): void {
    const { w } = this
    const disk = Atomics.load(w, At.HEAD + Head.DISK_IDLE)
    const isFull = w[At.HEAD + Head.DIRTY_PAGE_COUNT]! > w[At.HEAD + Head.PAGES]! >> 2
    if (disk !== DiskState.IDLE && !(disk === DiskState.GATHERING && isFull)) return
    if (Atomics.compareExchange(w, At.HEAD + Head.DISK_IDLE, disk, DiskState.AWAKE) !== disk) return
    Atomics.add(w, At.HEAD + Head.DISK_WAKE, 1)
    Atomics.notify(w, At.HEAD + Head.DISK_WAKE)
  }
  private freeFd(row: number): number {
    const { w } = this
    const limit = Math.min(Of.FDS, w[row + P.FileLimit]! || Of.FDS)
    for (let fd = 0; fd < limit; fd++) if (w[row + P.Fds + fd] === 0) return fd
    return -1
  }
  /** The free row that the general code would take, or -1 when that one is before the hint. */
  private freeFile(): number {
    const { w } = this
    for (let file = w[G.FileHint]!; file < Of.FILES; file++) if (w[At.FILES + file * F.WORDS + F.Kind] === FileKind.Free) return file
    return -1
  }
  /** A full table is told before a wrong path. */
  private hasRoom(row: number): boolean {
    const { w } = this
    return this.freeFd(row) >= 0 && this.freeFile() >= 0 && (w[At.HEAD + Head.HANDLE_FREE] !== 0 || w[At.HEAD + Head.HANDLE_HIGH] !== Of.HANDLES)
  }
  /** What a descriptor for this inode is, or `Free` when the general code has to look. */
  private kindToOpen(ino: number, mode: number, aux: number, access: number, flags: number): FileKind {
    const type = mode >>> 16
    const isPathOnly = (flags & OpenFlag.PATH) !== 0
    const isWriting = (access & Access.WRITE) !== 0
    if (!isPathOnly && !this.paths.may(ino, mode, (access & Access.READ ? May.READ : 0) | (isWriting ? May.WRITE : 0))) return FileKind.Free
    if ((flags & OpenFlag.TRUNC) !== 0 && (!isWriting || this.f[(At.INODES + ino * I.WORDS + I.SIZE) >> 1] !== 0)) return FileKind.Free
    if (type === FileType.DIR) return isWriting || (flags & OpenFlag.CREAT) !== 0 ? FileKind.Free : FileKind.Directory
    if ((flags & OpenFlag.DIRECTORY) !== 0) return FileKind.Free
    if (type === FileType.CHAR) return aux === Device.TTY && !isPathOnly ? FileKind.Free : FileKind.Device
    if (type !== FileType.FILE) return FileKind.Free
    if (aux === 0) return FileKind.Regular
    return isWriting ? FileKind.Free : FileKind.Image
  }

  dup(slot: number, fd: number, target: number, flags: number): number {
    const { w } = this
    const fds = At.PROCS + slot * P.WORDS + P.Fds
    const file = fd >= 0 && fd < Of.FDS ? w[fds + fd]! & Of.FD_FILE : 0
    const limit = Math.min(Of.FDS, w[fds - P.Fds + P.FileLimit]! || Of.FDS)
    if (file === 0 || target < 0 || target >= limit) return NOT_HERE
    const exact = (flags & DupFlag.EXACT) !== 0
    if (!exact) while (target < limit && w[fds + target] !== 0) target++
    if (target === limit || (exact && target === fd)) return NOT_HERE
    const old = w[fds + target]!
    if (!this.take()) return NOT_HERE
    const word = file | (flags & DupFlag.CLOEXEC ? Of.FD_CLOEXEC : 0)
    const refs = At.FILES + (file - 1) * F.WORDS + F.Refs
    const oldRefs = At.FILES + ((old & Of.FD_FILE) - 1) * F.WORDS + F.Refs
    if (old !== 0 && w[oldRefs] === 1) {
      this.drop()
      return NOT_HERE
    }
    w[At.LOG] = fds + target
    w[At.LOG + 1] = old
    w[At.LOG + 2] = refs
    w[At.LOG + 3] = w[refs]!
    if (old === 0) {
      this.mark(2)
      this.put(refs, w[refs]! + 1)
      this.put(fds + target, word)
      this.end()
      return target
    }
    w[At.LOG + 4] = oldRefs
    w[At.LOG + 5] = w[oldRefs]!
    this.mark(3)
    // Both may be the same file.
    this.put(refs, w[refs]! + 1)
    this.put(oldRefs, w[oldRefs]! - 1)
    this.put(fds + target, word)
    this.end()
    return target
  }

  close(slot: number, fd: number): number {
    const { w } = this
    const at = At.PROCS + slot * P.WORDS + P.Fds + fd
    const word = fd >= 0 && fd < Of.FDS ? w[at]! : 0
    if (word === 0) return Errno.BADF
    if (!this.take()) return NOT_HERE
    const file = (word & Of.FD_FILE) - 1
    const f = At.FILES + file * F.WORDS
    const refs = w[f + F.Refs]!
    w[At.LOG] = at
    w[At.LOG + 1] = word
    w[At.LOG + 2] = f + F.Refs
    w[At.LOG + 3] = refs
    if (refs > 1) {
      this.mark(2)
      this.put(at, 0)
      this.put(f + F.Refs, refs - 1)
      this.end()
      return 0
    }
    const kind = w[f + F.Kind]!
    const handle = w[f + F.Object]!
    const h = At.HANDLES + handle * H.WORDS
    const r = At.INODES + w[h + H.INODE]! * I.WORDS
    const opens = w[r + I.OPENS]!
    if (kind < FileKind.Regular || w[h + H.FLOCK] !== 0 || (opens === 1 && w[r + I.NLINK] === 0)) {
      this.drop()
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
    this.mark(6)
    this.put(at, 0)
    this.put(f + F.Refs, 0)
    this.put(f + F.Kind, FileKind.Free)
    this.put(h + H.INODE, 0)
    this.put(h + H.NEXT, free)
    this.put(At.HEAD + Head.HANDLE_FREE, handle)
    this.put(r + I.OPENS, opens - 1)
    this.put(G.FileHint, file)
    this.end()
    return 0
  }

  stat(slot: number, view: DataView, limit: number, dirfd: number, flags: number, at: number, length: number, out: number, size: number): number {
    if (size !== STAT_BYTES || at + length > limit || out + STAT_BYTES > limit) return NOT_HERE
    if (length === 0) return ENOENT
    if (length > LONGEST_PATH) return ENAMETOOLONG
    const { w, records } = this
    const dir = this.base(At.PROCS + slot * P.WORDS, dirfd, view.getUint8(at))
    if (dir < 0) return -dir
    const ino = this.paths.find(view, limit, dir, at, length, flags & FOLLOW)
    if (ino < 0) return ino === NOT_HERE ? NOT_HERE : -ino
    const record = (ino % RECORDS) * Record.WORDS
    // An inode that was freed and used again has another version too.
    const isKnown = records[record + Record.INO] === ino && records[record + Record.SEQ] === w[At.INODES + ino * I.WORDS + I.SEQ]
    if (!isKnown && !this.read(ino, record)) return NOT_HERE
    for (let i = 0; i < Record.WORDS_FOR_PROGRAM; i++) view.setInt32(out + i * 4, records[record + i]!, true)
    return 0
  }
  /** Fill a record from the tables. False when the inode or its name changed meanwhile. */
  private read(ino: number, record: number): boolean {
    const { w, records, recordView } = this
    const r = At.INODES + ino * I.WORDS
    const before = Atomics.load(w, r + I.SEQ)
    const mode = w[r + I.MODE]!
    const type = mode >>> 16
    const size = this.f[(r + I.SIZE) >> 1]!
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
    writeNs(recordView, at + 40, this.f[(r + I.ATIME) >> 1]!)
    writeNs(recordView, at + 48, this.f[(r + I.MTIME) >> 1]!)
    writeNs(recordView, at + 56, this.f[(r + I.CTIME) >> 1]!)
    records[record + 16] = StatHas.MODE | StatHas.OWNER | StatHas.BLOCKS | (rdev !== 0 ? StatHas.RDEV : 0)
    records[record + 17] = mode & 0xffff
    records[record + 18] = w[r + I.UID]!
    records[record + 19] = w[r + I.GID]!
    records[record + 20] = blocks % TWO_32
    records[record + 21] = Math.floor(blocks / TWO_32)
    records[record + 22] = rdev
    records[record + 23] = 0
    // The plain loads above must not move below the next one.
    Atomics.store(this.fence, 0, 0)
    if ((before & 1) !== 0 || mode === 0 || Atomics.load(w, r + I.SEQ) !== before || w[At.HEAD + Head.MOVED] !== this.paths.moved) return false
    records[record + Record.INO] = ino
    records[record + Record.SEQ] = before
    return true
  }
  /**
   * Only this Worker changes the mask of this process, so it needs no lock. Whoever sends a signal notes it first and
   * looks at the mask after that, and this does it the other way round, so that one of them sees the other.
   */
  quickMask(slot: number, view: DataView, limit: number, how: number, set: number, old: number): number {
    const { w } = this
    const row = At.PROCS + slot * P.WORDS
    if (--this.masks <= 0 || w[row + P.Kill] !== 0) {
      this.masks = MASKS_A_TURN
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
    if ((blocked & ~next) !== 0) {
      Atomics.store(w, row + P.Blocked, next)
      if ((Atomics.load(w, row + P.Pending) & ~next) !== 0) {
        Atomics.store(w, row + P.Blocked, blocked)
        return SLOW
      }
    } else if (next !== blocked) this.put(row + P.Blocked, next)
    if (old !== 0) {
      view.setInt32(old, blocked >>> 1, true)
      view.setInt32(old + 4, 0, true)
    }
    return 0
  }
}

/** For tests: `step` runs around every store. */
class SteppedCore extends Core {
  constructor(calls: CombinedCalls, private readonly step: () => void) {
    super(calls)
  }
  protected override put(address: number, value: number): void {
    this.step()
    super.put(address, value)
    this.step()
  }
  protected override putDouble(address: number, value: number): void {
    this.step()
    super.putDouble(address, value)
    this.step()
  }
  protected override putNow(address: number, value: number): void {
    this.step()
    super.putNow(address, value)
    this.step()
  }
  protected override mark(count: number): void {
    this.step()
    super.mark(count)
    this.step()
  }
}

export const fast: Version = {
  name: "ts",
  start(calls, step) {
    sameAsLayout()
    const core = step ? new SteppedCore(calls, step) : new Core(calls)
    const rest = general.start(calls, step)
    return (caller) => callsOf(core, caller, rest(caller))
  },
}
function callsOf(core: Core, { seat, guest }: Caller, rest: FiveCalls): FiveCalls {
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
