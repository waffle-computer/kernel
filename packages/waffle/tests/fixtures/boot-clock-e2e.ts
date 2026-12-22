// Boot-clock outcomes shared by the Bun test, the browser matrix and the Node host run. The caller
// installs `compileBootClockGuests()` in its runtime; these cases only run and check them.
import { CommandPrograms } from "../../proc/types.js"
import type { Runtime, WorkerSource } from "../../runtime.js"

export const BOOT_CLOCK_PROBE = "/bin/boot-clock-probe"
export const BOOT_CLOCK_PARENT = "/bin/boot-clock-parent"
export const BOOT_CLOCK_CHILD = "/bin/boot-clock-child"
export const BOOT_CLOCK_TIMERS = "/bin/boot-clock-timers"
export const BOOT_CLOCK_THREADS = "/bin/boot-clock-threads"
/** Installed as source; the cases register a second copy as a compiled module. */
export const BOOT_CLOCK_START = "/bin/boot-clock-start"
const BOOT_CLOCK_START_COMPILED = "/bin/boot-clock-start-compiled"

const NS_PER_MS = 1_000_000n
/** How far ahead of its own reading the timers guest arms each absolute deadline. */
export const TIMER_OFFSET_NS = 300n * NS_PER_MS

/** `BOOT_CLOCK_PROBE` output: two readings, then `/proc/uptime` and `/proc/self/stat` text. */
export const ProbeLayout = {
  FIRST: 0,
  LAST: 8,
  UPTIME_LENGTH: 16,
  STAT_LENGTH: 20,
  UPTIME: 24,
  UPTIME_CAPACITY: 256,
  STAT: 24 + 256,
  STAT_CAPACITY: 1024,
  BYTES: 24 + 256 + 1024,
} as const

/** `BOOT_CLOCK_PARENT` output: six readings exchanged with its child over two pipes. */
export const RelayLayout = {
  CHILD_FIRST: 0,
  CHILD_DEADLINE: 8,
  PARENT_AFTER_CHILD: 16,
  PARENT_AT_DEADLINE: 24,
  CHILD_ECHO: 32,
  CHILD_AFTER_PARENT: 40,
  BYTES: 48,
} as const

/**
 * `BOOT_CLOCK_TIMERS` output. For each timer: its absolute deadline, the remaining time its owner
 * reported between two guest readings, and the guest's reading once the timer had expired.
 */
export const TimerLayout = {
  POSIX_DEADLINE: 0,
  POSIX_BEFORE: 8,
  POSIX_REMAINING: 16,
  POSIX_AFTER: 24,
  POSIX_EXPIRED: 32,
  TIMERFD_DEADLINE: 40,
  TIMERFD_BEFORE: 48,
  TIMERFD_REMAINING: 56,
  TIMERFD_AFTER: 64,
  TIMERFD_EXPIRED: 72,
  TIMERFD_EXPIRATIONS: 80,
  BYTES: 88,
} as const

/** `BOOT_CLOCK_THREADS` output: readings handed between the main thread and a pthread. */
export const ThreadLayout = {
  MAIN_BEFORE_SPAWN: 0,
  THREAD_FIRST: 8,
  MAIN_AFTER_THREAD: 16,
  THREAD_AFTER_MAIN: 24,
  BYTES: 32,
} as const

/** `BOOT_CLOCK_START` output: a reading from its Wasm start section, then one from `_start`. */
export const StartLayout = {
  START_SECTION: 0,
  ENTRY: 8,
  BYTES: 16,
} as const

const NS_PER_CLOCK_TICK = 10_000_000n
/** `/proc/uptime` prints centiseconds. */
const NS_PER_CENTISECOND = 10_000_000n
/** Generous: `/proc/uptime` and a guest's reading agree to seconds, not milliseconds. */
const UPTIME_AGREEMENT_NS = 1_000_000_000n
/** `/proc/<pid>/stat` field 22, counted after the command's closing parenthesis. */
const STARTTIME_AFTER_COMMAND = 19
const RUN_DEADLINE_MS = 60_000
/** How long after boot the probe guest launches. */
const LATE_MS = 1500n
/**
 * Each Worker compares its clock with the filesystem kernel's at its start, which leaves it within
 * 100 us of the kernel (`ClockOffset`), so readings taken in two Workers disagree by at most twice
 * that.
 */
