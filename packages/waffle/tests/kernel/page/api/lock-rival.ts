/** Takes the lock and gives it back all the time, as busy programs and the disk do. A page finds it taken between any two steps then. */
import { Kernel, type KernelLayout } from "../../core.ts"

export interface Rivalry {
  readonly memory: SharedArrayBuffer
  readonly at: KernelLayout
  /** One word, a `Turn`: the rival says when it is on, and the test when it is over. */
  readonly state: Int32Array
}
export const Turn = { NOT_YET: 0, ON: 1, OVER: 2 } as const
/** No Worker of the test has this number. */
const RIVAL = 7
/** Tries of a loop that does nothing. That is about as long as a change of a program's tables. */
const HELD = 300
const FREE = 100

const pass = (count: number): void => {
  for (let i = 0; i < count; i++) Atomics.pause()
}
addEventListener("message", ({ data: { memory, at, state } }: MessageEvent<Rivalry>) => {
  const { mutex } = new Kernel(memory, at, RIVAL)
  Atomics.store(state, 0, Turn.ON)
  Atomics.notify(state, 0)
  while (Atomics.load(state, 0) === Turn.ON) {
    mutex.take()
    pass(HELD)
    mutex.drop()
    pass(FREE)
  }
})
