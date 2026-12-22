import { afterEach, expect, spyOn, test } from "bun:test"
import { ProcessImages } from "../browser/process-broker/process-images.js"
import { ProcessExitKind } from "../proc/types.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { createRuntimeWith } from "../runtime.js"
import { execCaller, readExit } from "./fixtures/exec-noop-guests.js"
import { RuntimeQuotaHarness, type TrackedRealWorker } from "./fixtures/main-spare-harness.js"
import { manualClock } from "./fixtures/manual-clock.js"
import {
  forwarded,
  notificationGuest,
  type NotificationGuest,
} from "./fixtures/notification-guest.js"
import { useGlobalWorkerRestore } from "./helpers/test-worker.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.js"
import { until } from "./threads-runtime-regression-controls.js"

// An exec keeps the page's notification relay for its new program. These tests lose that relay at
// every point before the new program has it, or cancel the exec while it keeps one.

useGlobalWorkerRestore(afterEach)

const PREVIEW1 = "waffle-preview1"
const NOTIFY = "waffle-notify"
/** More initial memory than an exec that keeps its Worker accepts. */
const LARGE_PAGES = 257

type TestRuntime = ReturnType<typeof createRuntimeWith>
type Command = ReturnType<TestRuntime["spawn"]>

const At = {
  BEFORE_STOP: "before the old program stops",
  FIRST_DROP: "before it answers the old program's drop",
  BETWEEN: "between the two programs",
} as const
type At = (typeof At)[keyof typeof At]

interface Exec {
  readonly harness: RuntimeQuotaHarness
  readonly runtime: TestRuntime
  /** The first program that execs. */
  readonly command: Command
  readonly commands: readonly Command[]
  readonly relays: () => readonly TrackedRealWorker[]
  /** Settles once `interrupt` ran. */
  readonly interrupted: Promise<void>
  /** Settles once the new program's launch was refused and waits. */
  readonly waiting: Promise<void>
  /** Settles once each new program's connection reached a relay. */
  readonly connected: () => Promise<void>
  /** Lets the new programs read the end of their stdin and exit. */
  readonly finish: () => Promise<void>
  /** Another user of the first relay. */
  readonly other: NotificationGuest | undefined
  readonly errors: unknown[]
}

interface Interruption {
  readonly at: At
  readonly target?: string
  readonly shared?: boolean
  /** How many programs exec at once. Each waits for the others after its old program stopped. */
  readonly execs?: number
  readonly interrupt: (relay: TrackedRealWorker, command: Command) => void
}

const connections = (relay: TrackedRealWorker) =>
  relay.posted.filter(
    (message) => typeof message === "object" && message !== null && "port" in message,
  )

const isDrop = (message: unknown) =>
  typeof message === "object" && message !== null && "drop" in message

