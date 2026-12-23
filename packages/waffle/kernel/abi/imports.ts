import { processors } from "../core.ts"
import {
  BLOCK,
  type Calls,
  ChildEvent,
  DirEntry,
  type ExecRequest,
  FdStat,
  GONE,
  type PollEntry,
  SignalInfo,
  Stat,
  type StringBlock,
} from "./calls.ts"
import { readAnyExec, readAnySpawn } from "./today/exec-json.ts"
import {
  type BlockingImport,
  blockingImport,
  NO_DEADLINE,
  type Placement,
  Restart,
  type Seat,
  type SeldomWaits,
  type SystemCall,
} from "./placement.ts"
import { MOST_AT_ONCE, resultOf, writeStat } from "./results.ts"
import { releasedImports } from "./today/released.ts"
import { LEAVE } from "./trap.ts"
import {
  Access,
  accessOfRights,
  Clock,
  clockErrno,
  EFAULT,
  EINTR,
  EINVAL,
  ENOSYS,
  ENOTSUP,
  ERANGE,
  FdFlag,
  type Guest,
  MOST_PIECES,
  msOfNs,
  Open,
  pickTime,
  rightsOfAccess,
  SetTime,
  SignalMode,
  Signal,
  WaitOption,
  WANT_END,
  writeByteString,
  writeNs,
  writeU64,
} from "./wire.ts"

const FOLLOW = 1
const IOVEC_BYTES = 8
const FDSTAT_BYTES = 24
const FILESTAT_BYTES = 64
const FILESTAT_EXT_BYTES = 96
const DIRENT_BYTES = 24
const WAIT_BYTES = 20
const SIGINFO_BYTES = 24
const RLIMIT_BYTES = 16
const KERNEL_CWD = 1
const NO_DISPATCH = 0x100
const TIMER_ABSTIME = 1
/** The seconds and the nanoseconds of `clock_nanosleep`, without the padding behind them. */
const TIMESPEC_BYTES = 12
const nothing = (): void => undefined
/** `poll_oneoff` tags, record sizes and the poll-state marks of docs/host-abi.md. */
enum Sub {
  CLOCK = 0,
  FD_READ = 1,
  FD_WRITE = 2,
  FD_STATE = 3,
  FD_RDHUP = 4,
  BYTES = 48,
  EVENT_BYTES = 32,
}
const REVENTS_MARK = 0x8000
const REVENTS_SHIFT = 8
const RDHUP_MARK = 0x4000
const HANGUP = 1
export enum PollBit {
  IN = 0x1,
  OUT = 0x4,
  ERR = 0x8,
  HUP = 0x10,
  NVAL = 0x20,
  RDHUP = 0x2000,
}
/** The bits that a mark has at their place in `poll`, moved up. */
const MOVED = PollBit.IN | PollBit.OUT | PollBit.ERR | PollBit.HUP | PollBit.NVAL
/**
 * What a subscription waits for, by its tag. `FD_STATE` waits for errors only. A read is over at the end too, so it asks
 * whether there is one, for a program that wants to hear of both.
 */
const WANTED: readonly number[] = [0, Access.READ | WANT_END, Access.WRITE, 0, WANT_END]
/** What `poll` has read of each question, of which there are at most this many. Nothing in them outlives the call. */
const tags = new Uint8Array(MOST_PIECES)
const dues = new Float64Array(MOST_PIECES)
/** When a subscription is due that has a type or a clock that nobody knows: before all others, and also beside what is ready. */
const REFUSED = -Infinity
/** Whether a subscription with this tag is about a descriptor. */
const isWatched = (tag: number): boolean => tag > Sub.CLOCK && tag <= Sub.FD_RDHUP
const marksOf = (revents: number): number =>
  REVENTS_MARK |
  ((revents & MOVED) << REVENTS_SHIFT) |
  (revents & PollBit.HUP ? HANGUP : 0) |
  (revents & PollBit.RDHUP ? RDHUP_MARK : 0)
const RANDOM_CHUNK = 65536
const RANDOM = new Uint8Array(RANDOM_CHUNK)
/** What a piece of a read can answer besides an errno: the file or the pipe had no more, or others have their turn now. */
const ENDED = 1
const AWAY = 2

export interface GuestImport {
  readonly module: string
  readonly name: string
}
export type { StringBlock }

function writeStrings(guest: Guest, block: StringBlock, pointers: number, at: number): number {
  const { bytes, count } = block
  if (!guest.holds(at, bytes.length) || !guest.holds(pointers, count * 4)) return EFAULT
  guest.bytes.set(bytes, at)
  const view = guest.view
  let start = 0
  for (let i = 0; i < count; i++) {
    view.setUint32(pointers + i * 4, at + start, true)
    start = bytes.indexOf(0, start) + 1
  }
  return 0
}

