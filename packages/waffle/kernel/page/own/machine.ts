/**
 * Starts the system with its Workers for a runtime. Only the page's first need of it loads this file. It brings the page's side of a
 * started system with it, because every start needs both: as two downloads, what they share would come in many small files.
 *
 * What is loaded only once a system runs, and shares much with this file, exports `startMachine` too, though nobody takes it
 * from there. A build cuts out what two downloads share, and a browser that loads six files at a time then has small ones in front
 * of the large ones. With that line the start stays whole. It costs nothing, because all of this has come by then.
 */
import { type OwnerLoss, OwnerLossReason, VfsError } from "../../../vfs/runtime-error.ts"
import { VfsErrorCode } from "../../../vfs/shared/error-code.ts"
import { addedTo } from "../../core-install.ts"
import { kernelLayout, MEMORY_SHARE, PAGE } from "../../core.ts"
import type { Supplier } from "../../late/pending.ts"
import { SystemImage } from "../../late/system-image.ts"
import { packedProblem } from "../../worker/packed.ts"
import type { LifePlan } from "../api/life/options.ts"
import type { Life, Machine, StartMachine } from "../api/page.ts"
import type { Patience } from "../disk-messages.ts"
import { lostError } from "../loss.ts"
import { NeedsReload } from "../needs-reload.ts"
import { System, type SystemOptions } from "../system.ts"
import { AsRoot } from "./as-root.ts"
import { furnish } from "./furnish.ts"
import { LostChanges } from "./lost-changes.ts"
import type { Supplies } from "./supplies.ts"
import { Zones } from "./zones.ts"

export { furnished } from "./furnished.ts"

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
  const supplier: Supplier = {
    contents: supplies.contents,
    name: async (path, signal) => {
      await zones.name(path)
      await supplies.name(path, signal)
    },
    look: supplies.look,
  }
  const system = await boot({ ...around, supplier }, onError, life)
  const { kernel, files } = system
  const { plan, signal } = life
  let lostChanges: LostChanges | undefined
  try {
    // Before this page changes anything itself.
    lostChanges = lostChangesOf(system, life, onError)
    await furnish(new AsRoot(files), { zones, machineId: plan.machineId, signal, onError })
  } catch (error) {
    lostChanges?.end()
    await system.stop().catch(onError)
    throw error
  }
  return {
    kernel,
    files,
    core: system.core,
    image: new SystemImage(system.image),
    watches: () => addedTo(kernel).watches,
    bring: (...file) => system.pending.bringContents(...file),
    compileAhead: (path) => system.compileAhead(path),
    placeCopies: (...given) => system.forkFiles.place(...given),
    packedProblem,
    lostChanges,
    stop: async () => {
      lostChanges?.end()
      // Whoever has lost the volume was told of it, and has nothing left to save.
      return (await system.stop()) || system.loss !== undefined
    },
  }
}
/** Only a saved volume can have less than its last page. */
function lostChangesOf(
  { files, found }: System,
  { name: life, plan: { volume } }: Life,
  onError: (error: unknown) => void,
): LostChanges | undefined {
  if (!found || volume === undefined) return undefined
  return new LostChanges({ files, found, volume, life, onError })
}
async function boot(
  given: Surroundings & Pick<SystemOptions, "supplier">,
  onError: (error: unknown) => void,
  { name, plan, ownership, tellStage, memory, signal, lastCalls, makeWorker }: Life,
): Promise<System> {
  try {
    return await System.boot({
      ...given,
      name,
      volume: plan.volume,
      ...placesOf(plan),
      patience: patienceIn(plan),
      saveLimitMs: plan.shutdownTimeoutMs,
      lastCalls,
      tellStage,
      signal,
      makeWorker,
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
/** The disk Worker gets a copy of it, and the plan's signal can't be copied. */
const patienceIn = ({ onBusy, reloadGraceMs, handoffTimeoutMs }: Patience): Patience => ({
  onBusy,
  reloadGraceMs,
  handoffTimeoutMs,
})
/** Chromium gives an old page no Workers that could have its volume. */
const lostBy = ({ message }: NeedsReload): VfsError => lostError(message)
/** The site's data was cleared before the start was over, so this page never had its files. */
const lossIn = (error: unknown): OwnerLoss | undefined =>
  error instanceof VfsError && error.code === VfsErrorCode.OwnerLost
    ? { reason: OwnerLossReason.StorageLost, message: error.message }
    : undefined
