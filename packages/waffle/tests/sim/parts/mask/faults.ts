import { ThreadProperty } from "../../engine.ts"
import { fault } from "../../lock/changes.ts"
import { Source } from "../changes.ts"

/** Beside the core. The host sleeps between two tries of a call. */
export const maskHostFaults = [
  fault(
    "slept-without-a-second-look",
    ThreadProperty.PROGRESS,
    Source.TABLES,
    "  sleep(kernel.words, wakeWordOf(kernel), seen, limitMs)\n",
    "  sleep(kernel.words, wakeWordOf(kernel), timesCalled(kernel), limitMs)\n",
  ),
]
