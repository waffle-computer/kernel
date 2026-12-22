import { trustedLaunchers } from "../../../browser/command-owner.js"
import type { RunningCommand } from "../../../proc/start-command.js"
import type { RuntimeTerminal } from "../../../core/terminal-handle.js"
import { preparedContinuations } from "../../../core/wasi/preview1-abi-summary.js"
import { bytes, declareSharedMemoryPlatform } from "../../../memory/reservations.js"
import { ChargeState } from "../../../memory/shared-guest.js"
import { yieldTask } from "../../../proc/supervisor/task-turn.js"
import type { ProcessExit } from "../../../proc/types.js"
import { programLauncher } from "../../../programs/preview1.js"
import { createRuntime, type GuestLauncher, type Runtime } from "../../../runtime.js"
import { recordEmptyContinuationImage } from "./empty-continuation.js"
import { PROGRAM_PATH } from "./program-words.js"

/** What starts the program. */
const ADAPTER = "simulated"
/** What an iPhone has to spare. */
const BUDGET_BYTES = 512 * 1024 * 1024

interface RunningProgram {
  readonly terminal: RuntimeTerminal
  readonly command: RunningCommand
  output: string
}

let runtime: Runtime
/** What the runtime reported on the console. */
const reports: string[] = []
const { error: print } = console
console.error = (...words) => {
  reports.push(words.map(String).join(" "))
  print(...words)
}
/** Under the names that the scenario gave them. */
const programs = new Map<string, RunningProgram>()

function named(name: string): RunningProgram {
  const program = programs.get(name)
  if (!program) throw new Error(`No program ${name} runs`)
  return program
}

/** `source` becomes a program that may sleep, as one that a build prepared would. */
export async function boot(source: Uint8Array<ArrayBuffer>): Promise<void> {
  // The page keeps the channel it yields through for good. Opened now, it is there in every run.
  await yieldTask()
  runtime = createRuntime({
    sharedMemory: declareSharedMemoryPlatform({
      kind: "bounded",
      budgetBytes: bytes(BUDGET_BYTES),
      counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
    }),
    filesystem: { storage: "memory", timezone: "UTC" },
  })
  const launch = programLauncher(runtime)
  const launcher: GuestLauncher = (context, service) => {
    preparedContinuations.add(context.module)
    recordEmptyContinuationImage(context.module, ADAPTER)
    return launch(context, service)
  }
  trustedLaunchers.add(launcher)
  runtime.registerAdapter(ADAPTER, launcher)
  runtime.registerProgram(PROGRAM_PATH, { adapter: ADAPTER, source: async () => source })
  await runtime.filesystem.writeFile(PROGRAM_PATH, source, { mode: 0o755 })
}

async function collect(program: RunningProgram): Promise<void> {
  const decoder = new TextDecoder()
  for await (const chunk of program.terminal.output)
    program.output += decoder.decode(chunk, { stream: true })
}

/** Run the program at a terminal of its own. */
export function start(name: string, env: Record<string, string>): void {
  const terminal = runtime.openTerminal()
  const command = runtime.spawn(PROGRAM_PATH, [], { terminal, env })
  const program = { terminal, command, output: "" }
  programs.set(name, program)
  void collect(program)
}

export async function result(name: string): Promise<ProcessExit | null> {
  return (await named(name).command.result).exit
}

/** How much of `text` the terminal took. */
export function type(name: string, text: string): number {
  return named(name).terminal.write(new TextEncoder().encode(text))
}

/** Settles once the signal is on its way to the program. */
export function signal(name: string, number: number): Promise<void> {
  return Promise.resolve(named(name).command.signal(number))
}

/** All that the terminal showed so far. */
export function shown(name: string): string {
  return named(name).output
}

export function reported(): readonly string[] {
  return reports
}

export function dispose(): Promise<void> {
  return runtime.dispose()
}

/**
 * Shared memory that somebody may still use. The rest that the runtime counts only waits for the
 * engine's collector, which has no part in a simulated run.
 */
export function heldMemory(): readonly string[] {
  const { holders } = runtime.sharedMemory.snapshot()
  const held = holders.filter(
    ({ state, declaredBytes }) => state !== ChargeState.AwaitingCollection && declaredBytes > 0,
  )
  return held.map(({ label, state, declaredBytes }) => `${label} ${state} ${declaredBytes}`)
}
