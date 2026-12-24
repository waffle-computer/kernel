/** A runtime whose system only starts when the test says so. */
import type { Life, Machine } from "../../../../kernel/page/api/page.ts"
import type { PageView } from "../../../../kernel/page/api/life/parking.ts"
import { createRuntime } from "../../../../kernel/page/api/start.ts"
import { LastCalls } from "../../../../kernel/page/own/last-calls.ts"
import { Supplies } from "../../../../kernel/page/own/supplies.ts"
import type { RuntimeOptions } from "../../../../runtime.ts"

/** For files that nobody's end cuts short. */
export const NO_END = new LastCalls(0)

export function startLater(options: RuntimeOptions, view?: PageView) {
  const { promise, resolve, reject } = Promise.withResolvers<Machine>()
  let life: Life | undefined
  let supplies = new Supplies()
  const runtime = createRuntime(
    options,
    (_options, _onError, ...given) => {
      ;[life, supplies] = given
      return promise
    },
    view,
  )
  // One that was over before it began asks nobody for a system.
  return { runtime, life, lastCalls: life?.lastCalls ?? NO_END, supplies, resolve, reject }
}
