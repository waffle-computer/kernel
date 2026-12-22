import type { ContextKey } from "../../vfs/types.js"
import { bootClock, type BootClock } from "../../core/control/boot-clock.js"
import { controlStore } from "../control.js"
import {
  bindMainCpuSlot,
  bindSecondaryCpuSlot,
  foldImageCpuSlot,
  type FoldImageCpuSlotHooks,
  type HeldCharge,
} from "../directory/cpu-time.js"
import {
  directoryState,
  isCollectedProcess,
  peekDirectoryProcess,
  type DirectoryHandle,
} from "../directory.js"
import { readOutcome } from "../outcome.js"
import type { OwnerImage, OwnerRoot } from "./spawn.js"

/**
 * The last running stretches of images stopped before the owner's clock was final, each with the
 * instant of its stop. A process's usage is final once its stretches are charged.
 */
export class HeldCharges {
  #charges?: HeldCharge[]

  /** The owner's clock may be corrected from now until `settle`. */
  begin(): void {
    this.#charges = []
  }

  /** Takes a charge, or undefined while the owner's clock is final. */
  get hold(): ((charge: HeldCharge) => void) | undefined {
    const charges = this.#charges
    return charges && ((charge) => void charges.push(charge))
  }

  get pending(): boolean {
    return this.#charges !== undefined && this.#charges.length > 0
  }

  settle(correctionNs: bigint): void {
    const charges = this.#charges ?? []
    this.#charges = undefined
    for (const charge of charges) charge(correctionNs)
  }
}

/**
 * Bind `handle`'s main CPU ping-pong slot and return the owner's one-shot finalizer.
 * Folding is gated on the bound `gen`, so a late `RETIRE_IMAGE` from a superseded `exec`
 * predecessor is a guaranteed no-op.
 */
export function imageCharge(
  handle: DirectoryHandle,
  clock: BootClock = bootClock,
  hooks?: FoldImageCpuSlotHooks,
  held?: HeldCharges,
): () => void {
  const bound = bindMainCpuSlot(handle, clock.sinceBoot(), held?.hold)
  let charged = false
  return () => {
    if (charged) return
    charged = true
    foldImageCpuSlot(handle, bound, clock.sinceBoot(), hooks, held?.hold)
  }
}

/**
 * Bind a `FREE` secondary CPU pool slot for a secondary thread of `handle` and return the
 * owner's one-shot finalizer.
 */
export function secondaryImageCharge(
  handle: DirectoryHandle,
  logicalPid: number,
  publicTid: number,
  poolIndex: number,
  clock: BootClock = bootClock,
  hooks?: FoldImageCpuSlotHooks,
  held?: HeldCharges,
): () => void {
  const bound = bindSecondaryCpuSlot(handle, logicalPid, publicTid, poolIndex, clock.sinceBoot())
  let charged = false
  return () => {
    if (charged) return
    charged = true
    foldImageCpuSlot(handle, bound, clock.sinceBoot(), hooks, held?.hold)
  }
}

function isKilledTypedSibling(
  image: OwnerImage,
  leaderPid: number,
  cache: Map<number, boolean>,
): boolean {
  const execPid = image.handle.pid
  const cached = cache.get(execPid)
  if (cached !== undefined) return cached
  let killed = false
  try {
    const state = directoryState(image.handle)
    killed =
      state.processKind === "thread" &&
      state.processIdentity.pid === leaderPid &&
      readOutcome(state.signals.outcome) !== null
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
  }
  cache.set(execPid, killed)
  return killed
}

/**
 * Fold every registered image (main and secondary threads) on `pid`, plus every registered
 * image on any sibling `processKind: "thread"` row of logical leader `pid` whose outcome is
 * already selected. Leaves surviving running typed threads (`outcome === null`) untouched.
 */
export function chargeProcessUsage(
  root: OwnerRoot,
  pid: number,
  images: Iterable<OwnerImage>,
): void {
  const siblingKilled = new Map<number, boolean>()
  for (const image of images) {
    if (image.root !== root) continue
    if (image.handle.pid === pid || isKilledTypedSibling(image, pid, siblingKilled)) {
      image.lane.chargeUsage?.()
      image.lane.chargeUsage = undefined
    }
  }
}

export function publishControllingTty(
  directory: SharedArrayBuffer,
  pid: number,
  slot: number | undefined,
): void {
  const row = peekDirectoryProcess(directory, pid)
  if (!row) return
  try {
    controlStore(row.controllingTty, 0, slot === undefined ? 0 : slot + 1)
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
  }
}

/** The root's row names the filesystem context its image runs in, as a spawn's row does. */
export function bindRootContext(
  directory: SharedArrayBuffer,
  slot: number,
  pid: number,
  contextKey: ContextKey,
): void {
  try {
    controlStore(directoryState({ directory, slot, pid }).context, 0, contextKey)
  } catch (error) {
    // A root that is already gone has nothing to show.
    if (!isCollectedProcess(error)) throw error
  }
}