async function interruptExec(
  { at, target = "/bin/reader", shared = false, execs = 1, interrupt }: Interruption,
  body: (exec: Exec) => Promise<void>,
): Promise<void> {
  const harness = new RuntimeQuotaHarness()
  const { clock } = manualClock()
  const restore = harness.install()
  const errors: unknown[] = []
  const runtime = createRuntimeWith(
    { filesystem: { storage: "memory" } },
    {
      mainSpareClock: clock,
      mainSpareLocks: () => harness.locks as unknown as LockManager,
      onError: (error) => errors.push(error),
    },
  )
  const relays = () => harness.countedWorkers(NOTIFY)
  const { stopReplacing, launchWorker } = ProcessImages.prototype
  const interrupted = Promise.withResolvers<void>()
  const waiting = Promise.withResolvers<void>()
  const stopped = Promise.withResolvers<void>()
  const commands: Command[] = []
  let running = execs
  const run = (point: At) => {
    if (point !== at) return
    harness.onPost = undefined
    interrupt(relays()[0]!, commands[0]!)
    interrupted.resolve()
  }
  harness.onPost = ({ name }, message) => {
    if (name === NOTIFY && isDrop(message)) run(At.FIRST_DROP)
  }
  const stop = spyOn(ProcessImages.prototype, "stopReplacing").mockImplementation(async function (
    this: ProcessImages,
    ...args
  ) {
    run(At.BEFORE_STOP)
    await stopReplacing.apply(this, args)
    if (--running === 0) {
      run(At.BETWEEN)
      stopped.resolve()
    }
    await stopped.promise
  })
  const launch = spyOn(ProcessImages.prototype, "launchWorker").mockImplementation(function (
    this: ProcessImages,
    ...args
  ) {
    try {
      return launchWorker.apply(this, args)
    } catch (error) {
      waiting.resolve()
      throw error
    }
  })
  const inputs = Array.from({ length: execs }, () => new TransformStream<Uint8Array, Uint8Array>())
  const writers = inputs.map(({ writable }) => writable.getWriter())
  const finish = async () => {
    for (const writer of writers) await writer.close()
  }
  try {
    await installPrograms(runtime, [
      defineProgramPackage({
        name: "exec-relay-loss",
        programs: [
          { path: "/bin/caller", source: async () => execCaller(target) },
          { path: "/bin/reader", source: async () => readExit(1) },
          { path: "/bin/large-reader", source: async () => readExit(LARGE_PAGES) },
        ],
      }),
    ])
    // Each program has a Worker, and a large one starts in a new Worker before the old one stops.
    harness.slotCap = 1 + execs * (target === "/bin/reader" ? 1 : 2)
    harness.holdTerminated = ({ name }) => name === NOTIFY
    const other = shared ? await notificationGuest() : undefined
    const connected = execs * 2 + (shared ? 1 : 0)
    for (const { readable } of inputs)
      commands.push(runtime.spawn("/bin/caller", [], { stdin: readable }))
    await body({
      harness,
      runtime,
      command: commands[0]!,
      commands,
      relays,
      interrupted: interrupted.promise,
      waiting: waiting.promise,
      connected: () =>
        until(
          () => relays().reduce((sum, relay) => sum + connections(relay).length, 0) >= connected,
        ),
      finish,
      other,
      errors,
    })
  } finally {
    stop.mockRestore()
    launch.mockRestore()
    harness.onPost = undefined
    harness.terminateFailure = undefined
    harness.slotCap = Number.POSITIVE_INFINITY
    harness.holdTerminated = () => false
    harness.releaseAllHeldExits()
    stopped.resolve()
    await finish().catch(() => {})
    await runtime.dispose().catch(() => {})
    for (const entry of harness.tracked) entry.completePhysicalExit()
    restore()
  }
}

const exitAlone = (relay: TrackedRealWorker) => relay.completePhysicalExit()
const fail = (relay: TrackedRealWorker) => relay.worker.onerror!(new ErrorEvent("error"))

/** The new program runs on a second relay, which serves it and any other guest. */
async function expectReplaced({ harness, commands, relays, connected, finish, errors }: Exec) {
  await connected()
  expect(relays()).toHaveLength(2)
  expect(connections(relays()[1]!)).toHaveLength(commands.length)
  const joined = await notificationGuest()
  expect(relays()).toHaveLength(2)
  expect(await forwarded(joined)).toBe(true)
  await joined.bridge.dispose()
  await finish()
  for (const { result } of commands)
    expect((await result).exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: 0 })
  expect(harness.quotaErrors).not.toContain(NOTIFY)
  expect(errors).toEqual([])
}

for (const at of Object.values(At)) {
  for (const target of ["/bin/reader", "/bin/large-reader"]) {
    test(
      `an exec into ${target} finishes when its relay exits without an error ${at}`,
      () => interruptExec({ at, target, interrupt: exitAlone }, expectReplaced),
      SUBPROCESS_TEST_MS,
    )

    test(
      `an exec into ${target} waits for the slot of a relay that fails ${at}`,
      () =>
        interruptExec({ at, target, interrupt: fail }, async (exec) => {
          await exec.waiting
          expect(exec.relays()).toHaveLength(1)
          const [failed] = exec.relays()
          expect(failed).toMatchObject({ terminated: true, exited: false })
          failed!.completePhysicalExit()
          await expectReplaced(exec)
        }),
      SUBPROCESS_TEST_MS,
    )
  }
}

