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
import {
  Clock,
  clockErrno,
  EFAULT,
  EINVAL,
  type GuestMemory,
  writeNs,
  writeU64,
} from "../abi/wire.ts"
import { type CombinedCalls, type Room, RoomKind, WaitResult, type Task } from "../core.ts"

/** The program stops with a trap, as the engine's own instruction would. */
const TRAP = -1
const STATFS_BYTES = 88
const U64_BYTES = 8
const FOLLOW = 1
/** `struct statfs`. */
enum Statfs {
  BLOCK_SIZE = 4,
  BLOCKS = 8,
  FREE = 16,
  AVAILABLE = 24,
  FILES = 32,
  FREE_FILES = 40,
  NAME_LENGTH = 56,
  FRAGMENT = 60,
  FLAGS = 64,
}
const STATFS_VALID = 0x20
/** What `statfs` calls each kind of file system. The first says `WAFF`, the others are Linux's. */
const MAGIC: Readonly<Record<RoomKind, number>> = {
  [RoomKind.DISK]: 0x46464157,
  [RoomKind.MEMORY]: 0x01021994,
  [RoomKind.COMPUTED]: 0x9fa0,
  [RoomKind.PIPES]: 0x50495045,
  [RoomKind.SOCKETS]: 0x534f434b,
  [RoomKind.TERMINALS]: 0x1cd1,
  [RoomKind.OTHER]: 0x09041934,
}
const BLOCK_SIZE = 4096

type Make = () => WebAssembly.ImportValue

export function threadImports(
  seat: Seat<Task>,
  guest: GuestMemory,
  calls: CombinedCalls,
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
  const room: Room = {
    kind: RoomKind.MEMORY,
    blocks: 0,
    free: 0,
    available: 0,
    files: 0,
    freeFiles: 0,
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
    const missing = calls.room(seat.proc, dir, path, (flags & FOLLOW) !== 0, room)
    if (missing === BLOCK) return BLOCK
    return missing < 0 ? -missing : writeRoom(out)
  }
  function fstatfs(fd: number, out: number, bytes: number): number {
    if (bytes !== STATFS_BYTES) return EINVAL
    out >>>= 0
    if (!guest.holds(out, bytes)) return EFAULT
    const missing = calls.roomOf(seat.proc, fd, room)
    return missing < 0 ? -missing : writeRoom(out)
  }
  function writeRoom(out: number): number {
    const { view } = guest
    guest.bytes.fill(0, out, out + STATFS_BYTES)
    view.setUint32(out, MAGIC[room.kind], true)
    view.setUint32(out + Statfs.BLOCK_SIZE, BLOCK_SIZE, true)
    writeU64(view, out + Statfs.BLOCKS, room.blocks)
    writeU64(view, out + Statfs.FREE, room.free)
    writeU64(view, out + Statfs.AVAILABLE, room.available)
    writeU64(view, out + Statfs.FILES, room.files)
    writeU64(view, out + Statfs.FREE_FILES, room.freeFiles)
    view.setUint32(out + Statfs.NAME_LENGTH, 255, true)
    view.setUint32(out + Statfs.FRAGMENT, BLOCK_SIZE, true)
    view.setUint32(out + Statfs.FLAGS, STATFS_VALID, true)
    return 0
  }
  const signalling: BlockingImport = {
    arity: 2,
    restart: Restart.NOINTR,
    interrupted: () => 0,
    call: (thread, signal) => calls.tell(seat.proc, thread, signal),
  }

  return {
    "wasi.thread-spawn": plain((argument: number) => calls.spawnThread(seat.proc, argument)),
    "runtime_proc.__waffle_wait32": waits(4, "iifi", isStill32),
    "runtime_proc.__waffle_wait64": waits(8, "iIfi", isStill64),
    "runtime_proc.thread_exit": plain(() => calls.retire(seat.proc)),
    "runtime_proc.thread_id": plain(() => calls.threadId(seat.proc)),
    "runtime_proc.thread_id_of": plain((thread: number) =>
      thread < 1 ? -EINVAL : calls.threadId(seat.proc, thread),
    ),
    "runtime_proc.thread_kill": () => placement.blocking(seat, signalling),
    "runtime_proc.setsid": plain(() => calls.setsid(seat.proc)),
    "runtime_proc.children_cpu_time": plain((out: number) => {
      if (!guest.holds(out >>> 0, U64_BYTES)) return EFAULT
      writeNs(guest.view, out >>> 0, calls.childrenTime(seat.proc))
      return 0
    }),
    "wasi_snapshot_preview1.clock_time_get": plain(clock, "iIi"),
    "runtime_fs.path_statfs": plain(statfs, "iiiiii", GOES_ON),
    "runtime_fs.fd_statfs": plain(fstatfs),
  }
}
