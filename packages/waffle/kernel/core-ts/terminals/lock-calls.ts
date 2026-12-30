/** The system calls of locks on files, `fd_flock` and `fd_lock` in docs/host-abi.md. Each answers a positive errno, or 0. */
import { BLOCK, Stat } from "../../abi/calls.ts"
import { type BlockingImport, Restart, type Seat } from "../../abi/placement.ts"
import { Access, EBADF, EFAULT, EINTR, EINVAL, type Guest, Whence, writeU64 } from "../../abi/wire.ts"
import type { CombinedCalls } from "../combined/calls.ts"
import { F, FILE_ACCESS, isStored } from "../../tables/layout.ts"
import type { AddedImport } from "../../modules.ts"
import type { Task } from "../../worker/task/task.ts"
import type { HeldLock, Locks } from "./kernel/locks.ts"
import { LockKind, LockMode, type LockRequest, NO_END } from "../../tables/file-locks.ts"

enum Flock {
  SHARED = 1,
  EXCLUSIVE = 2,
  NONBLOCK = 4,
  UNLOCK = 8,
}
enum Command {
  GET = 0,
  SET = 1,
  SET_WAIT = 2,
  /** The same three for the locks of an open file. */
  FILE = 3,
}
const LAST_COMMAND = Command.FILE + Command.SET_WAIT
const EOVERFLOW = 61
const RECORD_BYTES = 24
const MODES: Readonly<Record<number, LockMode>> = { [Flock.SHARED]: LockMode.READ, [Flock.EXCLUSIVE]: LockMode.WRITE, [Flock.UNLOCK]: LockMode.NONE }

export function lockImports(seat: Seat<Task>, guest: Guest, calls: CombinedCalls, locks: Locks): Record<string, AddedImport> {
  const { kernel, files } = calls
  const code = (result: number): number => (result < 0 && result !== BLOCK ? -result : result)
  const held: HeldLock = { mode: LockMode.NONE, pid: 0, start: 0, end: 0 }
  const seen = new Stat()
  /** What an `fd_lock` needs beyond four arguments. */
  const more = { start: 0n, length: 0n, out: 0 }
  const giveUp = (): void => locks.giveUp(seat.proc.slot)
  seat.notes.push({
    putAside() {
      const kept = { ...more }
      giveUp()
      return () => void Object.assign(more, kept)
    },
    forget: giveUp,
  })
  const interrupted = (): number => EINTR
  /** The number of the open file, or 0 when it is nothing that has locks. */
  function inodeOf(file: number): number {
    const kind = kernel.fileWord(file, F.Kind)
    if (isStored(kind)) return files.inoOf(kernel.fileWord(file, F.Target))
    return kernel.types[kind]?.inodeOf ? kernel.update(() => kernel.inodeOf(file)) : 0
  }
  function flock(fd: number, operation: number): number {
    const file = calls.fileOf(seat.proc, fd)
    if (file < 0) return EBADF
    const mode = MODES[operation & ~Flock.NONBLOCK]
    const inode = mode === undefined ? 0 : inodeOf(file)
    if (mode === undefined || inode === 0) return EINVAL
    return code(locks.change(seat.proc.slot, file, { kind: LockKind.FLOCK, inode, mode, start: 0, end: NO_END }, !(operation & Flock.NONBLOCK)))
  }
  /** Where the place of a request is counted from. */
  function baseOf(fd: number, file: number, whence: Whence): number {
    if (isStored(kernel.fileWord(file, F.Kind))) return files.seekBase(kernel.fileWord(file, F.Target), whence)
    if (whence === Whence.SET) return 0
    if (whence === Whence.CUR) return calls.seek(seat.proc, fd, 0, whence)
    return calls.statRow(file, seen) < 0 ? 0 : seen.size
  }
  /** The bytes that a request means, or an errno. */
  function range(base: number): readonly [start: number, end: number] | number {
    const from = base + Number(more.start)
    const length = Number(more.length)
    const start = length < 0 ? from + length : from
    const end = length === 0 ? NO_END : Math.max(from, from + length) - 1
    if (start < 0 || end < -1) return EINVAL
    return start > NO_END || end > NO_END ? EOVERFLOW : [start, end]
  }
  function lock(fd: number, command: number, mode: number, whence: number): number {
    const { slot } = seat.proc
    const file = calls.fileOf(seat.proc, fd)
    if (file < 0) return EBADF
    if (command < 0 || command > LAST_COMMAND || whence < (Whence.SET as number) || whence > (Whence.END as number)) return EINVAL
    const step: Command = command % Command.FILE
    if (step === Command.GET && mode !== (LockMode.READ as number) && mode !== (LockMode.WRITE as number)) return EINVAL
    const inode = inodeOf(file)
    if (inode === 0) return EINVAL
    const bytes = range(baseOf(fd, file, whence))
    if (typeof bytes === "number") return bytes
    if (mode < (LockMode.READ as number) || mode > (LockMode.NONE as number)) return EINVAL
    const request: LockRequest = { kind: command < (Command.FILE as number) ? LockKind.PROCESS : LockKind.FILE, inode, mode, start: bytes[0], end: bytes[1] }
    if (step === Command.GET) return test(file, request)
    const needs = mode === (LockMode.READ as number) ? Access.READ : Access.WRITE
    if (mode !== (LockMode.NONE as number) && !((kernel.fileWord(file, F.Flags) >> FILE_ACCESS) & needs)) return EBADF
    return code(locks.change(slot, file, request, step === Command.SET_WAIT))
  }
  function test(file: number, request: LockRequest): number {
    const out = more.out
    if (!guest.holds(out, RECORD_BYTES)) return EFAULT
    const { view } = guest
    if (!locks.test(seat.proc.slot, file, request, held)) {
      view.setUint32(out, LockMode.NONE, true)
      return 0
    }
    view.setUint32(out, held.mode, true)
    view.setInt32(out + 4, held.pid, true)
    writeU64(view, out + 8, held.start)
    writeU64(view, out + 16, held.end === NO_END ? 0 : held.end - held.start + 1)
    return 0
  }
  const fdLock: BlockingImport = {
    arity: 4,
    call: lock,
    restart: Restart.SYS,
    interrupted,
    wide: {
      signature: "iiiiIIi",
      keep: (_fd: number, _command: number, _mode: number, _whence: number, start: bigint, length: bigint, out: number) => void Object.assign(more, { start, length, out: out >>> 0 }),
    },
  }
  return { "runtime_fs.fd_flock": { arity: 2, call: flock, restart: Restart.SYS, interrupted }, "runtime_fs.fd_lock": fdLock }
}
