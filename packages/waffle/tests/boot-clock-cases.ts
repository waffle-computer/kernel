import { defineProgramPackage, installPrograms } from "../programs/index.js"
import type { Runtime } from "../runtime.js"
import {
  BOOT_CLOCK_PARENT,
  BOOT_CLOCK_PROBE,
  ProbeLayout,
  RelayLayout,
} from "./fixtures/boot-clock-guests.js"

const NS_PER_MS = 1_000_000n
const NS_PER_CLOCK_TICK = 10_000_000n
/** `/proc/uptime` prints centiseconds. */
const NS_PER_CENTISECOND = 10_000_000n
/** Generous: `/proc/uptime` and a guest's reading agree to seconds, not milliseconds. */
const UPTIME_AGREEMENT_NS = 1_000_000_000n
/** `/proc/<pid>/stat` field 22, counted after the command's closing parenthesis. */
const STARTTIME_AFTER_COMMAND = 19
const RUN_DEADLINE_MS = 60_000

export interface BootClockOptions {
  /** `performance.now()` read right after `createRuntime()` returned. */
  readonly bootedAt: number
  /** How long after boot the probe guest launches. */
  readonly lateMs: number
}

/** Readings as decimal strings, so the report crosses `page.evaluate`. */
export interface BootClockReport {
  readonly probe: Record<string, string>
  readonly relay: Record<string, string>
  readonly violations: string[]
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

function asStrings(values: Record<string, bigint>): Record<string, string> {
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, String(value)]))
}

async function probeLate(
  runtime: Runtime,
  options: BootClockOptions,
  violations: string[],
): Promise<Record<string, string>> {
  const remaining = options.bootedAt + options.lateMs - performance.now()
  if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining))
  const result = await runtime.run(BOOT_CLOCK_PROBE, [], { deadlineMs: RUN_DEADLINE_MS })
  const code = exitCode(result)
  check(violations, code === 0, `probe exited ${code}`)
  if (code !== 0) return {}
  const probe = decodeProbe(result.stdout.bytes)
  const late = BigInt(options.lateMs) * NS_PER_MS
  check(violations, probe.first >= late, "a guest launched late reads at least its launch delay")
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
  const result = await runtime.run(BOOT_CLOCK_PARENT, [], { deadlineMs: RUN_DEADLINE_MS })
  const code = exitCode(result)
  check(violations, code === 0, `relay parent exited ${code}`)
  if (code !== 0) return {}
  const relayed = decodeRelay(result.stdout.bytes)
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
 * Install the guests, then run the late probe and the two-process relay. Each violation names an
 * outcome that did not hold; an empty list is a pass.
 */
export async function runBootClockCases(
  runtime: Runtime,
  guests: ReadonlyMap<string, Uint8Array<ArrayBuffer>>,
  options: BootClockOptions,
): Promise<BootClockReport> {
  await installPrograms(runtime, [
    defineProgramPackage({
      name: "boot-clock",
      programs: Array.from(guests, ([path, bytes]) => ({ path, source: async () => bytes })),
    }),
  ])
  const violations: string[] = []
  const probe = await probeLate(runtime, options, violations)
  const relayed = await relay(runtime, violations)
  return { probe, relay: relayed, violations }
}
