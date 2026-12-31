/** Faults in the TypeScript with which the page buries a Worker. */
import { fault, Source } from "../../lock/changes.ts"
import { LockProperty } from "../../lock/properties.ts"

export const openFileHostFaults = [
  fault(
    "buried-before-it-is-gone",
    LockProperty.ALONE,
    Source.BURIAL,
    "    await gone\n    return this.bury(number, started, undefined)\n",
    "    return this.bury(number, started, undefined)\n",
  ),
]
