/** Takes the lock and gives it back all the time, as busy programs and the disk do. A page finds it taken between any two steps then. */
import { addedTo } from "../../../../kernel/core-install.ts"
import { Kernel, type KernelLayout } from "../../core.ts"
import { LockKeeper } from "../../lock-keeper.ts"

export interface Rivalry {
  readonly memory: SharedArrayBuffer
  readonly at: KernelLayout
  /** One word, a `Turn`: the rival says when it is on, and the test when it is over. */
  readonly state: Int32Array
}
export const Turn = { NOT_YET: 0, ON: 1, OVER: 2 } as const
/** No Worker of the test has this number. */
const RIVAL = 7
/** The page finds the lock free for so long, and then taken for so long. A change of the tables takes about as long. */
const FREE_MS = 0.02
const HELD_MS = 0.05

function pass(ms: number): void {
  const end = performance.now() + ms
  while (performance.now() < end);
}
addEventListener("message", ({ data: { memory, at, state } }: MessageEvent<Rivalry>) => {
  const kernel = new Kernel(memory, at, RIVAL)
  // Whoever gives the lock back carries out what the page has asked for meanwhile. For terminals it needs their part of the kernel.
  addedTo(kernel)
  const lock = new LockKeeper(kernel, RIVAL)
  Atomics.store(state, 0, Turn.ON)
  Atomics.notify(state, 0)
  while (Atomics.load(state, 0) === Turn.ON) {
    // Not `take`, which goes to sleep: it has to have the lock the moment that the page gives it back.
    if (!lock.tryTake()) continue
    pass(HELD_MS)
    lock.drop()
    pass(FREE_MS)
  }
})
