/** The imports that a program with threads needs beside those of `lab/abi`, and a few that `git` calls. */
import { BLOCK, GONE } from "../abi/calls.ts"
import { type BlockingImport, NO_DEADLINE, type Placement, Restart, type Seat, type SystemCall } from "../abi/placement.ts"
import { byteString, EFAULT, EINVAL, ERANGE, type Guest, msOfNs, writeByteString, writeNs, writeU64 } from "../abi/wire.ts"
import type { CombinedCalls } from "../combined/calls.ts"
import { WaitResult } from "../combined/kernel/kernel.ts"
import type { Task } from "../combined/task.ts"

/** The program stops with a trap, as the engine's own instruction would. */
const TRAP = -1
const RELEASE = "7.0.0-waffle"
const STATFS_BYTES = 88
const IOVEC_BYTES = 8
const FOLLOW = 1
enum Clock {
  PROCESS_CPU = 2,
  THREAD_CPU = 3,
}
enum SetTime {
  ATIME = 1,
  ATIME_NOW = 2,
  MTIME = 4,
  MTIME_NOW = 8,
}
/** `struct statfs`, and what a file system in memory says there. */
enum Statfs {
  BLOCK_SIZE = 4,
  BLOCKS = 8,
  FREE = 16,
  AVAILABLE = 24,
  NAME_LENGTH = 56,
  FRAGMENT = 60,
  FLAGS = 64,
  VALID = 0x20,
  TMPFS = 0x01021994,
}
const BLOCK_SIZE = 4096
const DISK_BLOCKS = 1 << 20

type Make = () => WebAssembly.ImportValue

