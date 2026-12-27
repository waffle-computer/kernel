/**
 * Calls on files of the folder that a program has open. The core in Rust has looked whether the program may make them, and leaves them to
 * this.
 */
import { SLOW } from "../../../abi/gate.ts"
import { Stat } from "../../../abi/calls.ts"
import { FILESTAT_EXT_BYTES, MOST_AT_ONCE } from "../../../abi/results.ts"
import { STATFS_BYTES, writeRoom } from "../../../abi/room.ts"
import {
  CHANGEABLE_FLAGS,
  EBADF,
  EFAULT,
  EINVAL,
  EISDIR,
  ENOTTY,
  ERANGE,
  FT_FILE,
  MOST_PIECES,
  pickTime,
  saysTimes,
  SetTime,
  Whence,
  writeByteString,
  writeU64,
} from "../../../abi/wire.ts"
import { GoesOn } from "../../../core/shared-numbers.ts"
import { Arrived, type Held, isDirectory, isPathOnly } from "../core.ts"
import { type Called, said, tellStat, tellWord } from "./called.ts"
import type { HeldBy } from "./core.ts"
import type { Calls } from "./in-front.ts"
import { type Folder, newRoom } from "./path-calls.ts"

/** So many bytes a call writes in several pieces that arrive as one, whatever others write to the end meanwhile. */
const joined = new Uint8Array(65536)
const LONG_BYTES = 8
const DIRENT_BYTES = 24
/** Where the places of a listing's entry are. */
const Dirent = { NEXT: 0, INODE: 8, LENGTH: 16, TYPE: 20 } as const
/** Where the bridge finds the range of a lock, as `fd_lock` tells one. */
const Range = { START: 8, LENGTH: 16 } as const
const LAST_BYTE = 2n ** 63n - 1n
/** The question of `ioctl` how many bytes there are to read. */
const FIONREAD = 0x541b

export function fileCalls(program: Called, folder: Folder): Calls {
  const { core } = folder
  /** Makes a call, if that is on a file of the folder. */
  const on = (fd: number, call: (at: HeldBy) => number): number => {
    const at = core.heldAt(program.begin(), fd)
    return at ? call(at) : SLOW
  }
  return {
    ...moves(program, folder, on),
    ...looks(program, folder, on),
    ...changes(folder, on),
    ...directories(program, folder, on),
  }
}
type On = (fd: number, call: (at: HeldBy) => number) => number

// Contents

/** The pieces of a program's memory that a call names, and where it wants to hear how many bytes were moved. */
interface Pieces {
  readonly list: number
  readonly count: number
  readonly out: number
}
/** Reads or writes a piece, after so many bytes of the call. Answers how many bytes those were, or a negative errno. */
type Step = (piece: Uint8Array, done: number) => number

function moves(program: Called, { held }: Folder, on: On): Calls {
  const { guest } = program

  /** One piece, a part at a time. So a thread that is told to stop doesn't go on until the end. */
  function movePiece(at: number, length: number, before: number, step: Step): number {
    let done = 0
    while (done < length) {
      const wanted = Math.min(length - done, MOST_AT_ONCE)
      const moved = step(guest.bytes.subarray(at + done, at + done + wanted), before + done)
      if (moved < 0) return done > 0 ? done : moved
      done += moved
      if (moved < wanted) break
    }
    return done
  }
  /** What was moved before something went wrong counts, as on Linux. */
  function moveAll(pieces: Uint32Array, count: number, step: Step): number {
    let done = 0
    for (let i = 0; i < count; i++) {
      const [at, length] = [pieces[i * 2]!, pieces[i * 2 + 1]!]
      const moved = guest.holds(at, length) ? movePiece(at, length, done, step) : -EFAULT
      if (moved < 0) return done > 0 ? done : moved
      done += moved
      if (moved < length) break
    }
    return done
  }
  function move(
    { list, count, out }: Pieces,
    call: (pieces: Uint32Array, total: number) => number,
  ): number {
    if (count >>> 0 > MOST_PIECES) return EINVAL
    if (!guest.holds(out >>> 0, Int32Array.BYTES_PER_ELEMENT)) return EFAULT
    const pieces = guest.pieces(list >>> 0, count)
    if (!pieces) return EFAULT
    let total = 0
    for (let i = 0; i < count; i++) total += pieces[i * 2 + 1]!
    const done = call(pieces, total)
    if (done < 0) return -done
    program.moves(done)
    return tellWord(program, out, done)
  }
  const read = (at: Held, asked: Pieces, step: Step): number =>
    move(asked, (pieces, total) => {
      // As on Linux, only `read` says of nothing that it is no file to read from.
      if (total === 0) return asked.count === 1 && isDirectory(at) ? -EISDIR : 0
      return moveAll(pieces, asked.count, step)
    })
  const write = (asked: Pieces, step: Step): number =>
    move(asked, (pieces, total) => {
      if (total === 0) return 0
      const isShort = asked.count > 1 && total <= joined.length
      return isShort ? writeJoined(pieces, asked.count, step) : moveAll(pieces, asked.count, step)
    })
  function writeJoined(pieces: Uint32Array, count: number, step: Step): number {
    let end = 0
    for (let i = 0; i < count; i++) {
      const length = pieces[i * 2 + 1]!
      if (!guest.copyTo(joined, end, pieces[i * 2]!, length)) return -EFAULT
      end += length
    }
    return step(joined.subarray(0, end), 0)
  }
  return {
    "wasi_snapshot_preview1.fd_read": [
      "iiii",
      (fd: number, list: number, count: number, out: number) =>
        on(fd, ({ held: at }) => read(at, { list, count, out }, (into) => held.read(at, into))),
    ],
    "wasi_snapshot_preview1.fd_write": [
      "iiii",
      (fd: number, list: number, count: number, out: number) =>
        on(fd, ({ held: at }) => write({ list, count, out }, (from) => held.write(at, from))),
    ],
    "wasi_snapshot_preview1.fd_pread": [
      "iiifi",
      (fd: number, list: number, count: number, position: number, out: number) =>
        on(fd, ({ held: at }) =>
          read(at, { list, count, out }, (into, done) => held.readAt(at, into, position + done)),
        ),
    ],
    "wasi_snapshot_preview1.fd_pwrite": [
      "iiifi",
      (fd: number, list: number, count: number, position: number, out: number) =>
        on(fd, ({ held: at }) =>
          write({ list, count, out }, (from, done) => held.writeAt(at, from, position + done)),
        ),
    ],
  }
}

