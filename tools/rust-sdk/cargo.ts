import { startOwned } from "../../packages/waffle/scripts/owned-command.ts"
import { BUILD_CAP_MS } from "./caps.ts"
import type { Library } from "./library.ts"
import type { Selection } from "./options.ts"
import type { platforms } from "./platform.ts"

export interface Project {
  cwd: string
  env: NodeJS.ProcessEnv
  sdk: Library
  spec: string
  options: Selection
  platforms: ReturnType<typeof platforms>
  signal?: AbortSignal
  diagnostics?: (text: string) => void
}

export class CargoFailure extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

interface Invocation {
  program?: string
  onStdout?: (chunk: Uint8Array) => void
  diagnosticsOnFailureOnly?: boolean
}

export async function cargo(
  project: Project,
  args: string[],
  { program = project.sdk.cargo, onStdout, diagnosticsOnFailureOnly }: Invocation = {},
) {
  const { cwd, env, signal, diagnostics } = project
  const decoder = new TextDecoder()
  function forward(chunk: Uint8Array) {
    if (diagnostics) diagnostics(decoder.decode(chunk, { stream: true }))
    else process.stderr.write(chunk)
  }
  const { stdout, stderr, stopped, exitCode } = await startOwned([program].concat(args), {
    cwd,
    env,
    signal,
    timeoutMs: BUILD_CAP_MS,
    output: "pipe",
    onStdout,
    onStderr: diagnosticsOnFailureOnly ? undefined : forward,
  }).result
  if (stopped || exitCode !== 0) {
    if (stderr && diagnostics) diagnostics(stderr)
    if (stderr && !diagnostics) process.stderr.write(stderr)
    throw new CargoFailure(
      exitCode || 1,
      `Cargo ${args.find((arg) => !arg.startsWith("-"))} failed (${exitCode}${stopped ? ", stopped" : ""})`,
    )
  }
  return stdout
}
