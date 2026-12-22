/**
 * The calls that programs make most: open, dup, close, stat and the signal mask. They work on the shared words directly,
 * without a string, an object or a closure per call, and take the lock only for changes. The rest of the kernel opens
 * its files here too.
 *
 * What ends more than a descriptor goes on to the kernel: the last end of a pipe, the last descriptor of a file that was
 * unlinked or locked, and whatever `dup` and `close` find while another Worker has the lock.
 */
import { SLOW } from "../../abi/gate.ts"
import { writeTime } from "../../abi/time.ts"
import { Access, accessOf, byteString, EFAULT, EINVAL, ENAMETOOLONG, ENOENT, ENOTDIR, ENXIO, FdFlag, Open } from "../../abi/wire.ts"
import { HandleField as H, Head, InodeField as I, LOCK_WAITERS, PERMISSIONS } from "../../files/src/shared/layout.ts"
import { Who } from "../../files/src/shared/lookup.ts"
import { nanosAt, secondsAt } from "../../files/src/shared/times.ts"
import { FileType, OpenFlag, ROOT_INO } from "../../files/src/store.ts"
import { type Kernel, MaskChange } from "../kernel/kernel.ts"
import { Errno, F, FD_CLOEXEC, FD_FILE, FILE_ACCESS, FILE_BASE, FILE_FLAGS, FILE_PATH_ONLY, FileKind, G, MAX_FDS, MAX_FILES, P, PROC_BASE, Signal } from "../kernel/layout.ts"
import { Device, NO_NAME, openName } from "../devices.ts"
import type { Files } from "../files.ts"
import { DupFlag, FOLLOW, LONGEST_PATH, MASK_BYTES, NO_DISPATCH, STAT_BYTES, StatHas } from "./five.ts"

const AT_CWD = -2
const SLASH = 47
/** `/dev` and `/pro`. Names such as `/dev/fd/3`, `/dev/stdin` and `/proc/self/fd/3` stand for a descriptor. */
const DEV = 0x7665642f
const PROC = 0x6f72702f
const SHORTEST_NAMED = "/dev/fd/3".length
/** Bits of the call that a handle remembers. They are the same ones there. */
const HANDLE_FLAGS = Open.CREAT | Open.DIRECTORY | Open.EXCL | Open.TRUNC | Open.PATH
/** Entries of the log for a new description. */
const OPENING = 5
const FILE_BLOCK = 512
const TWO_32 = 0x1_0000_0000
/** Signals 9 and 19 cannot be blocked. The tables have each signal at the bit of its number. */
const NEVER_BLOCKED = (1 << Signal.KILL) | (1 << Signal.STOP)
/** So many changes of the mask may pass before the program has to give way once. */
const MASKS_A_TURN = 256
/** So often a file may change while `stat` reads it. Then it takes the lock. */
const TRIES = 64

/** What `stat` answers for one inode, as the program wants it, and for which version of the inode. */
enum Record {
  INO = 24,
  SEQ = 25,
  WORDS = 32,
}
const RECORDS = 512

/** What a descriptor for a file of this type is. */
function kindOf(type: number, aux: number): FileKind {
  if (type === FileType.DIR) return FileKind.Directory
  if (type === FileType.CHAR) return FileKind.Device
  return aux > 0 ? FileKind.Image : FileKind.Regular
}

