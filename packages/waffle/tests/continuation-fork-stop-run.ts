import { commandOwners } from "../browser/command-owner.js"
import type { BrowserProcessBroker } from "../browser/process-broker.js"
import {
  installContinuationHooks,
  type ContinuationAttempt,
  type ContinuationHooks,
} from "../browser/process-broker/continuation/hooks.js"
import type { SharedMemorySnapshot } from "../memory/reservations.js"
import { CommandLeaderExit, ProcessExitKind } from "../proc/types.js"
import type { CommandResult, RunningCommand, Runtime, RuntimeOptions } from "../runtime.js"
import { bounded } from "../testing/page-runner/driver.js"
import {
  assertContinuationSuccess,
  CONTINUATION_DEADLINE_MS,
  CONTINUATION_PATH,
  type ContinuationCase,
  type ContinuationHost,
  throwFailures,
  withContinuation,
} from "./continuation-fork-cases.js"
import { retentionMismatch } from "./continuation-fork-retention.js"
import { check, ForkObservation } from "./continuation-fork-stop-observe.js"

export const Guest = {
  THREADED_ROLLBACK: "rollback",
  THREADED_CALLER: "pthread-direct",
  HOOKS: "hooks",
  ACTIVATE: "activate-once",
  KILL: "kill-boundary",
  REWIND_SIGINT: "rewind-sigint",
  GROUP: "group-cut",
  STALE: "stale-ready",
  ABORT: "stopped-abort",
  ESCAPE: "atfork-escape",
  RESTART: "restart",
  ARENA: "arena-growth",
  CAPACITY: "capacity",
  UNSUPPORTED: "unsupported",
  /** Hand-written runners ignore their arguments. */
  RUNNER: "runner",
} as const
type Guest = (typeof Guest)[keyof typeof Guest]

const decoder = new TextDecoder()
const EXECUTION_FAILURE = 126
export const ORPHAN = "orphan\n"
const REFUND_POLL_MS = 10

function describe(result: CommandResult) {
  return JSON.stringify({
    exit: result.exit,
    stop: result.stopRequested,
    stdout: decoder.decode(result.stdout.bytes),
    stderr: decoder.decode(result.stderr.bytes),
  })
}

export function expectDeath(result: CommandResult, signal: number, output = "") {
  check(
    result.exit?.kind === ProcessExitKind.SIGNALED &&
      result.exit.code === signal &&
      !result.stopRequested &&
      !result.stdout.truncated &&
      !result.stderr.truncated &&
      decoder.decode(result.stdout.bytes) === output &&
      !result.stderr.bytes.length,
    `Expected signal ${signal}, got ${describe(result)}`,
  )
}

export function expectFailure(result: CommandResult, output: string, diagnostic?: string) {
  check(
    result.exit?.kind === ProcessExitKind.EXITED &&
      result.exit.code === EXECUTION_FAILURE &&
      !result.stopRequested &&
      !result.stdout.truncated &&
      !result.stderr.truncated &&
      decoder.decode(result.stdout.bytes) === output &&
      (!diagnostic || decoder.decode(result.stderr.bytes).includes(diagnostic)),
    `Expected execution failure, got ${describe(result)}`,
  )
}

type Expected = {
  readonly committed: number
  readonly aborted: number
  /** Aborted forks whose unproved cleanup must keep the row, PID and credit reserved. */
  readonly pinned?: number
  /**
   * Bytes of each guest-control debt holder the run must add: what a stopped Worker consumed from
   * its control grant under a platform that counts fixed buffers. Unset means no debt at all.
   */
  readonly retainedControl?: readonly number[]
}
export const ABORTED = { committed: 0, aborted: 1 } as const
export const TWICE = { committed: 2, aborted: 0 } as const

