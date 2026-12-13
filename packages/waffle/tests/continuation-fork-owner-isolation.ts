import type { ContinuationAttempt } from "../browser/process-broker/continuation/hooks.js"
import type { RestoreDiagnostic } from "../proc/owner/service-messages.js"
import { directoryState } from "../proc/directory.js"
import { ProcessExitKind, Signal } from "../proc/types.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import type { CommandResult, RunningCommand } from "../runtime.js"
import { bounded } from "../testing/page-runner/driver.js"
import {
  assertContinuationSuccess,
  CONTINUATION_DEADLINE_MS,
  type ContinuationCase,
  type ContinuationHost,
  describeFailure,
  throwFailures,
} from "./continuation-fork-cases.js"
import { OwnerRequest, RunnerProbe } from "./continuation-fork-runners.js"
import { check, type ForkObservation } from "./continuation-fork-stop-observe.js"
import {
  ABORTED,
  expectDeath,
  type ForkRun,
  Guest,
  stopCase,
} from "./continuation-fork-stop-run.js"

const SIBLING_PATH = "/bin/owner-requests"
const ABORT_CLEANUP = "fork: abort cleanup failed"
const decoder = new TextDecoder()
const encoder = new TextEncoder()

function describeResult(result: CommandResult) {
  return JSON.stringify({
    exit: result.exit,
    stop: result.stopRequested,
    stdout: decoder.decode(result.stdout.bytes),
    stderr: decoder.decode(result.stderr.bytes),
  })
}

/**
 * A second command root in the same runtime. Each request is one stdin byte the test writes only
 * when it issues the request; the root echoes it after the process owner served it.
 */
class Sibling {
  private echoed = ""
  private grew = Promise.withResolvers<void>()
  private input!: ReadableStreamDefaultController<Uint8Array>
  readonly command: RunningCommand

  constructor(run: ForkRun) {
    const stdin = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.input = controller
      },
    })
    const onChunk = (bytes: Uint8Array) => {
      this.echoed += decoder.decode(bytes)
      this.grew.resolve()
      this.grew = Promise.withResolvers<void>()
      return undefined
    }
    this.command = run.runtime.spawn(SIBLING_PATH, [], {
      stdin,
      stdout: { onChunk },
      deadlineMs: CONTINUATION_DEADLINE_MS,
    })
  }

  /** Issues one owner request now and waits for its own echo, or fails with the root's result. */
  async request(request: OwnerRequest, label: string) {
    const expected = this.echoed + request
    try {
      this.input.enqueue(encoder.encode(request))
    } catch (error) {
      throw new Error(`Could not issue ${label}: the runtime already closed the sibling's stdin`, {
        cause: error,
      })
    }
    const ended = this.command.result.then((result) => {
      throw new Error(`Sibling root ended before ${label}: ${describeResult(result)}`)
    })
    void ended.catch(() => {})
    const served = async () => {
      while (this.echoed.length < expected.length) await Promise.race([this.grew.promise, ended])
    }
    await bounded(served(), CONTINUATION_DEADLINE_MS, `sibling ${label}`)
    check(this.echoed === expected, `Sibling echoed ${this.echoed} for ${label}`)
  }

  /** Ends input: the root exits normally after serving every request. */
  async finish() {
    try {
      this.input.close()
    } catch {
      // Already closed by an earlier finish.
    }
    return bounded(this.command.result, CONTINUATION_DEADLINE_MS, "sibling exit")
  }
}

async function installSibling(run: ForkRun, host: ContinuationHost) {
  const fixture = host.fixtures[RunnerProbe.OWNER_REQUESTS]
  if (!fixture) throw new Error(`Missing prepared fixture ${RunnerProbe.OWNER_REQUESTS}`)
  const program = {
    path: SIBLING_PATH,
    source: async () => fixture.bytes,
    prepared: fixture.receipt,
  }
  await installPrograms(run.runtime, [
    defineProgramPackage({ name: "owner-requests", programs: [program] }),
  ])
}

