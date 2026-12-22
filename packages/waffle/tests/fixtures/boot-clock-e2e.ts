// Boot-clock outcomes shared by the Bun test, the browser matrix and the Node host run. The caller
// installs `compileBootClockGuests()` in its runtime; these cases only run and check them.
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
/** A generous cap on how long a Worker's report of its clock error can take to arrive. */
const REPORT_CAP_MS = 2_000
const REPORT_POLL_MS = 10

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
}

/**
 * The most any Worker's clock can be off the filesystem kernel's, as the Workers themselves
 * reported it so far. A launch does not wait long for a kernel too busy to answer quickly, and then
 * knows its clock only to within wide bounds.
 */
export type WorstClockError = () => bigint

/** What the cases found so far. */
class Findings {
  readonly violations: string[] = []
  readonly #disorders: { readonly byNs: bigint; readonly outcome: string }[] = []

  check(ok: boolean, outcome: string): void {
    if (!ok) this.violations.push(outcome)
  }

  /** Two Workers' readings: `later` was taken after `earlier`, so it must not be below it. */
  inOrder(earlier: bigint, later: bigint, outcome: string): void {
    const byNs = earlier - later
    if (byNs > CROSS_WORKER_SLACK_NS) this.#disorders.push({ byNs, outcome })
  }

