import { ForkError } from "../browser/worker/continuation-types.js"
import { ProcessExitKind, ProgramLoadKind } from "../proc/types.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import type { CommandResult, ProgramLoadState, Runtime } from "../runtime.js"
import { requireFormatError } from "./continuation-fork-admission.js"
import {
  CONTINUATION_PATH,
  type ContinuationCase,
  type ContinuationHost,
  withContinuation,
} from "./continuation-fork-cases.js"
import { MIXED_RAW, RunnerProbe } from "./continuation-fork-runners.js"
import { check } from "./continuation-fork-stop-observe.js"
import {
  ABORTED,
  expectFailure,
  type ForkRun,
  Guest,
  stopCase,
} from "./continuation-fork-stop-run.js"

type OnLoad = (state: ProgramLoadState) => void
const NONE = { committed: 0, aborted: 0 } as const
const ONE = { committed: 1, aborted: 0 } as const
const decoder = new TextDecoder()

function installed(name: string) {
  return (host: ContinuationHost): ContinuationHost => {
    const fixture = host.fixtures[name]
    if (!fixture) throw new Error(`Missing prepared fixture ${name}`)
    return { ...host, source: fixture.bytes, prepared: fixture.receipt }
  }
}

function expectQuiet(result: CommandResult) {
  check(
    result.exit?.kind === ProcessExitKind.EXITED &&
      result.exit.code === 0 &&
      !result.stopRequested &&
      !result.stdout.bytes.length &&
      !result.stderr.bytes.length,
    `Expected a quiet successful parent, got ${JSON.stringify({
      exit: result.exit,
      stdout: decoder.decode(result.stdout.bytes),
      stderr: decoder.decode(result.stderr.bytes),
    })}`,
  )
}

/** The parent dies with `diagnostic` and nothing reaches stdout. Capture copies nothing. */
function fatalParent(diagnostic: string, attempts: number, copies = 0) {
  return async (run: ForkRun) => {
    const command = await run.launch(Guest.RUNNER, {})
    expectFailure(await command.result, "", diagnostic)
    check(run.begun.length === attempts, `Expected ${attempts} reservations, saw ${run.begun}`)
    check(run.copies.length === copies, `Expected ${copies} snapshots, saw ${run.copies}`)
  }
}

function runnerCase(
  name: string,
  probe: RunnerProbe,
  exercise: (run: ForkRun) => Promise<void>,
  expected: { committed: number; aborted: number },
) {
  return stopCase(name, exercise, expected, { host: installed(probe) })
}

async function arenaRefused(run: ForkRun) {
  const command = await run.launch(Guest.ARENA, {})
  expectFailure(await command.result, "", ForkError.Exhausted)
  check(run.begun.length === 1, `Refused capture retried: ${run.begun}`)
  check(!run.copies.length, "Refused capture copied the image")
}

/** The restored child fails before READY. The parent sees EAGAIN and the cause is recorded. */
function restoreFailure(cause: string) {
  return async (run: ForkRun) => {
    const command = await run.launch(Guest.RUNNER, {})
    expectQuiet(await command.result)
    const [pid] = run.begun
    check(run.begun.length === 1 && run.copies.length === 1, "Expected one transferred snapshot")
    const reason = run.reason(pid!)
    check(reason?.includes(cause), `Expected rollback cause ${cause}, got ${reason}`)
  }
}

async function control(run: ForkRun) {
  const command = await run.launch(Guest.RUNNER, {})
  expectQuiet(await command.result)
}

async function refuseRawMixed(runtime: Runtime, host: ContinuationHost, onLoad: OnLoad) {
  const path = `/bin/${MIXED_RAW}`
  const program = { path, source: async () => host.raw[MIXED_RAW]! }
  const probes = defineProgramPackage({ name: "mixed-fork-probe", programs: [program] })
  const states: ProgramLoadState["kind"][] = []
  await installPrograms(runtime, [probes], {
    onLoad: (_, state) => {
      states.push(state.kind)
      onLoad(state)
    },
  })
  await requireFormatError(runtime, path, MIXED_RAW, states)
}

/** Both fork interfaces fail at load, for that reason, before any reservation. */
function mixedApis(prepared: boolean): ContinuationCase {
  return {
    name: `parent-order mixed fork APIs ${prepared ? "prepared" : "raw"}`,
    async run(host) {
      const errors: string[] = []
      const onLoad: OnLoad = (state) => {
        if (state.kind === ProgramLoadKind.ERROR) errors.push(String(state.error))
      }
      if (prepared) {
        const states: ProgramLoadState["kind"][] = []
        await withContinuation(
          installed(RunnerProbe.MIXED)(host),
          (runtime) => requireFormatError(runtime, CONTINUATION_PATH, "mixed", states),
          {
            onLoad: (_, state) => {
              states.push(state.kind)
              onLoad(state)
            },
          },
        )
      } else await withContinuation(host, (runtime) => refuseRawMixed(runtime, host, onLoad))
      check(
        errors.length > 0 && errors.every((error) => error.includes("mixed fork interfaces")),
        `Expected a mixed fork interface refusal, got ${JSON.stringify(errors)}`,
      )
    },
  }
}

const { Protocol, Capture, Closed, Lost } = ForkError
export const protocolCases: readonly ContinuationCase[] = [
  stopCase("arena-refused", arenaRefused, ABORTED, { host: installed("arena-refused") }),
  runnerCase("capture-trap", RunnerProbe.CAPTURE_TRAP, fatalParent(Capture, 1), ABORTED),
  runnerCase("parent-order control", RunnerProbe.CONTROL, control, ONE),
  runnerCase(
    "parent-order unreserved capture",
    RunnerProbe.UNRESERVED,
    fatalParent(Protocol, 0),
    NONE,
  ),
  runnerCase(
    "parent-order premature resume",
    RunnerProbe.PREMATURE,
    fatalParent(Protocol, 0),
    NONE,
  ),
  runnerCase(
    "parent-order duplicate resume",
    RunnerProbe.DUPLICATE,
    fatalParent(Protocol, 1, 1),
    ONE,
  ),
  runnerCase(
    "parent-order repeat reserve",
    RunnerProbe.SECOND_RESERVE,
    fatalParent(Protocol, 1),
    ABORTED,
  ),
  runnerCase(
    "parent-order intervening import",
    RunnerProbe.INTERVENING,
    fatalParent(Protocol, 1),
    ABORTED,
  ),
  runnerCase(
    "parent-order staged return",
    RunnerProbe.STAGED_RETURN,
    fatalParent(Protocol, 1),
    ABORTED,
  ),
  mixedApis(true),
  mixedApis(false),
  runnerCase("closed-imports write", RunnerProbe.CLOSED_WRITE, restoreFailure(Closed), ABORTED),
  runnerCase("closed-imports signal", RunnerProbe.CLOSED_SIGNAL, restoreFailure(Closed), ABORTED),
  runnerCase("closed-imports reserve", RunnerProbe.CLOSED_RESERVE, restoreFailure(Closed), ABORTED),
  runnerCase("restore-fault child trap", RunnerProbe.CHILD_TRAP, restoreFailure(Lost), ABORTED),
  runnerCase("restore-fault lost rewind", RunnerProbe.LOST_REWIND, restoreFailure(Lost), ABORTED),
]
