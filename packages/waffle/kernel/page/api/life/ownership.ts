/** Whether the runtime still has its volume, and when its files can be used. */
import type { OwnerLoss } from "../../../../vfs/runtime-error.ts"
import { unlessAborted } from "../../../late/aborts.ts"
import { tell } from "../../own/callbacks.ts"
import type { RuntimeFilesystem } from "../../types/files.ts"
import type { Page } from "../page.ts"
import { Fate, tellOfVolume } from "./volume-news.ts"

export type OwnershipApi = Pick<
  RuntimeFilesystem,
  "machineId" | "onOwnershipLost" | "ownershipLost" | "ready" | "timezone"
>

export class Ownership {
  onLost: ((loss: OwnerLoss) => void) | undefined
  isLost = false

  /** Only the first loss counts: whatever happens to the volume after it, the runtime doesn't have it any more. */
  lose(loss: OwnerLoss): void {
    if (this.isLost) return
    this.isLost = true
    if (this.onLost) tell(this.onLost, loss)
    tellOfVolume({ fate: Fate.Lost, loss })
  }
}
export function ownershipOf({ ending, started, life }: Page): OwnershipApi {
  const { ownership, plan } = life
  return {
    ready: async (signal) => {
      ending.mustGoOn()
      await unlessAborted(started, signal)
    },
    get onOwnershipLost() {
      return ownership.onLost
    },
    set onOwnershipLost(listener) {
      ownership.onLost = listener
    },
    get ownershipLost() {
      return ownership.isLost
    },
    machineId: plan.machineId,
    timezone: plan.timezone,
  }
}
