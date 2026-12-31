import { fault } from "../../lock/changes.ts"
import { Source } from "../changes.ts"
import { FastProperty } from "./rules.ts"

/** Beside the core. The host asks whether its Worker has to stop. */
export const fastHostFaults = [
  fault(
    "asks-and-goes-on",
    FastProperty.STOPPED,
    Source.OWNER,
    "  heed(): void {\n    if (this.mutex.isRetired) this.mutex.onRetired()\n",
    "  heed(): void {\n    if (this.mutex.isRetired) return\n",
  ),
]