/** What the calls here leave to somebody who has more than the tables. */
export interface Beside {
  /** A file of the system image was opened for writing: `fd`, or -errno. */
  ownBytes(slot: number, fd: number): number
  /** `stat` for a descriptor of any kind. 0, or -errno. */
  fstatTo(slot: number, fd: number, view: DataView, out: number): number
}
export type Fast = ReturnType<typeof makeFast>
/** Once in each Worker, see `makeLookup`. For tests, `step` runs around every store to the tables. */
export function makeFast(kernel: Kernel, files: Files, beside: Beside, step?: () => void) {
  const { words } = kernel
  const { at, paths } = files
  const HEAD = at.base
  const LOG = HEAD + at.undo
  const INODES = HEAD + at.inode
  const HANDLES = HEAD + at.handle
  const HANDLES_END = at.handles
  const PROCS = PROC_BASE
  const FILES = FILE_BASE
  const w = step ? stepped(words, step) : words
  const f = step ? stepped(new Float64Array(words.buffer), step) : new Float64Array(words.buffer)
  /** Its number in the lock. */
  const owner = kernel.worker + 1
  const { who, find } = paths
  const records = new Int32Array(RECORDS * Record.WORDS)
  const recordView = new DataView(records.buffer)
  const nothing = new Int32Array(new SharedArrayBuffer(4))
  let masks = MASKS_A_TURN
  return { base, open, openPath, dup, close, stat, mask, quickMask }

  /** From here on the first `count` entries of the log are undone if this Worker ends. */
  function mark(count: number): void {
    w[HEAD + Head.UNDO] = count
  }
  /** A store that others see before this Worker looks at anything else. */
  function publish(address: number, value: number): void {
    step?.()
    Atomics.store(words, address, value)
    step?.()
  }
  /** The lock, if nobody has it. */
  function take(): boolean {
    if (Atomics.compareExchange(words, HEAD + Head.LOCK, 0, owner) !== 0) return false
    if (w[HEAD + Head.RETIRED + owner] === 0) return true
    drop()
    return false
  }
  function drop(): void {
    if ((Atomics.exchange(words, HEAD + Head.LOCK, 0) & LOCK_WAITERS) !== 0) Atomics.notify(words, HEAD + Head.LOCK, 1)
  }
  /**
   * The change is done. The load looks useless, but without one between `mark` and here a compiler may leave out what
   * `mark` stored, because it is overwritten and this thread never reads it.
   */
  function end(): void {
    if (w[HEAD + Head.UNDO] !== 0) w[HEAD + Head.UNDO] = 0
    drop()
  }

  /** The directory where a path starts, or -errno. What follows is done for this process. */
  function base(slot: number, dirfd: number, first: number): number {
    const row = PROCS + slot * P.WORDS
    who[Who.UID] = w[row + P.Uid]!
    who[Who.GID] = w[row + P.Gid]!
    if (first === SLASH) return ROOT_INO
    const file = dirfd === AT_CWD ? w[row + P.Cwd]! : dirfd >= 0 && dirfd < MAX_FDS ? w[row + P.Fds + dirfd]! & FD_FILE : 0
    if (file === 0) return -Errno.BADF
    const at = FILES + (file - 1) * F.WORDS
    if (w[at + F.Kind]! < FileKind.Regular) return -ENOTDIR
    return w[HANDLES + w[at + F.Object]! * H.WORDS + H.INODE]!
  }
  /** The descriptor for which a path that leads nowhere may stand, or `NO_NAME`. */
  function named(view: DataView, at: number, length: number): number {
    if (length < SHORTEST_NAMED) return NO_NAME
    const start = view.getInt32(at, true)
    return start === DEV || start === PROC ? openName(byteString(new Uint8Array(view.buffer), at, length)) : NO_NAME
  }

  function open(slot: number, view: DataView, limit: number, dirfd: number, dirflags: number, at: number, length: number, oflags: number, rights: number, fdflags: number, mode: number, out: number): number {
    if (at + length > limit || out + 4 > limit) return EFAULT
    if (length === 0) return ENOENT
    if (length > LONGEST_PATH) return ENAMETOOLONG
    const dir = base(slot, dirfd, view.getUint8(at))
    if (dir < 0) return -dir
    const access = accessOf(rights) | (oflags & Open.WRITE_INTENT ? Access.WRITE : 0)
    const fd = openPath(slot, view, limit, dir, at, length, dirflags & FOLLOW, oflags, access, fdflags, mode, 0)
    if (fd < 0) return -fd
    view.setInt32(out, fd, true)
    return 0
  }
  /**
   * The new descriptor, or -errno. `base` was asked for `dir`. The row, the handle and the descriptor come to be in one
   * change, together with a new file.
   */
  function openPath(slot: number, view: DataView, limit: number, dir: number, at: number, length: number, follow: number, oflags: number, access: number, fdflags: number, mode: number, fdBits: number): number {
    const row = PROCS + slot * P.WORDS
    // It opens only the name, and neither makes nor empties a file, as on Linux.
    if ((oflags & Open.PATH) !== 0) oflags &= ~(Open.CREAT | Open.EXCL | Open.TRUNC)
    const flags = (oflags & HANDLE_FLAGS) | (access & Access.READ ? OpenFlag.READ : 0) | (access & Access.WRITE ? OpenFlag.WRITE : 0)
      | (fdflags & FdFlag.APPEND ? OpenFlag.APPEND : 0) | (follow !== 0 ? 0 : OpenFlag.NOFOLLOW)
    const fileFlags = (fdflags & FILE_FLAGS) | (access << FILE_ACCESS) | (oflags & Open.PATH ? FILE_PATH_ONLY : 0)
    if ((oflags & Open.CLOEXEC) !== 0) fdBits |= FD_CLOEXEC

    let ino = find(view, limit, dir, at, length, follow)
    if (ino === -ENOENT && follow !== 0) {
      const fd = named(view, at, length)
      if (fd !== NO_NAME) return reopen(slot, fd, access, fdBits)
    }
    // What is missing takes no lock. But a full table is told before a wrong path.
    if (ino < 0 && (flags & OpenFlag.CREAT) === 0 && hasRoom(row)) return ino
    files.begin()
    const fd = freeFd(row)
    const file = freeFile()
    const handle = w[HEAD + Head.HANDLE_FREE] || w[HEAD + Head.HANDLE_HIGH]!
    if (fd < 0) return files.abort(-Errno.MFILE)
    if (file < 0 || handle === HANDLES_END) return files.abort(-Errno.NFILE)
    // The path was looked up without the lock.
    if (ino > 0 && w[HEAD + Head.MOVED] === who[Who.MOVED] && !changesFile(ino, flags)) {
      const refused = paths.refusal(ino, flags)
      if (refused !== 0) return files.abort(refused)
    } else {
      ino = files.opened(view, limit, dir, at, length, flags, mode & ~w[row + P.Umask]!)
      if (ino < 0) return files.abort(ino)
    }
    const r = INODES + ino * I.WORDS
    const type = w[r + I.MODE]! >>> 16
    const aux = type === FileType.DIR ? 0 : w[r + I.AUX]!
    if (type === FileType.CHAR && aux === Device.TTY && (oflags & Open.PATH) === 0) {
      files.abort(0)
      const terminal = w[row + P.Terminal]! - 1
      return terminal < 0 ? -ENXIO : kernel.openTerminal(slot, terminal, fdBits, fileFlags)
    }
    const kind = kindOf(type, aux)
    const noted = w[HEAD + Head.UNDO]!
    noteOpening(noted, row + P.Fds + fd, file, handle, r + I.OPENS)
    mark(noted + OPENING)
    fillOpening(row + P.Fds + fd, fdBits, file, kind, fileFlags, aux, handle, flags, ino, r + I.OPENS)
    if (noted === 0) end()
    else files.end()
    return kind === FileKind.Image && (access & Access.WRITE) !== 0 && (oflags & Open.PATH) === 0 ? beside.ownBytes(slot, fd) : fd
  }
  /** Whether opening this file as asked may do something to files too, or fail in a way of its own. */
  function changesFile(ino: number, flags: number): boolean {
    if ((flags & (OpenFlag.CREAT | OpenFlag.TRUNC)) === 0) return false
    if ((flags & (OpenFlag.EXCL | OpenFlag.DIRECTORY)) !== 0 || w[INODES + ino * I.WORDS + I.MODE]! >>> 16 === FileType.DIR) return true
    return (flags & OpenFlag.TRUNC) !== 0 && f[(INODES + ino * I.WORDS + I.SIZE) >> 1] !== 0
  }
  /** Another descriptor for the same open file, as on FreeBSD and macOS: they share the position. */
  function reopen(slot: number, fd: number, access: number, fdBits: number): number {
    const file = kernel.file(slot, fd)
    if (file < 0) return -ENOENT
    if (((w[FILES + file * F.WORDS + F.Flags]! >> FILE_ACCESS) & access) !== access) return -Errno.ACCES
    return dup(slot, fd, 0, fdBits !== 0 ? DupFlag.CLOEXEC : 0)
  }
  /** Note what a new description changes, from entry `n` of the log on. The other words of a free row mean nothing. */
  function noteOpening(n: number, fdAt: number, file: number, handle: number, opensAt: number): void {
    const log = LOG + n * 2
    w[log] = HEAD + (w[HEAD + Head.HANDLE_FREE] !== 0 ? Head.HANDLE_FREE : Head.HANDLE_HIGH)
    w[log + 1] = handle
    w[log + 2] = HANDLES + handle * H.WORDS + H.INODE
    w[log + 3] = 0
    w[log + 4] = opensAt
    w[log + 5] = w[opensAt]!
    w[log + 6] = FILES + file * F.WORDS + F.Kind
    w[log + 7] = FileKind.Free
    w[log + 8] = fdAt
    w[log + 9] = 0
  }
  function fillOpening(fdAt: number, fdBits: number, file: number, kind: FileKind, fileFlags: number, aux: number, handle: number, flags: number, ino: number, opensAt: number): void {
    const f = FILES + file * F.WORDS
    const h = HANDLES + handle * H.WORDS
    if (w[HEAD + Head.HANDLE_FREE] !== 0) w[HEAD + Head.HANDLE_FREE] = w[h + H.NEXT]!
    else w[HEAD + Head.HANDLE_HIGH] = handle + 1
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
    w[G.FileHint] = (file + 1) % MAX_FILES
  }
  function freeFd(row: number): number {
    const limit = Math.min(MAX_FDS, w[row + P.FileLimit]! || MAX_FDS)
    for (let fd = 0; fd < limit; fd++) if (w[row + P.Fds + fd] === 0) return fd
    return -1
  }
  /** Looking starts at a hint, which every change of these rows moves. */
  function freeFile(): number {
    const hint = w[G.FileHint]!
    for (let file = hint; file < MAX_FILES; file++) if (w[FILES + file * F.WORDS + F.Kind] === FileKind.Free) return file
    for (let file = 0; file < hint; file++) if (w[FILES + file * F.WORDS + F.Kind] === FileKind.Free) return file
    return -1
  }
  function hasRoom(row: number): boolean {
    return freeFd(row) >= 0 && freeFile() >= 0 && (w[HEAD + Head.HANDLE_FREE] !== 0 || w[HEAD + Head.HANDLE_HIGH] !== HANDLES_END)
  }

  /** The kernel's way: it knows every error, waits for the lock, and ends what loses its last descriptor. */
  function dupThere(slot: number, fd: number, target: number, flags: number): number {
    return kernel.dup(slot, fd, target, (flags & DupFlag.EXACT) !== 0, (flags & DupFlag.CLOEXEC) !== 0)
  }
  function dup(slot: number, fd: number, target: number, flags: number): number {
    const fds = PROCS + slot * P.WORDS + P.Fds
    const file = fd >= 0 && fd < MAX_FDS ? w[fds + fd]! & FD_FILE : 0
    const limit = Math.min(MAX_FDS, w[fds - P.Fds + P.FileLimit]! || MAX_FDS)
    if (file === 0 || target < 0 || target >= limit) return dupThere(slot, fd, target, flags)
    const exact = (flags & DupFlag.EXACT) !== 0
    let to = target
    if (!exact) while (to < limit && w[fds + to] !== 0) to++
    if (to === limit || (exact && to === fd)) return dupThere(slot, fd, target, flags)
    const old = w[fds + to]!
    if (!take()) return dupThere(slot, fd, target, flags)
    const word = file | (flags & DupFlag.CLOEXEC ? FD_CLOEXEC : 0)
    const refs = FILES + (file - 1) * F.WORDS + F.Refs
    const oldRefs = FILES + ((old & FD_FILE) - 1) * F.WORDS + F.Refs
    if (old !== 0 && w[oldRefs] === 1) {
      drop()
      return dupThere(slot, fd, target, flags)
    }
    w[LOG] = fds + to
    w[LOG + 1] = old
    w[LOG + 2] = refs
    w[LOG + 3] = w[refs]!
    if (old === 0) {
      mark(2)
      w[refs] = w[refs]! + 1
      w[fds + to] = word
      end()
      return to
    }
    w[LOG + 4] = oldRefs
    w[LOG + 5] = w[oldRefs]!
    mark(3)
    // Both may be the same file.
    w[refs] = w[refs]! + 1
    w[oldRefs] = w[oldRefs]! - 1
    w[fds + to] = word
    end()
    return to
  }

  /** An errno. */
  function close(slot: number, fd: number): number {
    const at = PROCS + slot * P.WORDS + P.Fds + fd
    const word = fd >= 0 && fd < MAX_FDS ? w[at]! : 0
    if (word === 0) return Errno.BADF
    if (!take()) return 0 - kernel.close(slot, fd)
    const file = (word & FD_FILE) - 1
    const f = FILES + file * F.WORDS
    const refs = w[f + F.Refs]!
    w[LOG] = at
    w[LOG + 1] = word
    w[LOG + 2] = f + F.Refs
    w[LOG + 3] = refs
    if (refs > 1) {
      mark(2)
      w[at] = 0
      w[f + F.Refs] = refs - 1
      end()
      return 0
    }
    const kind = w[f + F.Kind]!
    const handle = w[f + F.Object]!
    const h = HANDLES + handle * H.WORDS
    const r = INODES + w[h + H.INODE]! * I.WORDS
    const opens = w[r + I.OPENS]!
    if (kind < FileKind.Regular || w[h + H.FLOCK] !== 0 || (opens === 1 && w[r + I.NLINK] === 0)) {
      drop()
      return 0 - kernel.close(slot, fd)
    }
    const free = w[HEAD + Head.HANDLE_FREE]!
    w[LOG + 4] = f + F.Kind
    w[LOG + 5] = kind
    w[LOG + 6] = h + H.INODE
    w[LOG + 7] = w[h + H.INODE]!
    w[LOG + 8] = HEAD + Head.HANDLE_FREE
    w[LOG + 9] = free
    w[LOG + 10] = r + I.OPENS
    w[LOG + 11] = opens
    mark(6)
    w[at] = 0
    w[f + F.Refs] = 0
    w[f + F.Kind] = FileKind.Free
    w[h + H.INODE] = 0
    w[h + H.NEXT] = free
    w[HEAD + Head.HANDLE_FREE] = handle
    w[r + I.OPENS] = opens - 1
    w[G.FileHint] = file
    end()
    return 0
  }

  function stat(slot: number, view: DataView, limit: number, dirfd: number, flags: number, at: number, length: number, out: number, size: number): number {
    if (size !== STAT_BYTES) return EINVAL
    if (at + length > limit || out + STAT_BYTES > limit) return EFAULT
    if (length === 0) return ENOENT
    if (length > LONGEST_PATH) return ENAMETOOLONG
    const dir = base(slot, dirfd, view.getUint8(at))
    if (dir < 0) return -dir
    const ino = known(view, limit, dir, at, length, flags & FOLLOW)
    if (ino < 0) return ino === -ENOENT && (flags & FOLLOW) !== 0 ? statNamed(slot, view, at, length, out) : -ino
    const record = (ino % RECORDS) * Record.WORDS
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
  /** A path that leads nowhere may still stand for a descriptor. */
  function statNamed(slot: number, view: DataView, at: number, length: number, out: number): number {
    const fd = named(view, at, length)
    return fd === NO_NAME || kernel.file(slot, fd) < 0 ? ENOENT : 0 - beside.fstatTo(slot, fd, view, out)
  }
  /** The inode of a path, and the record for it is right. Or -errno. */
  function known(view: DataView, limit: number, dir: number, at: number, length: number, follow: number): number {
    for (let tries = 0; tries < TRIES; tries++) {
      const ino = find(view, limit, dir, at, length, follow)
      if (ino < 0 || isKnown(ino) || read(ino)) return ino
    }
    files.begin()
    const ino = find(view, limit, dir, at, length, follow)
    if (ino > 0) read(ino)
    files.abort(0)
    return ino
  }
  /** An inode that was freed and used again has another version too. */
  function isKnown(ino: number): boolean {
    const record = (ino % RECORDS) * Record.WORDS
    return records[record + Record.INO] === ino && records[record + Record.SEQ] === w[INODES + ino * I.WORDS + I.SEQ]
  }
  /** Fill a record from the tables. False when the inode or its name changed meanwhile. */
  function read(ino: number): boolean {
    const record = (ino % RECORDS) * Record.WORDS
    const r = INODES + ino * I.WORDS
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
    writeTime(recordView, at + 40, secondsAt(w, r + I.ATIME), nanosAt(w, r + I.ATIME))
    writeTime(recordView, at + 48, secondsAt(w, r + I.MTIME), nanosAt(w, r + I.MTIME))
    writeTime(recordView, at + 56, secondsAt(w, r + I.CTIME), nanosAt(w, r + I.CTIME))
    records[record + 16] = StatHas.MODE | StatHas.OWNER | StatHas.BLOCKS | (rdev !== 0 ? StatHas.RDEV : 0)
    records[record + 17] = mode & PERMISSIONS
    records[record + 18] = w[r + I.UID]!
    records[record + 19] = w[r + I.GID]!
    records[record + 20] = blocks % TWO_32
    records[record + 21] = Math.floor(blocks / TWO_32)
    records[record + 22] = rdev
    records[record + 23] = 0
    // The plain loads above must not move below the next one.
    Atomics.store(nothing, 0, 0)
    if ((before & 1) !== 0 || mode === 0 || Atomics.load(words, r + I.SEQ) !== before || w[HEAD + Head.MOVED] !== who[Who.MOVED]) return false
    records[record + Record.INO] = ino
    records[record + Record.SEQ] = before
    return true
  }
  /**
   * Whether somebody may have looked at the mask before it changed, and end the process for it. The lock comes first: who
   * has given it back has written `Kill` before.
   */
  function isSending(row: number): boolean {
    return Atomics.load(words, HEAD + Head.LOCK) !== 0 || Atomics.load(words, row + P.Kill) !== 0
  }
  /**
   * Only this Worker changes the mask of this process, so it needs no lock. Whoever sends a signal has the lock from its
   * look at the mask until it has written down what follows, in `Pending` or in `Kill`. This stores the mask first and
   * looks then, so that one of them sees the other.
   */
  function quickMask(slot: number, view: DataView, limit: number, how: number, set: number, old: number): number {
    const row = PROCS + slot * P.WORDS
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
  /** The mask of a process that may have to end, or to run a handler, after it. 0, or -errno. */
  function mask(slot: number, view: DataView, limit: number, how: number, set: number, old: number): number {
    if (set + MASK_BYTES > limit || old + MASK_BYTES > limit) return -EFAULT
    const change = how & ~NO_DISPATCH
    if (set !== 0 && (change < MaskChange.Block || change > MaskChange.Set)) return -EINVAL
    // Both may be the same place.
    const wanted = set === 0 ? 0 : view.getInt32(set, true) << 1
    const blocked = w[PROCS + slot * P.WORDS + P.Blocked]!
    if (old !== 0) {
      view.setInt32(old, blocked >>> 1, true)
      view.setInt32(old + 4, 0, true)
    }
    if (set !== 0) kernel.changeMask(slot, change, wanted)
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