const CROSS_WORKER_SLACK_NS = 200_000n
/**
 * A launch does not wait long for a kernel that is too busy to answer quickly, so on a loaded
 * machine one guest's clock can be further off. A clock that is wrong for any other reason is
 * wrong in every launch, so readings taken in two Workers must agree once in this many.
 */
const CASE_ATTEMPTS = 5

/** `BOOT_CLOCK_START`'s bytes, and the Worker this host runs guests in. */
export interface StartGuest {
  readonly bytes: Uint8Array<ArrayBuffer>
  readonly preview1: WorkerSource
}

/** Readings as decimal strings, so the report crosses `page.evaluate`. */
export interface BootClockReport {
  readonly probe: Record<string, string>
  readonly relay: Record<string, string>
  readonly timers: Record<string, string>
  readonly threads: Record<string, string>
  readonly start: Record<string, string>
  readonly violations: string[]
  /** What failed in an attempt that a later one passed. */
  readonly retried: string[]
}

function words(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

function exitCode(result: Awaited<ReturnType<Runtime["run"]>>): number {
  return result.exit?.kind === "exited" ? result.exit.code : -1
}

function check(violations: string[], ok: boolean, outcome: string): void {
  if (!ok) violations.push(outcome)
}

function decodeProbe(stdout: Uint8Array) {
  const view = words(stdout)
  const text = (at: number, lengthAt: number) =>
    new TextDecoder().decode(stdout.subarray(at, at + view.getUint32(lengthAt, true)))
  const uptime = text(ProbeLayout.UPTIME, ProbeLayout.UPTIME_LENGTH)
  const stat = text(ProbeLayout.STAT, ProbeLayout.STAT_LENGTH)
  const fields = stat.slice(stat.lastIndexOf(") ") + 2).split(" ")
  const [seconds, centis] = uptime.split(" ")[0]!.split(".")
  return {
    first: view.getBigUint64(ProbeLayout.FIRST, true),
    last: view.getBigUint64(ProbeLayout.LAST, true),
    uptime: (BigInt(seconds!) * 100n + BigInt(centis!)) * NS_PER_CENTISECOND,
    started: BigInt(fields[STARTTIME_AFTER_COMMAND]!) * NS_PER_CLOCK_TICK,
  }
}

function decodeRelay(stdout: Uint8Array) {
  const view = words(stdout)
  const at = (offset: number) => view.getBigUint64(offset, true)
  return {
    childFirst: at(RelayLayout.CHILD_FIRST),
    childDeadline: at(RelayLayout.CHILD_DEADLINE),
    parentAfterChild: at(RelayLayout.PARENT_AFTER_CHILD),
    parentAtDeadline: at(RelayLayout.PARENT_AT_DEADLINE),
    childEcho: at(RelayLayout.CHILD_ECHO),
    childAfterParent: at(RelayLayout.CHILD_AFTER_PARENT),
  }
}

interface TimerReading {
  readonly deadline: bigint
  readonly before: bigint
  readonly remaining: bigint
  readonly after: bigint
  readonly expired: bigint
}

function decodeTimers(stdout: Uint8Array) {
  const view = words(stdout)
  const at = (offset: number) => view.getBigUint64(offset, true)
  const posix: TimerReading = {
    deadline: at(TimerLayout.POSIX_DEADLINE),
    before: at(TimerLayout.POSIX_BEFORE),
    remaining: at(TimerLayout.POSIX_REMAINING),
    after: at(TimerLayout.POSIX_AFTER),
    expired: at(TimerLayout.POSIX_EXPIRED),
  }
  const timerfd: TimerReading = {
    deadline: at(TimerLayout.TIMERFD_DEADLINE),
    before: at(TimerLayout.TIMERFD_BEFORE),
    remaining: at(TimerLayout.TIMERFD_REMAINING),
    after: at(TimerLayout.TIMERFD_AFTER),
    expired: at(TimerLayout.TIMERFD_EXPIRED),
  }
  return { posix, timerfd, expirations: at(TimerLayout.TIMERFD_EXPIRATIONS) }
}

function decodeThreads(stdout: Uint8Array) {
  const view = words(stdout)
  const at = (offset: number) => view.getBigUint64(offset, true)
  return {
    mainBeforeSpawn: at(ThreadLayout.MAIN_BEFORE_SPAWN),
    threadFirst: at(ThreadLayout.THREAD_FIRST),
    mainAfterThread: at(ThreadLayout.MAIN_AFTER_THREAD),
    threadAfterMain: at(ThreadLayout.THREAD_AFTER_MAIN),
  }
}

function asStrings(values: Record<string, bigint>, prefix = ""): Record<string, string> {
  return Object.fromEntries(
    Object.entries(values).map(([key, value]) => [prefix + key, String(value)]),
  )
}

/** A reading another Worker took between two guest readings, within the cross-Worker slack. */
function between(reading: bigint, before: bigint, after: bigint): boolean {
  return reading + CROSS_WORKER_SLACK_NS >= before && reading <= after + CROSS_WORKER_SLACK_NS
}

/** A guest's stdout once it exited 0; otherwise the exit is a violation. */
async function guestOutput(
  runtime: Runtime,
  path: string,
  violations: string[],
  programs: CommandPrograms = CommandPrograms.BYTE_BACKED,
): Promise<Uint8Array | undefined> {
  const result = await runtime.run(path, [], { deadlineMs: RUN_DEADLINE_MS, programs })
  const code = exitCode(result)
  check(violations, code === 0, `${path} exited ${code}`)
  return code === 0 ? result.stdout.bytes : undefined
}

async function probeLate(
  runtime: Runtime,
  bootedAt: number,
  violations: string[],
): Promise<Record<string, string>> {
  const remaining = bootedAt + Number(LATE_MS) - performance.now()
  if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining))
  const stdout = await guestOutput(runtime, BOOT_CLOCK_PROBE, violations)
  if (!stdout) return {}
  const probe = decodeProbe(stdout)
  check(
    violations,
    probe.first >= LATE_MS * NS_PER_MS,
    "a guest launched late reads at least its launch delay",
  )
  check(violations, probe.last >= probe.first, "readings never decrease within a process")
  check(violations, probe.started <= probe.first, "the process started before it read the clock")
  check(
    violations,
    probe.uptime + UPTIME_AGREEMENT_NS >= probe.first &&
      probe.uptime <= probe.last + UPTIME_AGREEMENT_NS,
    "/proc/uptime agrees with CLOCK_MONOTONIC",
  )
  return asStrings(probe)
}

