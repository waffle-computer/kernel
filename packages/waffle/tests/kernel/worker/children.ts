/** Process calls made by the test host. An unfinished Rust call must never run a second time in TypeScript. */
import { Answer, WaitHow } from "../../../kernel/core/shared-numbers.ts"
import { required } from "../../../kernel/core/starting-in-rust.ts"
import { type Kernel, WaitEvent, WaitFor } from "../core.ts"

export function signalFrom(kernel: Kernel, from: number, pid: number, signal: number): number {
  const { core } = kernel
  if (!core) return kernel.kill(pid, signal, from)
  return required({ kernel, forNotes: core }, "signal a child", (rust) =>
    rust.kill(from, pid, signal),
  )
}

/** A lost Worker must be stopped by the same core that scheduled its tasks. */
export function condemn(kernel: Kernel, worker: number): void {
  const { core } = kernel
  if (!core) return kernel.condemn(worker)
  required({ kernel, forNotes: core }, "stop a Worker", (rust) => rust.condemn(worker))
}

/** The page collects exits. A parent watching job control also asks for stops and continuations. */
export function childNews(kernel: Kernel, parent: number, events = WaitEvent.Ended) {
  const { core } = kernel
  const out = core ? undefined : new Int32Array(2)
  const exitsOnly = events === WaitEvent.Ended
  const how = (events << WaitHow.EVENTS_SHIFT) | (exitsOnly ? 0 : WaitHow.RETURNS)
  return (): readonly [pid: number, status: number] => {
    if (out) {
      const errno = kernel.wait(parent, WaitFor.Any, 0, exitsOnly, out, false, events)
      if (errno === Answer.NOT_YET) return [0, 0]
      if (errno < 0) throw new Error(`waiting for a child: ${errno}`)
      return [out[0]!, out[1]!]
    }
    const { answer, value, status } = required(
      { kernel, forNotes: core },
      "wait for a child",
      (rust) => rust.wait(parent, WaitFor.Any, 0, how),
    )
    if (answer === Answer.NOT_YET) return [0, 0]
    if (answer < 0) throw new Error(`waiting for a child: ${answer}`)
    return [value, status]
  }
}