/** Two live roots: distinct roots in one runtime, served by one process owner. */
function sharedOwner(run: ForkRun, fork: ForkObservation) {
  const sibling = run.broker.startStates().find(({ executable }) => executable === SIBLING_PATH)
  check(sibling, "Sibling root has no live launch")
  // Each command root has its own process directory; read the sibling through its own transport.
  const transport = run.broker.transportFor(sibling.pid)
  check(transport, `Sibling ${sibling.pid} has no admitted transport`)
  const row = directoryState(transport)
  const roots = [fork.parent.rootPid, row.rootPid]
  check(roots[0] !== roots[1], `Both commands share root ${roots[0]}`)
  const [forking, unaffected] = roots.map((pid) => run.broker.processOwner(pid))
  check(
    forking!.doorbell === unaffected!.doorbell && forking!.fault === unaffected!.fault,
    "The roots are served by different process owners",
  )
  check(forking!.lane !== unaffected!.lane, "The roots share one owner request lane")
}

const Observed = { HELD: "held", FAILED: "failed", UNAVAILABLE: "unavailable" } as const
type Observed = (typeof Observed)[keyof typeof Observed]

/**
 * Each expectation under its own label, in order: held, failed (with its error), or unavailable
 * (an evidence limit that is neither a pass nor a failure). Failures keep going.
 */
class Outcomes {
  readonly failures: unknown[] = []
  readonly record: { label: string; observed: Observed; detail?: string }[] = []

  private failed(label: string, error: unknown) {
    const detail = describeFailure(error)
    this.record.push({ label, observed: Observed.FAILED, detail })
    this.failures.push(new Error(`${label}: ${detail}`, { cause: error }))
  }

  expect(label: string, observe: () => void) {
    try {
      observe()
      this.record.push({ label, observed: Observed.HELD })
    } catch (error) {
      this.failed(label, error)
    }
  }

  async settle<T>(label: string, observe: () => Promise<T>): Promise<T | undefined> {
    try {
      const value = await observe()
      this.record.push({ label, observed: Observed.HELD })
      return value
    } catch (error) {
      this.failed(label, error)
      return undefined
    }
  }

  unavailable(label: string, detail: string) {
    this.record.push({ label, observed: Observed.UNAVAILABLE, detail })
  }
}

function injected(label: string) {
  return new Error(`injected ${label}`)
}

function verifyReport(reports: readonly RestoreDiagnostic[], attempt: ContinuationAttempt) {
  check(reports.length === 1, "expected one rollback diagnostic")
  const report = reports[0]!
  check(Object.isFrozen(report) && Object.isFrozen(report.attempt), "mutable report")
  check(report.message === ABORT_CLEANUP, "wrong diagnostic")
  for (const key of [
    "root",
    "sourceImage",
    "generation",
    "id",
    "pid",
    "parentPid",
    "contextKey",
  ] as const)
    check(report.attempt[key] === attempt[key], "wrong attempt " + key)
  check(report.primary.includes("restore failure before page rollback"), "missing initiating cause")
  check(report.cleanup.includes("unproved page rollback"), "missing page cleanup failure")
}

/** The forking root's expectations once page rollback cleanup is unproved. */
function unprovedExpectations(
  run: ForkRun,
  fork: ForkObservation,
  result: CommandResult | undefined,
  verifyPin: () => void,
  outcomes: Outcomes,
) {
  const { pid } = fork.attempt
  const expectations: readonly (readonly [string, () => void])[] = [
    [
      "parent-local SIGKILL without a reply",
      () => {
        check(result, "The forking command did not settle")
        expectDeath(result, Signal.SIGKILL)
      },
    ],
    ["hidden child row with its PID and credit reserved", verifyPin],
    [
      "single settlement",
      () => check(run.settledFor(pid) === 1, `Fork ${pid} settled ${run.settledFor(pid)} times`),
    ],
  ]
  // Once the owner faulted, its teardown races these reads: none of them is parent-local any more.
  const fault = run.broker.processFault()
  for (const [label, observe] of expectations) {
    if (fault) outcomes.unavailable(label, "the process owner had already faulted")
    else outcomes.expect(label, observe)
  }
}

// Both installed commands must participate in the same exit-proof fence, including
// the unrelated root whose first request precedes the fork.
async function armPair(run: ForkRun, unproved: boolean) {
  const ready = run.gate("restore READY")
  const rolledBack = Promise.withResolvers<ContinuationAttempt>()
  const rollback = (attempt: ContinuationAttempt) => {
    rolledBack.resolve(attempt)
    if (unproved) throw injected("unproved page rollback")
  }
  const reports: RestoreDiagnostic[] = []
  const diagnosis = Promise.withResolvers<void>()
  const diagnostic = (report: RestoreDiagnostic) => {
    reports.push(report)
    diagnosis.resolve()
  }
  await run.arm({ ready: ready.hold, rollback, diagnostic })
  return { sibling: new Sibling(run), ready, rolledBack, reports, diagnosis }
}

