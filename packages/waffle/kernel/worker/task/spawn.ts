import {
  type ExecRequest,
  type FileAction,
  FileActionKind,
  type SpawnRequest,
} from "../../abi/calls.ts"
import { Access, EBADF, Open } from "../../abi/wire.ts"
import type { Preparing, Task } from "./task.ts"
import type { Unfinished } from "./unfinished.ts"
import { CANCEL_BIT, toBits } from "../../abi/process.ts"
import { Job, P, ProcState } from "../../tables/layout.ts"
import type { WorkerCalls, WorkerKernel } from "./binding.ts"
import type { RustCore } from "../../core.ts"
/** libc's flags for `open`: those of Preview 1's descriptors, its other ones from bit 12 on, and libc's own above them. */
export enum LibcOpen {
  FDFLAGS = 0x1f,
  OFLAGS_SHIFT = 12,
  OFLAGS = 0xf,
  NOFOLLOW = 0x01000000,
  EXEC = 0x02000000,
  READ = 0x04000000,
  PATH = 0x08000000,
  WRITE = 0x10000000,
  CLOEXEC = 0x20000000,
  NOCTTY = 0x40000000,
}

/** Both open only the name, as in libc's `openat`. */
const PATH_ONLY = LibcOpen.PATH | LibcOpen.EXEC

/** Preview 1's flags for `open`, with those that Waffle adds. */
function openFlagsOf(oflags: number): number {
  return (
    ((oflags >> LibcOpen.OFLAGS_SHIFT) & LibcOpen.OFLAGS) |
    (oflags & PATH_ONLY ? Open.PATH : 0) |
    (oflags & LibcOpen.CLOEXEC ? Open.CLOEXEC : 0) |
    (oflags & LibcOpen.NOCTTY ? Open.NOCTTY : 0)
  )
}

/** Code for Linux names no access when it only reads, because `O_RDONLY` is 0 there. */
function accessOfFlags(oflags: number): number {
  const access =
    (oflags & LibcOpen.READ ? Access.READ : 0) | (oflags & LibcOpen.WRITE ? Access.WRITE : 0)
  return access || Access.READ
}

/** Starting and ending programs, which is the Worker's business. */
export interface Lifecycle {
  exec(p: Task, request: ExecRequest): number
  spawn(p: Task, request: SpawnRequest): number
  /** A signal has ended the `spawn` that this process waited in. */
  leaveSpawn(p: Task): void
  forkReserve(p: Task): number
  forkCall(p: Task, record: number): Promise<number>
  spawnThread(p: Task, argument: number): number
  cpuTime(p: Task, all: boolean): number
  /** Whether the program has had its turn. */
  tick(p: Task): number
  readonly meteredCalls: number
}

/** The row of the child, or why there is none. */
export function spawnChild(
  changes: Pick<RustCore, "spawnChild">,
  p: Task,
  { beginsSession, group, signalMask, signalDefault }: SpawnRequest,
): number {
  const mask = signalMask === undefined ? undefined : toBits(signalMask)
  // The signal of `pthread_cancel` has no handler that a child could have.
  const defaults = toBits(signalDefault & ~CANCEL_BIT)
  return changes.spawnChild(p.slot, { beginsSession, group, mask, defaults })
}

/** 0 when all file actions of the child are done. */
export function actAll(calls: WorkerCalls, child: Task, preparing: Preparing): number {
  const { request, unfinished } = preparing
  while (preparing.done < request.fileActions.length) {
    const result = act(calls, child, request.fileActions[preparing.done]!, unfinished)
    if (result < 0) return result
    preparing.done++
  }
  return 0
}
/**
 * The child that the call of `p` made before it was cut off, if it came so far. Beside that one, only those that another Worker
 * has just sent run here without a task, and they have a job.
 */
export function findCutOff(
  kernel: WorkerKernel,
  p: Task,
  preparing: Preparing,
  hasTask: (slot: number) => boolean,
): void {
  for (let slot = 0; slot < kernel.procHigh; slot++) {
    const isChild = kernel.proc(slot, P.Parent) === p.home && !hasTask(slot)
    const isHere = kernel.proc(slot, P.Worker) === kernel.worker
    const isSent = kernel.proc(slot, P.Job) !== Job.None
    if (!isChild || !isHere || isSent) continue
    if (kernel.proc(slot, P.State) !== ProcState.Running) continue
    preparing.pid = kernel.proc(slot, P.Pid)
    preparing.slot = slot
    return
  }
}

/** One `posix_spawn` file action, in the child. */
export function act(calls: WorkerCalls, p: Task, action: FileAction, by: Unfinished): number {
  switch (action.kind) {
    case FileActionKind.OPEN:
      return openAt(calls, p, action, by)
    case FileActionKind.CLOSE:
      // As on Linux, one that is not open is no error.
      calls.close(p, action.fd)
      return 0
    case FileActionKind.CLOSEFROM:
      if (action.fd < 0) return -EBADF
      for (let fd = action.fd; fd < calls.kernel.fdHigh(p.home); fd++) calls.close(p, fd)
      return 0
    case FileActionKind.DUP2:
      if (action.source !== action.fd) return calls.dup(p, action.source, action.fd, true, false)
      return calls.core.clearCloseOnExec(p.slot, action.fd)
    case FileActionKind.CHDIR:
      return calls.workIn(p, action.path, by)
    case FileActionKind.FCHDIR:
      return calls.changeDirectory(p, action.fd)
  }
}

function openAt(
  calls: WorkerCalls,
  p: Task,
  { fd, path, oflags, mode }: FileAction & { kind: FileActionKind.OPEN },
  by: Unfinished,
): number {
  // First, because `path` may be `/dev/fd/9`, and the room for descriptors may be just enough. The next tries of the same action must
  // leave it alone: by then it can be the file that this one has opened.
  if (!calls.core.isEmptying(by)) calls.close(p, fd)
  const follow = (oflags & LibcOpen.NOFOLLOW) === 0
  const flags = openFlagsOf(oflags)
  const access = accessOfFlags(oflags)
  const fdFlags = oflags & LibcOpen.FDFLAGS
  const permissions = mode & 0o7777
  const how = { flags, access, follow, fdFlags, mode: permissions }
  const opened = calls.openForChild(p, path, how, by)
  if (opened < 0 || opened === fd) return opened
  const moved = calls.dup(p, opened, fd, true, false)
  calls.close(p, opened)
  return moved
}
