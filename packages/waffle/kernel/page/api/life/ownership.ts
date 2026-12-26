/** Whether the runtime still has its volume, and when its files can be used. */
import type { OwnerLoss } from "../../../../vfs/runtime-error.ts"
import { unlessAborted } from "../../../late/aborts.ts"
import { tell } from "../../own/callbacks.ts"
import { lostError } from "../../loss.ts"
import type { RuntimeFilesystem } from "../../types/files.ts"
import type { Page } from "../page.ts"
import { Fate, tellOfVolume } from "./volume-news.ts"

export type OwnershipApi = Pick<
  RuntimeFilesystem,
  "machineId" | "onOwnershipLost" | "ownershipLost" | "ready" | "timezone"
>

export class Ownership {
  onLost: ((loss: OwnerLoss) => void) | undefined
  private readonly end = new AbortController()
  /** Aborted by the loss, with the error that calls get from then on. */
  readonly lost = this.end.signal

  get isLost(): boolean {
    return this.lost.aborted
  }
  mustHave(): void {
    this.lost.throwIfAborted()
  }
  /** Only the first loss counts: whatever happens to the volume after it, the runtime doesn't have it any more. */
  lose(loss: OwnerLoss): void {
    if (this.isLost) return
    // The files say so before the app hears of it.
    this.end.abort(lostError(loss.message))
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
      ownership.mustHave()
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