for (const at of Object.values(At))
  test(
    `an exec finishes when the relay it shares with another guest exits ${at}`,
    () =>
      interruptExec({ at, shared: true, interrupt: exitAlone }, async (exec) => {
        await expectReplaced(exec)
        await exec.other!.bridge.closed
      }),
    SUBPROCESS_TEST_MS,
  )

for (const [how, interrupt] of [
  ["exits", exitAlone],
  ["fails", fail],
] as const)
  test(
    `two execs that keep the same relay both finish when it ${how}`,
    () =>
      interruptExec({ at: At.BETWEEN, execs: 2, interrupt }, async (exec) => {
        await exec.interrupted
        exec.harness.releaseAllHeldExits()
        await expectReplaced(exec)
      }),
    SUBPROCESS_TEST_MS,
  )

for (const [end, stop] of [
  ["a kill", ({ command }: Exec) => command.kill()],
  ["closing the page", ({ runtime }: Exec) => runtime.dispose()],
] as const)
  test(
    `${end} ends an exec that waits for a failed relay that never leaves`,
    () =>
      interruptExec({ at: At.BETWEEN, interrupt: fail }, async (exec) => {
        await exec.waiting
        await stop(exec)
        await exec.command.result.catch(() => {})
        expect(exec.relays()).toHaveLength(1)
        expect(exec.relays()[0]!.exited).toBe(false)
      }),
    SUBPROCESS_TEST_MS,
  )

const refusal = new Error("the browser refused to stop the relay")

function refuseRelayStop({ harness }: Exec): void {
  harness.holdTerminated = () => false
  harness.terminateFailure = ({ name }) => (name === NOTIFY ? refusal : undefined)
}

/** The command ends. It or the page's error handler gets the refusal, and nothing else stays. */
async function expectReportedOnce({ harness, runtime, command, errors }: Exec): Promise<void> {
  const failure = await command.result.then(
    ({ exit }) => expect(exit?.kind).toBe(ProcessExitKind.SIGNALED),
    (error: unknown) => error,
  )
  await runtime.dispose().catch(() => {})
  expect(errors.concat(failure ?? [])).toEqual([refusal])
  expect(harness.countedWorkers(PREVIEW1).every(({ exited }) => exited)).toBe(true)
}

for (const at of Object.values(At))
  test(
    `a cancelled exec reports once that its relay could not be stopped, killed ${at}`,
    () =>
      interruptExec({ at, interrupt: (_relay, command) => void command.kill() }, async (exec) => {
        refuseRelayStop(exec)
        await exec.interrupted
        await expectReportedOnce(exec)
        expect(exec.relays()).toHaveLength(1)
      }),
    SUBPROCESS_TEST_MS,
  )

for (const target of ["/bin/reader", "/bin/large-reader"])
  test(
    `an exec into ${target} takes a spare's slot when its failed relay could not be stopped`,
    () =>
      interruptExec({ at: At.BETWEEN, target, interrupt: fail }, async (exec) => {
        const { harness, command, relays, connected, finish, errors } = exec
        // The spare gets this slot, and the relay keeps its own.
        harness.slotCap++
        refuseRelayStop(exec)
        await connected()
        harness.terminateFailure = undefined
        expect(relays()).toHaveLength(2)
        await finish()
        expect((await command.result).exit).toMatchObject({ kind: ProcessExitKind.EXITED, code: 0 })
        expect(harness.spares().some(({ terminated }) => terminated)).toBe(true)
        expect(errors).toEqual([refusal])
      }),
    SUBPROCESS_TEST_MS,
  )

for (const at of [At.BEFORE_STOP, At.FIRST_DROP])
  test(
    `an exec ends when the relay its old program uses fails and cannot be stopped ${at}`,
    () =>
      interruptExec({ at, interrupt: fail }, async (exec) => {
        refuseRelayStop(exec)
        await expectReportedOnce(exec)
      }),
    SUBPROCESS_TEST_MS,
  )
