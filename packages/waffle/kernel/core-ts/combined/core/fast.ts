/**
 * The calls that programs make most: open, dup, close, stat and the signal mask. They work on the shared words directly,
 * without a string, an object or a closure per call, and take the lock only for changes. The rest of the kernel opens
 * its files here too.
 *
 * Whoever calls has to be ready for an answer that is no errno: the disk or the page has something that the file needs
 * first, or it is one that is computed, see `isElsewhere`. Then the call is made in the kernel's general way, in which it
 * can wait.
 *
 * What ends more than a descriptor goes on to the kernel: the last end of a pipe, the last descriptor of a file that was
 * unlinked or that somebody watches, whatever closes while files are locked, and what `dup` and `close` find while another
 * Worker has the lock.
 *
 * `home` is the row of a process, which has its descriptors, its directory and its user. `slot` is the one of a thread,
 * which has its signal mask and the open file that its call uses. For a process with one thread they are the same.
 */
import { AT_CWD } from "../../../abi/calls.ts"
import { SLOW } from "../../../abi/gate.ts"
import { Access, accessOf, EFAULT, EINVAL, ENAMETOOLONG, ENOENT, ENOTDIR, ENXIO, FdFlag, FT_UNKNOWN, Open } from "../../../abi/wire.ts"
import { blocksOf, COMPUTED, DentryField as D, HandleField as H, Head, InodeField as I, LOCK_WAITERS, LONGEST_PATH, ON_DISK, OverflowField as O, PERMISSIONS } from "../../../tables/store.ts"
import { NAMELESS, TEXT_LIMIT, UNKNOWN, Who } from "../../files/src/shared/lookup.ts"
import { Change } from "../../../tables/watches.ts"
import { OF_OPEN_FILES } from "../../files/src/shared/witness.ts"
import { FileType, OpenFlag, ROOT_INO } from "../../../tables/files.ts"
import { OPEN_FILE } from "../../late/open-file.ts"
import type { Kernel } from "../kernel/kernel.ts"
import { MaskChange } from "../../../tables/process.ts"
import { descriptorsIn, Errno, F, FD_CLOEXEC, FD_FILE, FILE_ACCESS, FILE_BASE, FILE_FLAGS, FILE_PATH_ONLY, FileKind, G, isStored, Kept, MAX_FDS, MAX_FILES, NONE, P, PROC_BASE, Signal } from "../../../tables/layout.ts"
import { Device, FileSystem, DupFlag, FOLLOW, MASK_BYTES, NO_DISPATCH, STAT_BYTES, StatHas } from "../../../abi/file-calls.ts"
import type { Files } from "../files.ts"

const SLASH = 47
/** The contents of the file in `Beside.wanted` have to come first, from the page or from the system image. Never an errno. */
export const NOT_THERE = -0x20001
/** The tables do not say all about this file. Never an errno. */
const UNTOLD = -0x20003
const HIGHEST_ERRNO = 4095
/** Whether a call that answered this errno has to be made again in the general way. */
export const isElsewhere = (errno: number): boolean => errno > HIGHEST_ERRNO
/** Bits of the call that a handle remembers. They are the same ones there. */
const HANDLE_FLAGS = Open.CREAT | Open.DIRECTORY | Open.EXCL | Open.TRUNC | Open.PATH
/** What `O_PATH` leaves of the other flags. */
const PATH_FLAGS = Open.PATH | Open.DIRECTORY | Open.CLOEXEC
/** Entries of the log for a new description. */
const OPENING = 6
const TWO_32 = 0x1_0000_0000
/** Signals 9 and 19 cannot be blocked. The tables have each signal at the bit of its number. */
const NEVER_BLOCKED = (1 << Signal.KILL) | (1 << Signal.STOP)
/** A program has a mask of 64 bits, with signal 1 at bit 0. This one is what `pthread_cancel` sends, and the tables have it at bit 0. */
const CANCEL_HIGH = 1 << (34 - 1 - 32)
/** So many changes of the mask may pass before the program has to give way once. */
const MASKS_A_TURN = 256
/** So often a file may change while `stat` reads it. Then it takes the lock. */
const TRIES = 64

