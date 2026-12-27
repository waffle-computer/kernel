import { readdir, readFile } from "node:fs/promises"
import { constants } from "node:os"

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
 * (Linux 5.16+), set on entry before any wait for a core dump, and
 * `PF_EXITING`, set later by `exit_signals()`.
 */
const TaskFlag = { Exiting: 0x4, PostCoreDump: 0x8 } as const
const LEAVING = TaskFlag.Exiting | TaskFlag.PostCoreDump
const SIGKILL_BIT = 1 << (constants.signals.SIGKILL - 1)
/** Fields 9 and 31 of /proc/<pid>/task/<tid>/stat, counting from the state after the command. */
const Field = { Flags: 6, Pending: 28 } as const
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

/**
 * A thread asleep in the kernel can have SIGKILL pending before it reaches do_exit.
 * Its stat includes the low 31 bits of SigPnd, enough for SIGKILL.
 */
function leaving(stat: string | undefined): boolean {
  if (stat === undefined) return true
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
  return (
    (Number(fields[Field.Flags]) & LEAVING) !== 0 ||
    (Number(fields[Field.Pending]) & SIGKILL_BIT) !== 0
  )
}

/**
 * A core dump or a shared pending SIGKILL covers the whole process. Otherwise every
 * remaining thread must be leaving. SigPnd in the process status covers only the leader.
 */
export function inExit(status: string, threads: readonly (string | undefined)[]): boolean {
  if (writesDump(status)) return true
  const shared = /^ShdPnd:\s*([\da-f]{16})$/im.exec(status)?.[1]
  if (shared && (BigInt(`0x${shared}`) & BigInt(SIGKILL_BIT)) !== 0n) return true
  return threads.every(leaving)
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
