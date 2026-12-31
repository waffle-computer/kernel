/**
 * The imports of `abi/imports.ts` with the few that the joined kernel answers in another way: a short write to a
 * pipe in several pieces is one write, directories are listed straight into the guest, and files can be synced.
 * Five calls come from `core/`.
 */
import type { WorkerCalls } from "../worker/task/binding.ts"
import { writeEnds, type Task } from "../worker/task/task.ts"
import { BLOCK, type Calls, FdStat, GONE } from "../abi/calls.ts"
import { follow, SLOW } from "../abi/gate.ts"
import { GOES_ON, type GuestImport, isQuietMask, makeImports, hostImports } from "../abi/imports.ts"
import { accessErrno, areEmpty, MOST_AT_ONCE } from "../abi/results.ts"
import {
  type BlockingImport,
  blockingImport,
  type Placement,
  Restart,
  type Seat,
  type SeldomWaits,
} from "../abi/placement.ts"
import {
  Access,
  EFAULT,
  EINTR,
  EINVAL,
  type Guest,
  type GuestMemory,
  MOST_PIECES,
  Whence,
  writeByteString,
  writeU64,
} from "../abi/wire.ts"
import { threadImports } from "../threads/imports.ts"
import { movesAtPlace, type CombinedCalls, fiveCalls } from "../core.ts"
import { releasedInRust } from "../abi/today/released.ts"
import { SIGNATURES } from "../abi/file-calls.ts"
import { holding } from "../worker/task/holding.ts"
import { PIPE_BUF } from "../tables/layout.ts"
import { type AddedImport, FINISH_OPEN, modules } from "../modules.ts"
import { MORE, moreImports } from "./more-imports.ts"

/** What the modules beside the kernel add. */
function bound(
  seat: Seat<Task>,
  call: AddedImport,
  placement: Placement<Task>,
): WebAssembly.ImportValue {
  if (typeof call !== "function" && !("seldom" in call))
    return blockingImport(placement, seat, call)
  const [once, waits] = typeof call === "function" ? [call, undefined] : [call.seldom, GOES_ON]
  return placement.plain(seat, once as WebAssembly.ImportValue, "i".repeat(once.length), waits)
}
/** Only a program that asks for it can have more than one thread. */
const SPAWNS = "thread-spawn"

const DIRENT_BYTES = 24
/** Listing so many bytes takes as long as a short call. */
const LISTED_PER_CALL = 128
/** Reused for writes in pieces. Nothing in it outlives the call, and nobody gets more of it than the call has put there. */
const joined = new Uint8Array(PIPE_BUF)
/** Reused by calls that write nothing. */
const fdstat = new FdStat()

/** `raw` is for the calls of the core only. All others see its memory as a `GuestMemory`. */
export function makeGuestImports(
  wanted: readonly GuestImport[],
  seat: Seat<Task>,
  raw: Guest,
  calls: WorkerCalls,
  given: Placement<Task>,
): WebAssembly.Imports {
  seat.notes.push(calls.noteOf(seat))
  if ("fast" in calls) return comparison(wanted, seat, raw, calls, given)
  const imports = hostImports(wanted, seat, raw, calls, given, () =>
    releasedInRust(seat, raw, calls.core, calls.kernel, calls),
  ) as Record<string, Record<string, WebAssembly.ImportValue>>
  const threads = threadImports(seat, raw, calls, given)
  const host = calls.hostImports(seat, raw)
  for (const { module, name } of wanted) {
    const key = `${module}.${name}`
    const added = host[key]
    const thread = threads[key]
    if (added) imports[module]![name] = bound(seat, added, given)
    else if (thread) imports[module]![name] = thread()
  }
  return imports
}

