import { startOwned } from "../../packages/waffle/scripts/owned-command.ts"
import type { Library } from "./library.ts"
import type { Selection } from "./options.ts"

export interface Project {
  cwd: string
  env: NodeJS.ProcessEnv
  sdk: Library
  spec: string
  options: Selection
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

export async function cargo(
  project: Project,
  args: string[],
  onStdout?: (chunk: Uint8Array) => void,
) {
  const { cwd, env, sdk, signal, diagnostics } = project
  const decoder = new TextDecoder()
  const { stdout, stopped, exitCode } = await startOwned([sdk.cargo].concat(args), {
    cwd,
    env,
    signal,
    timeoutMs: 1_800_000,
    output: "pipe",
    onStdout,
    onStderr: (chunk) => {
      if (diagnostics) diagnostics(decoder.decode(chunk, { stream: true }))
      else process.stderr.write(chunk)
    },
  }).result
  if (stopped || exitCode !== 0)
    throw new CargoFailure(
      exitCode || 1,
      `Cargo ${args.find((arg) => !arg.startsWith("-"))} failed (${exitCode})`,
    )
  return stdout
}