/** What `stat` answers for one inode, as the program wants it, and for which version of the inode. */
enum Record {
  RDEV = 22,
  INO = 24,
  SEQ = 25,
  WORDS = 32,
}
const RECORDS = 512

/** What a descriptor for a file of this type is. */
function kindOf(type: number, hasSource: boolean): FileKind {
  if (type === FileType.DIR) return FileKind.Directory
  if (type === FileType.CHAR) return FileKind.Device
  return hasSource ? FileKind.Image : FileKind.Regular
}

/** The calls on a kind of file that has a name in the store and is something else when it is open, such as a FIFO. */
export interface NodeCalls {
  /** Part of the change that opens the file. It fills `file`, a free row, and lets `fd` name it: 0, or -errno. */
  attach(home: number, fd: number, file: number, ino: number, handle: number, flags: number, fdFlags: number): number
}
/** Opens a device that a module looks after: a descriptor, or -errno. */
/** With `takes` a terminal may become the one of the process, as it does unless the program says `O_NOCTTY`. */
export type OpenDevice = (p: { readonly home: number }, flags: number, fdFlags: number, takes: boolean) => number

/** What the calls here leave to somebody who has more than the tables. */
export interface Beside {
  /** By device number. */
  readonly devices: ReadonlyMap<number, OpenDevice>
  /** By device number: those of which `stat` says more than the store knows. */
  readonly deviceStats: ReadonlyMap<number, unknown>
  /** By the type of the file in the store. */
  readonly nodes: readonly (NodeCalls | undefined)[]
  /** The programs of the system image. The words from `from` on say what the contents of a file are. */
  readonly image: { findAt(words: Int32Array, from: number): number }
  /** The descriptor plus one, when a node was opened and its module may have to wait for somebody. */
  halfOpen: number
  /** The file whose contents an `open` needs. */
  wanted: number
  /** What an open file is that is no file of the store, opened once more by the name that it has in `/proc`: a descriptor, or -errno. */
  reopen(home: number, access: number, cloexec: boolean): number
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
  /** Where the slot of a file says what its contents are, which are not in the store. */
  const SOURCES = HEAD + at.dentry + O.NAME
  const PROCS = PROC_BASE
  const FILES = FILE_BASE
  const w = step ? stepped(words, step) : words
  const f = step ? stepped(new Float64Array(words.buffer), step) : new Float64Array(words.buffer)
  const { owner, alive, mine } = kernel.mutex
  const { who, find } = paths
  const records = new Int32Array(RECORDS * Record.WORDS)
  const nothing = new Int32Array(new SharedArrayBuffer(4))
  let masks = MASKS_A_TURN
  return { base, open, openShared, openPath, dup, close, stat, mask, quickMask }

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
  /** The lock, if nobody has it. A Worker that was told to stop gives it back, unless somebody has taken it over already. */
  function take(): boolean {
    if (Atomics.compareExchange(words, HEAD + Head.LOCK, 0, mine) !== 0) return false
    if (w[HEAD + Head.RETIRED + owner] === alive) {
      kernel.mutex.noteWork()
      return true
    }
    step?.()
    kernel.mutex.releaseFor(owner)
    return false
  }
  /**
   * Afterwards it does what the page has noted while the lock was taken, as `Lock.drop` does. The page notes first and tries
   * the lock second, so one of the two sees the other. That needs an atomic load here.
   */
  function drop(): void {
    kernel.mutex.noteEnd()
    if ((Atomics.exchange(words, HEAD + Head.LOCK, 0) & LOCK_WAITERS) !== 0) Atomics.notify(words, HEAD + Head.LOCK, 1)
    if (Atomics.load(words, G.Notes) !== 0) kernel.mutex.onDropped?.()
  }
  /**
   * The change is done. The load looks useless, but without one between `mark` and here a compiler may leave out what
   * `mark` stored, because it is overwritten and this thread never reads it.
   */
  function end(): void {
    if (w[HEAD + Head.UNDO] !== 0) w[HEAD + Head.UNDO] = 0
    drop()
  }

