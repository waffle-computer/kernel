import { defineProgramPackage, installPrograms, type PreparedReceipt } from "../programs/index.js"
import type { ProcessExit } from "../proc/types.js"
import { Signal } from "../proc/types.js"
import { WorkerMessageType } from "../browser/worker/message-types.js"
import type { RuntimeWorkerMessage } from "../browser/worker/contracts.js"
import { createRuntime, type Runtime } from "../runtime.js"
import { bounded } from "../testing/page-runner/driver.js"
import { swapGlobalWorker } from "./helpers/global-worker.js"
import { SleepObserver, sleepPlatform } from "./sleep-observer.js"

const PROGRAM = "/bin/sleep-read"
const HANG_MS = 30_000

export const DISPOSED = "disposed"

/** What the terminal is sent. Each run of the program reads one line. */
const TypedLine = { FIRST: "Q\n", NEXT: "Z\n" } as const
type TypedLine = (typeof TypedLine)[keyof typeof TypedLine]

type RunExit = ProcessExit | null
type Command = ReturnType<Runtime["spawn"]>

export interface LoadingReport {
  /** How each run ended, or why it did not. */
  readonly exits: readonly (RunExit | string)[]
  readonly disposal: string
  /** What the program that slept went through. */
  readonly trace: readonly string[]
}

/** What happens to a program while its Worker is held at one stage of waking. */
export const WakeAction = {
  DISPOSE: "dispose",
  STOP: "stop",
  KILL: "kill",
  /** What the stage waits for fails, once. */
  FAIL: "fail",
  /** What the stage waits for arrives after all. */
  LATE: "late",
} as const
export type WakeAction = (typeof WakeAction)[keyof typeof WakeAction]

interface Stage {
  readonly runtime: Runtime
  readonly observer: SleepObserver
  spawn(): Command
  /** Runs the program on the one terminal. */
  start(): Promise<RunExit>
  type(line: TypedLine): void
  /** Collects how `runs` end, one after the other, then disposes the runtime. */
  finish(runs: readonly (() => Promise<RunExit>)[]): Promise<LoadingReport>
}

/** The page keeps no spare Worker, so starting or waking the program always takes a new one. */
async function openStage(program: string, receipt: PreparedReceipt): Promise<Stage> {
  const response = await fetch(program)
  const source = new Uint8Array(await response.arrayBuffer())
  const observer = new SleepObserver()
  const runtime = createRuntime({ sharedMemory: sleepPlatform, filesystem: { storage: "memory" } })
  await runtime.display()
  await installPrograms(runtime, [
    defineProgramPackage({
      name: "sleep-read",
      programs: [{ path: PROGRAM, source: async () => source, prepared: receipt }],
    }),
  ])
  const terminal = runtime.openTerminal()
  const encoder = new TextEncoder()
  const spawn = () => runtime.spawn(PROGRAM, [], { terminal })
  return {
    runtime,
    observer,
    spawn,
    start: () => exitOf(spawn()),
    type: (line) => void terminal.write(encoder.encode(line)),
    async finish(runs) {
      const exits = await collectExits(runs)
      const disposal = await disposed(runtime)
      observer.restore()
      return { exits, disposal, trace: observer.trace }
    },
  }
}

const exitOf = (command: Command): Promise<RunExit> => command.result.then(({ exit }) => exit)

async function collectExits(runs: readonly (() => Promise<RunExit>)[]) {
  const exits: (RunExit | string)[] = []
  try {
    for (const run of runs) exits.push(await bounded(run(), HANG_MS, `run ${exits.length + 1}`))
  } catch (error) {
    exits.push(String(error))
  }
  return exits
}

function disposed(runtime: Runtime): Promise<string> {
  return bounded(runtime.dispose(), HANG_MS, "disposal").then(
    () => DISPOSED,
    (error: unknown) => String(error),
  )
}

interface Sleeper {
  readonly stage: Stage
  readonly command: Command
  readonly exit: Promise<RunExit>
}
let sleeper: Sleeper | undefined

function asleep(): Sleeper {
  if (!sleeper) throw new Error("No program is asleep")
  return sleeper
}

/** @browserEntry Starts a program that waits for a line, and returns once its Worker is gone. */
export async function fallAsleep(program: string, receipt: PreparedReceipt): Promise<void> {
  const stage = await openStage(program, receipt)
  const command = stage.spawn()
  const exit = exitOf(command)
  await stage.observer.settled(1, exit)
  sleeper = { stage, command, exit }
}

/** @browserEntry Types the line that wakes the program, then runs it again for a second line. */
export async function wakeAndDispose(): Promise<LoadingReport> {
  const { stage, exit } = asleep()
  stage.type(TypedLine.FIRST)
  return stage.finish([
    () => exit,
    () => {
      stage.type(TypedLine.NEXT)
      return stage.start()
    },
  ])
}

/** @browserEntry Starts the program twice, each time with a line to read. */
export async function launchAndDispose(
  program: string,
  receipt: PreparedReceipt,
): Promise<LoadingReport> {
  const stage = await openStage(program, receipt)
  stage.type(TypedLine.FIRST)
  return stage.finish([stage.start, stage.start])
}

/** @browserEntry Types the line that wakes the program. Its Worker is held somewhere on the way. */
export function wake(): void {
  asleep().stage.type(TypedLine.FIRST)
}

/** @browserEntry Wakes the program and withholds the first Worker's report that it is ready. */
export async function wakeUntilReady(): Promise<void> {
  const ready = Promise.withResolvers<void>()
  let withheld = false
  // Registered before the page's own handler, so it can keep one message from it.
  const withhold = (event: MessageEvent<RuntimeWorkerMessage>) => {
    if (withheld || event.data?.type !== WorkerMessageType.WAKE_READY) return
    withheld = true
    event.stopImmediatePropagation()
    ready.resolve()
  }
  swapGlobalWorker(
    class extends globalThis.Worker {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options)
        if (options?.name === "waffle-preview1") this.addEventListener("message", withhold)
      }
    },
  )
  wake()
  await bounded(ready.promise, HANG_MS, "a ready Worker")
}

/** @browserEntry Wakes the program without a line to read, so it goes on waiting, awake. */
export async function wakeAndCommit(): Promise<void> {
  const { stage, exit } = asleep()
  await stage.runtime.processes()
  await stage.observer.committed(1, exit)
}

/** Stops the program, lets the page finish with the Worker it withdrew, and continues it. */
async function stopAndContinue(withdrawn: boolean): Promise<void> {
  const { stage, command, exit } = asleep()
  await command.signal(Signal.SIGSTOP)
  if (withdrawn) await stage.observer.rejected(1, exit)
  await command.signal(Signal.SIGCONT)
}

/** @browserEntry Does `action` to the program, reads what is left of its lines, and disposes. */
export async function act(action: WakeAction, committed: boolean): Promise<LoadingReport> {
  const { stage, command, exit } = asleep()
  if (action === WakeAction.DISPOSE) return stage.finish([])
  if (action === WakeAction.KILL) void command.signal(Signal.SIGKILL)
  if (action === WakeAction.STOP) await stopAndContinue(!committed)
  if (committed) stage.type(TypedLine.FIRST)
  return stage.finish([
    () => exit,
    () => {
      stage.type(TypedLine.NEXT)
      return stage.start()
    },
  ])
}
