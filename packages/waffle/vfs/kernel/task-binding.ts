import type { ContextKey } from "../types.js"
import { objectFreeze } from "../../proc/intrinsics/core.ts"
import { Errno, VfsErrnoError } from "../errno.js"
import { taskLessLockOwner } from "../locks.js"

/**
 * A filesystem context is named by its context key. The process owner's task id rides on it
 * for process identity (`/proc`) and POSIX lock ownership only (I14).
 */

/** `taskPid` of a context that runs for no owner task: the host root or an embedder identity. */
export const NO_TASK = 0
const MAX_TASK_PID = 0x7fff_ffff

/** The owner task a new context runs for: an owner-issued pid. */
export interface TaskBinding {
  readonly taskPid: number
}

export const NO_TASK_BINDING: TaskBinding = objectFreeze({ taskPid: NO_TASK })

/**
 * The POSIX record lock owner of a context: its task, which keeps its locks across exec (I5,
 * I14). A context with no task owns its locks alone, under a negative key no task id can take.
 */
export function lockOwnerOf(contextKey: ContextKey, taskPid: number): number {
  return taskPid === NO_TASK ? taskLessLockOwner(contextKey) : taskPid
}

/** Validate and normalize a root adoption task binding before mutating any state. */
export function admitTask(task: TaskBinding | undefined): TaskBinding | undefined {
  if (task === undefined) return undefined
  if (
    typeof task !== "object" ||
    task === null ||
    !Number.isInteger(task.taskPid) ||
    task.taskPid < NO_TASK ||
    task.taskPid > MAX_TASK_PID
  ) {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid task binding")
  }
  return task.taskPid === NO_TASK ? undefined : { taskPid: task.taskPid }
}

/** Reject rebinding an existing context that belongs to another task or holds/tracks POSIX locks. */
export function assertTaskBindable(
  proc: {
    readonly contextKey: ContextKey
    readonly taskPid: number
    readonly fds: {
      readonly lockOwnerPid: number
      hasActiveLockState(): boolean
    }
  },
  task: TaskBinding,
  hasProcessLocks: (pid: number) => boolean,
): void {
  if (task.taskPid === NO_TASK || proc.taskPid === task.taskPid) return
  if (proc.taskPid !== NO_TASK) {
    throw new VfsErrnoError(
      Errno.EINVAL,
      `Context ${proc.contextKey} is already bound to task ${proc.taskPid}`,
    )
  }
  const nextLockOwner = lockOwnerOf(proc.contextKey, task.taskPid)
  if (proc.fds.lockOwnerPid === nextLockOwner) return
  if (proc.fds.hasActiveLockState() || hasProcessLocks(proc.fds.lockOwnerPid)) {
    throw new VfsErrnoError(
      Errno.EBUSY,
      `Context ${proc.contextKey} has active POSIX lock or I/O state`,
    )
  }
}

/** The task a context runs for, the owner of its POSIX locks, and a kept start time. */
export interface Lineage {
  readonly task: TaskBinding
  readonly lockOwner: number
  readonly started?: number
}

/**
 * An exec successor keeps its source's task and lock owner, so the task's locks survive (I5),
 * and its start time, since it is the same process.
 */
export function inheritedLineage(source: {
  readonly taskPid: number
  readonly started: number
  readonly fds: { readonly lockOwnerPid: number }
}): Lineage {
  return {
    task: { taskPid: source.taskPid },
    lockOwner: source.fds.lockOwnerPid,
    started: source.started,
  }
}

/** A spawn starts a new process, including when the caller has no owner task. */
export function spawnLineage(contextKey: ContextKey, task: TaskBinding = NO_TASK_BINDING): Lineage {
  return { task, lockOwner: lockOwnerOf(contextKey, task.taskPid) }
}

const TASK_MASK = 0xffff_ffffn

/** One authority-lane word carrying `binding`'s task pid, 0 for none. */
export function packTaskBinding(binding: TaskBinding | undefined): bigint {
  if (!binding) return 0n
  return BigInt(binding.taskPid >>> 0)
}

/** The binding a lane word carries, or none when its task is `NO_TASK`. */
export function unpackTaskBinding(word: bigint): TaskBinding | undefined {
  const taskPid = Number(word & TASK_MASK)
  return taskPid === NO_TASK ? undefined : { taskPid }
}