export function threadImports(seat: Seat<Task>, guest: Guest, calls: CombinedCalls, placement: Placement<Task>): Readonly<Record<string, Make>> {
  const code = (result: number): number => (result < 0 && result !== BLOCK && result !== GONE ? -result : 0)
  const path = (ptr: number, len: number): string => byteString(guest.bytes, ptr >>> 0, len >>> 0)
  const plain = (call: (...args: never[]) => unknown, signature = "i".repeat(call.length)): Make => () =>
    (placement.plain ? placement.plain(seat, call as WebAssembly.ImportValue, signature) : call) as WebAssembly.ImportValue

  /** `memory.atomic.wait32` and `wait64`. A handler that runs ends the wait, as if another thread had. */
  function waits(bytes: number, signature: string, isStill: (at: number, expected: number) => boolean): Make {
    const call: SystemCall = (address, expected, timeout, offset) => {
      const at = (address >>> 0) + (offset >>> 0)
      if (at % bytes !== 0 || !guest.holds(at, bytes)) return TRAP
      if (seat.deadline === NO_DEADLINE) seat.deadline = timeout < 0 ? Infinity : performance.now() + timeout / 1e6
      const result = calls.waitAt(seat.proc, at, () => isStill(at, expected), seat.deadline)
      if (result !== BLOCK) seat.deadline = NO_DEADLINE
      return result
    }
    const interrupted: SystemCall = () => {
      seat.deadline = NO_DEADLINE
      calls.endWaitAt(seat.proc)
      return WaitResult.Woken
    }
    const spec: BlockingImport = { arity: 4, signature, call, interrupted, restart: Restart.NOHAND }
    return () => placement.blocking(seat, spec)
  }
  const isStill32 = (at: number, expected: number): boolean => Atomics.load(guest.words, at >>> 2) === expected
  const isStill64 = (at: number, expected: number): boolean => {
    const wide = new BigInt64Array(guest.words.buffer, at, 1)
    return Atomics.load(wide, 0) === (expected as unknown as bigint)
  }

  function clock(which: number, _precision: bigint, out: number): number {
    const cpu = which === Clock.PROCESS_CPU || which === Clock.THREAD_CPU
    writeNs(guest.view, out >>> 0, cpu ? calls.cpuTime(seat.proc, which === Clock.PROCESS_CPU) : performance.timeOrigin + performance.now())
    return 0
  }
  /** `fd_pread` and `fd_pwrite`: `move` moves some or all bytes of one buffer. */
  const positioned = (move: (fd: number, bytes: Uint8Array, at: number) => number) =>
    (fd: number, iovs: number, count: number, offset: bigint, out: number): number => {
      let total = 0
      for (let i = 0; i < count; i++) {
        const at = (iovs >>> 0) + i * IOVEC_BYTES
        if (!guest.holds(at, IOVEC_BYTES)) return EFAULT
        const from = guest.view.getUint32(at, true)
        const length = guest.view.getUint32(at + 4, true)
        if (!guest.holds(from, length)) return EFAULT
        const n = move(fd, guest.bytes.subarray(from, from + length), Number(offset) + total)
        if (n < 0 && total === 0) return -n
        total += Math.max(n, 0)
        if (n < length) break
      }
      guest.view.setUint32(out >>> 0, total, true)
      return 0
    }
  function setTimes(dir: number, flags: number, ptr: number, len: number, atime: bigint, mtime: bigint, which: number): number {
    const now = performance.timeOrigin + performance.now()
    const pick = (value: bigint, set: number, setNow: number): number | undefined => {
      if (which & setNow) return now
      return which & set ? msOfNs(value) : undefined
    }
    return code(calls.setTimesAt(seat.proc, dir, path(ptr, len), (flags & FOLLOW) !== 0, pick(atime, SetTime.ATIME, SetTime.ATIME_NOW), pick(mtime, SetTime.MTIME, SetTime.MTIME_NOW)))
  }
  function statfs(dir: number, flags: number, ptr: number, len: number, out: number, bytes: number): number {
    if (bytes !== STATFS_BYTES) return EINVAL
    out >>>= 0
    if (!guest.holds(out, bytes)) return EFAULT
    const missing = calls.access(seat.proc, dir, path(ptr, len), 0, (flags & FOLLOW) !== 0)
    if (missing < 0) return -missing
    const { view } = guest
    guest.bytes.fill(0, out, out + bytes)
    view.setUint32(out, Statfs.TMPFS, true)
    view.setUint32(out + Statfs.BLOCK_SIZE, BLOCK_SIZE, true)
    for (const field of [Statfs.BLOCKS, Statfs.FREE, Statfs.AVAILABLE]) writeU64(view, out + field, DISK_BLOCKS)
    view.setUint32(out + Statfs.NAME_LENGTH, 255, true)
    view.setUint32(out + Statfs.FRAGMENT, BLOCK_SIZE, true)
    view.setUint32(out + Statfs.FLAGS, Statfs.VALID, true)
    return 0
  }
  function release(out: number, capacity: number): number {
    if (capacity >>> 0 <= RELEASE.length) return ERANGE
    if (!guest.holds(out >>> 0, RELEASE.length + 1)) return EFAULT
    writeByteString(RELEASE, guest.bytes, out >>> 0)
    guest.bytes[(out >>> 0) + RELEASE.length] = 0
    return 0
  }
  function renumber(from: number, to: number): number {
    if (from === to) return code(calls.cloexec(seat.proc, from, 2))
    const errno = code(calls.dup(seat.proc, from, to, true, false))
    return errno || code(calls.close(seat.proc, from))
  }
  const signalling: BlockingImport = {
    arity: 2, restart: Restart.NOINTR, interrupted: () => 0,
    call: (thread, signal) => calls.tell(seat.proc, thread, signal),
  }

  return {
    "wasi.thread-spawn": plain((argument: number) => calls.spawnThread(seat.proc, argument)),
    "runtime_proc.__waffle_wait32": waits(4, "iifi", isStill32),
    "runtime_proc.__waffle_wait64": waits(8, "iIfi", isStill64),
    "runtime_proc.thread_exit": plain(() => calls.retire(seat.proc)),
    "runtime_proc.thread_id": plain(() => calls.threadId(seat.proc)),
    "runtime_proc.thread_id_of": plain((thread: number) => (thread < 1 ? -EINVAL : calls.threadId(seat.proc, thread))),
    "runtime_proc.thread_kill": () => placement.blocking(seat, signalling),
    "runtime_proc.setsid": plain(() => calls.setsid(seat.proc)),
    "wasi_snapshot_preview1.clock_time_get": plain(clock, "iIi"),
    "wasi_snapshot_preview1.fd_pread": plain(positioned((fd, bytes, at) => calls.readAt(seat.proc, fd, bytes, at)), "iiiIi"),
    "wasi_snapshot_preview1.fd_pwrite": plain(positioned((fd, bytes, at) => calls.writeAt(seat.proc, fd, bytes, at)), "iiiIi"),
    "wasi_snapshot_preview1.path_filestat_set_times": plain(setTimes, "iiiiIIi"),
    "wasi_snapshot_preview1.fd_renumber": plain(renumber),
    "runtime_fs.path_statfs": plain(statfs),
    "runtime_fs.uname_release": plain(release),
  }
}
