// Two Workers wake each other through `Atomics.waitAsync`, as an idle Worker in "idle async" waits.
import { AsyncWait } from "../kernel/async-wait.ts"

const LOST_MS = 100

export interface WakeRequest {
  readonly shared: SharedArrayBuffer
  /** 0 or 1. The word counts turns, and a Worker moves on every second one. */
  readonly side: number
  readonly seconds: number
}
export interface WakeResult {
  readonly turns: number
  /** Turns that came only after 100 ms or more: the wake-up was lost and the timer found the change. */
  readonly rescued: number
  readonly longestPauseMs: number
}

export async function play({ shared, side, seconds }: WakeRequest): Promise<WakeResult> {
  const words = new Int32Array(shared)
  const wait = new AsyncWait(words, 0)
  const end = performance.now() + seconds * 1000
  let turns = 0
  let rescued = 0
  let longestPauseMs = 0
  let last = performance.now()
  while (performance.now() < end) {
    const seen = Atomics.load(words, 0)
    if (seen % 2 !== side) {
      await wait.changed(seen)
      continue
    }
    const now = performance.now()
    longestPauseMs = Math.max(longestPauseMs, now - last)
    if (now - last >= LOST_MS) rescued++
    last = now
    turns++
    Atomics.add(words, 0, 1)
    Atomics.notify(words, 0)
  }
  return { turns, rescued, longestPauseMs: Math.round(longestPauseMs) }
}

if (typeof document === "undefined") self.onmessage = async ({ data }: MessageEvent<WakeRequest>) => self.postMessage(await play(data))
