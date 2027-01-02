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
import { PAGE } from "../../tables/store.ts"
import type { Supplier } from "../../late/pending.ts"
import { SystemImage } from "../../late/system-image.ts"
import { packedProblem } from "../../worker/packed.ts"
import type { LifePlan } from "../api/life/options.ts"
import type { Life, Machine, StartMachine } from "../api/page.ts"
import type { Patience } from "../disk-messages.ts"
import { lostError } from "../loss.ts"
import { OtherLocks } from "../needs-reload.ts"
import { coreIn, System, type SystemOptions } from "../system.ts"
import { AsRoot } from "./as-root.ts"
import { furnish } from "./furnish.ts"
import { LostChanges } from "./lost-changes.ts"
import type { Supplies } from "./supplies.ts"
import { Zones } from "./zones.ts"

export { furnished } from "./furnished.ts"

/** What a system finds where it runs. */
type Surroundings = Pick<SystemOptions, "core" | "sources" | "locks" | "firstPrograms" | "workers">

export const startMachine: StartMachine = (_options, onError, life, supplies) =>
  startSystem(
    { sources: life.plan.sources, core: coreIn(life.plan.sources) },
    onError,
    life,
    supplies,
  )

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
    await system.stopFailedStart()
    throw error
  }
  return {
    kernel,
    files,
    core: system.core,
    image: new SystemImage(system.image),
    bring: (...file) => system.pending.bringContents(...file),
    serveGraphics: (desk) => void (system.desk = desk),
    dropGraphics: (worker, gone) => system.dropGraphics(worker, gone),
    openLanes: () => system.openLanes(),
    compiler: "document" in globalThis ? system.compiler : undefined,
    compileAhead: (program) => system.compileAhead(program),
    placeCopies: (...given) => system.forkFiles.place(...given),
    offerBytes: (...given) => system.programBytes.offer(...given),
    remember: (program) => system.remembered?.note([program]),
    packedProblem,
    lostChanges,
    stop: () => stopSystem(system, lostChanges),
  }
}
/** True, or why something isn't saved. */
export async function stopSystem(
  system: Pick<System, "stop" | "loss" | "saveFailure">,
  lostChanges: Pick<LostChanges, "end" | "back"> | undefined,
): Promise<true | string> {
  lostChanges?.end()
  // A hidden page may have noted bytes of a mapped file that were saved since. No time of the volume says so to the next page.
  const isSaved = await system.stop(() => lostChanges?.back())
  // Whoever has lost the volume was told of it, and has nothing left to save.
  return isSaved || system.loss !== undefined || system.saveFailure
}
/** Only a saved volume can have less than its last page. */
function lostChangesOf(
  { files, found }: System,
  { name: life, plan: { volume }, ownership: { lost: told } }: Life,
  onError: (error: unknown) => void,
): LostChanges | undefined {
  if (!found || volume === undefined) return undefined
  return new LostChanges({ files, found, volume, life, told, onError })
}
async function boot(
  given: Surroundings & Pick<SystemOptions, "supplier">,
  onError: (error: unknown) => void,
  {
    name,
    plan,
    ownership,
    tellStage,
    memory,
    signal,
    lastCalls,
    makeWorker,
    getModule,
    getManifest,
    onBroken,
  }: Life,
): Promise<System> {
  try {
    return await System.boot({
      ...given,
      name,
      volume: plan.volume,
      ...memoryOf(plan),
      patience: patienceIn(plan),
      saveLimitMs: plan.shutdownTimeoutMs,
      lastCalls,
      tellStage,
      signal,
      makeWorker,
      getModule,
      getManifest,
      counted: memory,
      onLost: (loss) => ownership.lose(loss),
      onError,
      onBroken,
      onNeedsReload: onError,
    })
  } catch (cause) {
    const error = plan.volume !== undefined && cause instanceof OtherLocks ? lostBy(cause) : cause
    const loss = lossIn(error)
    if (loss) ownership.lose(loss)
    throw error
  }
}
/** What all files in memory may have together, when somebody has said it. */
function memoryOf({ mounts: { budgetBytes } }: LifePlan): Pick<SystemOptions, "memoryPages"> {
  return budgetBytes === undefined ? {} : { memoryPages: Math.floor(budgetBytes / PAGE) }
}
/** The disk Worker gets a copy of it, and the plan's signal can't be copied. */
const patienceIn = ({ onBusy, reloadGraceMs, handoffTimeoutMs }: Patience): Patience => ({
  onBusy,
  reloadGraceMs,
  handoffTimeoutMs,
})
/** Chromium gives an old page no Workers that could have its volume. */
const lostBy = ({ message }: OtherLocks): VfsError => lostError(message)
/** The site's data was cleared before the start was over, so this page never had its files. */
const lossIn = (error: unknown): OwnerLoss | undefined =>
  error instanceof VfsError && error.code === VfsErrorCode.OwnerLost
    ? { reason: OwnerLossReason.StorageLost, message: error.message }
    : undefined
