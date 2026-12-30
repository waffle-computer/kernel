import { dlopen, FFIType } from "bun:ffi"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs"
import { basename, dirname } from "node:path"
import {
  BROWSER_TMPDIR_MAX_BYTES,
  checkBrowserTmpdir,
  scratchTemplate,
  SUITE_TMPDIR_LAYOUT,
  SUPERVISOR_TMP_PREFIX,
} from "../testing/browser-tmpdir.ts"
import { ProcessHandle } from "../testing/pidfd.ts"
import { exitingAmong, EXITING_MS, KILL_CONFIRM_MS } from "../testing/process-exit.ts"

const PR_SET_CHILD_SUBREAPER = 36
const WNOHANG = 1
const libc = dlopen("libc.so.6", {
  prctl: {
    args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64],
    returns: FFIType.i32,
  },
  waitpid: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
})

function parentOf(pid: number): number {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
    return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1])
  } catch {
    return -1
  }
}
function taskChildren(tid: string): string {
  try {
    return readFileSync(`/proc/self/task/${tid}/children`, "utf8").trim()
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return ""
    throw error
  }
}
function children(): number[] {
  const pids = new Set<number>()
  for (const tid of readdirSync("/proc/self/task")) {
    const text = taskChildren(tid)
    for (const pid of text.split(/\s+/).filter(Boolean)) pids.add(Number(pid))
  }
  return Array.from(pids)
}
function killAdopted(pid: number): void {
  const handle = ProcessHandle.open(pid)
  if (!handle) return
  try {
    // A pidfd prevents PID reuse from turning cleanup into an unrelated-process kill.
    if (parentOf(pid) === process.pid) handle.signal(9)
  } finally {
    handle.close()
  }
}
async function retireChildren(): Promise<void> {
  const started = Date.now()
  let extended = false
  const overdue = async (owned: readonly number[]): Promise<boolean> => {
    const waited = Date.now() - started
    if (waited < KILL_CONFIRM_MS) return false
    if (waited >= EXITING_MS) return true
    if ((await exitingAmong(owned)).length < owned.length) return true
    if (extended) return false
    extended = true
    console.error(
      `Browser descendants ${owned.join(", ")} are already exiting ${KILL_CONFIRM_MS} ms after SIGKILL; waiting until ${EXITING_MS} ms`,
    )
    return false
  }
  while (true) {
    while (libc.symbols.waitpid(-1, null, WNOHANG) > 0) {
      /* Reap adopted children only after the suite is reaped. */
    }
    const owned = children()
    if (!owned.length) return
    for (const pid of owned) killAdopted(pid)
    if (await overdue(owned)) throw Error(`Browser descendants remain: ${owned.join(", ")}`)
    await Bun.sleep(10)
  }
}
function signalSuite(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal)
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ESRCH") throw error
  }
}

interface Stop {
  at: number | undefined
  reason: string
}
function requestStop(stopped: Stop, reason: string): void {
  if (stopped.at !== undefined) return
  stopped.at = Date.now()
  stopped.reason = reason
}

/** Report a launcher exit only while the guard is still our parent. */
export function parentExit(
  guard: number,
  launcher: number,
  readParent = parentOf,
): string | undefined {
  const guardExited = "its guard exited"
  if (readParent(process.pid) !== guard) return guardExited
  if (readParent(guard) === launcher) return undefined
  // The guard may have disappeared between the two reads.
  return readParent(process.pid) === guard ? "its launcher exited" : guardExited
}

function monitorSuite(
  pid: number,
  command: readonly string[],
  guard: number,
  launcher: number,
  graceMs: number,
  stopped: Stop,
): ReturnType<typeof setInterval> {
  const started = Date.now()
  const budget = Number(process.env.WAFFLE_BROWSER_TIMEOUT ?? 600_000)
  let forwarded = false
  let expired = false
  return setInterval(() => {
    const reason = parentExit(guard, launcher)
    if (reason) requestStop(stopped, reason)
    if (Date.now() - started >= budget) requestStop(stopped, `its ${budget} ms deadline passed`)
    if (stopped.at === undefined) return
    if (!forwarded) {
      forwarded = true
      // A runner only sees an anonymous SIGTERM, so name the sender and the reason here.
      console.error(
        `Browser supervisor sent SIGTERM after ${stopped.at - started} ms because ${stopped.reason}: ${command.join(" ")}`,
      )
      signalSuite(pid, "SIGTERM")
    }
    if (Date.now() - stopped.at < graceMs) return
    if (!expired) {
      expired = true
      console.error(`Browser suite outlived its ${graceMs} ms cleanup grace; killing it`)
    }
    signalSuite(pid, "SIGKILL")
  }, 20)
}

const MONITOR = "--monitor"

