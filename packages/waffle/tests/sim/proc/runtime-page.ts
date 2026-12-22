import { trustedLaunchers } from "../../../browser/command-owner.js"
import type { RunningCommand } from "../../../proc/start-command.js"
import type { RuntimeTerminal } from "../../../core/terminal-handle.js"
import { preparedContinuations } from "../../../core/wasi/preview1-abi-summary.js"
import { bytes, declareSharedMemoryPlatform } from "../../../memory/reservations.js"
import type { ProcessExit } from "../../../proc/types.js"
import { programLauncher } from "../../../programs/preview1.js"
import { createRuntime, type GuestLauncher, type Runtime } from "../../../runtime.js"
import { recordEmptyContinuationImage } from "./empty-continuation.js"

const PATH = "/bin/reader"
/** What an iPhone has to spare. */
const BUDGET_BYTES = 512 * 1024 * 1024

let runtime: Runtime
let terminal: RuntimeTerminal
let command: RunningCommand
let output = ""

/** `source` becomes a program that may sleep, as one that a build prepared would. */
export async function boot(source: Uint8Array<ArrayBuffer>): Promise<void> {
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
    recordEmptyContinuationImage(context.module, "reader")
    return launch(context, service)
  }
  trustedLaunchers.add(launcher)
  runtime.registerAdapter("reader", launcher)
  runtime.registerProgram(PATH, { adapter: "reader", source: async () => source })
  await runtime.filesystem.writeFile(PATH, source, { mode: 0o755 })
}

async function collect(): Promise<void> {
  const decoder = new TextDecoder()
  for await (const chunk of terminal.output) output += decoder.decode(chunk, { stream: true })
}

/** Run the program at a terminal. */
export function start(env: Record<string, string>): void {
  terminal = runtime.openTerminal()
  void collect()
  command = runtime.spawn(PATH, [], { terminal, env })
}

export async function result(): Promise<ProcessExit | null> {
  return (await command.result).exit
}

/** How much of `text` the terminal took. */
export function type(text: string): number {
  return terminal.write(new TextEncoder().encode(text))
}

/** Settles once the signal is on its way to the program. */
export function signal(number: number): Promise<void> {
  return Promise.resolve(command.signal(number))
}

/** All that the terminal showed so far. */
export function shown(): string {
  return output
}

export function dispose(): Promise<void> {
  return runtime.dispose()
}

/** Shared memory the runtime still counts as in use. */
export function chargedBytes(): number {
  return runtime.sharedMemory.snapshot().reservedBytes
}