/** Argument types of the imports that take an i64. All others take i32 only. */
const WIDE: Readonly<Record<string, string>> = {
  clock_time_get: "iIi",
  fd_filestat_set_size: "iI",
  fd_filestat_set_times: "iIIi",
  fd_readdir: "iiiIi",
  fd_seek: "iIii",
  path_open: "iiiiiIIii",
  path_open_mode: "iiiiiIIiii",
}
/** Imports that wait when a name, a page or the disk's room has to come first. */
const SELDOM_WAIT = new Set([
  "fd_readdir",
  "fd_filestat_set_size",
  "path_create_directory",
  "path_create_directory_mode",
  "path_filestat_get",
  "path_filestat_ext",
  "path_filestat_set_mode",
  "path_link",
  "path_open",
  "path_open_mode",
  "path_readlink",
  "path_remove_directory",
  "path_rename",
  "path_symlink",
  "path_unlink_file",
  "path_access",
  "chdir",
])
/** Handlers run at once, and the call goes on after them. */
export const GOES_ON: SeldomWaits = { restart: Restart.NOINTR, interrupted: () => EINTR }
/** Imports that have no result or that are stubs with fewer arguments than the guest passes. */
const UNMETERED = new Set([
  "proc_exit",
  "fd_get_seals",
  "fd_add_seals",
  "start_status",
  "release_start_status",
])
/** Both `path_open` and `path_open_mode` carry more arguments than a waiting call may have. */
export type AnyImport = (...args: never[]) => unknown

/**
 * The imports a program asks for, bound to `seat` and `guest`. Nothing here keeps state of its own,
 * so one import object serves every instance that uses the seat, one after the other.
 */
