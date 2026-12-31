import { ThreadProperty } from "../../engine.ts"
import { fault, Source } from "../../lock/changes.ts"

/** Beside the core. The process is gone, but its Worker number stays taken. */
export const fifoHostFaults = [
  fault(
    "fifo-recovery-never-finishes",
    ThreadProperty.PROGRESS,
    Source.BURIAL,
    "    await kernel.revive(number, this.isPointless)\n",
    "    await new Promise(() => {})\n",
  ),
]