// What it is

function looks(program: Called, { core, held }: Folder, on: On): Calls {
  const { guest } = program
  const stat = new Stat()
  const room = newRoom()

  const statOf = (fd: number, out: number, isWhole: boolean): number =>
    on(fd, ({ held: at, where }) => {
      const errno = held.stat(at, where, stat)
      return errno < 0 ? -errno : tellStat(program, out, stat, isWhole)
    })
  function seek(at: Held, offset: number, whence: number, out: number): number {
    if (!guest.holds(out >>> 0, LONG_BYTES)) return EFAULT
    const position = held.seek(at, offset, whence)
    if (position < 0) return -position
    writeU64(guest.view, out >>> 0, position)
    return 0
  }
  function roomOf(at: Held, out: number, bytes: number): number {
    if (bytes !== STATFS_BYTES) return EINVAL
    const errno = held.room(at, room)
    if (errno < 0) return -errno
    if (!guest.holds(out >>> 0, bytes)) return EFAULT
    writeRoom(guest, out >>> 0, room)
    return 0
  }
  /** As on Linux, how far the end of a file is from the position. The program gets the low half of a longer number. Any errno is negative. */
  function leftIn(at: Held, asked: number, out: number): number {
    if (isPathOnly(at)) return -EBADF
    if (asked !== FIONREAD || at.type !== FT_FILE) return -ENOTTY
    const [from, end] = [held.placeAt(at, Whence.CUR), held.placeAt(at, Whence.END)]
    if (from < 0 || end < 0) return Math.min(from, end)
    return -tellWord(program, out, end - from)
  }
  /** Locks go by the bytes that are meant, and only this knows where the position and the end are. The core goes on from there. */
  function range(at: Held, whence: number, start: bigint, length: bigint): number {
    const base = held.placeAt(at, whence)
    if (base < 0) return -base
    const from = BigInt(base) + start
    core.stageLong(Range.START, from > LAST_BYTE ? LAST_BYTE : from)
    core.stageLong(Range.LENGTH, length)
    return GoesOn.ANEW
  }
  return {
    "wasi_snapshot_preview1.fd_filestat_get": [
      "ii",
      (fd: number, out: number) => statOf(fd, out, false),
    ],
    "runtime_fs.fd_filestat_ext": [
      "iii",
      (fd: number, out: number, bytes: number) =>
        bytes === FILESTAT_EXT_BYTES ? statOf(fd, out, true) : EINVAL,
    ],
    "wasi_snapshot_preview1.fd_seek": [
      "ifii",
      (fd: number, offset: number, whence: number, out: number) =>
        on(fd, ({ held: at }) => seek(at, offset, whence, out)),
    ],
    "wasi_snapshot_preview1.fd_tell": [
      "ii",
      (fd: number, out: number) => on(fd, ({ held: at }) => seek(at, 0, Whence.CUR, out)),
    ],
    "runtime_fs.fd_statfs": [
      "iii",
      (fd: number, out: number, bytes: number) => on(fd, ({ held: at }) => roomOf(at, out, bytes)),
    ],
    "runtime_proc.tty_ioctl": [
      "iii",
      (fd: number, asked: number, out: number) =>
        on(fd, ({ held: at }) => leftIn(at, asked >>> 0, out)),
    ],
    "runtime_fs.fd_lock": [
      "iiiiIIi",
      (
        fd: number,
        _command: number,
        _mode: number,
        whence: number,
        start: bigint,
        length: bigint,
      ) => on(fd, ({ held: at }) => range(at, whence, start, length)),
    ],
  }
}

// What changes it

