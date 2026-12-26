import { readdir, readFile } from "node:fs/promises"

/**
 * How long a killed process gets to stop running. One still running then fails its owner's
 * teardown; one already in exit gets until `EXITING_MS`.
 */
export const KILL_CONFIRM_MS = 5000
/**
 * How long, from the start of a wait, processes already in exit get to finish. They run no more of
 * their own code, so this only guards against a hang: a WebKit helper writing a core dump has
 * needed over 15 seconds in CI, and on a loaded host a killed one can need seconds to end its last
 * threads. A caller's own deadline, such as the lifecycle's cleanup fence, caps it.
 */
export const EXITING_MS = 40_000
/** How long one check of whether a process is in exit may take. */
const EXIT_READ_MS = 3000
/**
 * The longest the browser supervisor takes to retire its suite's children: a check begun just
 * before `EXITING_MS` still gets its own bound. Whoever limits a supervised command adds this.
 */
export const SUPERVISOR_RETIRE_MS = EXITING_MS + EXIT_READ_MS

/**
 * Task flags (include/linux/sched.h) that mark a thread as inside `do_exit`: `PF_POSTCOREDUMP`
 * (Linux 5.16+), set by `synchronize_group_exit()` on entry, before any wait for a core dump, and
 * `PF_EXITING`, set later by `exit_signals()`.
 */
const TaskFlag = { Exiting: 0x4, PostCoreDump: 0x8 } as const
const LEAVING = TaskFlag.Exiting | TaskFlag.PostCoreDump
/** The `/proc/<pid>/status` line set while the process's memory is being dumped. */
const CORE_DUMPING = /^CoreDumping:\s*1$/m
/** What reading `/proc` reports for a process or thread that no longer exists, and nothing else. */
const GONE_CODES: ReadonlySet<string> = new Set(["ENOENT", "ESRCH"])

/** Reads of `/proc`. Tests inject failures and reads that never finish. */
export interface ProcReader {
  readonly file: (path: string) => Promise<string>
  readonly directory: (path: string) => Promise<string[]>
}
const procReader: ProcReader = {
  file: (path) => readFile(path, "latin1"),
  directory: (path) => readdir(path),
}

/** The task's `PF_*` flags from its `stat`, or 0 when the text is not a whole `stat` line. */
function taskFlags(stat: string): number {
  // Fields after the parenthesized command: state, ppid, pgrp, ... flags is field 9.
  return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[6]) || 0
}

/**
 * True when a process is already in exit, from its `status` and the `stat` of each of its threads,
 * where one that is gone is undefined: it is writing a core dump, or every thread left is inside
 * `do_exit`. The thread writing a dump is not in `do_exit` yet, so the dump is read from `status`.
 * A process whose main thread exited while another thread runs is not in exit.
 */
export function inExit(status: string, threads: readonly (string | undefined)[]): boolean {
  if (writesDump(status)) return true
  return threads.every((stat) => stat === undefined || (taskFlags(stat) & LEAVING) !== 0)
}

/** Whether Linux writes down the memory of this process, which has crashed, from its `status`. Nobody hears of its end before that. */
export const writesDump = (status: string): boolean => CORE_DUMPING.test(status)

/** Settles as undefined when the process or thread is gone. Any other failure rejects. */
function unlessGone<T>(read: Promise<T>): Promise<T | undefined> {
  return read.catch((error: unknown) => {
    const code = error instanceof Error && "code" in error ? error.code : undefined
    if (typeof code === "string" && GONE_CODES.has(code)) return undefined
    throw error
  })
}

async function exiting(pid: number, proc: ProcReader): Promise<boolean> {
  const status = await unlessGone(proc.file(`/proc/${pid}/status`))
  const threads = await unlessGone(proc.directory(`/proc/${pid}/task`))
  if (status === undefined || threads === undefined) return true
  const stats = threads.map((task) => unlessGone(proc.file(`/proc/${pid}/task/${task}/stat`)))
  return inExit(status, await Promise.all(stats))
}

/**
 * Those of `pids` that are gone or already in exit (see `inExit`), which end without a signal. A
 * process whose state cannot be read, or not within `limitMs`, counts as still running.
 */
export async function exitingAmong(
  pids: readonly number[],
  { proc = procReader, limitMs = EXIT_READ_MS }: { proc?: ProcReader; limitMs?: number } = {},
): Promise<number[]> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), limitMs)
  })
  const known = pids.map((pid) => Promise.race([exiting(pid, proc).catch(() => false), late]))
  try {
    const leaving = await Promise.all(known)
    return pids.filter((_, index) => leaving[index])
  } finally {
    clearTimeout(timer)
  }
}
