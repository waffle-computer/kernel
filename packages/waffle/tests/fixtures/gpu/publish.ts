import type { GpuConnection, SliceBudget, SliceResult } from "../../../browser/gpu/scheduler.js"
import { LogicalAppend } from "../../../browser/gpu/transport.js"

export type Publication = "replayed" | "terminal"

export interface PublishOptions {
  /** Slice budget; the default is the scheduler's 4 ms budget. */
  readonly budget?: SliceBudget
}

const publicationBound = 100_000

function drained(connection: GpuConnection, slice: SliceResult): boolean {
  if (connection.replay.busy) return false
  return slice.kind === "idle" || (slice.kind === "await" && slice.bytes === 0)
}

/** Continue past budget and present yields until the reader sees the empty ring. */
export function publishReplayed(
  connection: GpuConnection,
  bytes: Uint8Array,
  options: PublishOptions = {},
): Publication {
  const append = new LogicalAppend(connection.commands, bytes)
  let outcome: Publication | undefined
  try {
    for (let turn = 0; turn < publicationBound; turn++) {
      const state = append.advance()
      const slice = connection.slice(options.budget)
      if (state === "terminal" || slice.kind === "terminal") return (outcome = "terminal")
      if (state !== "done") continue
      if (drained(connection, slice)) return (outcome = "replayed")
    }
    throw new Error("GPU fixture publication exceeded its bound")
  } finally {
    if (outcome === undefined || outcome === "terminal") append.cancel()
  }
}
