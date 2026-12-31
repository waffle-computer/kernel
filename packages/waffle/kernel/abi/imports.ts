import { processors } from "./processors.ts"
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
import { deadlineAt, timeOf } from "./clocks.ts"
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
import { HANGUP, PollBit, RDHUP_MARK, REVENTS_MARK, REVENTS_SHIFT, Sub } from "./poll-wire.ts"
import {
  accessErrno,
  areEmpty,
  FILESTAT_BYTES,
  FILESTAT_EXT_BYTES,
  MOST_AT_ONCE,
  resultOf,
  writeStat,
} from "./results.ts"
import { releasedImports } from "./today/released.ts"
import { LEAVE } from "./trap.ts"
import {
  Access,
  accessOfRights,
  Clock,
  clockErrno,
  EBADF,
  EFAULT,
  EINTR,
  EINVAL,
  EISDIR,
  ENOSYS,
  ENOTSUP,
  EPERM,
  ERANGE,
  ESRCH,
  FdFlag,
  FT_DIR,
  type GuestMemory,
  MOST_PIECES,
  msOfNs,
  msOfTime,
  Open,
  pickTime,
  rightsOfAccess,
  saysTimes,
  SetTime,
  SignalMode,
  Signal,
  TIMER_ABSTIME,
  WaitOption,
  WANT_END,
  writeByteString,
  writeNs,
  writeU64,
} from "./wire.ts"

const FOLLOW = 1
const FDSTAT_BYTES = 24
const DIRENT_BYTES = 24
const WAIT_BYTES = 20
const SIGINFO_BYTES = 24
const KERNEL_CWD = 1
/** Seconds in 8 bytes, then nanoseconds in 4. */
const TIMESPEC_BYTES = 12
/** Linux counts nanoseconds in 63 bits, so nobody hears of more than that, about 292 years. More would be a negative number of seconds. */
const LONGEST_REST_MS = 9_223_372_036_000
/** A signal mask, or one of the two halves of a limit. */
const LONG_BYTES = 8
const NO_DISPATCH = 0x100
/**
 * The C library ends each handler with such a change of the mask. The next handler begins when this one has returned. If it
 * began within the change, each signal of many would run its handler within the one before, on one more stack.
 */
export const isQuietMask = (how: number): boolean => (how & NO_DISPATCH) !== 0
const nothing = (): void => undefined
/** The bits that a mark has at their place in `poll`, moved up. */
const MOVED = PollBit.IN | PollBit.OUT | PollBit.ERR | PollBit.HUP | PollBit.NVAL
/**
 * What a subscription waits for, by its tag. `FD_STATE` waits for errors only. A read is over at the end too, so it asks
 * whether there is one, for a program that wants to hear of both.
 */
const WANTED: readonly number[] = [0, Access.READ | WANT_END, Access.WRITE, 0, WANT_END]
/**
 * A copy of what a `poll` asks, at most `MOST_PIECES` questions, and when those are due that have a time. They are kept,
 * because new ones would cost more than the rest of the call. Nothing in them outlives it.
 */
const asked = new DataView(new ArrayBuffer(MOST_PIECES * Sub.BYTES))
const askedBytes = new Uint8Array(asked.buffer)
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

