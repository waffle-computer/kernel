import { installContinuationHooks } from "../../browser/process-broker/continuation/hooks.js"
import { WorkerMessageType } from "../../browser/worker/message-types.js"
import { defineProgramPackage, installPrograms } from "../../programs/index.js"
import { ProcessExitKind, Signal } from "../../proc/types.js"
import { createThreadRuntime } from "../threads-runtime-host.js"
import { ThreadImageWorkers } from "../threads-runtime-images.js"
import { deadline } from "../threads-runtime-regression-controls.js"
import {
  CAUGHT,
  CHILD,
  DEPTH,
  INSIDE,
  IS_CHILD,
  LEAF,
  PARENT,
  type SweepSources,
} from "./stack-overflow-sweep-layout.js"

const CLD_KILLED = 2
/** For a hang. A sweep starts well over a hundred programs, which takes a busy CI runner a while. */
const SWEEP_CAP_MS = 90_000
/**
 * The page's limit for a Worker it stops, far past the hang cap below: a stop that waited for a
 * Worker that will never leave a section would fail the sweep.
 */
const STOP_UNWIND_MS = 600_000

/** Runs one sweep, in Bun or a browser page. `local` runs load the Worker sources directly. */
export async function runSweep(sources: SweepSources, local: boolean) {
  const images = new ThreadImageWorkers()
  /** Where each child was when its Worker reported the overflow: its memory may be reused after. */
  const reported = new Map<Worker, { inside: boolean; caught: boolean; depth: number }>()
  images.hold = (data, worker) => {
    const message = data as { readonly type?: unknown } | null
    const memory = images.memoryOf.get(worker)
    if (message?.type !== WorkerMessageType.CLEANUP_ERROR || !memory) return
    const words = new Int32Array(memory.buffer)
    const word = (address: number) => words[address / Int32Array.BYTES_PER_ELEMENT] ?? 0
    if (word(IS_CHILD) === 1)
      reported.set(worker, {
        inside: word(INSIDE) === 1,
        caught: word(CAUGHT) === 1,
        depth: word(DEPTH),
      })
  }
  const restore = images.install()
  const errors: string[] = []
  const runtime = createThreadRuntime(local, errors)
  try {
    const programs = [
      { path: PARENT, source: async () => sources.parent },
      { path: CHILD, source: async () => sources.child },
      { path: LEAF, source: async () => sources.leaf },
    ]
    await installContinuationHooks(runtime, { stopUnwindMs: STOP_UNWIND_MS })
    await installPrograms(runtime, [defineProgramPackage({ name: "sweep", programs })])
    const { exit, stdout, stderr } = await deadline(
      runtime.spawn(PARENT, []).result,
      "the parent of the overflowing children did not end",
      SWEEP_CAP_MS,
    )
    const ends = Array.from({ length: stdout.bytes.length / 2 }, (_, index) => ({
      status: stdout.bytes[2 * index],
      code: stdout.bytes[2 * index + 1],
    }))
    const stops = Array.from(reported.values())
    const next = await deadline(runtime.spawn(LEAF, []).result, "the next program did not end")
    return {
      parent: { kind: exit?.kind, code: exit && "code" in exit ? exit.code : undefined },
      children: ends.length,
      /** Children that did not end by `SIGSEGV`. */
      others: ends.filter(({ status, code }) => status !== Signal.SIGSEGV || code !== CLD_KILLED),
      /** Children whose stack ended inside the swept call. */
      inside: stops.filter(({ inside }) => inside).length,
      /** Children whose `catch_all` got the overflow. */
      caught: stops.filter(({ caught }) => caught).length,
      depths: stops.map(({ depth }) => depth),
      stderr: new TextDecoder().decode(stderr.bytes),
      next: next.exit?.kind,
      errors,
    }
  } finally {
    restore()
    await runtime.dispose()
  }
}

/** Why `outcome` is not what a sweep of `count` children should leave, or undefined. */
export function sweepFailure(
  outcome: Awaited<ReturnType<typeof runSweep>>,
  count: number,
): string | undefined {
  const healthy =
    outcome.parent.kind === ProcessExitKind.EXITED &&
    outcome.parent.code === 0 &&
    outcome.children === count &&
    outcome.others.length === 0 &&
    outcome.inside > 0 &&
    outcome.caught === 0 &&
    outcome.stderr === "" &&
    outcome.next === ProcessExitKind.EXITED &&
    outcome.errors.length === 0
  return healthy ? undefined : JSON.stringify(outcome)
}
