/** Starts the system with its Workers for a runtime. Only the page's first need of it loads this file. */
import type { RuntimeOptions } from "../../../runtime.ts"
import { type OwnerLoss, OwnerLossReason, VfsError } from "../../../vfs/runtime-error.ts"
import { VfsErrorCode } from "../../../vfs/shared/error-code.ts"
import { addedTo } from "../../core-install.ts"
import { SystemImage } from "../../late/system-image.ts"
import { nameMachine } from "../api/life/machine-id.ts"
import { Zones } from "../api/life/zones.ts"
import type { Life, Machine } from "../api/page.ts"
import type { WorkerSources } from "../sources.ts"
import { System, type SystemOptions } from "../system.ts"
import { unlessAborted } from "./aborts.ts"
import { PageStore } from "./store.ts"

/** `sources` are the Workers that are not the usual ones. */
export async function startMachine(
  _options: RuntimeOptions,
  onError: (error: unknown) => void,
  life: Life,
  sources?: Partial<WorkerSources>,
): Promise<Machine> {
  const zones = new Zones(life.plan.timezone)
  const system = await boot({ supplier: zones, sources }, onError, life)
  const { kernel, files } = system
  await furnish(system, zones, onError, life)
  // Worker 1 compiles it and tells the others. A failure isn't kept, so the next start asks again.
  const prepared = new Map<number, Promise<unknown>>()
  const prepare = (module: number): Promise<unknown> => {
    const known = prepared.get(module)
    if (known) return known
    const work = system.call("preload", [[system.image.entries[module]!.name]])
    prepared.set(module, work)
    work.catch(() => prepared.delete(module))
    return work
  }
  return {
    kernel,
    files,
    image: new SystemImage(system.image),
    watches: () => addedTo(kernel).watches,
    prepare,
    // Whoever has lost the volume was told of it, and has nothing left to save.
    stop: async () => (await system.stop()) || system.loss !== undefined,
  }
}
async function boot(
  given: Pick<SystemOptions, "sources" | "supplier">,
  onError: (error: unknown) => void,
  { plan, ownership, tellStage, memory, signal }: Life,
): Promise<System> {
  try {
    return await System.boot({
      ...given,
      volume: plan.volume,
      patience: plan,
      saveLimitMs: plan.shutdownTimeoutMs,
      tellStage,
      signal,
      counted: memory,
      onLost: (loss) => ownership.lose(loss),
      onError,
      onNeedsReload: onError,
    })
  } catch (error) {
    const loss = lossIn(error)
    if (loss) ownership.lose(loss)
    throw error
  }
}
/** What a program may ask about the page. A volume that has no room for it is still of use, so that ends no start. */
async function furnish(
  system: System,
  zones: Zones,
  onError: (error: unknown) => void,
  { plan, signal }: Life,
): Promise<void> {
  const { files } = system
  const { machineId } = plan
  try {
    await unlessAborted(zones.open(files), signal)
    if (machineId) await unlessAborted(nameMachine(new PageStore(files), machineId), signal)
  } catch (error) {
    if (!signal.aborted) return onError(error)
    await system.stop()
    throw error
  }
}
/** The site's data was cleared before the start was over, so this page never had its files. */
const lossIn = (error: unknown): OwnerLoss | undefined =>
  error instanceof VfsError && error.code === VfsErrorCode.OwnerLost
    ? { reason: OwnerLossReason.StorageLost, message: error.message }
    : undefined
