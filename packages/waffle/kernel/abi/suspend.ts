/** The one import of a Worker that suspends. Firefox pays for each instance that imports it directly. */
import { suspended } from "./gate.ts"

type Enter = () => void
type Work = () => number | Promise<number>
interface Waiter {
  readonly wait: WebAssembly.ImportValue
  /** The very next call of wait takes this work, before any other stack runs. */
  handOver(enter: Enter | undefined, work: Work): void
}
type Suspending = new (fn: Work) => WebAssembly.ImportValue

export function newWaiter(Suspend: Suspending): Waiter {
  let handed: Work = nothing
  const owner = new WebAssembly.Global({ value: "externref", mutable: true }, null)
  const call = new Suspend(() => {
    const work = handed
    handed = nothing
    return work()
  })
  return {
    wait: suspended(call, owner),
    handOver(enter, work) {
      // A stack overflow may have cut off the last handover before Wasm took its owner.
      if (enter || handed !== nothing) owner.value = enter ?? null
      handed = work
    },
  }
}
function nothing(): never {
  throw new Error("nothing was handed over to wait for")
}
