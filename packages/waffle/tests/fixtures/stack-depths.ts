import { isStackExhaustion } from "../../proc/intrinsics/core.js"

// Runs a call with a chosen part of the stack left, so it can end at every depth inside that call.

/** How many frames are free when the call starts: from none to more than any of them needs. */
export const MOST_FREE_FRAMES = 400

/** What this engine really throws when its stack runs out. */
export function engineOverflow(): unknown {
  const recurse = (): number => 1 + recurse()
  try {
    return recurse()
  } catch (error) {
    return error
  }
}

/** Call `run` below `frames` frames. */
function below(frames: number, run: () => void): number {
  if (frames === 0) {
    run()
    return 0
  }
  const deeper = below(frames - 1, run)
  return deeper + 1
}

function fits(frames: number): boolean {
  try {
    below(frames, () => {})
    return true
  } catch (error) {
    if (!isStackExhaustion(error)) throw error
    return false
  }
}

let lastFitting = 0

/** How many frames of `below` fit now. The engine's compiler tiers change it between calls. */
function framesThatFit(): number {
  if (lastFitting > 0 && fits(lastFitting) && !fits(lastFitting + 1)) return lastFitting
  let fitting = 0
  let over = 1
  while (fits(over)) {
    fitting = over
    over *= 2
  }
  while (over - fitting > 1) {
    const middle = Math.floor((fitting + over) / 2)
    if (fits(middle)) fitting = middle
    else over = middle
  }
  lastFitting = fitting
  return fitting
}

/** How a call ended. */
export enum CallEnd {
  RETURNED,
  OVERFLOWED,
  /** The stack ended before the call began. */
  NOT_STARTED,
}

/** Call `run` below `frames` frames, with `padding` arguments that it ignores. */
function callBelow(frames: number, padding: readonly undefined[], run: () => void): CallEnd {
  let started = false
  const start = () => {
    started = true
    run()
  }
  try {
    below(frames, () => Reflect.apply(start, undefined, padding))
    return CallEnd.RETURNED
  } catch (error) {
    if (!isStackExhaustion(error)) throw error
    return started ? CallEnd.OVERFLOWED : CallEnd.NOT_STARTED
  }
}

/** Whether `run` ran out of stack with `free` frames left. */
export function overflows(free: number, run: () => void): boolean {
  let frames = framesThatFit()
  for (;;) {
    const end = callBelow(Math.max(0, frames - free), [], run)
    if (end !== CallEnd.NOT_STARTED) return end === CallEnd.OVERFLOWED
    // The frames themselves did not fit: start higher up.
    frames -= Math.ceil(frames / 64)
  }
}

/** Arguments a call gets more at each step. They take less of the stack than the smallest frame. */
const STEP_ARGUMENTS = 2
/** More room than one small function and the calls in it need. */
const SPARE_FRAMES = 16
/** One such end alone can come from the engine, which compiled `below` since it was measured. */
const NOT_STARTED_ENDS = 4

/**
 * Call `run` with less and less of the stack left, in steps smaller than a frame, until it cannot
 * start any more. So the stack also ends inside calls that need only a single frame. `onEnd` learns
 * how each call ended. A larger function needs more `spareFrames` to return at all.
 */
export function inSmallSteps(
  run: () => void,
  onEnd: (end: CallEnd) => void,
  spareFrames = SPARE_FRAMES,
): void {
  const padding: undefined[] = []
  for (let notStarted = 0; notStarted < NOT_STARTED_ENDS;) {
    const end = callBelow(Math.max(0, framesThatFit() - spareFrames), padding, run)
    if (end === CallEnd.NOT_STARTED) notStarted++
    onEnd(end)
    for (let added = 0; added < STEP_ARGUMENTS; added++) padding.push(undefined)
  }
}
