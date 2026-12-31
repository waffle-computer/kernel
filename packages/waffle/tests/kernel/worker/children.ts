/** Process calls made by the test host. An unfinished call is no answer. */
import { expect } from "bun:test"
import { Answer } from "../../../kernel/core/shared-numbers.ts"
import { required } from "../../../kernel/core/starting-in-rust.ts"
import type { Scheduler } from "../../../kernel/core/host/scheduler.ts"
import { selectedCore } from "../host-reply.ts"
import { WaitHow, WaitEvent, WaitFor } from "../../../kernel/tables/process.ts"

export function signalFrom(kernel: Scheduler, from: number, pid: number, signal: number): void {
  const core = selectedCore(kernel)
  expect(pid).toBeGreaterThan(0)
  const result = required({ kernel, forNotes: core }, "signal a child", (rust) =>
    rust.kill(from, pid, signal),
  )
  expect(result).toBe(0)
}

/** A lost Worker is stopped by the core that scheduled its tasks. */
export function condemn(kernel: Scheduler, worker: number): void {
  const core = selectedCore(kernel)
  expect(
    required({ kernel, forNotes: core }, "stop a Worker", (rust) => rust.condemn(worker)),
  ).toBe(true)
}

/** The page collects exits. A parent watching job control also asks for stops and continuations. */
export function childNews(kernel: Scheduler, parent: number, events = WaitEvent.Ended) {
  const core = selectedCore(kernel)
  const exitsOnly = events === WaitEvent.Ended
  const how = (events << WaitHow.EVENTS_SHIFT) | (exitsOnly ? 0 : WaitHow.RETURNS)
  return (): readonly [pid: number, status: number] => {
    const { answer, value, status } = required(
      { kernel, forNotes: core },
      "wait for a child",
      (rust) => rust.wait(parent, WaitFor.Any, 0, how),
    )
    if (exitsOnly && answer === Answer.NOT_YET) return [0, 0]
    expect(answer).toBe(Answer.DONE)
    if (exitsOnly || status !== 0) expect(value).toBeGreaterThan(0)
    else expect(value).toBeGreaterThanOrEqual(0)
    return [value, status]
  }
}
