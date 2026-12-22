import { afterEach, expect, test } from "bun:test"
import { bytes, declareSharedMemoryPlatform } from "../memory/reservations.js"
import { SigchldCode } from "../proc/directory/admission.js"
import { OwnerPageType } from "../proc/owner/message-types.js"
import { ProcessExitKind, Signal, WaitIdOptions } from "../proc/types.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { BootOutcomeKind, createRuntime, PowerAction, type Runtime } from "../runtime.js"
import { bounded } from "../testing/page-runner/driver.js"
import { withIsolatedLedger } from "./fixtures/fake-finalizer.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import {
  GO_FILE,
  LAUNCHER_PATH,
  LOCK_FILE,
  observeOwner,
  prepareLockSleeper,
  sendStep,
  SLEEPER_PATH,
  Step,
  STOPPED_FILE,
  supervisorWat,
  TYPED_FILE,
  waitStep,
} from "./sleep-lifecycle-guest.js"

useGlobalWorkerRestore(afterEach)

const HANG_MS = 30_000
const TEST_MS = 90_000
const POLL_MS = 5
const SUPERVISOR = "/bin/supervisor"

const platform = declareSharedMemoryPlatform({
  kind: "bounded",
  budgetBytes: bytes(512 * 1024 * 1024),
  counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
})

interface Stage {
  readonly runtime: Runtime
  readonly trace: readonly string[]
  /** Resolves once the sleeper has no image left, after telling the supervisor to go on. */
  proceed(ended: Promise<unknown>): Promise<void>
}

/** Installs the sleeper, a launcher that orphans it, and a supervisor that runs `steps`. */
async function stage(
  child: string,
  steps: readonly string[],
  run: (stage: Stage) => Promise<void>,
): Promise<void> {
  const sleeper = await prepareLockSleeper()
  const launcher = await supervisorWat(SLEEPER_PATH, [Step.SPAWN, Step.EXIT_WITH_CHILD])
  const supervisor = await supervisorWat(child, steps)
  await withIsolatedLedger(platform, async () => {
    const owner = observeOwner()
    const runtime = createRuntime({ sharedMemory: platform, filesystem: { storage: "memory" } })
    try {
      await runtime.filesystem.writeFile(`/${LOCK_FILE}`, "")
      const programs = [
        { path: SLEEPER_PATH, source: async () => sleeper.bytes, prepared: sleeper.receipt },
        { path: LAUNCHER_PATH, source: async () => launcher },
        { path: SUPERVISOR, source: async () => supervisor },
      ]
      await installPrograms(runtime, [defineProgramPackage({ name: "lifecycle", programs })])
      async function proceed(ended: Promise<unknown>) {
        const early = ended.then((result) => {
          throw new Error(`ended before the sleep: ${JSON.stringify(result)}`)
        })
        await bounded(Promise.race([owner.asleep, early]), HANG_MS, "idle sleep")
        await runtime.filesystem.writeFile(`/${GO_FILE}`, "")
      }
      await run({ runtime, trace: owner.trace, proceed })
    } finally {
      owner.restore()
      await bounded(runtime.dispose(), HANG_MS, "runtime disposal")
    }
  })
}

async function fileAppears({ filesystem }: Runtime, path: string) {
  const deadline = Date.now() + HANG_MS
  const exists = () => filesystem.stat(path).then(Boolean, () => false)
  while (!(await exists())) {
    if (Date.now() >= deadline) throw new Error(`${path} never appeared`)
    await new Promise((resolve) => setTimeout(resolve, POLL_MS))
  }
}

/** The supervisor exits zero only when each of its steps held. */
function supervised(steps: readonly string[]) {
  return stage(SLEEPER_PATH, steps, async ({ runtime, trace, proceed }) => {
    const command = runtime.spawn(SUPERVISOR, [], { terminal: runtime.openTerminal() })
    await proceed(command.result)
    const { exit } = await bounded(command.result, HANG_MS, "supervisor")
    expect(exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: 0 })
    expect(trace).not.toContain(OwnerPageType.WAKE_REQUEST)
  })
}

for (const signal of [Signal.SIGKILL, Signal.SIGTERM]) {
  test(
    `the first wait after signal ${signal} kills a sleeper finds both of its locks released`,
    () =>
      supervised([
        Step.SPAWN,
        Step.AWAIT_SLEEP,
        Step.OPEN_LOCK,
        Step.LOCKS_HELD,
        sendStep(signal),
        waitStep(WaitIdOptions.WEXITED, SigchldCode.CLD_KILLED, signal),
        Step.LOCKS_FREE,
        Step.EXIT,
      ]),
    TEST_MS,
  )
}

test(
  "a sleeper reaped without a wait has released its locks once wait reports no child",
  () =>
    supervised([
      Step.IGNORE_SIGCHLD,
      Step.SPAWN,
      Step.AWAIT_SLEEP,
      Step.OPEN_LOCK,
      Step.LOCKS_HELD,
      sendStep(Signal.SIGKILL),
      Step.NO_CHILD,
      Step.LOCKS_FREE,
      Step.EXIT,
    ]),
  TEST_MS,
)

