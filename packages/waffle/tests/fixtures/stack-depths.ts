import { isStackExhaustion } from "../../core/control/stack-exhaustion.js"

// Runs a call with a chosen part of the stack left, so it can end at every depth inside that call.

/** How many frames are free when the call starts: from none to more than any of them needs. */
export const MOST_FREE_FRAMES = 400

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

/** How many frames of `below` fit now. The engine's compiler tiers change it between calls. */
function framesThatFit(): number {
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
  return fitting
}

/** Whether `run` ran out of stack with `free` frames left. */
export function overflows(free: number, run: () => void): boolean {
  let frames = framesThatFit()
  for (;;) {
    let started = false
    try {
      below(Math.max(0, frames - free), () => {
        started = true
        run()
      })
      return false
    } catch (error) {
      if (!isStackExhaustion(error)) throw error
      if (started) return true
      // The frames themselves did not fit: start higher up.
      frames -= Math.ceil(frames / 64)
    }
  }
}