async function forkingRoute(
  run: ForkRun,
  pair: Awaited<ReturnType<typeof armPair>>,
  unproved: boolean,
  outcomes: Outcomes,
) {
  const { sibling, ready, rolledBack, reports, diagnosis } = pair
  await sibling.request(OwnerRequest.IGNORE, "the request before the event")
  const command = run.spawn(Guest.HOOKS, "EAGAIN")
  const fork = await ready.wait(command)
  outcomes.expect("distinct roots, one process owner", () => sharedOwner(run, fork))
  const verifyPin = fork.observePin()
  fork.attempt.fail(injected("restore failure before page rollback"))
  ready.release()
  await outcomes.settle("rollback decision", () =>
    bounded(rolledBack.promise, CONTINUATION_DEADLINE_MS, "rollback decision"),
  )
  const result = await outcomes.settle("forking command outcome", () =>
    bounded(command.result, CONTINUATION_DEADLINE_MS, "forking command outcome"),
  )
  // Issued only now, after the rollback decision and the forking command's outcome or fault.
  const second = outcomes.settle("sibling owner request after the event", () =>
    sibling.request(OwnerRequest.DEFAULT, "the request after the event"),
  )
  if (unproved) {
    unprovedExpectations(run, fork, result, verifyPin, outcomes)
    await outcomes.settle("parent-local abort cleanup diagnosis", async () => {
      await bounded(diagnosis.promise, CONTINUATION_DEADLINE_MS, "rollback diagnostic")
      verifyReport(reports, fork.attempt)
    })
    await outcomes.settle("job accounting", () => fork.jobCollected())
  } else {
    outcomes.expect("parent EAGAIN after a proved rollback", () => {
      check(result, "The forking command did not settle")
      assertContinuationSuccess(Guest.HOOKS, result)
    })
  }
  await second
  outcomes.expect("diagnostic count", () =>
    check(reports.length === Number(unproved), "unexpected rollback report"),
  )
}

/**
 * A proved rollback returns EAGAIN to the parent; an unproved one kills only that parent. Either
 * way the sibling root completes an owner request issued after the outcome, then exits normally,
 * and the process owner never faults.
 */
export function siblingRoute(name: string, host: ContinuationHost, unproved: boolean) {
  return async (run: ForkRun) => {
    const outcomes = new Outcomes()
    await installSibling(run, host)
    const pair = await armPair(run, unproved)
    const { sibling } = pair
    await outcomes.settle("route", () => forkingRoute(run, pair, unproved, outcomes))
    const exit = await outcomes.settle("sibling exit", () => sibling.finish())
    outcomes.expect("sibling normal exit", () => {
      check(
        exit?.exit?.kind === ProcessExitKind.EXITED &&
          exit.exit.code === 0 &&
          !exit.stopRequested &&
          decoder.decode(exit.stdout.bytes) === OwnerRequest.IGNORE + OwnerRequest.DEFAULT &&
          !exit.stderr.bytes.length,
        `Sibling did not exit normally: ${exit ? describeResult(exit) : "no result"}`,
      )
    })
    outcomes.expect("no global process-owner fault", () => {
      const fault = run.broker.processFault()
      check(!fault, `Process owner faulted: ${describeFailure(fault?.error)}`)
    })
    // The explicit record of what was observed and what was unavailable.
    console.info(JSON.stringify({ ownerIsolation: name, outcomes: outcomes.record }))
    throwFailures(outcomes.failures)
  }
}

const CONTROL = "owner-isolation healthy rollback with a live sibling root"
const REGRESSION = "restore-fault unproved rollback with a live sibling root"

function siblingRun(name: string, host: ContinuationHost, unproved: boolean) {
  const expected = unproved ? { ...ABORTED, pinned: 1 } : ABORTED
  return stopCase(name, siblingRoute(name, host, unproved), expected).run(host)
}

/** The regression runs only after the matched healthy control passed on the same route. */
async function gatedRegression(host: ContinuationHost) {
  try {
    await siblingRun(`${REGRESSION} (control gate)`, host, false)
  } catch (error) {
    throw new Error("The healthy control gate failed, so the regression did not run", {
      cause: error,
    })
  }
  await siblingRun(REGRESSION, host, true)
}

export const ownerIsolationCases: readonly ContinuationCase[] = [
  { name: CONTROL, run: (host) => siblingRun(CONTROL, host, false) },
  { name: REGRESSION, run: gatedRegression },
]
