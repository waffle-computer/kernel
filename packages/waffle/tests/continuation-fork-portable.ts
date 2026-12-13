import { installContinuationHooks } from "../browser/process-broker/continuation/hooks.js"
import {
  assertContinuationSuccess,
  CONTINUATION_DEADLINE_MS,
  CONTINUATION_PATH,
  type ContinuationCase,
  withContinuation,
} from "./continuation-fork-cases.js"

export const portableNames = [
  "pipe-compute",
  "private-copy",
  "descendant",
  "serial-32",
  "jump-both",
  "jump-then-fork",
  "arena-growth",
  "deep-replay",
  "exec-and-exit",
  "activate-once",
  "hooks",
  "callback-raise",
  "signals",
  "clean-child",
  "restart",
  "fd-table",
  "namespace",
  "locks",
  "socket",
  "fifo",
  "host-binding",
] as const

export function portableInput(name: string) {
  return name === "host-binding" ? "bound" : undefined
}

export const portableCases: readonly ContinuationCase[] = portableNames.map((name) => ({
  name,
  async run(host) {
    const input = portableInput(name)
    const result = await withContinuation(host, async (runtime) => {
      const uninstall = await installContinuationHooks(runtime, {})
      return runtime
        .run(CONTINUATION_PATH, [name], {
          deadlineMs: CONTINUATION_DEADLINE_MS,
          stdin: input === undefined ? undefined : new TextEncoder().encode(input),
        })
        .finally(uninstall)
    })
    assertContinuationSuccess(name, result)
  },
}))
