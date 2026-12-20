// The probe runner: interrupt handling, gate subprocesses and outcome assertions shared by every
// probe family.
import { join } from "node:path"
import { CommandCleanupError, startOwned } from "../../scripts/owned-command.ts"
import { checkOwners, createOwnersSession, type CheckOwnersOptions } from "../owners/check.ts"

/** The `packages/waffle` directory every gate runs in. */
export const root = join(import.meta.dir, "../..")
export const repository = join(root, "../..")
export const realMap = join(repository, "docs", "architecture", "owners.md")
export const realManifest = join(root, "package.json")

const GATE_TIMEOUT_MS = 120_000
// Shorter than `owned-command.ts`'s 2s TERM grace so a nested probe escalates to SIGKILL and
// retires its detached child group before an outer owner's SIGKILL can terminate the probe runner.
const GATE_TERM_GRACE_MS = 1_000
const stopped = new AbortController()

/** Aborts the running gate and fails the next probe step. */
export const stopProbes = () => stopped.abort()

export function checkStopped(signal?: AbortSignal): void {
  if (stopped.signal.aborted) throw new Error("Quality probes interrupted")
  signal?.throwIfAborted()
}

export async function runGate(
  args: string[],
  env: Record<string, string> = {},
  signal?: AbortSignal,
): Promise<{ exit: number; output: string }> {
  checkStopped(signal)
  const childEnv: Record<string, string | undefined> = { ...process.env, NO_COLOR: "1", ...env }
  delete childEnv.STANDARDS_REPORT_DIR
  const combinedSignal = signal ? AbortSignal.any([stopped.signal, signal]) : stopped.signal
  // Spawn each gate in its own process group while chaining the per-gate WAFFLE_OWNED_COMMAND
  // token so both scrubbed-env same-group grandchildren and detached inherited-env grandchildren
  // are retired before probe cleanup runs.
  const ran = await startOwned([process.execPath, "run"].concat(args), {
    cwd: root,
    env: childEnv,
    output: "pipe",
    signal: combinedSignal,
    timeoutMs: GATE_TIMEOUT_MS,
    isolatedGroup: true,
    termGraceMs: GATE_TERM_GRACE_MS,
  }).result
  checkStopped(signal)
  if (ran.timedOut) throw new Error(`${args.join(" ")} timed out after ${GATE_TIMEOUT_MS} ms`)
  return { exit: ran.exitCode, output: ran.stdout + ran.stderr }
}

type ProbeTask<T> = (signal: AbortSignal) => Promise<T>

interface ParallelBatch {
  readonly controller: AbortController
  triggered: boolean
  triggerError: unknown
}

function recordBatchFailure(batch: ParallelBatch, error: unknown): void {
  if (batch.triggered) return
  batch.triggered = true
  batch.triggerError = error
  batch.controller.abort(error)
}

async function runBatchTask<T>(task: ProbeTask<T>, batch: ParallelBatch): Promise<T> {
  try {
    return await task(batch.controller.signal)
  } catch (error) {
    recordBatchFailure(batch, error)
    throw error
  }
}

function settleParallelOutcomes<T>(
  outcomes: readonly PromiseSettledResult<T>[],
  batch: ParallelBatch,
): T[] {
  let cleanupError: CommandCleanupError | undefined
  let firstError: unknown
  let hasError = false
  const values: T[] = []
  for (const outcome of outcomes) {
    if (outcome.status === "fulfilled") {
      values.push(outcome.value)
      continue
    }
    if (outcome.reason instanceof CommandCleanupError) cleanupError ??= outcome.reason
    if (!hasError) {
      hasError = true
      firstError = outcome.reason
    }
  }
  if (cleanupError) throw cleanupError
  if (hasError) throw batch.triggered ? batch.triggerError : firstError
  return values
}

/**
 * Runs independent probe tasks with one shared cancellation controller. If any task throws or the
 * probe run is interrupted, every sibling receives the abort signal and drains to full settlement
 * before returning or rethrowing, prioritizing `CommandCleanupError`.
 */
export async function runParallelProbes<T extends readonly unknown[]>(tasks: {
  readonly [K in keyof T]: ProbeTask<T[K]>
}): Promise<T> {
  checkStopped()
  const batch: ParallelBatch = {
    controller: new AbortController(),
    triggered: false,
    triggerError: undefined,
  }
  const outcomes = await Promise.allSettled(tasks.map((task) => runBatchTask(task, batch)))
  const values = settleParallelOutcomes(outcomes, batch)
  checkStopped()
  return values as unknown as T
}

/** Shared content-verified parse reuse for every in-process owners check. */
export const ownersSession = createOwnersSession()

export function withEnv(overrides: Record<string, string>): NodeJS.ProcessEnv {
  return { ...process.env, ...overrides }
}

function assertOutcome(
  outcome: "failing" | "passing",
  label: string,
  exit: number,
  output: string,
  evidence: string,
): void {
  if ((exit === 0) !== (outcome === "passing") || !output.includes(evidence))
    throw new Error(`${label}: expected a ${outcome} gate mentioning ${evidence}\n${output}`)
  console.log(`PASS quality probe: ${label}`)
}

/** Runs a CLI gate subprocess and requires the expected outcome with `evidence` in its output. */
async function expectGate(
  outcome: "failing" | "passing",
  label: string,
  args: string[],
  evidence: string,
  env: Record<string, string>,
  signal?: AbortSignal,
): Promise<void> {
  const { exit, output } = await runGate(args, env, signal)
  assertOutcome(outcome, label, exit, output, evidence)
}

/** Runs `checkOwners` in-process with typed options and shared content-verified parse reuse. */
async function expectOwners(
  outcome: "failing" | "passing",
  label: string,
  options: CheckOwnersOptions,
  evidence = "",
  signal?: AbortSignal,
): Promise<void> {
  checkStopped(signal)
  const { exit, output } = await checkOwners({ ...options, session: ownersSession })
  checkStopped(signal)
  assertOutcome(outcome, label, exit, output, evidence)
}

export const mustFail = (
  label: string,
  args: string[],
  evidence: string,
  env: Record<string, string> = {},
  signal?: AbortSignal,
) => expectGate("failing", label, args, evidence, env, signal)

export const mustPass = (
  label: string,
  args: string[],
  evidence = "",
  env: Record<string, string> = {},
  signal?: AbortSignal,
) => expectGate("passing", label, args, evidence, env, signal)

export const ownersMustFail = (
  label: string,
  options: CheckOwnersOptions,
  evidence: string,
  signal?: AbortSignal,
) => expectOwners("failing", label, options, evidence, signal)

export const ownersMustPass = (
  label: string,
  options: CheckOwnersOptions = {},
  evidence = "",
  signal?: AbortSignal,
) => expectOwners("passing", label, options, evidence, signal)

export function ownersOptions(mapPath: string, baseMapPath = mapPath): CheckOwnersOptions {
  return { mapPath, baseMapPath }
}

/** The owners check against `map`, compared with `base` instead of the merge-base map. */
export function ownersCheck(map: string, base = map): string[] {
  return ["check:owners", "--map", map, "--base-map", base]
}