  /** The row plus one of the open file behind a descriptor, or 0. */
  function openFile(row: number, fd: number): number {
    return fd < 0 || fd >= MAX_FDS ? 0 : w[row + P.Fds + fd]! & FD_FILE
  }
  /**
   * The directory where a path starts, or -errno. What follows is done for the process of the thread `slot`. `held` is the
   * row plus one of the open file that `dirfd` was when its call looked it up, see `CombinedCalls.fileOf`, or 0. The same
   * goes for the working directory, see `keepCwd`.
   */
  function base(slot: number, dirfd: number, first: number, held: number): number {
    const home = w[PROCS + slot * P.WORDS + P.Home]!
    const row = PROCS + home * P.WORDS
    who[Who.SELF] = home
    who[Who.UID] = w[row + P.Uid]!
    who[Who.GID] = w[row + P.Gid]!
    if (first === SLASH) return ROOT_INO
    const file = held || (dirfd === AT_CWD ? w[row + P.Cwd]! : openFile(row, dirfd))
    if (file === 0) return -Errno.BADF
    const at = FILES + (file - 1) * F.WORDS
    if (!isStored(w[at + F.Kind]!)) return files.outsideFrom(file - 1, kernel.handleOf(file - 1)) || -ENOTDIR
    return w[HANDLES + w[at + F.Target]! * H.WORDS + H.INODE]!
  }

