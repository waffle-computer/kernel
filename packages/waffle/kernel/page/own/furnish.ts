/**
 * What a program may ask about the page and the network, in `/etc` and among the time zones. A volume in which one of them has
 * no place still gets the others.
 */
import type { PageFiles } from "../page-files.ts"
import { unlessAborted } from "../../late/aborts.ts"
import type { AsRoot } from "./as-root.ts"
import { nameMachine } from "./machine-id.ts"
import { addNameFiles } from "./name-files.ts"
import type { Zones } from "./zones.ts"

interface Furniture {
  readonly zones: Zones
  readonly machineId: string | undefined
  readonly signal: AbortSignal
  readonly onError: (error: unknown) => void
}
/** Before the first program. It only throws when the runtime ends. */
export async function furnish(
  root: AsRoot<PageFiles>,
  { zones, machineId, signal, onError }: Furniture,
): Promise<void> {
  const put = async (work: Promise<void>): Promise<void> => {
    try {
      await unlessAborted(work, signal)
    } catch (error) {
      if (signal.aborted) throw error
      onError(error)
    }
  }
  await put(zones.open(root))
  if (machineId) await put(nameMachine(root, machineId))
  await put(addNameFiles(root))
}