  /** Two clocks can disagree by both their errors. Only reported errors excuse a disorder. */
  async judge(worstError?: WorstClockError): Promise<string[]> {
    const excused = ({ byNs }: { byNs: bigint }) =>
      worstError !== undefined && byNs <= 2n * worstError()
    const cap = performance.now() + (worstError ? REPORT_CAP_MS : 0)
    while (!this.#disorders.every(excused) && performance.now() < cap)
      await new Promise((resolve) => setTimeout(resolve, REPORT_POLL_MS))
    const disorders = this.#disorders.filter((disorder) => !excused(disorder))
    return this.violations.concat(disorders.map(({ byNs, outcome }) => `${outcome} (${byNs} ns)`))
  }
}

function words(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

function exitCode(result: Awaited<ReturnType<Runtime["run"]>>): number {
  return result.exit?.kind === "exited" ? result.exit.code : -1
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

/** A guest's stdout once it exited 0; otherwise the exit is a violation. */
async function guestOutput(
  runtime: Runtime,
  path: string,
  findings: Findings,
  programs?: "guest",
): Promise<Uint8Array | undefined> {
  const result = await runtime.run(path, [], {
    deadlineMs: RUN_DEADLINE_MS,
    ...(programs ? { programs } : {}),
  })
  const code = exitCode(result)
  findings.check(code === 0, `${path} exited ${code}`)
  return code === 0 ? result.stdout.bytes : undefined
}

async function probeLate(
  runtime: Runtime,
  bootedAt: number,
  findings: Findings,
): Promise<Record<string, string>> {
  const remaining = bootedAt + Number(LATE_MS) - performance.now()
  if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining))
  const stdout = await guestOutput(runtime, BOOT_CLOCK_PROBE, findings)
  if (!stdout) return {}
  const probe = decodeProbe(stdout)
  findings.check(
    probe.first >= LATE_MS * NS_PER_MS,
    "a guest launched late reads at least its launch delay",
  )
  findings.check(probe.last >= probe.first, "readings never decrease within a process")
  findings.check(probe.started <= probe.first, "the process started before it read the clock")
  findings.check(
    probe.uptime + UPTIME_AGREEMENT_NS >= probe.first &&
      probe.uptime <= probe.last + UPTIME_AGREEMENT_NS,
    "/proc/uptime agrees with CLOCK_MONOTONIC",
  )
  return asStrings(probe)
}

async function relay(runtime: Runtime, findings: Findings): Promise<Record<string, string>> {
  const stdout = await guestOutput(runtime, BOOT_CLOCK_PARENT, findings)
  if (!stdout) return {}
  const relayed = decodeRelay(stdout)
  findings.inOrder(
    relayed.childFirst,
    relayed.parentAfterChild,
    "a reading after the child's pipe write is not below the child's",
  )
  findings.check(
    relayed.parentAtDeadline >= relayed.childDeadline,
    "the parent wakes at or after the child's absolute deadline",
  )
  findings.check(relayed.childEcho === relayed.parentAtDeadline, "the child echoes the parent")
  findings.inOrder(
    relayed.parentAtDeadline,
    relayed.childAfterParent,
    "a reading after the parent's pipe write is not below the parent's",
  )
  findings.inOrder(
    relayed.childDeadline,
    relayed.childAfterParent,
    "the child's absolute deadline did not fire early for the parent",
  )
  return asStrings(relayed)
}

/**
 * An absolute timer armed by a late guest: its owner Worker reports at most the armed offset
 * left, from a reading between the guest's own, and it does not expire before its deadline.
 */
function checkTimer(findings: Findings, timer: string, owner: string, reading: TimerReading) {
  findings.inOrder(
    reading.remaining,
    TIMER_OFFSET_NS,
    `a late guest's absolute ${timer} has at most its armed offset left`,
  )
  // With nothing left, the owner read its clock at the deadline or any time after it.
  const read = reading.deadline - reading.remaining
  if (reading.remaining > 0n)
    findings.inOrder(reading.before, read, `${owner}'s clock is not behind the guest's`)
  findings.inOrder(read, reading.after, `${owner}'s clock is not ahead of the guest's`)
  findings.inOrder(
    reading.deadline,
    reading.expired,
    `an absolute ${timer} does not expire before its deadline`,
  )
}

async function timers(runtime: Runtime, findings: Findings): Promise<Record<string, string>> {
  const stdout = await guestOutput(runtime, BOOT_CLOCK_TIMERS, findings)
  if (!stdout) return {}
  const { posix, timerfd, expirations } = decodeTimers(stdout)
  checkTimer(findings, "POSIX timer", "the process owner", posix)
  checkTimer(findings, "timerfd", "the filesystem kernel", timerfd)
  findings.check(expirations >= 1n, "the timerfd read returns its expiration")
  return Object.assign(asStrings({ ...posix }, "posix."), asStrings({ ...timerfd }, "timerfd."), {
    expirations: String(expirations),
  })
}

async function threads(runtime: Runtime, findings: Findings): Promise<Record<string, string>> {
  const stdout = await guestOutput(runtime, BOOT_CLOCK_THREADS, findings)
  if (!stdout) return {}
  const read = decodeThreads(stdout)
  findings.check(
    read.threadFirst >= LATE_MS * NS_PER_MS,
    "a pthread started late reads at least the process's launch delay",
  )
  findings.inOrder(
    read.mainBeforeSpawn,
    read.threadFirst,
    "a pthread reads at least what its creator read before starting it",
  )
  findings.inOrder(
    read.threadFirst,
    read.mainAfterThread,
    "a reading after the pthread's futex wake is not below the pthread's",
  )
  findings.inOrder(
    read.mainAfterThread,
    read.threadAfterMain,
    "the pthread's reading after main's futex wake is not below main's",
  )
  return asStrings(read)
}

/** A module's start section runs while it is instantiated, before the process has started. */
async function startSection(runtime: Runtime, findings: Findings): Promise<Record<string, string>> {
  const forms = [
    { form: "source", path: BOOT_CLOCK_START, programs: undefined },
    { form: "compiled", path: BOOT_CLOCK_START_COMPILED, programs: "guest" },
  ] as const
  const readings: Record<string, string> = {}
  for (const { form, path, programs } of forms) {
    const stdout = await guestOutput(runtime, path, findings, programs)
    if (!stdout) continue
    const view = words(stdout)
    const first = view.getBigUint64(StartLayout.START_SECTION, true)
    const entry = view.getBigUint64(StartLayout.ENTRY, true)
    readings[`${form}.start`] = String(first)
    readings[`${form}.entry`] = String(entry)
    findings.check(first >= LATE_MS * NS_PER_MS, `a ${form} module's start section reads late`)
    findings.check(entry >= first, `a ${form} module's _start does not read below its start`)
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

/**
 * Run the late probe, the two-process relay, the absolute timers, the pthread handoff and the start
 * section in a runtime that has the boot-clock guests installed. `bootedAt` is `performance.now()` read after
 * `createRuntime()` returned. Each violation names an outcome that did not hold; an empty list is
 * a pass. Readings of two Workers may disagree by more than 200 us only as far as `worstError`
 * shows; without it nothing excuses them.
 */
export async function runBootClockCases(
  runtime: Runtime,
  bootedAt: number,
  start: StartGuest,
  worstError?: WorstClockError,
): Promise<BootClockReport> {
  const findings = new Findings()
  const probe = await probeLate(runtime, bootedAt, findings)
  await registerCompiledStart(runtime, start)
  const readings = {
    probe,
    relay: await relay(runtime, findings),
    timers: await timers(runtime, findings),
    threads: await threads(runtime, findings),
    start: await startSection(runtime, findings),
  }
  return { ...readings, violations: await findings.judge(worstError) }
}