  function open(slot: number, view: DataView, limit: number, dirfd: number, held: number, dirflags: number, at: number, length: number, oflags: number, rights: number, fdflags: number, mode: number, out: number): number {
    if (at + length > limit || out + 4 > limit) return EFAULT
    if (length === 0) return ENOENT
    if (length > LONGEST_PATH) return ENAMETOOLONG
    const dir = base(slot, dirfd, view.getUint8(at), held)
    if (dir < 0) return -dir
    const access = accessOf(rights) | (oflags & Open.WRITE_INTENT ? Access.WRITE : 0)
    const fd = openPath(w[PROCS + slot * P.WORDS + P.Home]!, view, limit, dir, at, length, dirflags & FOLLOW, oflags, access, fdflags, mode, 0)
    if (fd < 0) return -fd
    view.setInt32(out, fd, true)
    return 0
  }
  /** `open` in a memory that others may change meanwhile: the path is copied first. Apart from it, because one function for both was slower in Firefox. */
  function openShared(slot: number, view: DataView, limit: number, dirfd: number, held: number, dirflags: number, at: number, length: number, oflags: number, rights: number, fdflags: number, mode: number, out: number): number {
    if (at + length > limit || out + 4 > limit) return EFAULT
    if (length === 0) return ENOENT
    if (length > LONGEST_PATH) return ENAMETOOLONG
    const path = paths.take(view, at, length)
    const dir = base(slot, dirfd, path.getUint8(0), held)
    if (dir < 0) return -dir
    const access = accessOf(rights) | (oflags & Open.WRITE_INTENT ? Access.WRITE : 0)
    const fd = openPath(w[PROCS + slot * P.WORDS + P.Home]!, path, TEXT_LIMIT, dir, 0, length, dirflags & FOLLOW, oflags, access, fdflags, mode, 0)
    if (fd < 0) return -fd
    view.setInt32(out, fd, true)
    return 0
  }
  /**
   * The new descriptor, -errno, or a number below all errnos when something has to come first.
   * `base` was asked for `dir`. The row, the handle and the descriptor come to be in one change, together with a new file.
   */
  function openPath(home: number, view: DataView, limit: number, dir: number, at: number, length: number, follow: number, oflags: number, access: number, fdflags: number, mode: number, fdBits: number): number {
    const row = PROCS + home * P.WORDS
    // It opens a name: it makes, empties and reads nothing, whatever else is asked, as on Linux.
    if ((oflags & Open.PATH) !== 0) {
      oflags &= PATH_FLAGS
      access = fdflags = 0
    }
    const flags = (oflags & HANDLE_FLAGS) | (access & Access.READ ? OpenFlag.READ : 0) | (access & Access.WRITE ? OpenFlag.WRITE : 0)
      | (fdflags & FdFlag.APPEND ? OpenFlag.APPEND : 0) | (follow !== 0 ? 0 : OpenFlag.NOFOLLOW)
    const fileFlags = (fdflags & FILE_FLAGS) | (access << FILE_ACCESS) | (oflags & Open.PATH ? FILE_PATH_ONLY : 0)
    if ((oflags & Open.CLOEXEC) !== 0) fdBits |= FD_CLOEXEC

    let ino = find(view, limit, dir, at, length, follow)
    // What is missing takes no lock. But a full table is told before a wrong path.
    if (ino < 0 && ((flags & OpenFlag.CREAT) === 0 || ino === NAMELESS || ino === UNKNOWN) && hasRoom(row)) return refused(home, ino, access, fdBits)
    files.begin()
    const fd = freeFd(row)
    const file = freeFile(row)
    const handle = w[HEAD + Head.HANDLE_FREE] || w[HEAD + Head.HANDLE_HIGH]!
    if (fd < 0) return files.abort(-Errno.MFILE)
    if (file < 0 || handle === HANDLES_END) return files.abort(-Errno.NFILE)
    let isNew = false
    // The path was looked up without the lock.
    if (ino > 0 && ino < COMPUTED && w[HEAD + Head.MOVED] === who[Who.MOVED] && !changesFile(ino, flags)) {
      const errno = paths.refusal(ino, flags)
      if (errno !== 0) return files.abort(errno)
    } else {
      ino = files.opened(view, limit, dir, at, length, flags, mode & ~w[row + P.Umask]!)
      if (ino < 0) return refused(home, files.abort(ino), access, fdBits)
      if (files.isHalfEmptied) return openLong(home, view, limit, dir, at, length, ino, flags, fileFlags, fdBits)
      if (ino >= COMPUTED) return openComputed(home, fd, file, ino, flags, fileFlags, fdBits)
      isNew = files.created
    }
    const r = INODES + ino * I.WORDS
    const type = w[r + I.MODE]! >>> 16
    const aux = type === FileType.DIR ? 0 : w[r + I.AUX]!
    const isPathOnly = (oflags & Open.PATH) !== 0
    const hasSource = type === FileType.FILE && aux !== 0
    const program = hasSource ? beside.image.findAt(words, SOURCES + aux * D.WORDS) : NONE
    // A program of the system image is read where it is. It gets bytes of its own when somebody wants to write.
    if (hasSource && !isPathOnly && (program === NONE || (access & Access.WRITE) !== 0)) {
      beside.wanted = ino
      return files.abort(NOT_THERE)
    }
    if (type !== FileType.FILE && type !== FileType.DIR && !isPathOnly) {
      if (type === FileType.CHAR && (aux === Device.TTY || beside.devices.has(aux))) {
        files.abort(0)
        return openDevice(home, aux, fileFlags, fdBits, (oflags & Open.NOCTTY) === 0)
      }
      const node = beside.nodes[type]
      if (node !== undefined) {
        const own = files.newHandle(ino, flags, file + 1)
        const errno = node.attach(home, fd, file, ino, own, fileFlags, fdBits)
        if (errno !== 0) return files.abort(errno)
        files.tellOpened(own, isNew, view, limit, dir, at, length)
        files.end()
        beside.halfOpen = fd + 1
        return fd
      }
    }
    const kind = kindOf(type, hasSource)
    const noted = w[HEAD + Head.UNDO]!
    noteOpening(noted, row, fd, file, handle, r + I.OPENS)
    mark(noted + OPENING)
    fillOpening(row, fd, fdBits, file, kind, fileFlags, kind === FileKind.Device ? aux : program + 1, handle, flags, ino, r + I.OPENS)
    files.tellOpened(handle, isNew, view, limit, dir, at, length)
    if (noted === 0 && !files.hears(OF_OPEN_FILES)) end()
    else files.end()
    return fd
  }
  /**
   * A long file, which is emptied in several steps. Inside the change of the first one. A handle keeps the file meanwhile, and the
   * descriptor is for that one, whatever its name means by then. The tables can have become full in between.
   */
  function openLong(home: number, view: DataView, limit: number, dir: number, at: number, length: number, ino: number, flags: number, fileFlags: number, fdBits: number): number {
    if (files.keep(ino) === 0) return files.abort(-Errno.NFILE)
    files.emptyRest(ino)
    const row = PROCS + home * P.WORDS
    const fd = freeFd(row)
    const file = freeFile(row)
    const handle = fd < 0 || file < 0 ? 0 : files.newHandle(ino, flags, file + 1)
    if (handle !== 0) {
      kernel.openAs(home, fd, file, FileKind.Regular, handle, 0, fileFlags, fdBits)
      files.tellOpened(handle, false, view, limit, dir, at, length)
    }
    files.endKeeping()
    if (fd < 0) return -Errno.MFILE
    return handle === 0 ? -Errno.NFILE : fd
  }
  /** Why a path leads to no file, unless it leads to an open one that has no name in the store. */
  function refused(home: number, result: number, access: number, fdBits: number): number {
    return result === OPEN_FILE ? beside.reopen(home, access, (fdBits & FD_CLOEXEC) !== 0) : result
  }
  /** In `/proc`. Inside the change, which it ends. */
  function openComputed(home: number, fd: number, file: number, ino: number, flags: number, fileFlags: number, fdBits: number): number {
    const kind = files.typeOf(ino) === FileType.DIR ? FileKind.Directory : FileKind.Computed
    kernel.openAs(home, fd, file, kind, files.newHandle(ino, flags, file + 1), 0, fileFlags, fdBits)
    files.end()
    return fd
  }
  function openDevice(home: number, rdev: number, fileFlags: number, fdBits: number, takes: boolean): number {
    const device = beside.devices.get(rdev)
    if (device !== undefined) return device({ home }, fileFlags, fdBits, takes)
    // `/dev/tty` stands for the terminal of the process.
    const terminal = w[PROCS + home * P.WORDS + P.Terminal]! - 1
    return terminal < 0 ? -ENXIO : kernel.openTerminal(home, terminal, fdBits, fileFlags)
  }
  /** Whether opening this file as asked may do something to files too, or fail in a way of its own. */
  function changesFile(ino: number, flags: number): boolean {
    if ((flags & (OpenFlag.CREAT | OpenFlag.TRUNC)) === 0) return false
    if ((flags & (OpenFlag.EXCL | OpenFlag.DIRECTORY)) !== 0 || w[INODES + ino * I.WORDS + I.MODE]! >>> 16 === FileType.DIR) return true
    return (flags & OpenFlag.TRUNC) !== 0 && files.hasContents(ino)
  }
  /** Note what a new description changes, from entry `n` of the log on. The other words of a free row mean nothing. */
  function noteOpening(n: number, row: number, fd: number, file: number, handle: number, opensAt: number): void {
    const log = LOG + n * 2
    w[log] = HEAD + (w[HEAD + Head.HANDLE_FREE] !== 0 ? Head.HANDLE_FREE : Head.HANDLE_HIGH)
    w[log + 1] = handle
    w[log + 2] = HANDLES + handle * H.WORDS + H.INODE
    w[log + 3] = 0
    w[log + 4] = opensAt
    w[log + 5] = w[opensAt]!
    w[log + 6] = FILES + file * F.WORDS + F.Kind
    w[log + 7] = FileKind.Free
    w[log + 8] = row + P.Fds + fd
    w[log + 9] = 0
    w[log + 10] = row + P.FdHigh
    w[log + 11] = w[row + P.FdHigh]!
  }
  function fillOpening(row: number, fd: number, fdBits: number, file: number, kind: FileKind, fileFlags: number, aux: number, handle: number, flags: number, ino: number, opensAt: number): void {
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
    w[f + F.Target] = handle
    w[f + F.Aux] = aux
    w[f + F.Mark] = 0
    w[f + F.Kind] = kind
    w[row + P.Fds + fd] = (file + 1) | fdBits
    if (fd >= w[row + P.FdHigh]!) w[row + P.FdHigh] = fd + 1
    w[G.FileHint] = (file + 1) % MAX_FILES
  }
  function freeFd(row: number): number {
    const limit = descriptorsIn(w[row + P.FileLimit]!)
    for (let fd = 0; fd < limit; fd++) if (w[row + P.Fds + fd] === 0) return fd
    return -1
  }
  /** Looking starts at a hint, which every change of these rows moves. The last rows are for the page. */
  function freeFile(row: number): number {
    const end = w[row + P.IsPage] === 0 ? MAX_FILES - Kept.Files : MAX_FILES
    const hint = w[G.FileHint]!
    for (let file = hint; file < end; file++) if (w[FILES + file * F.WORDS + F.Kind] === FileKind.Free) return file
    for (let file = 0; file < hint && file < end; file++) if (w[FILES + file * F.WORDS + F.Kind] === FileKind.Free) return file
    return -1
  }
  function hasRoom(row: number): boolean {
    return freeFd(row) >= 0 && freeFile(row) >= 0 && (w[HEAD + Head.HANDLE_FREE] !== 0 || w[HEAD + Head.HANDLE_HIGH] !== HANDLES_END)
  }