test(
  "wait reports a sleeper's stop and continue, and its locks survive both",
  () =>
    supervised([
      Step.SPAWN,
      Step.AWAIT_SLEEP,
      Step.OPEN_LOCK,
      sendStep(Signal.SIGSTOP),
      waitStep(WaitIdOptions.WSTOPPED, SigchldCode.CLD_STOPPED, Signal.SIGSTOP),
      Step.LOCKS_HELD,
      sendStep(Signal.SIGCONT),
      waitStep(WaitIdOptions.WCONTINUED, SigchldCode.CLD_CONTINUED, Signal.SIGCONT),
      Step.LOCKS_HELD,
      sendStep(Signal.SIGKILL),
      waitStep(WaitIdOptions.WEXITED, SigchldCode.CLD_KILLED, Signal.SIGKILL),
      Step.LOCKS_FREE,
      Step.EXIT,
    ]),
  TEST_MS,
)

test(
  "SIGCONT wakes a sleeper that was typed at while stopped, and its exit releases its locks",
  () => {
    const steps = [
      Step.SPAWN,
      Step.AWAIT_SLEEP,
      sendStep(Signal.SIGSTOP),
      waitStep(WaitIdOptions.WSTOPPED, SigchldCode.CLD_STOPPED, Signal.SIGSTOP),
      Step.TELL_STOPPED,
      Step.AWAIT_TYPED,
      Step.OPEN_LOCK,
      Step.LOCKS_HELD,
      sendStep(Signal.SIGCONT),
      waitStep(WaitIdOptions.WEXITED, SigchldCode.CLD_EXITED, 0),
      Step.LOCKS_FREE,
      Step.EXIT,
    ]
    return stage(SLEEPER_PATH, steps, async ({ runtime, trace, proceed }) => {
      const terminal = runtime.openTerminal()
      const command = runtime.spawn(SUPERVISOR, [], { terminal })
      await proceed(command.result)
      const { filesystem } = runtime
      await fileAppears(runtime, `/${STOPPED_FILE}`)
      expect(terminal.write(new TextEncoder().encode("K\n"))).toBe(2)
      expect(trace).not.toContain(OwnerPageType.WAKE_REQUEST)
      await filesystem.writeFile(`/${TYPED_FILE}`, "")
      const { exit } = await bounded(command.result, HANG_MS, "supervisor")
      expect(exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: 0 })
      expect(trace).toContain(OwnerPageType.WAKE_COMMITTED)
    })
  },
  TEST_MS,
)

test(
  "PID 1 reaps a sleeper orphaned by its parent and then takes its locks",
  () => {
    const steps = [
      Step.SPAWN,
      Step.ADOPT,
      Step.AWAIT_SLEEP,
      Step.OPEN_LOCK,
      Step.LOCKS_HELD,
      sendStep(Signal.SIGKILL),
      waitStep(WaitIdOptions.WEXITED, SigchldCode.CLD_KILLED, Signal.SIGKILL),
      Step.LOCKS_FREE,
      Step.POWER_OFF,
    ]
    return stage(LAUNCHER_PATH, steps, async ({ runtime, proceed }) => {
      const system = await runtime.boot(SUPERVISOR)
      await proceed(system.result)
      const outcome = await bounded(system.result, HANG_MS, "power off")
      expect(outcome).toEqual({ kind: BootOutcomeKind.POWER_ACTION, action: PowerAction.PowerOff })
    })
  },
  TEST_MS,
)

test(
  "force stop ends a booted system whose only other process is asleep",
  () =>
    stage(SLEEPER_PATH, [Step.SPAWN, Step.IDLE], async ({ runtime, proceed }) => {
      const system = await runtime.boot(SUPERVISOR)
      await proceed(system.result)
      const stopped = await bounded(system.forceStop(), HANG_MS, "force stop")
      expect(stopped).toEqual({ kind: BootOutcomeKind.STOPPED })
      expect(await bounded(system.result, HANG_MS, "boot result")).toEqual(stopped)
    }),
  TEST_MS,
)

test(
  "PID 1 exiting ends a system that still has a sleeper",
  () =>
    stage(SLEEPER_PATH, [Step.SPAWN, Step.AWAIT_SLEEP, Step.EXIT], async ({ runtime, proceed }) => {
      const system = await runtime.boot(SUPERVISOR)
      await proceed(system.result)
      const outcome = await bounded(system.result, HANG_MS, "boot result")
      expect(outcome.kind).toBe(BootOutcomeKind.INIT_EXITED)
    }),
  TEST_MS,
)

test(
  "disposing the runtime settles a command whose child is asleep",
  () =>
    stage(SLEEPER_PATH, [Step.SPAWN, Step.IDLE], async ({ runtime, proceed }) => {
      const command = runtime.spawn(SUPERVISOR, [], { terminal: runtime.openTerminal() })
      const settled = Promise.allSettled([command.result])
      await proceed(command.result)
      await bounded(runtime.dispose(), HANG_MS, "runtime disposal")
      await bounded(settled, HANG_MS, "command result")
    }),
  TEST_MS,
)
