import type { PipeSlot } from "./ring.js"

// A ring carries private pipe state. Traverse by index so a guest's array hooks never see it.
export function ringSome(
  rings: readonly PipeSlot[],
  predicate: (ring: PipeSlot) => boolean,
): boolean {
  for (let index = 0; index < rings.length; index++) if (predicate(rings[index]!)) return true
  return false
}
export function ringReduce(
  rings: readonly PipeSlot[],
  initial: number,
  reducer: (total: number, ring: PipeSlot) => number,
): number {
  let total = initial
  for (let index = 0; index < rings.length; index++) total = reducer(total, rings[index]!)
  return total
}
export function ringFind(
  rings: readonly PipeSlot[],
  predicate: (ring: PipeSlot) => boolean,
): PipeSlot | undefined {
  for (let index = 0; index < rings.length; index++) {
    const ring = rings[index]!
    if (predicate(ring)) return ring
  }
  return undefined
}
export function ringForEach(rings: readonly PipeSlot[], callback: (ring: PipeSlot) => void): void {
  for (let index = 0; index < rings.length; index++) callback(rings[index]!)
}