/** The suite's immediate parent handles deadlines and graceful shutdown. */
async function supervise(
  command: string[],
  graceMs: number,
  guard: number,
  launcher: number,
): Promise<number> {
  const scratch = process.env.STORAGE_SCRATCH_ROOT
  const shm = process.env.WAFFLE_BROWSER_SHM_ROOT
  if (
    !scratch ||
    !/^wb-[a-zA-Z0-9]{6}$/.test(basename(scratch)) ||
    !shm ||
    !/^\/dev\/shm\/wb-[a-zA-Z0-9]{6}$/.test(shm)
  )
    throw Error("Missing browser guard directories")
  const stopped: Stop = { at: undefined, reason: "" }
  const stop = (signal: NodeJS.Signals) => requestStop(stopped, `it received ${signal}`)
  process.on("SIGTERM", stop)
  process.on("SIGINT", stop)
  const child = Bun.spawn(command, { detached: true, stdout: "inherit", stderr: "inherit" })
  const poll = monitorSuite(child.pid, command, guard, launcher, graceMs, stopped)
  const code = await child.exited
  clearInterval(poll)
  // Keep ownership through the last reap, even if the guard dies during teardown.
  await retireChildren()
  if (parentOf(process.pid) !== guard) removeScratch(scratch, shm)
  return stopped.at === undefined ? code : 1
}

function removeScratch(scratch: string | undefined, shm: string | undefined): void {
  if (scratch) rmSync(scratch, { recursive: true, force: true })
  if (shm) rmSync(shm, { recursive: true, force: true })
}

/**
 * Keep the subreaper that owns scratch outside the process the suite can kill.
 * A guard has just one run, so it can reap every orphan, even after setsid or exec.
 */
async function guardRun(args: string[]): Promise<number> {
  const launcher = process.env.WAFFLE_BROWSER_PARENT ?? String(process.ppid)
  const command = [
    process.execPath,
    import.meta.path,
    MONITOR,
    String(process.pid),
    launcher,
  ].concat(args)
  let child: Bun.Subprocess | undefined
  let interrupted = false
  const stop = (signal: NodeJS.Signals) => {
    interrupted = true
    child?.kill(signal)
  }
  process.on("SIGTERM", stop)
  process.on("SIGINT", stop)
  const root = process.env.STORAGE_SCRATCH_ROOT ?? process.env.PROCESS_SCRATCH_ROOT
  // The suite's runners make their own browser TMPDIRs under our scratch, as deep as this layout.
  const template = scratchTemplate(SUPERVISOR_TMP_PREFIX, { layout: SUITE_TMPDIR_LAYOUT, root })
  mkdirSync(dirname(template), { recursive: true })
  let scratch: string | undefined
  let shm: string | undefined
  let retired = true
  try {
    scratch = mkdtempSync(template)
    shm = mkdtempSync("/dev/shm/wb-")
    // Keep the dispatcher's short browser TMPDIR separate from our owned scratch.
    const dispatcherTmp =
      process.env.TMPDIR &&
      process.env.TMPDIR === process.env.SCRATCH &&
      Buffer.byteLength(realpathSync(process.env.TMPDIR), "utf8") <= BROWSER_TMPDIR_MAX_BYTES
        ? process.env.TMPDIR
        : undefined
    if (!dispatcherTmp)
      await checkBrowserTmpdir(scratch, root, SUPERVISOR_TMP_PREFIX, SUITE_TMPDIR_LAYOUT)
    if (interrupted) return 1
    child = Bun.spawn(command, {
      env: {
        ...process.env,
        TMPDIR: dispatcherTmp ?? scratch,
        STORAGE_SCRATCH_ROOT: scratch,
        PROCESS_SCRATCH_ROOT: scratch,
        GPU_SCRATCH_ROOT: scratch,
        WAFFLE_BROWSER_SHM_ROOT: shm,
      },
      detached: true,
      stdout: "inherit",
      stderr: "inherit",
    })
    retired = false
    const code = await child.exited
    const killed = child.signalCode !== null
    child = undefined
    // A killed monitor cannot reap. A monitor that reported a retirement
    // failure has already spent its deadline, so do not start a second one.
    if (killed) await retireChildren()
    else if (children().length) throw Error("Browser supervisor left descendants")
    retired = true
    return interrupted ? 1 : code
  } finally {
    process.removeListener("SIGTERM", stop)
    process.removeListener("SIGINT", stop)
    if (retired) removeScratch(scratch, shm)
    else console.error(`Retained browser scratch until descendants retire: ${scratch}, ${shm}`)
  }
}

if (import.meta.main) {
  // Both generations register before spawning. Linux does not inherit this flag.
  if (libc.symbols.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) !== 0)
    throw Error("Cannot own detached browser descendants")
  const args = process.argv.slice(2)
  if (args[0] === MONITOR) {
    const [, guard, launcher, grace, ...command] = args
    process.exitCode = await supervise(command, Number(grace), Number(guard), Number(launcher))
  } else {
    const graceMs = Number(args[0])
    if (!Number.isFinite(graceMs) || graceMs <= 0)
      throw Error("Expected positive browser cleanup grace in milliseconds")
    if (args.length < 2) throw Error("Missing browser suite command")
    process.exitCode = await guardRun(args)
  }
}
