import { defineProgramPackage, installPrograms, type PreparedReceipt } from "../programs/index.js"
import type { ProcessExit } from "../proc/types.js"
import { createRuntime, type Runtime } from "../runtime.js"
import { bounded } from "../testing/page-runner/driver.js"
import { SleepObserver, sleepPlatform } from "./sleep-observer.js"

const PROGRAM = "/bin/sleep-read"
const HANG_MS = 30_000

export const DISPOSED = "disposed"

/** What the terminal is sent. Each run of the program reads one line. */
const TypedLine = { FIRST: "Q\n", NEXT: "Z\n" } as const
type TypedLine = (typeof TypedLine)[keyof typeof TypedLine]

type RunExit = ProcessExit | null

export interface LoadingReport {
  /** How each run ended, or why it did not. */
  readonly exits: readonly (RunExit | string)[]
  readonly disposal: string
  /** What the program that slept went through. */
  readonly trace: readonly string[]
}

interface Stage {
  readonly observer: SleepObserver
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
  return {
    observer,
    start: () => runtime.spawn(PROGRAM, [], { terminal }).result.then(({ exit }) => exit),
    type: (line) => void terminal.write(encoder.encode(line)),
    async finish(runs) {
      const exits = await collectExits(runs)
      const disposal = await disposed(runtime)
      observer.restore()
      return { exits, disposal, trace: observer.trace }
    },
  }
}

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

let sleeper: { readonly stage: Stage; readonly exit: Promise<RunExit> } | undefined

/** @browserEntry Starts a program that waits for a line, and returns once its Worker is gone. */
export async function fallAsleep(program: string, receipt: PreparedReceipt): Promise<void> {
  const stage = await openStage(program, receipt)
  const exit = stage.start()
  await stage.observer.settled(1, exit)
  sleeper = { stage, exit }
}

/** @browserEntry Types the line that wakes the program, then runs it again for a second line. */
export async function wakeAndDispose(): Promise<LoadingReport> {
  if (!sleeper) throw new Error("No program is asleep")
  const { stage, exit } = sleeper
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
