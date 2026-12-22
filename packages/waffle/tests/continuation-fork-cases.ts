import type { WafflifyResult } from "../interrupt/wafflify-prepare.js"
import { ProcessExitKind } from "../proc/types.js"
import {
  defineProgramPackage,
  installPrograms,
  type InstallProgramsOptions,
} from "../programs/index.js"
import {
  createRuntime,
  type CommandResult,
  type PreparedReceipt,
  type Runtime,
  type RuntimeOptions,
} from "../runtime.js"

export const CONTINUATION_PATH = "/bin/continuation-fork"
export const CONTINUATION_DEADLINE_MS = 60_000

export interface ContinuationHost {
  readonly source: Uint8Array<ArrayBuffer>
  readonly prepared: PreparedReceipt
  readonly raw: Readonly<Record<string, Uint8Array<ArrayBuffer>>>
  readonly fixtures: Readonly<Record<string, WafflifyResult>>
  readonly transcripts: Readonly<Record<string, string>>
  readonly workers: {
    readonly fs: string
    readonly notification: string
    readonly processOwner: string
    readonly preview1: string
  }
}

export interface ContinuationCase {
  readonly name: string
  /**
   * The case declares its own page budget. The memory ledger is page-wide, so charges that
   * earlier cases left awaiting collection or as debt would count against it: runners give it a
   * fresh page (browsers) or process (Bun).
   */
  readonly freshPage?: boolean
  run(host: ContinuationHost): Promise<void>
}

/** One case's failures. Its message already describes each of them, primary first. */
class ContinuationFailures extends AggregateError {}

const indent = (text: string) => text.replaceAll("\n", "\n  ")

/** Stack frames below the heading. Firefox and WebKit record only frames; V8 and Bun begin the
 * stack with the heading, which is not repeated. */
function frames(stack: string, heading: string) {
  const trimmed = stack.trimEnd()
  if (!trimmed) return ""
  if (trimmed.startsWith(heading)) return trimmed.slice(heading.length)
  return `\n${trimmed}`
}

/** Every error's name and message, its stack frames when the engine records them, and the
 * reasons inside an aggregate that its message does not already carry. */
export function describeFailure(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const heading = error.message ? `${error.name}: ${error.message}` : error.name
  const inner =
    error instanceof AggregateError && !(error instanceof ContinuationFailures)
      ? Array.from(error.errors, (cause: unknown) => `\ninner: ${indent(describeFailure(cause))}`)
      : []
  return heading + frames(error.stack ?? "", heading) + inner.join("")
}

/** Throws the first failure alone, or every failure with the primary first and each later
 * (cleanup) failure kept in the message in order, since engines report only an error's message. */
export function throwFailures(failures: readonly unknown[]): void {
  if (!failures.length) return
  if (failures.length === 1) throw failures[0]
  const [primary, ...cleanup] = failures
  throw new ContinuationFailures(
    failures,
    [`primary: ${indent(describeFailure(primary))}`]
      .concat(cleanup.map((error) => `cleanup: ${indent(describeFailure(error))}`))
      .join("\n"),
  )
}

/** Each case owns a fresh filesystem and runs the same installed command, including self-exec. */
export async function withContinuation<T>(
  host: ContinuationHost,
  run: (runtime: Runtime) => Promise<T>,
  { onLoad, ...options }: RuntimeOptions & Pick<InstallProgramsOptions, "onLoad"> = {},
): Promise<T> {
  const runtime = createRuntime({
    filesystem: { storage: "memory" },
    workers: host.workers,
    ...options,
  })
  const failures: unknown[] = []
  let result: T | undefined
  try {
    const program = {
      path: CONTINUATION_PATH,
      source: async () => host.source,
      prepared: host.prepared,
    }
    await installPrograms(
      runtime,
      [defineProgramPackage({ name: "continuation-fork", programs: [program] })],
      { onLoad },
    )
    result = await run(runtime)
  } catch (error) {
    failures.push(error)
  }
  // Disposal failures are kept beside, never instead of, the case's own failure.
  await runtime.dispose().catch((error: unknown) => failures.push(error))
  throwFailures(failures)
  return result as T
}

const decoder = new TextDecoder()

export function assertContinuationSuccess(name: string, result: CommandResult): void {
  const { exit, stopRequested } = result
  const stdout = decoder.decode(result.stdout.bytes)
  const stderr = decoder.decode(result.stderr.bytes)
  if (
    exit?.kind !== ProcessExitKind.EXITED ||
    exit.code !== 0 ||
    stopRequested ||
    result.stdout.truncated ||
    result.stderr.truncated ||
    stdout !== `${name} ok\n` ||
    stderr !== ""
  ) {
    throw new Error(`${name} failed: ${JSON.stringify({ exit, stopRequested, stdout, stderr })}`)
  }
}
