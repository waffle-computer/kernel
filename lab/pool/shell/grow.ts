// Starts another Worker when a process is ready and no idle Worker can take it. Every live process
// needs a Worker, so a pool that cannot grow hangs on the first pipeline that is wider than it is.
import { AsyncWait } from "../kernel/async-wait.ts"
import { Kernel } from "../kernel/kernel.ts"
import { G, MAX_PROCS, MAX_WORKERS, NONE, P, PAGE_OWNER, ProcState } from "../kernel/layout.ts"

/** Runs on the page until `stop` is called. `start` makes the Worker with the given number. */
export function growOnDemand(shared: SharedArrayBuffer, size: number, start: (worker: number) => Promise<unknown>): () => number {
  const kernel = new Kernel(shared, PAGE_OWNER)
  const demand = new AsyncWait(kernel.words, G.Demand)
  let running = true
  let next = size + 1
  const waiting = () => {
    let ready = 0
    for (let slot = 0; slot < MAX_PROCS; slot++)
      if (kernel.proc(slot, P.State) === ProcState.Ready && kernel.proc(slot, P.Worker) === NONE) ready++
    return ready
  }
  void (async () => {
    while (running) {
      const seen = Atomics.load(kernel.words, G.Demand)
      const missing = Math.min(waiting(), MAX_WORKERS - next)
      await Promise.all(Array.from({ length: missing }, () => start(next++)))
      if (missing > 0) continue
      await demand.changed(seen)
    }
  })()
  return () => {
    running = false
    Atomics.add(kernel.words, G.Demand, 1)
    Atomics.notify(kernel.words, G.Demand)
    return next - 1
  }
}