/** All hooks and observations belong to a single page runtime, even for parallel commands. */
export class ForkRun {
  private readonly releases: (() => void)[] = []
  private readonly forks = new Map<number, ForkObservation>()
  private readonly prepared = new Set<number>()
  private readonly adopted: number[] = []
  private readonly rolledBack: number[] = []
  private readonly settled: { pid: number; committed: boolean }[] = []
  private readonly reasons = new Map<number, string>()
  /** Attempts that announced a reservation, including those refused before staging. */
  readonly begun: number[] = []
  readonly copies: number[] = []
  private uninstall?: () => void
  private readonly baseline

  constructor(
    readonly runtime: Runtime,
    readonly broker: BrowserProcessBroker,
  ) {
    this.baseline = runtime.sharedMemory.snapshot()
  }

  gate(label: string) {
    const arrived = Promise.withResolvers<ContinuationAttempt>()
    const resume = Promise.withResolvers<void>()
    this.releases.push(resume.resolve)
    const hold = (attempt: ContinuationAttempt) => {
      arrived.resolve(attempt)
      return resume.promise
    }
    const wait = async (command: RunningCommand) => {
      const attempt = await Promise.race([
        arrived.promise,
        command.result.then((result) => {
          throw new Error(`Command completed before ${label}: ${describe(result)}`)
        }),
      ])
      const fork = this.forks.get(attempt.pid)
      check(fork, `${label} without preparation of ${attempt.pid}`)
      return fork
    }
    return { hold, wait, release: resume.resolve, notice: arrived.resolve }
  }

  async launch(
    guest: Guest,
    hooks: ContinuationHooks,
    mode?: string,
    onLeaderExit: CommandLeaderExit = CommandLeaderExit.JOIN,
  ) {
    await this.arm(hooks)
    return this.spawn(guest, mode, onLeaderExit)
  }

  async arm(hooks: ContinuationHooks) {
    this.uninstall = await installContinuationHooks(this.runtime, {
      ...hooks,
      begin: (attempt) => {
        check(!this.forks.has(attempt.pid), `Duplicate attempt ${attempt.pid}`)
        this.forks.set(attempt.pid, new ForkObservation(this.broker, attempt))
        this.begun.push(attempt.pid)
        hooks.begin?.(attempt)
      },
      prepare: (attempt) => {
        check(!this.prepared.has(attempt.pid), `Duplicate preparation of ${attempt.pid}`)
        this.prepared.add(attempt.pid)
        return hooks.prepare?.(attempt)
      },
      snapshot: (attempt, snapshot) => {
        this.copies.push(attempt.pid)
        return hooks.snapshot?.(attempt, snapshot)
      },
      adopt: (attempt) => {
        this.adopted.push(attempt.pid)
        hooks.adopt?.(attempt)
      },
      rollback: (attempt, reason) => {
        this.rolledBack.push(attempt.pid)
        this.reasons.set(attempt.pid, reason.message)
        return hooks.rollback?.(attempt, reason)
      },
      settled: ({ pid }, committed) => this.settled.push({ pid, committed }),
    })
  }

  /** How many times the attempt for `pid` settled. */
  settledFor(pid: number) {
    return this.settled.filter((entry) => entry.pid === pid).length
  }

  /** The owner's rollback reason, which carries the recorded restore failure. */
  reason(pid: number) {
    return this.reasons.get(pid)
  }

  spawn(guest: Guest, mode?: string, onLeaderExit: CommandLeaderExit = CommandLeaderExit.JOIN) {
    return this.runtime.spawn(CONTINUATION_PATH, mode ? [guest, mode] : [guest], {
      deadlineMs: CONTINUATION_DEADLINE_MS,
      onLeaderExit,
    })
  }

  async success(command: RunningCommand, guest: Guest) {
    assertContinuationSuccess(guest, await command.result)
  }

  release() {
    for (const release of this.releases) release()
    this.uninstall?.()
  }