function comparison(
  wanted: readonly GuestImport[],
  seat: Seat<Task>,
  raw: Guest,
  calls: CombinedCalls,
  given: Placement<Task>,
): WebAssembly.Imports {
  const guest: GuestMemory = raw
  /** The two calls that memory of the program is lent to. */
  const io: Pick<Calls<Task>, "read" | "write"> = calls
  const placement = wanted.some(({ name }) => name === SPAWNS) ? holding(given, seat, calls) : given
  const five = fiveCalls(calls, seat, raw)
  const { kernel } = calls
  const { core } = kernel
  const jobs = core ? () => releasedInRust(seat, guest, core, kernel, calls) : undefined
  const imports = makeImports(wanted, seat, guest, calls, placement, jobs) as Record<
    string,
    Record<string, WebAssembly.ImportValue>
  >
  const code = (result: number): number =>
    result < 0 && result !== BLOCK && result !== GONE ? -result : result

  /** Whether a pipe must take these pieces as one write. */
  function isShort(pieces: Uint32Array, count: number): boolean {
    let total = 0
    let used = 0
    for (let i = 0; i < count; i++) {
      const length = pieces[i * 2 + 1]!
      total += length
      if (length > 0) used++
    }
    return used > 1 && total <= PIPE_BUF
  }
  /** Copies the pieces to `joined`, and answers how many bytes that were, or -1 when one is not in memory. */
  function gather(pieces: Uint32Array, count: number): number {
    let at = 0
    for (let i = 0; i < count; i++) {
      const length = pieces[i * 2 + 1]!
      if (!guest.copyTo(joined, at, pieces[i * 2]!, length)) return -1
      at += length
    }
    return at
  }
  function write(fd: number, iovs: number, count: number, out: number): number {
    // All of it is written, and only the disk has not said so.
    if (seat.proc.ticket !== 0) return endWrite(out, 0)
    if (count >>> 0 > MOST_PIECES) return EINVAL
    // Nothing is written when the program could not learn how much it was.
    if (!guest.holds(out >>> 0, 4)) return EFAULT
    const pieces = guest.pieces(iovs >>> 0, count)
    if (!pieces) return endWrite(out, EFAULT)
    // One empty piece goes to the kernel, which knows whom `write` has to answer more than that it may.
    if (count !== 1 && seat.progress === 0 && areEmpty(pieces, count))
      return endWrite(out, accessErrno(calls, seat.proc, fd, Access.WRITE, fdstat))
    if (count < 2 || seat.progress > 0) return scattered(fd, pieces, count, out)
    if (!isShort(pieces, count) || !calls.isPipe(seat.proc, fd))
      return scattered(fd, pieces, count, out)
    const total = gather(pieces, count)
    if (total < 0) return EFAULT
    const n = calls.write(seat.proc, fd, joined.subarray(0, total))
    if (n < 0) return code(n)
    guest.view.setUint32(out >>> 0, n, true)
    return 0
  }
  /**
   * As in `abi/imports.ts`: each piece until it is all written, with what was moved kept on the seat. After a wait the list can
   * be another one, also a shorter one than what was moved.
   */
  function scattered(fd: number, pieces: Uint32Array, count: number, out: number): number {
    let skip = seat.progress
    for (let i = 0; i < count; i++) {
      const from = pieces[i * 2]!
      const length = pieces[i * 2 + 1]!
      if (skip >= length && (skip > 0 || count > 1)) {
        skip -= length
        continue
      }
      if (!guest.holds(from, length)) return endWrite(out, EFAULT)
      const errno = writeAll(fd, from + skip, length - skip, i < count - 1)
      skip = 0
      if (errno === BLOCK || errno === GONE) return errno
      if (errno !== 0) return endWrite(out, errno)
    }
    if (seat.progress > 0) return endWrite(out, 0)
    // All pieces are empty, so nobody has asked yet whether the descriptor is one to write to. Linux does.
    const errno = writeAll(fd, 0, 0, false)
    return errno === BLOCK || errno === GONE ? errno : endWrite(out, errno)
  }
  function writeAll(fd: number, from: number, length: number, goesOn: boolean): number {
    for (let since = 0; ;) {
      const n = io.write(
        seat.proc,
        fd,
        guest.bytes.subarray(from, from + Math.min(length, MOST_AT_ONCE)),
        goesOn || length > MOST_AT_ONCE,
      )
      if (n < 0) return code(n)
      seat.progress += n
      if (n === length) return 0
      from += n
      length -= n
      since += n
      if (since < MOST_AT_ONCE) continue
      since = 0
      const turn = calls.tick(seat.proc)
      if (turn !== 0) return turn
    }
  }
  /** Say how much was written, or `errno` if nothing was. With `O_SYNC` also why it could not be saved, as on Linux. */
  function endWrite(out: number, errno: number): number {
    const total = seat.progress
    const saved = calls.saveWritten(seat.proc, total)
    if (saved === BLOCK) return BLOCK
    seat.progress = 0
    writeEnds(seat.proc)
    if (saved < 0) return code(saved)
    if (errno !== 0 && total === 0) return errno
    guest.view.setUint32(out >>> 0, total, true)
    return 0
  }

  const scratch = new Uint8Array(DIRENT_BYTES)
  const fields = new DataView(scratch.buffer)
  function readdir(fd: number, buf: number, len: number, cookie: bigint, used: number): number {
    buf >>>= 0
    len >>>= 0
    if (!guest.holds(buf, len) || !guest.holds(used >>> 0, 4)) return EFAULT
    const { bytes, view } = guest
    let at = 0
    const found = calls.list(seat.proc, fd, Number(cookie), (name, ino, type, next) => {
      writeU64(fields, 0, next)
      writeU64(fields, 8, ino)
      fields.setUint32(16, name.length, true)
      fields.setUint32(20, type, true)
      // The last entry is cut where the buffer ends, which tells libc to ask again.
      bytes.set(at + DIRENT_BYTES <= len ? scratch : scratch.subarray(0, len - at), buf + at)
      at += DIRENT_BYTES
      if (at < len) writeByteString(name, bytes, buf + at, Math.min(name.length, len - at))
      at += name.length
      return at < len
    })
    placement.charge(at / LISTED_PER_CALL)
    if (found < 0) return code(found)
    view.setUint32(used >>> 0, Math.min(at, len), true)
    return 0
  }

  function tell(fd: number, out: number): number {
    const position = calls.seek(seat.proc, fd, 0, Whence.CUR)
    if (position < 0) return -position
    if (!guest.holds(out >>> 0, 8)) return EFAULT
    writeU64(guest.view, out >>> 0, position)
    return 0
  }

  const waits = (
    arity: number,
    call: BlockingImport["call"],
    restart: Restart,
    interrupted: BlockingImport["call"],
  ): BlockingImport => ({ arity, call, restart, interrupted })
  const never = (): number => EINTR
  /** A call that never waits, or seldom, with the place where a long run of them gives way. */
  const plain = (
    signature: string,
    call: WebAssembly.ImportValue,
    seldom?: SeldomWaits,
  ): WebAssembly.ImportValue => placement.plain(seat, call, signature, seldom)
  const added = Object.assign(
    {},
    ...modules.imports.map((make) => make(seat, raw, calls)),
  ) as Readonly<Record<string, AddedImport>>
  /**
   * An `open` that waits for another program does so in a second import, so all others cost a plain call. That wait ends for
   * every handler without `SA_RESTART`, and the one for the page only for signals that ask the program to end.
   */
  function opening(
    signature: string,
    open: (...args: number[]) => number,
  ): WebAssembly.ImportValue {
    const second = added[FINISH_OPEN]
    if (!second) return plain(signature, open, GOES_ON)
    const first = (
      a: number,
      b: number,
      c: number,
      d: number,
      e: number,
      f: number,
      g: number,
      h: number,
      i: number,
    ): number => {
      const errno = open(a, b, c, d, e, f, g, h, i)
      if (errno !== 0 || calls.halfOpen === 0) return errno
      seat.progress = calls.halfOpen
      calls.halfOpen = 0
      return SLOW
    }
    const begin = plain(signature, first, GOES_ON)
    return follow(signature, begin, bound(seat, second, placement), seat.broken)
  }
  const FILE_MODE = 0o600
  const own: Readonly<Record<string, () => WebAssembly.ImportValue>> = {
    // These use no files.
    ...threadImports(seat, guest, calls, given),
    "wasi_snapshot_preview1.fd_write": () =>
      placement.blocking(seat, {
        arity: 4,
        call: write,
        // As on Linux, no signal ends a write that returns only when it is on the disk.
        get restart() {
          return seat.proc.saves ? Restart.NOINTR : Restart.SYS
        },
        interrupted: (_fd, _iovs, _count, out) => endWrite(out, EINTR),
      }),
    "wasi_snapshot_preview1.fd_sync": () =>
      placement.blocking(
        seat,
        waits(1, (fd) => code(calls.fsync(seat.proc, fd)), Restart.NOINTR, never),
      ),
    "wasi_snapshot_preview1.fd_datasync": () =>
      placement.blocking(
        seat,
        waits(1, (fd) => code(calls.fsync(seat.proc, fd)), Restart.NOINTR, never),
      ),
    "runtime_fs.sync": () =>
      placement.blocking(
        seat,
        waits(0, () => calls.sync(seat.proc), Restart.NOINTR, never),
      ),
    "wasi_snapshot_preview1.fd_pread": () =>
      placement.blocking(seat, movesAtPlace(seat, raw, calls).read),
    "wasi_snapshot_preview1.fd_pwrite": () =>
      placement.blocking(seat, movesAtPlace(seat, raw, calls).write),
    "wasi_snapshot_preview1.fd_tell": () => plain("ii", tell),
    "wasi_snapshot_preview1.fd_readdir": () =>
      plain("iiiIi", readdir as WebAssembly.ImportValue, GOES_ON),
    "runtime_fs.path_open_mode": () => opening(SIGNATURES.open, five.open),
    "wasi_snapshot_preview1.path_open": () =>
      opening("iiiiinxii", (fd, dirflags, path, length, oflags, rights, fdflags, out) =>
        five.open(fd!, dirflags!, path!, length!, oflags!, rights!, fdflags!, FILE_MODE, out!),
      ),
    "wasi_snapshot_preview1.fd_close": () =>
      plain(SIGNATURES.close, five.close as WebAssembly.ImportValue),
    "runtime_fs.path_filestat_ext": () =>
      plain(SIGNATURES.stat, five.stat as WebAssembly.ImportValue, GOES_ON),
    "runtime_proc.fd_dup": () => plain(SIGNATURES.dup, five.dup as WebAssembly.ImportValue),
    "runtime_proc.dup": () => plain("i", (fd: number) => five.dup(fd, 0, 0)),
    // The first fork of a program waits until the module for its children is made.
    "runtime_proc.fork_reserve": () =>
      placement.blocking(
        seat,
        waits(0, () => calls.forkReserve(seat.proc), Restart.NOINTR, never),
      ),
    "runtime_proc.signal_mask": () =>
      placement.blocking(seat, {
        ...waits(3, five.mask, Restart.NOINTR, never),
        quick: five.quickMask,
        isQuiet: isQuietMask,
        holdsBack: (how) => !isQuietMask(how) && calls.wouldHoldBack(seat.proc),
      }),
  }
  let more: ReturnType<typeof moreImports> | undefined
  for (const { module, name } of wanted) {
    const key = `${module}.${name}`
    const make = own[key]
    const another = added[key]
    if (another) {
      imports[module]![name] = bound(seat, another, placement)
      continue
    }
    if (make) {
      imports[module]![name] = make()
      continue
    }
    if (!MORE.has(key)) continue
    more ??= moreImports(seat, guest, calls)
    const [signature, call, seldom] = more[key]!
    imports[module]![name] = plain(signature, call as WebAssembly.ImportValue, seldom)
  }
  return imports
}