async function relay(runtime: Runtime, violations: string[]): Promise<Record<string, string>> {
  const stdout = await guestOutput(runtime, BOOT_CLOCK_PARENT, violations)
  if (!stdout) return {}
  const relayed = decodeRelay(stdout)
  check(
    violations,
    relayed.parentAfterChild >= relayed.childFirst,
    "a reading after the child's pipe write is not below the child's",
  )
  check(
    violations,
    relayed.parentAtDeadline >= relayed.childDeadline,
    "the parent wakes at or after the child's absolute deadline",
  )
  check(violations, relayed.childEcho === relayed.parentAtDeadline, "the child echoes the parent")
  check(
    violations,
    relayed.childAfterParent >= relayed.parentAtDeadline,
    "a reading after the parent's pipe write is not below the parent's",
  )
  check(
    violations,
    relayed.childAfterParent >= relayed.childDeadline,
    "the child's absolute deadline did not fire early for the parent",
  )
  return asStrings(relayed)
}

/**
 * An absolute timer armed by a late guest: its owner Worker reports at most the armed offset
 * left, from a reading between the guest's own, and it does not expire before its deadline.
 */
function checkTimer(violations: string[], timer: string, owner: string, reading: TimerReading) {
  check(
    violations,
    reading.remaining > 0n && reading.remaining <= TIMER_OFFSET_NS + CROSS_WORKER_SLACK_NS,
    `a late guest's absolute ${timer} has at most its armed offset left`,
  )
  check(
    violations,
    between(reading.deadline - reading.remaining, reading.before, reading.after),
    `${owner} reads the same clock as the guest`,
  )
  check(
    violations,
    reading.expired + CROSS_WORKER_SLACK_NS >= reading.deadline,
    `an absolute ${timer} does not expire before its deadline`,
  )
}

async function timers(runtime: Runtime, violations: string[]): Promise<Record<string, string>> {
  const stdout = await guestOutput(runtime, BOOT_CLOCK_TIMERS, violations)
  if (!stdout) return {}
  const { posix, timerfd, expirations } = decodeTimers(stdout)
  checkTimer(violations, "POSIX timer", "the process owner", posix)
  checkTimer(violations, "timerfd", "the filesystem kernel", timerfd)
  check(violations, expirations >= 1n, "the timerfd read returns its expiration")
  return Object.assign(asStrings({ ...posix }, "posix."), asStrings({ ...timerfd }, "timerfd."), {
    expirations: String(expirations),
  })
}

