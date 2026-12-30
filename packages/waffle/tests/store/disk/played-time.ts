/** The timers and the clock of a test that uses played databases. They go on only when the test lets time pass. */
import { jest } from "bun:test"

const STEP_MS = 5
/** More than an answer of the played databases needs. */
const ANSWER_TURNS = 50

export interface PlayedTime extends Disposable {
  readonly pass: (ms: number) => Promise<void>
}
/** Lets the answers come that need no time. They may set timers. */
async function answers(): Promise<void> {
  for (let i = 0; i < ANSWER_TURNS; i++) await Promise.resolve()
}
export function playTime(): PlayedTime {
  jest.useFakeTimers()
  const pass = async (ms: number): Promise<void> => {
    await answers()
    for (let at = 0; at < ms; at += STEP_MS) {
      jest.advanceTimersByTime(STEP_MS)
      await answers()
    }
  }
  return { pass, [Symbol.dispose]: () => void jest.useRealTimers() }
}
