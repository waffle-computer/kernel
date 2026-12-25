/** Starts the system with its Workers for a runtime. Only the page's first need of it loads this file. */
import { OPFS_VFS, type OwnerLoss, OwnerLossReason, VfsError } from "../../../vfs/runtime-error.ts"
import { VfsErrorCode } from "../../../vfs/shared/error-code.ts"
import { addedTo } from "../../core-install.ts"
import { kernelLayout, MEMORY_SHARE, PAGE } from "../../core.ts"
import { SystemImage } from "../../late/system-image.ts"
import type { LifePlan } from "../api/life/options.ts"
import type { Life, Machine, StartMachine } from "../api/page.ts"
import type { Patience } from "../disk-messages.ts"
import { NeedsReload } from "../needs-reload.ts"
import { System, type SystemOptions } from "../system.ts"
import { unlessAborted } from "./aborts.ts"
import { AsRoot } from "./as-root.ts"
import { nameMachine } from "./machine-id.ts"
import { addNameFiles } from "./name-files.ts"
import type { Supplies } from "./supplies.ts"
import { Zones } from "./zones.ts"

/** What a system finds where it runs. A page's server has all that is not given. */
type Surroundings = Pick<SystemOptions, "sources" | "locks" | "firstPrograms" | "forkTool">

export const startMachine: StartMachine = ({ workers }, ...rest) =>
  startSystem({ sources: workers }, ...rest)

/** The same wherever the runtime is. */
export async function startSystem(
  around: Surroundings,
  onError: (error: unknown) => void,
  life: Life,
  supplies: Supplies,
): Promise<Machine> {
  const zones = new Zones(life.plan.timezone, supplies)
  const supplier = { name: zones.name, contents: supplies.contents }
  const system = await boot({ ...around, supplier }, onError, life)
  const { kernel, files } = system
  await furnish(system, zones, onError, life)
  return {
    kernel,
    files,
    image: new SystemImage(system.image),
    watches: () => addedTo(kernel).watches,
    bring: (...file) => system.pending.bringContents(...file),
    // Whoever has lost the volume was told of it, and has nothing left to save.
    stop: async () => (await system.stop()) || system.loss !== undefined,
  }
}
async function boot(
  given: Surroundings & Pick<SystemOptions, "supplier">,
  onError: (error: unknown) => void,
  { plan, ownership, tellStage, memory, signal, lastCalls }: Life,
): Promise<System> {
  try {
    return await System.boot({
      ...given,
      volume: plan.volume,
      ...placesOf(plan),
      patience: patienceIn(plan),
      saveLimitMs: plan.shutdownTimeoutMs,
      lastCalls,
      tellStage,
      signal,
      counted: memory,
      onLost: (loss) => ownership.lose(loss),
      onError,
      onNeedsReload: onError,
    })
  } catch (cause) {
    const error = plan.volume !== undefined && cause instanceof NeedsReload ? lostBy(cause) : cause
    const loss = lossIn(error)
    if (loss) ownership.lose(loss)
    throw error
  }
}
/**
 * What a disk Worker keeps of the files in memory, so that they get as much as the budget says. Beside a saved volume, a part
 * of the cache is for them in any case.
 */
function placesOf({
  volume,
  mounts: { budgetBytes },
}: LifePlan): Pick<SystemOptions, "memoryPlaces"> {
  if (budgetBytes === undefined) return {}
  const cached = volume === undefined ? 0 : Math.floor(kernelLayout().pages * MEMORY_SHARE)
  return { memoryPlaces: Math.max(0, Math.floor(budgetBytes / PAGE) - cached) }
}
/** What a program may ask about the page and the network. A volume that has no room for it is still of use, so that ends no start. */
async function furnish(
  system: System,
  zones: Zones,
  onError: (error: unknown) => void,
  { plan, signal }: Life,
): Promise<void> {
  const { machineId } = plan
  const root = new AsRoot(system.files)
  try {
    await unlessAborted(zones.open(root), signal)
    if (machineId) await unlessAborted(nameMachine(root, machineId), signal)
    await unlessAborted(addNameFiles(root), signal)
  } catch (error) {
    if (!signal.aborted) return onError(error)
    await system.stop().catch(onError)
    throw error
  }
}
/** The disk Worker gets a copy of it, and the plan's signal can't be copied. */
const patienceIn = ({ onBusy, reloadGraceMs, handoffTimeoutMs }: Patience): Patience => ({
  onBusy,
  reloadGraceMs,
  handoffTimeoutMs,
})
/** Chromium gives an old page no Workers that could have its volume. */
const lostBy = ({ message }: NeedsReload): VfsError =>
  new VfsError(VfsErrorCode.OwnerLost, OPFS_VFS, message)
/** The site's data was cleared before the start was over, so this page never had its files. */
const lossIn = (error: unknown): OwnerLoss | undefined =>
  error instanceof VfsError && error.code === VfsErrorCode.OwnerLost
    ? { reason: OwnerLossReason.StorageLost, message: error.message }
    : undefined
