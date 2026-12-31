import { AREA } from "../core/area.ts"

/** The non-disk needs from core/src/needs.rs, in the first word of the need. */
export enum Need {
  Mapping = -(2 ** 31) + 2,
  Transfer = Mapping + 1,
  Resize = Mapping + 2,
}
/** In the place of a part: a change of size reaches over several of them. */
export const NEEDS_RESIZE = -1

/**
 * The part that the last call has named, `NEEDS_RESIZE`, or 0. Only directly after `NEEDS` or a success that has more to do. After any
 * other answer the tag can be that of an earlier call.
 */
export function partNeeded(area: DataView): number {
  const tag = area.getInt32(AREA.NEED_FIRST, true)
  if (tag === Need.Resize) return NEEDS_RESIZE
  return tag === Need.Mapping ? area.getUint32(AREA.NEED_COUNT, true) : 0
}
/**
 * The same where nobody can reach the bytes of a mapped file. A call that waits for the disk goes on. Any other one must not: a file
 * would stay as long as it was, and its program would hear that it has the new length.
 */
export function noPartNeeded(stage: Uint8Array): number {
  const area = new DataView(stage.buffer, stage.byteOffset - AREA.STAGE, AREA.BYTES)
  if (partNeeded(area) !== 0)
    throw new Error("A call needs a mapped file, and nobody here has its bytes")
  return 0
}
