import { installContinuationHooks } from "../browser/process-broker/continuation/hooks.js"
import { Signal } from "../proc/types.js"
import { bytes, declareSharedMemoryPlatform } from "../memory/reservations.js"
import { ChargeState } from "../memory/shared-guest.js"
import type { Runtime } from "../runtime.js"
import {
  assertContinuationSuccess,
  CONTINUATION_DEADLINE_MS,
  CONTINUATION_PATH,
  type ContinuationCase,
  type ContinuationHost,
  withContinuation,
} from "./continuation-fork-cases.js"

export const THREADED_GUEST = "continuation-threaded"
export const threadedPortable = [
  "exit-direct",
  "exit-indirect",
  "exit-main-direct",
  "exit-main-indirect",
  "main-direct",
  "main-indirect",
  "pthread-direct",
  "pthread-indirect",
  "handlers",
  "contention",
  "creation",
  "detached",
  "compete",
  "pending",
  "futex",
  "filter",
  "filter-pipe",
  "demux",
  "demux-pipe",
  "cancel",
  "semaphores",
  "full-table",
]

const MIB = 1024 * 1024
const REFUSAL = "no-room"
const DEFERRED = "deferred"
const EXIT_REFUSAL = "exit-refused"
const buffered = [
  "return",
  "return-failed",
  "exit-child",
  "exit-main-child",
  "exit-failed",
  "exit-cleanup",
  "exit-cleanup-return",
  "exit-tsd",
  "exit-tsd-return",
]
const commands = threadedPortable.concat(
  buffered,
  "exit-prepare",
  "restricted",
  DEFERRED,
  REFUSAL,
  EXIT_REFUSAL,
)
const expectsRefusal = (name: string) => name === REFUSAL || name === EXIT_REFUSAL
export function threadedHost(host: ContinuationHost): ContinuationHost {
  const guest = host.fixtures[THREADED_GUEST]!
  return { ...host, source: guest.bytes, prepared: guest.receipt }
}
export const threadedCases: readonly ContinuationCase[] = commands.map((name) => ({
  name: "threaded " + name,
  freshPage: expectsRefusal(name),
  async run(host) {
    const sharedMemory = expectsRefusal(name)
      ? declareSharedMemoryPlatform({
          kind: "bounded",
          budgetBytes: bytes(48 * MIB),
          counts: { fixedBuffer: false, sharedMemory: true, privateMemory: false },
        })
      : undefined
    let completed: Runtime | undefined
    const result = await withContinuation(
      threadedHost(host),
      async (runtime) => {
        completed = runtime
        const uninstall =
          name === DEFERRED
            ? await installContinuationHooks(runtime, { reserveSignal: Signal.SIGUSR1 })
            : undefined
        const result = await runtime
          .run(CONTINUATION_PATH, [name], {
            deadlineMs: CONTINUATION_DEADLINE_MS,
          })
          .finally(uninstall)
        if (sharedMemory) {
          const backings = runtime.sharedMemory
            .snapshot()
            .holders.filter(({ shape }) => shape.kind === "shared-guest")
          if (backings.length > 1 || backings.some(({ state }) => state === ChargeState.Debt))
            throw new Error("refused child left a shared reservation")
        }
        return result
      },
      { sharedMemory },
    )
    const retired = completed!.sharedMemory.snapshot()
    if (retired.sharedGuests.some(({ phase }) => phase === ChargeState.Debt))
      throw new Error("unproved shared guest retirement")
    assertContinuationSuccess(buffered.includes(name) ? "buffered " + name : name, result)
  },
}))
