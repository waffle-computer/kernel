/**
 * The process calls of the Rust programs in the release, `env` and `xargs`, which wait for jobs instead of children.
 * A job is the process that leads it here, so ending one leaves what that process started. They can go once those
 * programs use `posix_spawn` and `waitid`.
 */
import { AT_CWD, BLOCK, type Calls, ChildEvent, GONE, SignalInfo, Stat } from "../calls.ts"
import { codeOf, valueOf } from "../child-status.ts"
import { handles } from "../handling.ts"
import { fromTables } from "../process.ts"
import { PipeEnds, WaitHow, Answer } from "../../core/shared-numbers.ts"
import type { HostCalls } from "../../core/host-calls.ts"
import { WaitEvent, WaitFor } from "../../tables/process.ts"
import type { Task } from "../../worker/task/task.ts"
import { Unfinished } from "../../worker/task/unfinished.ts"
import type { AnyImport } from "../imports.ts"
import { type BlockingImport, Restart, type Seat } from "../placement.ts"
import {
  ChildCode,
  EACCES,
  EAGAIN,
  EFAULT,
  EINTR,
  EINVAL,
  ENOENT,
  ENOSYS,
  FT_FILE,
  type GuestMemory,
  WaitId,
  WaitOption,
} from "../wire.ts"

const POLL_BYTES = 16
const RESULT_BYTES = 8
const NOWAIT = 1
const EXEC_BITS = 0o111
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

interface Jobs {
  pid(): number
  inherited(index: number): number
  interrupted(): number
  pipe(): number
  kill(job: number, signal: number): number
  wait(job: number, options: number, child: ChildEvent): number
  access(path: string): () => number
}

export function releasedImports<P>(seat: Seat<P>, guest: GuestMemory, calls: Calls<P>) {
  return bind(seat, guest, {
    pid: () => calls.pid(seat.proc),
    inherited: (index) => calls.inherited?.(seat.proc)[index] ?? -ENOENT,
    interrupted: () => calls.claim(seat.proc, new SignalInfo()),
    pipe: () => calls.pipe(seat.proc, 0),
    kill: (job, signal) => calls.kill(seat.proc, job, signal),
    wait: (job, options, child) =>
      calls.waitid(seat.proc, WaitId.PID, job, WaitOption.EXITED | options, child),
    access: (path) => () => {
      const stat = new Stat()
      const errno = calls.stat(seat.proc, AT_CWD, path, true, stat)
      if (errno < 0) return errno
      return stat.type === FT_FILE && stat.mode & EXEC_BITS ? 0 : -EACCES
    },
  })
}

/** The host owns the wake word and the current task, even when a child borrows its parent's image. */
export function releasedInRust(
  seat: Seat<Task>,
  guest: GuestMemory,
  core: HostCalls,
  host: { parkedAt: number },
  calls: Pick<Calls<Task>, "gone">,
) {
  return bind(seat, guest, {
    pid: () => seat.proc.pid,
    inherited: (index) => seat.proc.inherited[index] ?? -ENOENT,
    interrupted() {
      const signal = core.claimSignal(seat.proc.slot)?.signal ?? 0
      handles(seat.proc, signal)
      return fromTables(signal)
    },
    pipe: () => core.locked("pipe", core.caller(seat.proc.slot), 0),
    kill(job, signal) {
      const result = core.kill(seat.proc.slot, job, signal)
      if (result === undefined) throw new Error("missing kill reply")
      return calls.gone(seat.proc) ? GONE : result
    },
    wait(job, options, child) {
      let how = WaitEvent.Ended << WaitHow.EVENTS_SHIFT
      if (options & WaitOption.NOHANG) how |= WaitHow.RETURNS
      if (options & WaitOption.NOWAIT) how |= WaitHow.KEEPS
      const reply = core.wait(seat.proc.slot, WaitFor.Pid, job, how)
      if (!reply) throw new Error("missing wait reply")
      seat.proc.forChild = reply.answer === Answer.NOT_YET
      if (seat.proc.forChild) host.parkedAt = reply.value
      if (reply.answer < 0) return reply.answer
      child.pid = reply.value
      child.code = codeOf(reply.status)
      child.status = valueOf(reply.status)
      return 0
    },
    access(path) {
      const by = new Unfinished(seat.proc.slot)
      return () => {
        const found = core.findProgram(by.waiter, path, by)
        return typeof found === "number" ? found : 0
      }
    },
  })
}

function bind<P>(
  seat: Seat<P>,
  guest: GuestMemory,
  jobs: Jobs,
): { blocking: Record<string, BlockingImport>; plain: Record<string, AnyImport> } {
  const child = new ChildEvent()
  let asked: DataView | undefined
  let looking: (() => number) | undefined
  // A handler borrows the seat and can wait for another job or another name.
  function forget(): void {
    asked = undefined
    looking = undefined
  }
  seat.notes.push({
    putAside() {
      const poll = asked
      const access = looking
      forget()
      return () => {
        asked = poll
        looking = access
      }
    },
    forget,
  })
  function waitJob(job: number, flags: number, out: number): number {
    if (!guest.holds(out >>> 0, RESULT_BYTES)) return -EFAULT
    const result = jobs.wait(job, flags & NOWAIT ? WaitOption.NOHANG : 0, child)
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
    const record = asked ?? guest.take(subscription, POLL_BYTES)
    if (!record || !guest.holds(out, POLL_BYTES)) return -EFAULT
    const { view } = guest
    const kind: PollKind = record.getUint32(0, true)
    const id = record.getUint32(4, true)
    if (kind !== PollKind.JOB && kind !== PollKind.CHILD_START) return -ENOSYS
    if (kind === PollKind.JOB && jobs.wait(id, WaitOption.NOWAIT, child) === BLOCK) {
      asked = record
      return BLOCK
    }
    asked = undefined
    view.setUint32(out, kind, true)
    view.setUint32(out + 4, id, true)
    view.setUint32(out + 8, 1, true)
    view.setUint32(out + 12, 0, true)
    return 1
  }
  function access(ptr: number, len: number, cwd: number, cwdLen: number): number {
    if (!looking) {
      const path = guest.path(ptr, len)
      const dir = guest.path(cwd, cwdLen)
      if (path === undefined || dir === undefined) return -EFAULT
      if (path === "") return -EINVAL
      looking = jobs.access(path.startsWith("/") || dir === "" ? path : `${dir}/${path}`)
    }
    const result = looking()
    if (result !== BLOCK) looking = undefined
    return result
  }
  function pipe(out: number): number {
    if (!guest.holds(out >>> 0, 8)) return -EFAULT
    const pair = jobs.pipe()
    if (pair < 0) return pair
    guest.view.setUint32(out >>> 0, pair & PipeEnds.READS, true)
    guest.view.setUint32((out >>> 0) + 4, pair >>> PipeEnds.WRITES_SHIFT, true)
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
        call: jobs.kill,
        restart: Restart.NOINTR,
        interrupted: () => -EINTR,
      },
    },
    plain: {
      "runtime_proc.job_of": (pid: number) => pid || jobs.pid(),
      "runtime_proc.interrupted": jobs.interrupted,
      "runtime_proc.inherited_fd": jobs.inherited,
      "runtime_proc.exec_access": access,
      "runtime_proc.pipe": pipe,
    },
  }
}