function changes({ core, held }: Folder, on: On): Calls {
  function setTimes(
    { held: at, where }: HeldBy,
    accessed: bigint,
    modified: bigint,
    which: number,
  ): number {
    if (!saysTimes(which)) return -EINVAL
    const atime = pickTime(which, SetTime.ATIME, SetTime.ATIME_NOW, accessed)
    const mtime = pickTime(which, SetTime.MTIME, SetTime.MTIME_NOW, modified)
    return held.setTimes(at, where, atime, mtime)
  }
  function setFlags(fd: number, { held: at, where }: HeldBy, asked: number): number {
    const flags = asked & CHANGEABLE_FLAGS
    return held.prepareFlags(at, flags) || core.setFlags(where.slot, fd, at, flags)
  }
  const save = (fd: number): number => on(fd, ({ held: at }) => said(held.save(at)))
  return {
    "wasi_snapshot_preview1.fd_filestat_set_size": [
      "if",
      (fd: number, size: number) =>
        on(fd, ({ held: at }) => (size < 0 ? EINVAL : said(held.truncate(at, size)))),
    ],
    "wasi_snapshot_preview1.fd_filestat_set_times": [
      "iIIi",
      (fd: number, accessed: bigint, modified: bigint, which: number) =>
        on(fd, (at) => said(setTimes(at, accessed, modified, which))),
    ],
    "runtime_fs.fd_filestat_set_mode": [
      "ii",
      (fd: number, mode: number) =>
        on(fd, ({ held: at, where }) => said(held.chmod(at, where, mode))),
    ],
    "wasi_snapshot_preview1.fd_fdstat_set_flags": [
      "ii",
      (fd: number, flags: number) => on(fd, (at) => said(setFlags(fd, at, flags))),
    ],
    "wasi_snapshot_preview1.fd_sync": ["i", save],
    "wasi_snapshot_preview1.fd_datasync": ["i", save],
  }
}

// Directories

function directories(program: Called, folder: Folder, on: On): Calls {
  const { guest } = program
  const { held } = folder

  function list(at: Held, to: number, room: number, cookie: number, out: number): number {
    if (!guest.holds(to, room) || !guest.holds(out >>> 0, Int32Array.BYTES_PER_ELEMENT))
      return EFAULT
    const { bytes, view } = guest
    const header = new Uint8Array(DIRENT_BYTES)
    const fields = new DataView(header.buffer)
    let used = 0
    const errno = held.list(at, cookie, (name, inode, type, place) => {
      writeU64(fields, Dirent.NEXT, place)
      writeU64(fields, Dirent.INODE, inode)
      fields.setUint32(Dirent.LENGTH, name.length, true)
      fields.setUint32(Dirent.TYPE, type, true)
      // The last entry is cut where the room ends, which tells libc to ask again.
      const left = room - used
      const shown = Math.min(name.length, Math.max(0, left - DIRENT_BYTES))
      bytes.set(header.subarray(0, left), to + used)
      writeByteString(name, bytes, to + used + DIRENT_BYTES, shown)
      used = Math.min(room, used + DIRENT_BYTES + name.length)
      return used < room
    })
    if (errno < 0) return -errno
    view.setUint32(out >>> 0, used, true)
    return 0
  }
  /** The path of the directory in which the process works. */
  function workingIn(to: number, room: number, out: number): number {
    const path = pathOfWorkingIn(folder, program.begin())
    if (path === undefined) return SLOW
    return typeof path === "number" ? -path : tellPath(path, to >>> 0, room >>> 0, out)
  }
  /** The program learns how long it is also when it has no room for that. */
  function tellPath(path: string, to: number, room: number, out: number): number {
    if (!guest.holds(to, room)) return EFAULT
    const errno = tellWord(program, out, path.length)
    if (errno !== 0) return errno
    if (room < path.length) return ERANGE
    writeByteString(path, guest.bytes, to)
    return 0
  }
  return {
    "wasi_snapshot_preview1.fd_readdir": [
      "iiifi",
      (fd: number, to: number, room: number, cookie: number, out: number) =>
        on(fd, ({ held: at }) => list(at, to >>> 0, room >>> 0, cookie, out)),
    ],
    "runtime_fs.getcwd": ["iii", workingIn],
    "runtime_fs.fchdir": ["i", (fd: number) => on(fd, (at) => said(enter(folder, at)))],
  }
}
/** The path of the directory in which the process works, or a negative errno. Undefined when that is none of the folder. */
export function pathOfWorkingIn({ core, held }: Folder, slot: number): string | number | undefined {
  for (;;) {
    const before = core.workingIn(slot)
    if (!before) return undefined
    const path = held.workingIn(before.held.ticket, before.where)
    // Another thread may have left the directory meanwhile.
    if (core.workingIn(slot)?.held.ticket === before.held.ticket) return path
  }
}
/** `fchdir`. Answers a negative errno when the process may not work there. */
export function enter({ opening, paths }: Folder, { held: { ticket }, where }: HeldBy): number {
  // The walk has no step to go, and says what there is.
  const went = paths.goOn(new Arrived(where, ticket, ""), opening.directory)
  return typeof went === "number" ? went : -EBADF
}
