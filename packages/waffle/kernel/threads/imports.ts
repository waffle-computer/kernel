/** The imports that a program with threads needs beside those of `abi/imports.ts`, and a few that `git` calls. */
import { BLOCK } from "../abi/calls.ts"
import { timeOf } from "../abi/clocks.ts"
import {
  type BlockingImport,
  NO_DEADLINE,
  type Placement,
  Restart,
  type Seat,
  type SeldomWaits,
  type SystemCall,
} from "../abi/placement.ts"
import { GOES_ON } from "../abi/imports.ts"
import { STATFS_BYTES, writeRoom } from "../abi/room.ts"
import { Clock, clockErrno, EFAULT, EINVAL, type GuestMemory, writeNs } from "../abi/wire.ts"
import type { WorkerCalls } from "../worker/task/binding.ts"
import type { CombinedCalls } from "../core.ts"
import { type Room, RoomKind } from "../tables/disk.ts"
import { WaitResult } from "../tables/process.ts"
import type { Task } from "../worker/task/task.ts"

/** The program stops with a trap, as the engine's own instruction would. */
const TRAP = -1
const WAIT32 = "iifi"
const WAIT64 = "iIfi"
const FOLLOW = 1

type Make = () => WebAssembly.ImportValue

export function threadImports(
  seat: Seat<Task>,
  guest: GuestMemory,
  calls: WorkerCalls,
  placement: Placement<Task>,
): Readonly<Record<string, Make>> {
  const plain =
    (
      call: (...args: never[]) => unknown,
      signature = "i".repeat(call.length),
      waits?: SeldomWaits,
    ): Make =>
    () =>
      (placement.plain
        ? placement.plain(seat, call as WebAssembly.ImportValue, signature, waits)
        : call) as WebAssembly.ImportValue

  function clock(which: number, _precision: bigint, out: number): number {
    const errno = clockErrno(guest, which, out)
    if (errno !== 0) return errno
    const cpu = which === Clock.PROCESS_CPU || which === Clock.THREAD_CPU
    writeNs(
      guest.view,
      out >>> 0,
      cpu ? calls.cpuTime(seat.proc, which === Clock.PROCESS_CPU) : timeOf(which),
    )
    return 0
  }
  const host = {
    "wasi.thread-spawn": plain((argument: number) => calls.spawnThread(seat.proc, argument)),
    "wasi_snapshot_preview1.clock_time_get": plain(clock, "iIi"),
  }
  if (!("fast" in calls)) {
    // With shared memory the bridge replaces both. Waiting on unshared memory traps.
    const invalid = (): number => TRAP
    return {
      ...host,
      "runtime_proc.__waffle_wait32": plain(invalid, WAIT32),
      "runtime_proc.__waffle_wait64": plain(invalid, WAIT64),
    }
  }
  return { ...host, ...otherThreads(seat, guest, calls, placement, plain) }
}

function otherThreads(
  seat: Seat<Task>,
  guest: GuestMemory,
  calls: CombinedCalls,
  placement: Placement<Task>,
  plain: (call: (...args: never[]) => unknown, signature?: string, waits?: SeldomWaits) => Make,
): Readonly<Record<string, Make>> {
  /** `memory.atomic.wait32` and `wait64`. A handler that runs ends the wait, as if another thread had. */
  function waits(
    bytes: number,
    signature: string,
    isStill: (at: number, expected: number) => boolean,
  ): Make {
    const call: SystemCall = (address, expected, timeout, offset) => {
      const at = (address >>> 0) + (offset >>> 0)
      if (at % bytes !== 0 || !guest.holds(at, bytes)) return TRAP
      if (seat.deadline === NO_DEADLINE)
        seat.deadline = timeout < 0 ? Infinity : performance.now() + timeout / 1e6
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
  const isStill32 = (at: number, expected: number): boolean => guest.isStill32(at, expected)
  const isStill64 = (at: number, expected: number): boolean =>
    guest.isStill64(at, expected as unknown as bigint)

  const room: Required<Room> = {
    kind: RoomKind.MEMORY,
    blocks: 0,
    free: 0,
    available: 0,
    files: 0,
    freeFiles: 0,
    flags: 0,
  }
  function statfs(
    dir: number,
    flags: number,
    ptr: number,
    len: number,
    out: number,
    bytes: number,
  ): number {
    if (bytes !== STATFS_BYTES) return EINVAL
    out >>>= 0
    const path = guest.path(ptr, len)
    if (path === undefined || !guest.holds(out, bytes)) return EFAULT
    room.flags = 0
    const missing = calls.room(seat.proc, dir, path, (flags & FOLLOW) !== 0, room)
    if (missing === BLOCK) return BLOCK
    return missing < 0 ? -missing : told(out)
  }
  function fstatfs(fd: number, out: number, bytes: number): number {
    if (bytes !== STATFS_BYTES) return EINVAL
    out >>>= 0
    if (!guest.holds(out, bytes)) return EFAULT
    room.flags = 0
    const missing = calls.roomOf(seat.proc, fd, room)
    return missing < 0 ? -missing : told(out)
  }
  function told(out: number): number {
    writeRoom(guest, out, room)
    return 0
  }
  const signalling: BlockingImport = {
    arity: 2,
    restart: Restart.NOINTR,
    interrupted: () => 0,
    call: (thread, signal) => calls.tell(seat.proc, thread, signal),
  }

  return {
    "runtime_proc.__waffle_wait32": waits(4, WAIT32, isStill32),
    "runtime_proc.__waffle_wait64": waits(8, WAIT64, isStill64),
    "runtime_proc.thread_exit": plain(() => calls.retire(seat.proc)),
    "runtime_proc.thread_id": plain(() => calls.threadId(seat.proc)),
    "runtime_proc.thread_id_of": plain((thread: number) =>
      thread < 1 ? -EINVAL : calls.threadId(seat.proc, thread),
    ),
    "runtime_proc.thread_kill": () => placement.blocking(seat, signalling),
    "runtime_proc.setsid": plain(() => calls.setsid(seat.proc)),
    "runtime_fs.path_statfs": plain(statfs, "iiiiii", GOES_ON),
    "runtime_fs.fd_statfs": plain(fstatfs),
  }
}