  /** The kernel's way: it knows every error, waits for the lock, and ends what loses its last descriptor. */
  function dupThere(home: number, fd: number, target: number, flags: number): number {
    return kernel.dup(home, fd, target, (flags & DupFlag.EXACT) !== 0, (flags & DupFlag.CLOEXEC) !== 0)
  }
  function dup(home: number, fd: number, target: number, flags: number): number {
    const row = PROCS + home * P.WORDS
    const fds = row + P.Fds
    const file = fd >= 0 && fd < MAX_FDS ? w[fds + fd]! & FD_FILE : 0
    const limit = descriptorsIn(w[row + P.FileLimit]!)
    if (file === 0 || target < 0 || target >= limit) return dupThere(home, fd, target, flags)
    const exact = (flags & DupFlag.EXACT) !== 0
    let to = target
    if (!exact) while (to < limit && w[fds + to] !== 0) to++
    if (to === limit || (exact && to === fd)) return dupThere(home, fd, target, flags)
    const old = w[fds + to]!
    if (!take()) return dupThere(home, fd, target, flags)
    const word = file | (flags & DupFlag.CLOEXEC ? FD_CLOEXEC : 0)
    const refs = FILES + (file - 1) * F.WORDS + F.Refs
    const oldRefs = FILES + ((old & FD_FILE) - 1) * F.WORDS + F.Refs
    // Until the lock was taken, other threads of the process may have changed its descriptors.
    const isSame = (w[fds + fd]! & FD_FILE) === file && w[fds + to] === old
    if (!isSame || (old !== 0 && (w[oldRefs] === 1 || w[G.Locks] !== 0))) {
      drop()
      return dupThere(home, fd, target, flags)
    }
    w[LOG] = fds + to
    w[LOG + 1] = old
    w[LOG + 2] = refs
    w[LOG + 3] = w[refs]!
    if (old === 0) {
      const high = w[row + P.FdHigh]!
      w[LOG + 4] = row + P.FdHigh
      w[LOG + 5] = high
      mark(3)
      w[refs] = w[refs]! + 1
      w[fds + to] = word
      if (to >= high) w[row + P.FdHigh] = to + 1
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

  /** The same for `close`, as an errno. The lock is ours. */
  function closeThere(home: number, fd: number): number {
    drop()
    return 0 - kernel.close(home, fd)
  }
  /** Whether the inode at `r` goes with its last open file: it is unlinked, or its names have left memory and the disk Worker takes it back. */
  function isLeaving(r: number): boolean {
    return w[r + I.NLINK] === 0 || (w[r + I.NAMED] === 0 && w[r + I.MODE]! >>> 16 !== FileType.DIR)
  }
  /** An errno. */
  function close(home: number, fd: number): number {
    const at = PROCS + home * P.WORDS + P.Fds + fd
    if (fd < 0 || fd >= MAX_FDS || w[at] === 0) return Errno.BADF
    if (!take()) return 0 - kernel.close(home, fd)
    // Only now: another thread of the process may have closed it.
    const word = w[at]!
    if (word === 0 || w[G.Locks] !== 0) return closeThere(home, fd)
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
    if (!isStored(kind) || w[f + F.Watches] !== 0 || files.hears(Change.CLOSED_WRITER | Change.CLOSED_READER)) return closeThere(home, fd)
    const handle = w[f + F.Target]!
    const h = HANDLES + handle * H.WORDS
    const ino = w[h + H.INODE]!
    // A file of `/proc` has no inode to count in.
    if (ino >= COMPUTED || w[h + H.FLOCK] !== 0) return closeThere(home, fd)
    const r = INODES + ino * I.WORDS
    const opens = w[r + I.OPENS]!
    if (opens === 1 && isLeaving(r)) return closeThere(home, fd)
    const free = w[HEAD + Head.HANDLE_FREE]!
    w[LOG + 4] = f + F.Kind
    w[LOG + 5] = kind
    w[LOG + 6] = h + H.INODE
    w[LOG + 7] = ino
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

  /** An errno, or something above all of them, see `isElsewhere`. */
  function stat(slot: number, view: DataView, limit: number, isShared: boolean, dirfd: number, held: number, flags: number, at: number, length: number, out: number, size: number): number {
    if (size !== STAT_BYTES) return EINVAL
    if (at + length > limit || out + STAT_BYTES > limit) return EFAULT
    if (length === 0) return ENOENT
    if (length > LONGEST_PATH) return ENAMETOOLONG
    const path = isShared ? paths.take(view, at, length) : view
    const from = isShared ? 0 : at
    const dir = base(slot, dirfd, path.getUint8(from), held)
    if (dir < 0) return -dir
    const ino = known(path, isShared ? TEXT_LIMIT : limit, dir, from, length, flags & FOLLOW)
    if (ino < 0) return -ino
    if (ino >= COMPUTED) return -UNTOLD
    const record = (ino % RECORDS) * Record.WORDS
    if (records[record + Record.RDEV] !== 0 && beside.deviceStats.has(records[record + Record.RDEV]!)) return -UNTOLD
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
  /** The inode of a path, and the record for it is right, unless the file is computed. Or -errno, or something below all errnos. */
  function known(view: DataView, limit: number, dir: number, at: number, length: number, follow: number): number {
    for (let tries = 0; tries < TRIES; tries++) {
      const ino = find(view, limit, dir, at, length, follow)
      if (ino < 0 || ino >= COMPUTED || isKnown(ino) || read(ino)) return ino
    }
    files.begin()
    const ino = find(view, limit, dir, at, length, follow)
    if (ino > 0 && ino < COMPUTED) read(ino)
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
    const isFifo = type === FileType.FIFO
    const rdev = type === FileType.CHAR ? w[r + I.AUX]! : 0
    const blocks = blocksOf(size)
    records[record + Record.INO] = 0
    records[record] = FileSystem.FILES + w[r + I.VOLUME]!
    records[record + 1] = 0
    records[record + 2] = w[r + I.FILE]! & ~ON_DISK
    records[record + 3] = 0
    // Preview 1 has no number for a FIFO.
    records[record + 4] = isFifo ? FT_UNKNOWN : type
    records[record + 5] = 0
    records[record + 6] = w[r + I.NLINK]!
    records[record + 7] = 0
    records[record + 8] = size % TWO_32
    records[record + 9] = Math.floor(size / TWO_32)
    records[record + 10] = w[r + I.ATIME]!
    records[record + 11] = w[r + I.ATIME + 1]!
    records[record + 12] = w[r + I.MTIME]!
    records[record + 13] = w[r + I.MTIME + 1]!
    records[record + 14] = w[r + I.CTIME]!
    records[record + 15] = w[r + I.CTIME + 1]!
    records[record + 16] = StatHas.MODE | StatHas.OWNER | StatHas.BLOCKS | (rdev !== 0 ? StatHas.RDEV : 0) | (isFifo ? StatHas.FIFO : 0)
    records[record + 17] = mode & PERMISSIONS
    records[record + 18] = w[r + I.UID]!
    records[record + 19] = w[r + I.GID]!
    records[record + 20] = blocks % TWO_32
    records[record + 21] = Math.floor(blocks / TWO_32)
    records[record + Record.RDEV] = rdev
    records[record + 23] = 0
    // The plain loads above must not move below the next one.
    Atomics.store(nothing, 0, 0)
    if ((before & 1) !== 0 || mode === 0 || Atomics.load(words, r + I.SEQ) !== before || w[HEAD + Head.MOVED] !== who[Who.MOVED]) return false
    records[record + Record.INO] = ino
    records[record + Record.SEQ] = before
    return true
  }
  /**
   * Whether somebody may have looked at the mask before it changed, and end or stop the process for it. The lock comes
   * first: who has given it back has written `Kill` or `Stopped` before.
   */
  function isSending(row: number, process: number): boolean {
    return Atomics.load(words, HEAD + Head.LOCK) !== 0 || Atomics.load(words, row + P.Kill) !== 0 || Atomics.load(words, process + P.Stopped) !== 0
  }
  function maskAt(view: DataView, at: number): number {
    return (view.getInt32(at, true) << 1) | ((view.getInt32(at + 4, true) & CANCEL_HIGH) !== 0 ? 1 : 0)
  }
  function putMask(view: DataView, at: number, blocked: number): void {
    view.setInt32(at, blocked >>> 1, true)
    view.setInt32(at + 4, (blocked & 1) !== 0 ? CANCEL_HIGH : 0, true)
  }
  /**
   * Only this Worker changes the mask of this thread, so it needs no lock. Whoever sends a signal has the lock from its
   * look at the mask until it has written down what follows: in `Pending` or `Kill`, or in `Shared` or `Stopped` of the
   * process. This stores the mask first and looks then, so that one of them sees the other.
   *
   * A signal that this thread let through before is not held back now: its handler runs first.
   */
  function quickMask(slot: number, home: number, view: DataView, limit: number, how: number, set: number, old: number): number {
    const row = PROCS + slot * P.WORDS
    const process = PROCS + home * P.WORDS
    if (--masks <= 0 || w[row + P.Kill] !== 0 || w[process + P.Stopped] !== 0) {
      masks = MASKS_A_TURN
      return SLOW
    }
    if (set + MASK_BYTES > limit || old + MASK_BYTES > limit) return SLOW
    const change = how & ~NO_DISPATCH
    const blocked = w[row + P.Blocked]!
    let next = blocked
    if (set !== 0) {
      const wanted = maskAt(view, set)
      if (change === MaskChange.Block) next = blocked | wanted
      else if (change === MaskChange.Unblock) next = blocked & ~wanted
      else if (change === MaskChange.Set) next = wanted
      else return SLOW
      next &= ~NEVER_BLOCKED
    }
    const heldBack = next & blocked
    if (((w[row + P.Pending]! | w[process + P.Shared]!) & ~heldBack) !== 0) return SLOW
    if (next !== blocked) {
      publish(row + P.Blocked, next)
      const holdsMore = (next & ~blocked) !== 0
      if ((holdsMore && isSending(row, process)) || ((Atomics.load(words, row + P.Pending) | Atomics.load(words, process + P.Shared)) & ~heldBack) !== 0) {
        publish(row + P.Blocked, blocked)
        return SLOW
      }
    }
    if (old !== 0) putMask(view, old, blocked)
    return 0
  }
  /** The mask of a thread that may have to end, or to run a handler, after it. 0, or -errno. */
  function mask(slot: number, view: DataView, limit: number, how: number, set: number, old: number): number {
    if (set + MASK_BYTES > limit || old + MASK_BYTES > limit) return -EFAULT
    const change = how & ~NO_DISPATCH
    if (set !== 0 && (change < MaskChange.Block || change > MaskChange.Set)) return -EINVAL
    // Both may be the same place.
    const wanted = set === 0 ? 0 : maskAt(view, set)
    if (old !== 0) putMask(view, old, w[PROCS + slot * P.WORDS + P.Blocked]!)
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

