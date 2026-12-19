import { RIGHT_FD_WRITE } from "../../core/rights.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { RequestSnapshot } from "./dispatcher-state.js"

/** The private mode is only for a checked, unpositioned stderr transfer. */
export function requireDiagnosticWrite(req: RequestSnapshot, file: boolean) {
  const right = req.grantRequirements[0]
  if (
    !file ||
    req.arg0 !== 2n ||
    req.arg1 !== 0n ||
    req.arg2 <= 0n ||
    req.grantRequirements.length !== 1 ||
    right?.fd !== 2 ||
    right.right !== RIGHT_FD_WRITE ||
    right.inheriting ||
    right.anyOf
  )
    throw new VfsErrnoError(Errno.EINVAL, "invalid diagnostic write")
}

export function createWriteFramePuller(
  nextFrame: (sequence: number, target: Uint8Array) => Promise<Uint8Array | undefined>,
  firstSlice: Uint8Array,
  fallbackScratch: Uint8Array,
  totalExpected: number,
  signal: AbortSignal,
): {
  readonly pull: (dst?: Uint8Array) => Promise<Uint8Array | undefined>
  readonly acceptedCount: () => number
} {
  let remaining = totalExpected
  let firstChunk: Uint8Array | undefined = firstSlice
  let frameSeq = 2
  let acceptedFrames = 0

  const pull = async (dst?: Uint8Array): Promise<Uint8Array | undefined> => {
    if (firstChunk !== undefined) {
      const chunk = firstChunk
      firstChunk = undefined
      // Only a declared empty write can deliver an empty first frame.
      if (signal.aborted || (remaining > 0 && chunk.byteLength === 0)) return undefined
      remaining -= chunk.byteLength
      acceptedFrames++
      return chunk
    }
    if (remaining <= 0 || signal.aborted) return undefined
    const target = dst && dst.byteLength > 0 ? dst : fallbackScratch
    const next = await nextFrame(frameSeq++, target)
    if (!next || next.byteLength === 0) return undefined
    const take = Math.min(next.byteLength, remaining)
    remaining -= take
    acceptedFrames++
    return take === next.byteLength ? next : next.subarray(0, take)
  }

  return { pull, acceptedCount: () => acceptedFrames }
}
