/**
 * The process calls of the Rust programs in the release, `env` and `xargs`, which wait for jobs instead of children.
 * A job is the process that leads it here, so ending one leaves what that process started. They can go once those
 * programs use `posix_spawn` and `waitid`.
 */
import { BLOCK, type Calls, ChildEvent, SignalInfo, Stat } from "../calls.ts"
import type { AnyImport } from "../imports.ts"
import { type BlockingImport, Restart, type Seat } from "../placement.ts"
import {
  byteString,
  ChildCode,
  EACCES,
  EAGAIN,
  EFAULT,
  EINTR,
  EINVAL,
  ENOENT,
  ENOSYS,
  FT_FILE,
  type Guest,
  WaitId,
  WaitOption,
} from "../wire.ts"

const POLL_BYTES = 16
const RESULT_BYTES = 8
const NOWAIT = 1
const EXEC_BITS = 0o111
const AT_CWD = -2
/** `runtime_proc.poll` kinds. */
enum PollKind {
  JOB = 4,
  CHILD_START = 6,
}
/** The kinds of a wait result. */
enum Ended {
  EXITED = 0,
  SIGNALED = 1,
}

export function releasedImports<P>(
  seat: Seat<P>,
  guest: Guest,
  calls: Calls<P>,
): { blocking: Record<string, BlockingImport>; plain: Record<string, AnyImport> } {
  const child = new ChildEvent()
  const wait = (job: number, options: number): number =>
    calls.waitid(seat.proc, WaitId.PID, job, WaitOption.EXITED | options, child)

  function waitJob(job: number, flags: number, out: number): number {
    if (!guest.holds(out >>> 0, RESULT_BYTES)) return -EFAULT
    const result = wait(job, flags & NOWAIT ? WaitOption.NOHANG : 0)
    if (result < 0) return result
    if (child.pid === 0) return -EAGAIN
    guest.view.setUint32(
      out >>> 0,
      child.code === ChildCode.EXITED ? Ended.EXITED : Ended.SIGNALED,
      true,
    )
    guest.view.setInt32((out >>> 0) + 4, child.status, true)
    return 0
  }
  /** One subscription at a time, which is all they use. */
  function poll(subscription: number, count: number, _timeout: number, out: number): number {
    subscription >>>= 0
    out >>>= 0
    if (count !== 1) return -ENOSYS
    if (!guest.holds(subscription, POLL_BYTES) || !guest.holds(out, POLL_BYTES)) return -EFAULT
    const { view } = guest
    const kind: PollKind = view.getUint32(subscription, true)
    const id = view.getUint32(subscription + 4, true)
    if (kind !== PollKind.JOB && kind !== PollKind.CHILD_START) return -ENOSYS
    if (kind === PollKind.JOB && wait(id, WaitOption.NOWAIT) === BLOCK) return BLOCK
    view.setUint32(out, kind, true)
    view.setUint32(out + 4, id, true)
    view.setUint32(out + 8, 1, true)
    view.setUint32(out + 12, 0, true)
    return 1
  }
  function access(ptr: number, len: number, cwd: number, cwdLen: number): number {
    if (!guest.holds(ptr >>> 0, len) || !guest.holds(cwd >>> 0, cwdLen)) return -EFAULT
    const path = byteString(guest.bytes, ptr >>> 0, len)
    const dir = byteString(guest.bytes, cwd >>> 0, cwdLen)
    if (path === "") return -EINVAL
    const stat = new Stat()
    const errno = calls.stat(
      seat.proc,
      AT_CWD,
      path.startsWith("/") || dir === "" ? path : `${dir}/${path}`,
      true,
      stat,
    )
    if (errno < 0) return errno
    return stat.type === FT_FILE && stat.mode & EXEC_BITS ? 0 : -EACCES
  }
  function pipe(out: number): number {
    if (!guest.holds(out >>> 0, 8)) return -EFAULT
    const pair = calls.pipe(seat.proc, 0)
    if (pair < 0) return pair
    guest.view.setUint32(out >>> 0, pair & 0xffff, true)
    guest.view.setUint32((out >>> 0) + 4, pair >>> 16, true)
    return 0
  }
  return {
    blocking: {
      "runtime_proc.wait_job": {
        arity: 3,
        call: waitJob,
        restart: Restart.SYS,
        interrupted: () => -EINTR,
      },
      // Zero events mean that a signal came. They look which one with `interrupted`, so no handler runs here.
      "runtime_proc.poll": { arity: 4, call: poll, restart: Restart.NOHAND, interrupted: () => 0 },
      "runtime_proc.kill_job": {
        arity: 2,
        call: (job, signal) => calls.kill(seat.proc, job, signal),
        restart: Restart.NOINTR,
        interrupted: () => -EINTR,
      },
    },
    plain: {
      "runtime_proc.job_of": (pid: number) => pid || calls.pid(seat.proc),
      "runtime_proc.interrupted": () => calls.claim(seat.proc, new SignalInfo()),
      "runtime_proc.inherited_fd": (index: number) =>
        calls.inherited?.(seat.proc)[index] ?? -ENOENT,
      "runtime_proc.exec_access": access,
      "runtime_proc.pipe": pipe,
    },
  }
}
