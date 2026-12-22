import type { StallSetup } from "./worker.ts"

export interface StallPlan {
  readonly workers: number
  readonly rings: number
  readonly perTurn: number
  readonly pages: number
  readonly napMs: number
  readonly seconds: number
  readonly start: () => Worker
}
const LOOK_MS = 250
const STUCK_MS = 4000
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Passes the turn round for some seconds. Answers how many memories were made and whether it stopped. */
export async function stall({ workers, rings, perTurn, pages, napMs, seconds, start }: StallPlan) {
  const shared = new SharedArrayBuffer(8 * workers)
  const words = new Int32Array(shared)
  const made = () => words.subarray(0, workers).reduce((sum, value) => sum + value, 0)
  const all = Array.from({ length: workers }, start)
  const errors: string[] = []
  for (const [worker, target] of all.entries()) {
    target.onerror = (event) => errors.push(event.message)
    target.postMessage({ shared, worker, workers, perTurn, pages, rings, napMs } satisfies StallSetup)
  }
  for (let ring = 0; ring < rings; ring++) {
    Atomics.store(words, workers + ring, 1)
    Atomics.notify(words, workers + ring)
  }
  const end = performance.now() + seconds * 1000
  let last = made()
  let moved = performance.now()
  let longestMs = 0
  // A pause that is going on when the time is up gets its full chance to end.
  const goesOn = () => performance.now() < end || performance.now() - moved > 2 * LOOK_MS
  while (goesOn() && performance.now() - moved < STUCK_MS && errors.length === 0) {
    await sleep(LOOK_MS)
    const now = made()
    if (now === last) continue
    longestMs = Math.max(longestMs, performance.now() - moved)
    last = now
    moved = performance.now()
  }
  const stuck = performance.now() - moved >= STUCK_MS
  for (const worker of all) worker.terminate()
  return { workers, rings, perTurn, pages, napMs, memories: last, stuck, longestPauseMs: Math.round(longestMs), errors: errors.slice(0, 2) }
}