export function makeImports<P>(
  wanted: readonly GuestImport[],
  seat: Seat<P>,
  guest: Guest,
  calls: Calls<P>,
  placement: Placement<P>,
): WebAssembly.Imports {
  const stat = new Stat()
  const entry = new DirEntry()
  const child = new ChildEvent()
  const fdstat = new FdStat()
  const info = new SignalInfo()
  const code = resultOf
  const holdsPath = (ptr: number, len: number): boolean => guest.holds(ptr >>> 0, len >>> 0)
  /** A call with a path. A path that isn't whole inside the memory is never read, also not the part that is there. */
  const onPath = (ptr: number, len: number, call: (path: string) => number): number =>
    holdsPath(ptr, len) ? code(call(guest.path(ptr, len))) : EFAULT
  /** The same with two paths. Both are looked at before either is read. */
  function onPaths(
    ptr: number,
    len: number,
    otherPtr: number,
    otherLen: number,
    call: (path: string, other: string) => number,
  ): number {
    if (!holdsPath(ptr, len) || !holdsPath(otherPtr, otherLen)) return EFAULT
    return code(call(guest.path(ptr, len), guest.path(otherPtr, otherLen)))
  }
  const store = (ptr: number, result: number): number => {
    if (result < 0) return -result
    if (!guest.holds(ptr >>> 0, 4)) return EFAULT
    guest.view.setUint32(ptr >>> 0, result, true)
    return 0
  }
  /** Leave the guest if the call ended the process. */
  const alive = (result: number): number => {
    if (result === GONE) throw LEAVE
    return result
  }

  /** What a call has done so far stays on the seat while it waits, or while others have their turn. */
  function read(fd: number, iovs: number, count: number, out: number): number {
    if (count >>> 0 > MOST_PIECES) return EINVAL
    if (!guest.holds(out >>> 0, 4)) return EFAULT
    let skip = seat.progress
    for (let i = 0; i < count; i++) {
      const at = (iovs >>> 0) + i * IOVEC_BYTES
      if (!guest.holds(at, IOVEC_BYTES)) return endMove(out, EFAULT)
      const ptr = guest.view.getUint32(at, true)
      const len = guest.view.getUint32(at + 4, true)
      if (skip >= len) {
        skip -= len
        continue
      }
      if (!guest.holds(ptr, len)) return endMove(out, EFAULT)
      const n = readPiece(fd, ptr + skip, len - skip)
      skip = 0
      if (n === GONE || n === AWAY) return n === AWAY ? BLOCK : GONE
      if (n === BLOCK && seat.progress === 0) return BLOCK
      if (n < 0) return endMove(out, -n)
      if (n === ENDED) break
    }
    return endMove(out, 0)
  }
  /** Answers 0 when all came, and otherwise `ENDED`, `AWAY` when the turn is over, or what the kernel said. */
  function readPiece(fd: number, ptr: number, len: number): number {
    for (;;) {
      const step = Math.min(len, MOST_AT_ONCE)
      const n = calls.read(seat.proc, fd, guest.bytes.subarray(ptr, ptr + step))
      if (n < 0) return n
      seat.progress += n
      if (n < step) return ENDED
      if (n === len) return 0
      ptr += n
      len -= n
      const turn = calls.tick(seat.proc)
      if (turn !== 0) return turn === BLOCK ? AWAY : turn
    }
  }
  /** A blocking write moves everything. */
  function write(fd: number, iovs: number, count: number, out: number): number {
    if (count >>> 0 > MOST_PIECES) return EINVAL
    if (!guest.holds(out >>> 0, 4)) return EFAULT
    let skip = seat.progress
    for (let i = 0; i < count; i++) {
      const at = (iovs >>> 0) + i * IOVEC_BYTES
      if (!guest.holds(at, IOVEC_BYTES)) return endMove(out, EFAULT)
      const ptr = guest.view.getUint32(at, true)
      const len = guest.view.getUint32(at + 4, true)
      // After a wait the list can be another one, also a shorter one than what was moved.
      if (skip >= len && (skip > 0 || count > 1)) {
        skip -= len
        continue
      }
      if (!guest.holds(ptr, len)) return endMove(out, EFAULT)
      const n = writePiece(fd, ptr + skip, len - skip)
      skip = 0
      if (n === BLOCK || n === GONE) return n
      if (n < 0) return endMove(out, -n)
    }
    return endMove(out, 0)
  }
  function writePiece(fd: number, ptr: number, len: number): number {
    for (let since = 0; ;) {
      const n = calls.write(
        seat.proc,
        fd,
        guest.bytes.subarray(ptr, ptr + Math.min(len, MOST_AT_ONCE)),
      )
      if (n < 0) return n
      seat.progress += n
      if (n === len) return 0
      ptr += n
      len -= n
      since += n
      if (since < MOST_AT_ONCE) continue
      since = 0
      const turn = calls.tick(seat.proc)
      if (turn !== 0) return turn
    }
  }
  /** Say how much was moved, or `errno` if nothing was. */
  function endMove(out: number, errno: number): number {
    const total = seat.progress
    seat.progress = 0
    return errno === 0 || total > 0 ? store(out, total) : errno
  }
  function random(ptr: number, len: number): number {
    ptr >>>= 0
    len >>>= 0
    if (!guest.holds(ptr, len)) return EFAULT
    while (seat.progress < len) {
      const chunk = RANDOM.subarray(0, len - seat.progress)
      guest.bytes.set(crypto.getRandomValues(chunk), ptr + seat.progress)
      seat.progress += chunk.length
      // Making one chunk takes an engine about as long as moving a megabyte.
      const turn = chunk.length === RANDOM_CHUNK ? calls.tick(seat.proc) : 0
      if (turn !== 0) return turn
    }
    seat.progress = 0
    return 0
  }

  function open(
    dirfd: number,
    dirflags: number,
    ptr: number,
    len: number,
    oflags: number,
    rights: bigint,
    fdflags: number,
    mode: number,
    out: number,
  ): number {
    const access = accessOfRights(rights) | (oflags & Open.WRITE_INTENT ? Access.WRITE : 0)
    if (!holdsPath(ptr, len) || !guest.holds(out >>> 0, 4)) return EFAULT
    const name = guest.path(ptr, len)
    return store(
      out,
      alive(
        calls.open(
          seat.proc,
          dirfd,
          name,
          (dirflags & FOLLOW) !== 0,
          oflags,
          access,
          fdflags,
          mode,
        ),
      ),
    )
  }
  function pathStat(
    dirfd: number,
    flags: number,
    ptr: number,
    len: number,
    out: number,
    extended: boolean,
  ): number {
    if (!guest.holds(out >>> 0, extended ? FILESTAT_EXT_BYTES : FILESTAT_BYTES)) return EFAULT
    if (!holdsPath(ptr, len)) return EFAULT
    const result = calls.stat(seat.proc, dirfd, guest.path(ptr, len), (flags & FOLLOW) !== 0, stat)
    if (result < 0) return resultOf(result)
    writeStat(guest.view, out >>> 0, stat, extended)
    return 0
  }
  function fdStat(fd: number, out: number, extended: boolean): number {
    if (!guest.holds(out >>> 0, extended ? FILESTAT_EXT_BYTES : FILESTAT_BYTES)) return EFAULT
    const result = calls.fstat(seat.proc, fd, stat)
    if (result < 0) return -result
    writeStat(guest.view, out >>> 0, stat, extended)
    return 0
  }
  function readdir(fd: number, buf: number, len: number, cookie: bigint, used: number): number {
    buf >>>= 0
    len >>>= 0
    if (!guest.holds(buf, len) || !guest.holds(used >>> 0, 4)) return EFAULT
    const { bytes, view } = guest
    const header = new Uint8Array(DIRENT_BYTES)
    const fields = new DataView(header.buffer)
    let at = 0
    let next = Number(cookie)
    while (at < len) {
      const found = calls.readdir(seat.proc, fd, next, entry)
      if (found < 0) return resultOf(found)
      if (found === 0) break
      next = entry.next
      const target = at + DIRENT_BYTES + entry.name.length <= len ? view : fields
      const base = target === view ? buf + at : 0
      writeU64(target, base, entry.next)
      writeU64(target, base + 8, entry.ino)
      target.setUint32(base + 16, entry.name.length, true)
      target.setUint32(base + 20, entry.type, true)
      if (target === view) {
        writeByteString(entry.name, bytes, base + DIRENT_BYTES)
        at += DIRENT_BYTES + entry.name.length
        continue
      }
      // The last entry is cut where the buffer ends, which tells libc to ask again.
      bytes.set(header.subarray(0, Math.min(DIRENT_BYTES, len - at)), buf + at)
      if (at + DIRENT_BYTES < len)
        writeByteString(entry.name, bytes, buf + at + DIRENT_BYTES, len - at - DIRENT_BYTES)
      at = len
    }
    guest.view.setUint32(used >>> 0, at, true)
    return 0
  }

  function sleepDeadline(clock: number, flags: number, ptr: number): number {
    const view = guest.view
    const ms =
      Number(view.getBigInt64(ptr >>> 0, true)) * 1000 + view.getInt32((ptr >>> 0) + 8, true) / 1e6
    if (!(flags & TIMER_ABSTIME)) return performance.now() + ms
    return clock === Clock.REALTIME ? ms - performance.timeOrigin : ms - performance.timeOrigin
  }
  function sleep(clock: number, flags: number, request: number): number {
    if (clock !== Clock.REALTIME && clock !== Clock.MONOTONIC) return -EINVAL
    if (!guest.holds(request >>> 0, TIMESPEC_BYTES)) return -EFAULT
    if (seat.deadline === NO_DEADLINE) seat.deadline = sleepDeadline(clock, flags, request)
    const result = calls.sleep(seat.proc, seat.deadline)
    if (result !== BLOCK) seat.deadline = NO_DEADLINE
    return result
  }
  function sleepInterrupted(
    _clock: number,
    flags: number,
    _request: number,
    remaining: number,
  ): number {
    const left = Math.max(0, seat.deadline - performance.now())
    seat.deadline = NO_DEADLINE
    if (remaining && !(flags & TIMER_ABSTIME)) {
      if (!guest.holds(remaining >>> 0, TIMESPEC_BYTES)) return -EFAULT
      const view = guest.view
      writeU64(view, remaining >>> 0, Math.floor(left / 1000))
      view.setUint32((remaining >>> 0) + 8, Math.floor((left % 1000) * 1e6), true)
    }
    return -EINTR
  }

  /**
   * `tags` says what each of the `count` things is, for the answer. `dues` says when those are due that are no
   * descriptors. Their times count from when the call began, and only a call that has such times asks what time that is.
   */
  function pollEntries(
    ptr: number,
    count: number,
  ): { entries: PollEntry[]; timed: number; timeout: number; since: number } {
    const view = guest.view
    const entries: PollEntry[] = []
    let timed = 0
    let timeout = Infinity
    let since = seat.deadline
    for (let i = 0; i < count; i++) {
      const at = ptr + i * Sub.BYTES
      const tag = view.getUint8(at + 8)
      tags[i] = tag
      if (isWatched(tag)) {
        entries.push({
          fd: view.getUint32(at + 16, true),
          want: WANTED[tag]!,
          revents: 0,
          bytes: 0,
          errno: 0,
        })
        continue
      }
      if (since === NO_DEADLINE) since = performance.now()
      const due = tag === Sub.CLOCK ? dueAt(view, at, since) : REFUSED
      dues[timed++] = due
      timeout = Math.min(timeout, due)
    }
    return { entries, timed, timeout, since }
  }
  function dueAt(view: DataView, subscription: number, since: number): number {
    if (view.getUint32(subscription + 16, true) > Clock.MONOTONIC) return REFUSED
    const ms = msOfNs(view.getBigUint64(subscription + 24, true))
    const absolute = (view.getUint16(subscription + 40, true) & 1) !== 0
    return absolute ? ms - performance.timeOrigin : since + ms
  }
  /** Up to when all clocks are due, once the first of them is. */
  const timeOver = (timed: number, first: number): number => (timed > 1 ? performance.now() : first)
  const poll = (inPtr: number, outPtr: number, count: number, eventsPtr: number): number =>
    pollUnder(false, inPtr, outPtr, count, eventsPtr)
  function pollUnder(
    isMasked: boolean,
    inPtr: number,
    outPtr: number,
    count: number,
    eventsPtr: number,
  ): number {
    inPtr >>>= 0
    outPtr >>>= 0
    if (count === 0 || count >>> 0 > MOST_PIECES) return EINVAL
    if (!guest.holds(inPtr, count * Sub.BYTES) || !guest.holds(outPtr, count * Sub.EVENT_BYTES))
      return EFAULT
    if (!guest.holds(eventsPtr >>> 0, 4)) return EFAULT
    const { entries, timed, timeout, since } = pollEntries(inPtr, count)
    const ready = calls.poll(seat.proc, entries, timeout, isMasked)
    // Each clock has a time of its own, so what stays on the seat is when the call began.
    seat.deadline = ready === BLOCK ? since : NO_DEADLINE
    if (ready === BLOCK) return BLOCK
    const over = ready > 0 ? REFUSED : timeOver(timed, timeout)
    const view = guest.view
    let events = 0
    let nextEntry = 0
    let nextDue = 0
    for (let i = 0; i < count; i++) {
      const at = inPtr + i * Sub.BYTES
      const tag = tags[i]!
      const watched = isWatched(tag) ? entries[nextEntry++]! : undefined
      const due = watched ? 0 : dues[nextDue++]!
      if (watched ? watched.revents === 0 : due > over) continue
      const refusal = due === REFUSED ? EINVAL : 0
      const to = outPtr + events++ * Sub.EVENT_BYTES
      view.setBigUint64(to, view.getBigUint64(at, true), true)
      view.setUint16(to + 8, watched ? watched.errno : refusal, true)
      view.setUint8(to + 10, tag)
      writeU64(view, to + 16, watched?.bytes ?? 0)
      view.setUint16(to + 24, watched ? marksOf(watched.revents) : 0, true)
    }
    view.setUint32(eventsPtr >>> 0, events, true)
    return 0
  }

  seat.notes.push({ putAside: () => calls.putMaskAside?.(seat.proc) ?? nothing, forget: nothing })
  /** `poll` with another signal mask while it waits. Its errors are negative. */
  function maskedPoll(
    inPtr: number,
    outPtr: number,
    count: number,
    eventsPtr: number,
    mask: number,
  ): number {
    if (!mask) return negative(poll(inPtr, outPtr, count, eventsPtr))
    if (!guest.holds(mask >>> 0, 8)) return -EFAULT
    calls.maskDuring?.(seat.proc, guest.view.getBigUint64(mask >>> 0, true))
    const result = negative(pollUnder(true, inPtr, outPtr, count, eventsPtr))
    // A signal that only this mask kept out can end the process now, and then nobody hears the result.
    if (result !== BLOCK && calls.endSuspend(seat.proc) === GONE) return GONE
    return result
  }
  const negative = (result: number): number =>
    result === BLOCK || result === GONE ? result : -result

  function waitid(idtype: number, id: number, options: number, out: number): number {
    out >>>= 0
    const extended = (options & WaitOption.WUSAGE) !== 0
    if (!guest.holds(out, extended ? 32 : WAIT_BYTES)) return -EFAULT
    const result = calls.waitid(seat.proc, idtype, id, options, child)
    if (result < 0) return result
    const view = guest.view
    view.setInt32(out, child.pid, true)
    view.setInt32(out + 4, child.code, true)
    view.setInt32(out + 8, child.status, true)
    view.setInt32(out + 12, 0, true)
    view.setInt32(out + 16, child.pid ? Signal.CHLD : 0, true)
    if (extended) writeU64(view, out + 24, 0)
    return 0
  }
  /** Read the request when the call is first made. Later calls find it on the seat. */
  function starting<R extends ExecRequest>(
    read: (guest: Guest, ptr: number, len: number) => R | number,
    call: (proc: P, request: R) => number,
  ): SystemCall {
    return (ptr, len) => {
      const request = (seat.request as R | undefined) ?? read(guest, ptr >>> 0, len >>> 0)
      if (typeof request === "number") return request
      const result = call(seat.proc, request)
      seat.request = result === BLOCK ? request : undefined
      return result
    }
  }
  const isPreopen = (fd: number): boolean => calls.preopen(seat.proc, fd) !== undefined
  function signalMask(how: number, set: number, old: number): number {
    const { proc } = seat
    if (!guest.holds(old >>> 0, 8) || !guest.holds(set >>> 0, 8)) return -EFAULT
    if (old) guest.view.setBigUint64(old >>> 0, calls.signalMask(proc), true)
    if (!set) return 0
    return calls.setSignalMask(proc, how & ~NO_DISPATCH, guest.view.getBigUint64(set >>> 0, true))
  }
  function claim(out: number): number {
    if (!guest.holds(out >>> 0, SIGINFO_BYTES)) return -EFAULT
    const signal = calls.claim(seat.proc, info)
    if (signal <= 0) return signal
    const view = guest.view
    guest.bytes.fill(0, out >>> 0, (out >>> 0) + SIGINFO_BYTES)
    view.setInt32(out >>> 0, info.code, true)
    view.setInt32((out >>> 0) + 4, info.pid, true)
    view.setInt32((out >>> 0) + 8, info.status, true)
    return signal
  }
  function prlimit(pid: number, resource: number, next: number, old: number): number {
    if (pid !== 0 && pid !== calls.pid(seat.proc)) return -ENOTSUP
    if (resource < 0 || resource > 15) return -EINVAL
    if (!guest.holds(next >>> 0, RLIMIT_BYTES) || !guest.holds(old >>> 0, RLIMIT_BYTES))
      return -EFAULT
    const view = guest.view
    const infinite = 0xffffffffffffffffn
    const wire = (value: number): bigint => (value === Infinity ? infinite : BigInt(value))
    const value = (raw: bigint): number => (raw === infinite ? Infinity : Number(raw))
    const current = calls.getLimit(seat.proc, resource)
    if (next) {
      const soft = value(view.getBigUint64(next >>> 0, true))
      const hard = value(view.getBigUint64((next >>> 0) + 8, true))
      const result = calls.setLimit(seat.proc, resource, soft, hard)
      if (result < 0) return result
    }
    if (old) {
      view.setBigUint64(old >>> 0, wire(current[0]), true)
      view.setBigUint64((old >>> 0) + 8, wire(current[1]), true)
    }
    return 0
  }

  const movedIntr = (_fd: number, _iovs: number, _count: number, out: number): number =>
    endMove(out, seat.progress > 0 ? 0 : EINTR)
  const negativeIntr = (): number => -EINTR
  const waits = (
    arity: number,
    call: SystemCall,
    restart: Restart,
    interrupted: SystemCall = negativeIntr,
  ): BlockingImport => ({ arity, call, restart, interrupted })
  const pid = (): number => calls.pid(seat.proc)

  const blocking: Record<string, BlockingImport> = {
    "wasi_snapshot_preview1.fd_read": waits(4, read, Restart.SYS, movedIntr),
    "wasi_snapshot_preview1.fd_write": waits(4, write, Restart.SYS, movedIntr),
    "wasi_snapshot_preview1.random_get": waits(2, random, Restart.NOINTR),
    "wasi_snapshot_preview1.poll_oneoff": waits(4, poll, Restart.NOHAND, () => {
      seat.deadline = NO_DEADLINE
      return EINTR
    }),
    "runtime_proc.ppoll": waits(5, maskedPoll, Restart.NOHAND, () => {
      seat.deadline = NO_DEADLINE
      return alive(calls.endSuspend(seat.proc))
    }),
    "wasi_snapshot_preview1.sched_yield": waits(0, () => calls.tick(seat.proc), Restart.NOINTR),
    "runtime_proc.__waffle_fatal": {
      ...waits(0, () => calls.tick(seat.proc), Restart.NOINTR),
      fromHost: true,
    },
    "runtime_proc.waitid": waits(4, waitid, Restart.SYS),
    "runtime_proc.exec": waits(
      2,
      starting(readAnyExec, (proc, request) => calls.exec(proc, request)),
      Restart.NOINTR,
    ),
    "runtime_proc.spawn": waits(
      2,
      starting(
        (from, ptr, len) => readAnySpawn(from, ptr, len, isPreopen),
        (proc, request) => calls.spawn(proc, request),
      ),
      Restart.NOINTR,
    ),
    "runtime_proc.clock_nanosleep": waits(4, sleep, Restart.NOHAND, sleepInterrupted),
    "runtime_proc.kill": waits(
      2,
      (target, signal) => calls.kill(seat.proc, target, signal),
      Restart.NOINTR,
    ),
    "runtime_proc.kill_group": waits(
      2,
      (target, signal) => calls.killGroup(seat.proc, target, signal),
      Restart.NOINTR,
    ),
    "runtime_proc.reboot": waits(
      1,
      (command) => calls.reboot?.(seat.proc, command) ?? -ENOSYS,
      Restart.NOINTR,
    ),
    "runtime_proc.signal": {
      ...waits(2, (signal, mode) => calls.signal(seat.proc, signal, mode), Restart.NOINTR),
      settled: (result, restarts, signal, mode) =>
        signal === 0 && mode === (SignalMode.CRITICAL_EXIT_DISPATCH as number) && !restarts
          ? 0
          : result,
    },
    "runtime_proc.signal_mask": waits(3, signalMask, Restart.NOINTR),
    "runtime_proc.sigsuspend": waits(
      2,
      (mask, len) => {
        if (len && !guest.holds(mask >>> 0, 8)) return -EFAULT
        return calls.suspendSignals(
          seat.proc,
          len ? guest.view.getBigUint64(mask >>> 0, true) : undefined,
        )
      },
      Restart.NOHAND,
      () => alive(calls.endSuspend(seat.proc)),
    ),
  }

  const plain: Record<string, AnyImport> = {
    "wasi_snapshot_preview1.args_sizes_get": (count: number, size: number) =>
      sizes(calls.argv(seat.proc), count, size),
    "wasi_snapshot_preview1.args_get": (pointers: number, at: number) =>
      writeStrings(guest, calls.argv(seat.proc), pointers >>> 0, at >>> 0),
    "wasi_snapshot_preview1.environ_sizes_get": (count: number, size: number) =>
      sizes(calls.environ(seat.proc), count, size),
    "wasi_snapshot_preview1.environ_get": (pointers: number, at: number) =>
      writeStrings(guest, calls.environ(seat.proc), pointers >>> 0, at >>> 0),
    "wasi_snapshot_preview1.clock_time_get": (clock: number, _precision: bigint, out: number) => {
      const errno = clockErrno(guest, clock, out)
      if (errno !== 0) return errno
      writeNs(guest.view, out >>> 0, performance.timeOrigin + performance.now())
      return 0
    },
    "wasi_snapshot_preview1.proc_exit": (status: number) => {
      calls.exit(seat.proc, status)
      throw LEAVE
    },
    "wasi_snapshot_preview1.fd_close": (fd: number) => code(calls.close(seat.proc, fd)),
    "wasi_snapshot_preview1.fd_fdstat_get": (fd: number, out: number) => {
      out >>>= 0
      if (!guest.holds(out, FDSTAT_BYTES)) return EFAULT
      const result = calls.fdstat(seat.proc, fd, fdstat)
      if (result < 0) return -result
      const view = guest.view
      const rights = rightsOfAccess(fdstat.access, fdstat.hasPosition)
      writeU64(view, out, fdstat.type | (fdstat.flags << 16))
      writeU64(view, out + 8, rights)
      writeU64(view, out + 16, rightsOfAccess(Access.READ | Access.WRITE))
      return 0
    },
    "wasi_snapshot_preview1.fd_fdstat_set_flags": (fd: number, flags: number) =>
      code(calls.setFlags(seat.proc, fd, flags & (FdFlag.APPEND | FdFlag.NONBLOCK))),
    "wasi_snapshot_preview1.fd_filestat_get": (fd: number, out: number) => fdStat(fd, out, false),
    "wasi_snapshot_preview1.fd_filestat_set_size": (fd: number, size: bigint) =>
      code(calls.truncate(seat.proc, fd, Number(size))),
    "wasi_snapshot_preview1.fd_filestat_set_times": (
      fd: number,
      atime: bigint,
      mtime: bigint,
      flags: number,
    ) => {
      return code(
        calls.setTimes(
          seat.proc,
          fd,
          pickTime(flags, SetTime.ATIME, SetTime.ATIME_NOW, atime),
          pickTime(flags, SetTime.MTIME, SetTime.MTIME_NOW, mtime),
        ),
      )
    },
    "wasi_snapshot_preview1.fd_prestat_get": (fd: number, out: number) => {
      const name = calls.preopen(seat.proc, fd)
      if (name === undefined) return 8
      if (!guest.holds(out >>> 0, 8)) return EFAULT
      writeU64(guest.view, out >>> 0, name.length * 0x100000000)
      return 0
    },
    "wasi_snapshot_preview1.fd_prestat_dir_name": (fd: number, ptr: number, len: number) => {
      const name = calls.preopen(seat.proc, fd)
      if (name === undefined) return 8
      const length = Math.min(len >>> 0, name.length)
      if (!guest.holds(ptr >>> 0, length)) return EFAULT
      writeByteString(name, guest.bytes, ptr >>> 0, length)
      return 0
    },
    "wasi_snapshot_preview1.fd_readdir": readdir,
    "wasi_snapshot_preview1.fd_seek": (fd: number, offset: bigint, whence: number, out: number) => {
      if (!guest.holds(out >>> 0, 8)) return EFAULT
      const result = calls.seek(seat.proc, fd, Number(offset), whence)
      if (result < 0) return -result
      writeU64(guest.view, out >>> 0, result)
      return 0
    },
    "wasi_snapshot_preview1.path_create_directory": (fd: number, ptr: number, len: number) =>
      onPath(ptr, len, (path) => calls.mkdir(seat.proc, fd, path, 0o700)),
    "wasi_snapshot_preview1.path_filestat_get": (
      fd: number,
      flags: number,
      ptr: number,
      len: number,
      out: number,
    ) => pathStat(fd, flags, ptr, len, out, false),
    "wasi_snapshot_preview1.path_link": (
      from: number,
      flags: number,
      fromPtr: number,
      fromLen: number,
      to: number,
      toPtr: number,
      toLen: number,
    ) =>
      onPaths(fromPtr, fromLen, toPtr, toLen, (old, path) =>
        calls.link(seat.proc, from, old, (flags & FOLLOW) !== 0, to, path),
      ),
    "wasi_snapshot_preview1.path_open": (
      fd: number,
      dirflags: number,
      ptr: number,
      len: number,
      oflags: number,
      rights: bigint,
      _inheriting: bigint,
      fdflags: number,
      out: number,
    ) => open(fd, dirflags, ptr, len, oflags, rights, fdflags, 0o600, out),
    "wasi_snapshot_preview1.path_readlink": (
      fd: number,
      ptr: number,
      len: number,
      buf: number,
      size: number,
      used: number,
    ) => {
      if (!holdsPath(ptr, len)) return EFAULT
      const target = calls.readlink(seat.proc, fd, guest.path(ptr, len))
      if (typeof target === "number") return code(target)
      const n = Math.min(size >>> 0, target.length)
      if (!guest.holds(buf >>> 0, n)) return EFAULT
      writeByteString(target, guest.bytes, buf >>> 0, n)
      return store(used, n)
    },
    "wasi_snapshot_preview1.path_remove_directory": (fd: number, ptr: number, len: number) =>
      onPath(ptr, len, (path) => calls.rmdir(seat.proc, fd, path)),
    "wasi_snapshot_preview1.path_rename": (
      from: number,
      fromPtr: number,
      fromLen: number,
      to: number,
      toPtr: number,
      toLen: number,
    ) =>
      onPaths(fromPtr, fromLen, toPtr, toLen, (old, path) =>
        calls.rename(seat.proc, from, old, to, path),
      ),
    "wasi_snapshot_preview1.path_symlink": (
      targetPtr: number,
      targetLen: number,
      fd: number,
      ptr: number,
      len: number,
    ) =>
      onPaths(targetPtr, targetLen, ptr, len, (target, path) =>
        calls.symlink(seat.proc, target, fd, path),
      ),
    "wasi_snapshot_preview1.path_unlink_file": (fd: number, ptr: number, len: number) =>
      onPath(ptr, len, (path) => calls.unlink(seat.proc, fd, path)),

    "runtime_fs.cwd_route": () => KERNEL_CWD,
    "runtime_fs.chdir": (ptr: number, len: number) =>
      onPath(ptr, len, (path) => calls.chdir(seat.proc, path)),
    "runtime_fs.getcwd": (buf: number, capacity: number, used: number) => {
      const cwd = calls.getcwd(seat.proc)
      if (typeof cwd === "number") return -cwd
      if (!guest.holds(buf >>> 0, capacity >>> 0) || !guest.holds(used >>> 0, 4)) return EFAULT
      // The length without a NUL, also when there is no room: that tells libc how much to allocate.
      guest.view.setUint32(used >>> 0, cwd.length, true)
      if (capacity >>> 0 < cwd.length) return ERANGE
      writeByteString(cwd, guest.bytes, buf >>> 0)
      return 0
    },
    "runtime_fs.umask": (mask: number, out: number) =>
      guest.holds(out >>> 0, 4) ? store(out, calls.umask(seat.proc, mask & 0o777)) : EFAULT,
    "runtime_fs.nprocessors": (out: number) => store(out, processors()),
    "runtime_fs.fd_filestat_ext": (fd: number, out: number, len: number) =>
      len === FILESTAT_EXT_BYTES ? fdStat(fd, out, true) : EINVAL,
    "runtime_fs.path_filestat_ext": (
      fd: number,
      flags: number,
      ptr: number,
      len: number,
      out: number,
      size: number,
    ) => (size === FILESTAT_EXT_BYTES ? pathStat(fd, flags, ptr, len, out, true) : EINVAL),
    "runtime_fs.path_access": (fd: number, ptr: number, len: number, mode: number, flags: number) =>
      onPath(ptr, len, (path) => calls.access(seat.proc, fd, path, mode, (flags & FOLLOW) !== 0)),
    "runtime_fs.path_create_directory_mode": (fd: number, ptr: number, len: number, mode: number) =>
      onPath(ptr, len, (path) => calls.mkdir(seat.proc, fd, path, mode)),
    "runtime_fs.path_filestat_set_mode": (
      fd: number,
      ptr: number,
      len: number,
      flags: number,
      mode: number,
    ) => onPath(ptr, len, (path) => calls.chmod(seat.proc, fd, path, (flags & FOLLOW) !== 0, mode)),
    "runtime_fs.path_open_mode": (
      fd: number,
      dirflags: number,
      ptr: number,
      len: number,
      oflags: number,
      rights: bigint,
      _inheriting: bigint,
      fdflags: number,
      mode: number,
      out: number,
    ) => open(fd, dirflags, ptr, len, oflags, rights, fdflags, mode, out),
    "runtime_fs.fd_get_seals": () => EINVAL,
    "runtime_fs.fd_add_seals": () => EINVAL,

    "runtime_proc.process_id": pid,
    "runtime_proc.getpid": pid,
    "runtime_proc.parent_process_id": () => calls.ppid(seat.proc),
    "runtime_proc.getpgid": (target: number) => calls.getpgid(seat.proc, target),
    "runtime_proc.setpgid": (target: number, group: number) =>
      calls.setpgid(seat.proc, target, group),
    "runtime_proc.setsid": () => calls.setsid?.(seat.proc) ?? -ENOSYS,
    "runtime_proc.getsid": (target: number) => calls.getsid?.(seat.proc, target) ?? -ENOSYS,
    "runtime_proc.probe_process": (target: number) => calls.kill(seat.proc, target, 0),
    "runtime_proc.fork_reserve": () => calls.forkReserve(seat.proc),
    "runtime_proc.fork_resume": () => calls.forkResume(seat.proc),
    "runtime_proc.claim_signal": claim,
    "runtime_proc.start_status": () => 0,
    "runtime_proc.release_start_status": () => 0,
    "runtime_proc.fd_cloexec": (fd: number, mode: number) => calls.cloexec(seat.proc, fd, mode),
    "runtime_proc.fd_dup": (fd: number, target: number, flags: number) =>
      calls.dup(seat.proc, fd, target, (flags & 2) !== 0, (flags & 1) !== 0),
    "runtime_proc.pipe2": (out: number, flags: number) => {
      if (!guest.holds(out >>> 0, 8)) return -EFAULT
      const pair = calls.pipe(seat.proc, flags)
      if (pair < 0) return pair
      guest.view.setUint32(out >>> 0, pair & 0xffff, true)
      guest.view.setUint32((out >>> 0) + 4, pair >>> 16, true)
      return 0
    },
    "runtime_proc.prlimit": prlimit,
    "runtime_proc.tty_ioctl": (fd: number, request: number, arg: number) =>
      calls.ioctl(seat.proc, fd, request >>> 0, arg >>> 0, guest.view),
  }

  function sizes(block: StringBlock, count: number, size: number): number {
    if (!guest.holds(count >>> 0, 4) || !guest.holds(size >>> 0, 4)) return EFAULT
    guest.view.setUint32(count >>> 0, block.count, true)
    guest.view.setUint32(size >>> 0, block.bytes.length, true)
    return 0
  }

  const metered = (name: string, call: WebAssembly.ImportValue): WebAssembly.ImportValue => {
    if (UNMETERED.has(name)) return call
    const signature = WIDE[name] ?? "i".repeat((call as (...args: never[]) => unknown).length)
    return placement.plain(seat, call, signature, SELDOM_WAIT.has(name) ? GOES_ON : undefined)
  }
  /** Made only for a program that still has them. */
  let old: ReturnType<typeof releasedImports> | undefined
  // The names are the program's own. In a plain object, `__proto__` would lead to what all objects of this Worker share.
  const imports = Object.create(null) as Record<string, Record<string, WebAssembly.ImportValue>>
  for (const { module, name } of wanted) {
    const key = `${module}.${name}`
    const space = (imports[module] ??= Object.create(null) as Record<
      string,
      WebAssembly.ImportValue
    >)
    const known = blocking[key] ?? plain[key]
    if (!known) old ??= releasedImports(seat, guest, calls)
    const spec = blocking[key] ?? old?.blocking[key]
    const direct = plain[key] ?? old?.plain[key]
    if (spec) space[name] = blockingImport(placement, seat, spec)
    else if (direct) space[name] = metered(name, direct as WebAssembly.ImportValue)
    else if (module === "runtime_proc") space[name] = () => -ENOSYS
    else space[name] = () => ENOSYS
  }
  return imports
}

export { SignalMode }