async function threads(runtime: Runtime, violations: string[]): Promise<Record<string, string>> {
  const stdout = await guestOutput(runtime, BOOT_CLOCK_THREADS, violations)
  if (!stdout) return {}
  const read = decodeThreads(stdout)
  check(
    violations,
    read.threadFirst >= LATE_MS * NS_PER_MS,
    "a pthread started late reads at least the process's launch delay",
  )
  check(
    violations,
    read.threadFirst + CROSS_WORKER_SLACK_NS >= read.mainBeforeSpawn,
    "a pthread reads at least what its creator read before starting it",
  )
  check(
    violations,
    read.mainAfterThread + CROSS_WORKER_SLACK_NS >= read.threadFirst,
    "a reading after the pthread's futex wake is not below the pthread's",
  )
  check(
    violations,
    read.threadAfterMain + CROSS_WORKER_SLACK_NS >= read.mainAfterThread,
    "the pthread's reading after main's futex wake is not below main's",
  )
  return asStrings(read)
}

/** A module's start section runs while it is instantiated, before the process has started. */
async function startSection(
  runtime: Runtime,
  violations: string[],
): Promise<Record<string, string>> {
  const forms = [
    { form: "source", path: BOOT_CLOCK_START, programs: CommandPrograms.BYTE_BACKED },
    { form: "compiled", path: BOOT_CLOCK_START_COMPILED, programs: CommandPrograms.GUEST },
  ] as const
  const readings: Record<string, string> = {}
  for (const { form, path, programs } of forms) {
    const stdout = await guestOutput(runtime, path, violations, programs)
    if (!stdout) continue
    const view = words(stdout)
    const first = view.getBigUint64(StartLayout.START_SECTION, true)
    const entry = view.getBigUint64(StartLayout.ENTRY, true)
    readings[`${form}.start`] = String(first)
    readings[`${form}.entry`] = String(entry)
    check(violations, first >= LATE_MS * NS_PER_MS, `a ${form} module's start section reads late`)
    check(violations, entry >= first, `a ${form} module's _start does not read below its start`)
  }
  return readings
}

/** Make the start-section guest available as a compiled module too, run in the host's own Worker. */
async function registerCompiledStart(runtime: Runtime, { preview1, bytes }: StartGuest) {
  runtime.registerAdapter("boot-clock-compiled", (context, service) =>
    service.launchWorker(context, {
      worker: preview1,
      request: {
        module: context.module,
        args: context.request.argv,
        env: context.request.env,
        interruptible: context.interruptible,
        sharedMemory: new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true }),
      },
    }),
  )
  runtime.registerProgram(BOOT_CLOCK_START_COMPILED, {
    adapter: "boot-clock-compiled",
    module: await WebAssembly.compile(bytes),
    cooperative: true,
  })
  await runtime.filesystem.writeFile(BOOT_CLOCK_START_COMPILED, bytes, { mode: 0o755 })
}

type BootClockCase = (runtime: Runtime, violations: string[]) => Promise<Record<string, string>>

/**
 * Run the late probe, the two-process relay, the absolute timers, the pthread handoff and the start
 * section in a runtime that has the boot-clock guests installed. `bootedAt` is `performance.now()` read after
 * `createRuntime()` returned. Each violation names an outcome that did not hold; an empty list is
 * a pass.
 */
export async function runBootClockCases(
  runtime: Runtime,
  bootedAt: number,
  start: StartGuest,
): Promise<BootClockReport> {
  const violations: string[] = []
  const retried: string[] = []
  const attempt = async (run: BootClockCase) => {
    for (let left = CASE_ATTEMPTS - 1; ; left--) {
      const failed: string[] = []
      const report = await run(runtime, failed)
      // Without readings the guest itself failed, which no other launch excuses.
      if (failed.length > 0 && left > 0 && Object.keys(report).length > 0) {
        retried.push(...failed)
        continue
      }
      violations.push(...failed)
      return report
    }
  }
  const probe = await probeLate(runtime, bootedAt, violations)
  await registerCompiledStart(runtime, start)
  return {
    probe,
    relay: await attempt(relay),
    timers: await attempt(timers),
    threads: await attempt(threads),
    start: await startSection(runtime, violations),
    violations,
    retried,
  }
}