  verify({ committed, aborted, pinned = 0 }: Expected) {
    const total = committed + aborted
    const decided = new Set(this.adopted.concat(this.rolledBack))
    check(this.forks.size === total && decided.size === total, "Wrong number of fork attempts")
    check(this.adopted.length === committed, `Expected ${committed} adoptions, saw ${this.adopted}`)
    check(
      this.rolledBack.length === aborted,
      `Expected ${aborted} rollbacks, saw ${this.rolledBack}`,
    )
    check(
      this.settled.length === total,
      `Expected ${total} settlements, saw ${this.settled.length}`,
    )
    let retained = 0
    for (const [pid, fork] of this.forks) {
      const outcome = this.settled.find((entry) => entry.pid === pid)
      check(
        decided.has(pid) && outcome?.committed === this.adopted.includes(pid),
        `Wrong settlement for ${pid}`,
      )
      if (pinned && fork.pinned()) retained++
      else fork.collected()
    }
    check(retained === pinned, `Expected ${pinned} pinned reservations, saw ${retained}`)
  }

  private released(baseline?: SharedMemorySnapshot) {
    const after = this.runtime.sharedMemory.snapshot()
    const tickets = (s: SharedMemorySnapshot) =>
      s.holders.filter(({ shape }) => shape.kind === "guest").length
    return {
      after,
      tickets: tickets(after) <= (baseline ? tickets(baseline) : 0),
      debt: after.debtBytes <= (baseline?.debtBytes ?? 0),
    }
  }

  verifyTeardown({ retainedControl }: Pick<Expected, "retainedControl"> = {}) {
    // A bounded case owns a fresh page. After disposal even the owner's
    // zero-byte guest ticket must be gone, along with any unproved debt.
    const baseline = this.baseline.platform.kind === "bounded" ? undefined : this.baseline
    const { after, tickets, debt } = this.released(baseline)
    check(tickets, "Guest ticket remained after disposal")
    if (!retainedControl) {
      check(debt, "Worker stop left memory debt")
      return
    }
    const mismatch = retentionMismatch(this.baseline, after, retainedControl)
    check(mismatch === undefined, mismatch ?? "")
  }

  /** Before disposal, every guest ticket returns once its Worker's stop is proved. */
  async refunded() {
    const deadline = performance.now() + CONTINUATION_DEADLINE_MS
    for (;;) {
      const { tickets, debt } = this.released(this.baseline)
      check(debt, "Worker stop left memory debt")
      if (tickets) return
      check(performance.now() < deadline, "Guest ticket was not refunded after the command")
      await new Promise((resolve) => setTimeout(resolve, REFUND_POLL_MS))
    }
  }
}

type Exercise = (run: ForkRun) => Promise<void>
export interface StopCaseOptions {
  /** Install another prepared command at the same path. */
  readonly host?: (host: ContinuationHost) => ContinuationHost
  readonly runtime?: RuntimeOptions
}

export function stopCase(
  name: string,
  exercise: Exercise,
  expected: Expected = { committed: 1, aborted: 0 },
  options: StopCaseOptions = {},
): ContinuationCase {
  const run = async (original: ContinuationHost) => {
    let test: ForkRun | undefined
    const exerciseIn = async (runtime: Runtime) => {
      const { broker } = await commandOwners.get(runtime)!()
      const started = new ForkRun(runtime, broker)
      test = started
      try {
        await bounded(exercise(started), CONTINUATION_DEADLINE_MS, name)
        started.verify(expected)
      } finally {
        started.release()
      }
    }
    const failures: unknown[] = []
    const host = options.host?.(original) ?? original
    await withContinuation(host, exerciseIn, options.runtime).catch((error: unknown) =>
      failures.push(error),
    )
    // After a failure the teardown check still runs, so a retention failure is reported too.
    try {
      test?.verifyTeardown(expected)
    } catch (error) {
      failures.push(error)
    }
    throwFailures(failures)
  }
  return { name, run, freshPage: options.runtime !== undefined }
}