function writeStrings(
  guest: GuestMemory,
  block: StringBlock,
  pointers: number,
  at: number,
): number {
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
/** Handlers run at once, and the call goes on after them. Only a wait for the page can end, see `ruleNow`. */
export const GOES_ON: SeldomWaits = { restart: Restart.NOINTR, interrupted: () => EINTR }
/** It asks whether a file may run, and ends as `exec` would while that file is on its way. */
const EXEC_ACCESS = "exec_access"
const LIKE_EXEC: SeldomWaits = { restart: Restart.DOWNLOAD, interrupted: () => -EINTR }
const waitsOf = (name: string): SeldomWaits | undefined => {
  if (name === EXEC_ACCESS) return LIKE_EXEC
  return SELDOM_WAIT.has(name) ? GOES_ON : undefined
}
/** Stubs with fewer arguments than the guest passes. */
const UNMETERED = new Set(["fd_get_seals", "fd_add_seals", "start_status", "release_start_status"])
/** Both `path_open` and `path_open_mode` carry more arguments than a waiting call may have. */
export type AnyImport = (...args: never[]) => unknown

const negativeIntr = (): number => -EINTR
const waits = (
  arity: number,
  call: SystemCall,
  restart: Restart,
  interrupted: SystemCall = negativeIntr,
): BlockingImport => ({ arity, call, restart, interrupted })

type HostCalls<P> = Pick<
  Calls<P>,
  | "tick"
  | "exit"
  | "exec"
  | "spawn"
  | "leaveSpawn"
  | "signal"
  | "wouldHoldBack"
  | "putMaskAside"
  | "preopen"
  | "argv"
  | "environ"
  | "forkReserve"
  | "forkResume"
>

type Store = (ptr: number, result: number) => number

function comparisonImports<P>(
  seat: Seat<P>,
  guest: GuestMemory,
  calls: Calls<P>,
  store: Store,
  storeLong: Store,
  isHeld: () => boolean,
) {
  const stat = new Stat()
  const entry = new DirEntry()
  const child = new ChildEvent()
  const fdstat = new FdStat()
  const info = new SignalInfo()
  const code = resultOf
  /** A call with a path. */
  function onPath(ptr: number, len: number, call: (path: string) => number): number {
    const path = guest.path(ptr, len)
    return path === undefined ? EFAULT : code(call(path))
  }
  /** A call with two paths. It does nothing when one of them is not inside the memory. */
  function onPaths(
    ptr: number,
    len: number,
    otherPtr: number,
    otherLen: number,
    call: (path: string, other: string) => number,
  ): number {
    const path = guest.path(ptr, len)
    const other = guest.path(otherPtr, otherLen)
    return path === undefined || other === undefined ? EFAULT : code(call(path, other))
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
    const pieces = guest.pieces(iovs >>> 0, count)
    if (!pieces) return endMove(out, EFAULT)
    let skip = seat.progress
    if (skip === 0 && areEmpty(pieces, count)) return readNothing(fd, count, out)
    for (let i = 0; i < count; i++) {
      const ptr = pieces[i * 2]!
      const len = pieces[i * 2 + 1]!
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
      if (n === ENDED) return endMove(out, 0)
    }
    return endAll(out, fd, Access.READ)
  }
  /** It never waits, but it still says when a longer one would be refused. As on Linux, `readv` doesn't ask what the file is. */
  function readNothing(fd: number, count: number, out: number): number {
    const errno = accessErrno(calls, seat.proc, fd, Access.READ, fdstat)
    if (errno !== 0) return errno
    return endMove(out, count === 1 && fdstat.type === FT_DIR ? EISDIR : 0)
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
    const pieces = guest.pieces(iovs >>> 0, count)
    if (!pieces) return endMove(out, EFAULT)
    let skip = seat.progress
    for (let i = 0; i < count; i++) {
      const ptr = pieces[i * 2]!
      const len = pieces[i * 2 + 1]!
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
    return endAll(out, fd, Access.WRITE)
  }
  /** All pieces were moved. Where all are empty, nobody has asked yet whether the descriptor is one for this, and Linux does. */
  function endAll(out: number, fd: number, access: Access): number {
    if (seat.progress > 0) return endMove(out, 0)
    const result = calls.fdstat(seat.proc, fd, fdstat)
    if (result < 0) return endMove(out, -result)
    if ((fdstat.access & access) === 0) return endMove(out, EBADF)
    return endMove(out, fdstat.type === FT_DIR ? EISDIR : 0)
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
    const name = guest.path(ptr, len)
    if (name === undefined || !guest.holds(out >>> 0, 4)) return EFAULT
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
    const path = guest.path(ptr, len)
    if (path === undefined) return EFAULT
    const result = calls.stat(seat.proc, dirfd, path, (flags & FOLLOW) !== 0, stat)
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

  /** Sets when the sleep ends, and answers 0 or a negative errno. A time that has passed is no error. */
  function beginSleep(clock: number, flags: number, request: number): number {
    if (clock === Clock.PROCESS_CPU || clock === Clock.THREAD_CPU) return -ENOTSUP
    if (clock !== Clock.REALTIME && clock !== Clock.MONOTONIC) return -EINVAL
    if ((flags & ~TIMER_ABSTIME) !== 0) return -EINVAL
    const time = guest.take(request >>> 0, TIMESPEC_BYTES)
    if (!time) return -EFAULT
    const ms = msOfTime(time)
    if (ms === undefined) return -EINVAL
    seat.deadline = flags & TIMER_ABSTIME ? deadlineAt(clock, ms) : performance.now() + ms
    return 0
  }
  function sleep(clock: number, flags: number, request: number): number {
    if (seat.deadline === NO_DEADLINE) {
      const errno = beginSleep(clock, flags, request)
      if (errno !== 0) return errno
    }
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
    const left = Math.min(Math.max(0, seat.deadline - performance.now()), LONGEST_REST_MS)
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
   * Goes through the first `count` questions in `asked`. The first `timed` of `dues` say when those are due that are not
   * about a descriptor. Their times count from when the call began, and only a call that has such times asks what time that is.
   */
  function pollEntries(count: number): {
    entries: PollEntry[]
    timed: number
    timeout: number
    since: number
  } {
    const entries: PollEntry[] = []
    let timed = 0
    let timeout = Infinity
    let since = seat.deadline
    for (let i = 0; i < count; i++) {
      const at = i * Sub.BYTES
      const tag = asked.getUint8(at + 8)
      if (isWatched(tag)) {
        entries.push({
          fd: asked.getUint32(at + 16, true),
          want: WANTED[tag]!,
          revents: 0,
          bytes: 0,
          errno: 0,
        })
        continue
      }
      if (since === NO_DEADLINE) since = performance.now()
      const due = tag === Sub.CLOCK ? dueAt(at, since) : REFUSED
      dues[timed++] = due
      timeout = Math.min(timeout, due)
    }
    return { entries, timed, timeout, since }
  }
  function dueAt(subscription: number, since: number): number {
    const clock = asked.getUint32(subscription + 16, true)
    if (clock > Clock.MONOTONIC) return REFUSED
    const ms = msOfNs(asked.getBigUint64(subscription + 24, true))
    const absolute = (asked.getUint16(subscription + 40, true) & 1) !== 0
    return absolute ? deadlineAt(clock, ms) : since + ms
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
    if (!guest.holds(outPtr, count * Sub.EVENT_BYTES) || !guest.holds(eventsPtr >>> 0, 4))
      return EFAULT
    if (!guest.copyTo(askedBytes, 0, inPtr, count * Sub.BYTES)) return EFAULT
    const { entries, timed, timeout, since } = pollEntries(count)
    const ready = calls.poll(seat.proc, entries, timeout, isMasked && !seat.isLeft)
    // Each clock has a time of its own, so what stays on the seat is when the call began.
    seat.deadline = ready === BLOCK ? since : NO_DEADLINE
    if (ready === BLOCK) return BLOCK
    const over = ready > 0 ? REFUSED : timeOver(timed, timeout)
    const view = guest.view
    let events = 0
    let nextEntry = 0
    let nextDue = 0
    for (let i = 0; i < count; i++) {
      const at = i * Sub.BYTES
      const tag = asked.getUint8(at + 8)
      const watched = isWatched(tag) ? entries[nextEntry++]! : undefined
      const due = watched ? 0 : dues[nextDue++]!
      if (watched ? watched.revents === 0 : due > over) continue
      const refusal = due === REFUSED ? EINVAL : 0
      const to = outPtr + events++ * Sub.EVENT_BYTES
      view.setBigUint64(to, asked.getBigUint64(at, true), true)
      view.setUint16(to + 8, watched ? watched.errno : refusal, true)
      view.setUint8(to + 10, tag)
      writeU64(view, to + 16, watched?.bytes ?? 0)
      view.setUint16(to + 24, watched ? marksOf(watched.revents) : 0, true)
    }
    view.setUint32(eventsPtr >>> 0, events, true)
    return 0
  }

  /** `poll` with another signal mask while it waits. Its errors are negative. */
  function maskedPoll(
    inPtr: number,
    outPtr: number,
    count: number,
    eventsPtr: number,
    mask: number,
  ): number {
    if (!mask) return negative(poll(inPtr, outPtr, count, eventsPtr))
    const set = guest.take(mask >>> 0, LONG_BYTES)
    if (!set) return -EFAULT
    calls.maskDuring?.(seat.proc, set.getBigUint64(0, true))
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
  /** The same for a wait with the mask at `mask`. Most calls find that nothing has come. */
  function holdsBack(mask: number): boolean {
    if (!mask || !isHeld()) return false
    const set = guest.take(mask >>> 0, LONG_BYTES)
    return set !== undefined && calls.wouldHoldBack?.(seat.proc, set.getBigUint64(0, true)) === true
  }
  function signalMask(how: number, set: number, old: number): number {
    const { proc } = seat
    const next = guest.take(set >>> 0, LONG_BYTES)
    if (!next || !guest.holds(old >>> 0, LONG_BYTES)) return -EFAULT
    if (old) guest.view.setBigUint64(old >>> 0, calls.signalMask(proc), true)
    return set ? calls.setSignalMask(proc, how & ~NO_DISPATCH, next.getBigUint64(0, true)) : 0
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
  /** Whether another process has this number. A negative one is no process, though `kill` knows groups by such numbers. */
  const isAlive = (pid: number): boolean => pid > 0 && calls.kill(seat.proc, pid, 0) !== -ESRCH
  function prlimit(pid: number, resource: number, next: number, old: number): number {
    if (pid !== 0 && pid !== calls.pid(seat.proc)) return isAlive(pid) ? -EPERM : -ESRCH
    if (resource < 0 || resource > 15) return -EINVAL
    const asked = guest.take(next >>> 0, LONG_BYTES * 2)
    if (!asked || !guest.holds(old >>> 0, LONG_BYTES * 2)) return -EFAULT
    const { view } = guest
    const [soft, hard] = calls.getLimit(seat.proc, resource)
    if (next) {
      const result = calls.setLimit(
        seat.proc,
        resource,
        asked.getBigUint64(0, true),
        asked.getBigUint64(LONG_BYTES, true),
      )
      if (result < 0) return result
    }
    if (old) {
      view.setBigUint64(old >>> 0, soft, true)
      view.setBigUint64((old >>> 0) + LONG_BYTES, hard, true)
    }
    return 0
  }

  const movedIntr = (_fd: number, _iovs: number, _count: number, out: number): number =>
    endMove(out, seat.progress > 0 ? 0 : EINTR)
  const pid = (): number => calls.pid(seat.proc)

  const blocking: Record<string, BlockingImport> = {
    "wasi_snapshot_preview1.fd_read": waits(4, read, Restart.SYS, movedIntr),
    "wasi_snapshot_preview1.fd_write": waits(4, write, Restart.SYS, movedIntr),
    "wasi_snapshot_preview1.poll_oneoff": waits(4, poll, Restart.NOHAND, () => {
      seat.deadline = NO_DEADLINE
      return EINTR
    }),
    "runtime_proc.ppoll": {
      ...waits(5, maskedPoll, Restart.NOHAND, () => {
        seat.deadline = NO_DEADLINE
        return alive(calls.endSuspend(seat.proc))
      }),
      holdsBack: (_in, _out, _count, _events, mask) => holdsBack(mask),
    },
    "runtime_proc.waitid": waits(4, waitid, Restart.SYS),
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
    "runtime_proc.signal_mask": {
      ...waits(3, signalMask, Restart.NOINTR),
      isQuiet: isQuietMask,
      holdsBack: (how) => !isQuietMask(how) && isHeld(),
    },
    "runtime_proc.sigsuspend": {
      ...waits(
        2,
        (mask, len) => {
          const set = guest.take(mask >>> 0, LONG_BYTES)
          if (!set) return -EFAULT
          return calls.suspendSignals(seat.proc, len ? set.getBigUint64(0, true) : undefined)
        },
        Restart.NOHAND,
        () => alive(calls.endSuspend(seat.proc)),
      ),
      holdsBack: (mask, len) => len !== 0 && holdsBack(mask),
    },
  }

  const plain: Record<string, AnyImport> = {
    "wasi_snapshot_preview1.clock_time_get": (clock: number, _precision: bigint, out: number) => {
      const errno = clockErrno(guest, clock, out)
      if (errno !== 0) return errno
      writeNs(guest.view, out >>> 0, timeOf(clock))
      return 0
    },
    "wasi_snapshot_preview1.fd_close": (fd: number) => code(calls.close(seat.proc, fd)),
    "wasi_snapshot_preview1.fd_fdstat_get": (fd: number, out: number) => {
      out >>>= 0
      const result = calls.fdstat(seat.proc, fd, fdstat)
      if (result < 0) return -result
      if (!guest.holds(out, FDSTAT_BYTES)) return EFAULT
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
      if (!saysTimes(flags)) return EINVAL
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
      return storeLong(out, name.length * 0x100000000)
    },
    "wasi_snapshot_preview1.fd_prestat_dir_name": (fd: number, ptr: number, len: number) => {
      const name = calls.preopen(seat.proc, fd)
      if (name === undefined) return 8
      const n = Math.min(len >>> 0, name.length)
      if (!guest.holds(ptr >>> 0, n)) return EFAULT
      writeByteString(name, guest.bytes, ptr >>> 0, n)
      return 0
    },
    "wasi_snapshot_preview1.fd_readdir": readdir,
    // The place comes first, because a position that has changed stays so.
    "wasi_snapshot_preview1.fd_seek": (fd: number, offset: bigint, whence: number, out: number) =>
      guest.holds(out >>> 0, LONG_BYTES)
        ? storeLong(out, calls.seek(seat.proc, fd, Number(offset), whence))
        : EFAULT,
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
      const path = guest.path(ptr, len)
      if (path === undefined || !guest.holds(used >>> 0, 4)) return EFAULT
      const target = calls.readlink(seat.proc, fd, path)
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
    "runtime_proc.process_id": pid,
    "runtime_proc.getpid": pid,
    "runtime_proc.parent_process_id": () => calls.ppid(seat.proc),
    "runtime_proc.getpgid": (target: number) => calls.getpgid(seat.proc, target),
    "runtime_proc.setpgid": (target: number, group: number) =>
      calls.setpgid(seat.proc, target, group),
    "runtime_proc.setsid": () => calls.setsid?.(seat.proc) ?? -ENOSYS,
    "runtime_proc.getsid": (target: number) => calls.getsid?.(seat.proc, target) ?? -ENOSYS,
    "runtime_proc.probe_process": (target: number) => calls.kill(seat.proc, target, 0),
    "runtime_proc.claim_signal": claim,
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
    "runtime_proc.tty_ioctl": (fd: number, request: number, arg: number) => {
      guest.follow()
      return calls.ioctl(seat.proc, fd, request >>> 0, arg >>> 0, guest.view)
    },
  }

  return { blocking, plain }
}

/**
 * The imports a program asks for, bound to `seat` and `guest`. Nothing here keeps state of its own,
 * so one import object serves every instance that uses the seat, one after the other.
 */
export function makeImports<P>(
  wanted: readonly GuestImport[],
  seat: Seat<P>,
  guest: GuestMemory,
  calls: Calls<P>,
  placement: Placement<P>,
  jobs?: () => ReturnType<typeof releasedImports>,
): WebAssembly.Imports {
  return hostImports(
    wanted,
    seat,
    guest,
    calls,
    placement,
    jobs ?? (() => releasedImports(seat, guest, calls)),
    calls,
  )
}

/** Only the host callbacks are shared with a Worker whose descriptors and waits live in Wasm. */
export function hostImports<P>(
  wanted: readonly GuestImport[],
  seat: Seat<P>,
  guest: GuestMemory,
  calls: HostCalls<P>,
  placement: Placement<P>,
  jobs: () => ReturnType<typeof releasedImports>,
  comparisonCalls?: Calls<P>,
): WebAssembly.Imports {
  const store = (ptr: number, result: number): number => {
    if (result < 0) return -result
    if (!guest.holds(ptr >>> 0, 4)) return EFAULT
    guest.view.setUint32(ptr >>> 0, result, true)
    return 0
  }
  /** The same for a result of 8 bytes. */
  const storeLong = (ptr: number, result: number): number => {
    if (result < 0) return -result
    if (!guest.holds(ptr >>> 0, LONG_BYTES)) return EFAULT
    writeU64(guest.view, ptr >>> 0, result)
    return 0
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
  /** Read the request when the call is first made. Later calls find it on the seat. */
  function starting<R extends ExecRequest>(
    read: (guest: GuestMemory, ptr: number, len: number) => R | number,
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
  /** Whether something comes before a call that holds back all signals. */
  const isHeld = (): boolean => calls.wouldHoldBack?.(seat.proc) === true
  /** From here on the C library puts signals off, also for good when its thread is about to end. */
  const putsOff = (signal: number, mode: number): boolean =>
    signal === 0 && (mode & SignalMode.MASK) === (SignalMode.CRITICAL_ENTER as number) && isHeld()
  /**
   * An engine asks whether to stop where a prepared program has a loop check. So this is one too, or an engine that computes
   * would keep everybody else in its Worker waiting.
   */
  const signalCall = (signal: number, mode: number): number =>
    signal === 0 && mode === (SignalMode.CHECK_FATAL as number)
      ? calls.tick(seat.proc)
      : calls.signal(seat.proc, signal, mode)
  const isPreopen = (fd: number): boolean => calls.preopen(seat.proc, fd) !== undefined
  seat.notes.push({
    putAside: () => calls.putMaskAside?.(seat.proc) ?? nothing,
    // Whoever waits with a mask puts the old one back, also after the wait of a call that then goes on.
    forget: nothing,
    // After a jump out of a handler nobody does, and the program has the mask that it has set itself.
    leave: () => void calls.putMaskAside?.(seat.proc),
  })
  const comparison =
    comparisonCalls && comparisonImports(seat, guest, comparisonCalls, store, storeLong, isHeld)
  const blocking: Record<string, BlockingImport> = {
    "wasi_snapshot_preview1.random_get": waits(2, random, Restart.NOINTR),
    "wasi_snapshot_preview1.sched_yield": waits(0, () => calls.tick(seat.proc), Restart.NOINTR),
    "runtime_proc.__waffle_fatal": {
      ...waits(0, () => calls.tick(seat.proc), Restart.NOINTR),
      fromHost: true,
    },
    "wasi_snapshot_preview1.proc_exit": {
      ...waits(1, (status) => calls.exit(seat.proc, status), Restart.NOINTR),
      holdsBack: isHeld,
      isVoid: true,
    },
    "runtime_proc.exec": {
      ...waits(
        2,
        starting(readAnyExec, (proc, request) => calls.exec(proc, request)),
        Restart.DOWNLOAD,
      ),
      holdsBack: isHeld,
    },
    "runtime_proc.spawn": waits(
      2,
      starting(
        (from, ptr, len) => readAnySpawn(from, ptr, len, isPreopen),
        (proc, request) => calls.spawn(proc, request),
      ),
      Restart.NOINTR,
      () => {
        calls.leaveSpawn?.(seat.proc)
        return -EINTR
      },
    ),
    "runtime_proc.signal": {
      ...waits(2, signalCall, Restart.NOINTR),
      holdsBack: putsOff,
      settled: (result, restarts, signal, mode) =>
        signal === 0 && mode === (SignalMode.CRITICAL_EXIT_DISPATCH as number) && !restarts
          ? 0
          : result,
    },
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
    "runtime_fs.cwd_route": () => KERNEL_CWD,
    "runtime_fs.nprocessors": (out: number) => store(out, processors()),
    "runtime_fs.fd_get_seals": () => EINVAL,
    "runtime_fs.fd_add_seals": () => EINVAL,
    "runtime_proc.fork_reserve": () => calls.forkReserve(seat.proc),
    "runtime_proc.fork_resume": () => calls.forkResume(seat.proc),
    "runtime_proc.start_status": () => 0,
    "runtime_proc.release_start_status": () => 0,
  }

  function sizes(block: StringBlock, count: number, size: number): number {
    return store(count, block.count) || store(size, block.bytes.length)
  }

  const metered = (name: string, call: WebAssembly.ImportValue): WebAssembly.ImportValue => {
    if (UNMETERED.has(name)) return call
    const signature = WIDE[name] ?? "i".repeat((call as (...args: never[]) => unknown).length)
    return placement.plain(seat, call, signature, waitsOf(name))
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
    const wait = blocking[key] ?? comparison?.blocking[key]
    const call = plain[key] ?? comparison?.plain[key]
    const known = wait ?? call
    if (!known && module === "runtime_proc") old ??= jobs()
    const spec = wait ?? old?.blocking[key]
    const direct = call ?? old?.plain[key]
    if (spec) space[name] = blockingImport(placement, seat, spec)
    else if (direct) space[name] = metered(name, direct as WebAssembly.ImportValue)
    else if (module === "runtime_proc") space[name] = () => -ENOSYS
    else space[name] = () => ENOSYS
  }
  return imports
}

export { SignalMode }
