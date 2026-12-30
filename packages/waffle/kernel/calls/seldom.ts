/**
 * Whoever knows files that are not in the kernel's tables stands in front of the calls with a path. Most are methods of `CombinedCalls`,
 * which anybody can replace. These few are only loaded when a program asks for one, so whoever wants them says so before.
 */
import type { chmodOpen, CombinedCalls, setPathTimes, truncatePath } from "../core.ts"

export interface SeldomCalls {
  readonly chmodOpen: typeof chmodOpen
  readonly setPathTimes: typeof setPathTimes
  readonly truncatePath: typeof truncatePath
}
type Front = (own: SeldomCalls) => SeldomCalls

const fronts = new WeakMap<CombinedCalls, Front>()

export const standInFront = (calls: CombinedCalls, front: Front): void =>
  void fronts.set(calls, front)
/** The calls as programs get them. */
export const seldomFor = (calls: CombinedCalls, own: SeldomCalls): SeldomCalls =>
  fronts.get(calls)?.(own) ?? own
