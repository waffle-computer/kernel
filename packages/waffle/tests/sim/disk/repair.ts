import type { Mutant, Suite } from "../engine.ts"
import type { DiskInput } from "./scenario.ts"
import { diskFile } from "./sources.ts"
import { orderSuite, tornSuites } from "./suite.ts"

/**
 * No fault but the repair of one that the volume has: a new volume whose first tab ended before its first flush does not
 * open after a power cut takes the last four flushes. Where nothing lies behind the newest record, it takes one flush more
 * until that is on the disk for certain, because the first flush of this mount may be the first one that covers it.
 *
 * When the volume is repaired, the build says that it cannot find this text. Then this file goes, and the old text becomes a
 * fault in `mutants.ts` that the last case of `new-volume.sim.ts` has to find.
 */
export const repair: Mutant = {
  name: "only-record-waits-one-flush-longer",
  file: diskFile("root.ts"),
  find: "leadsToSame(newest, words) ? APART : NEVER",
  replace: "leadsToSame(newest, words) ? APART + (older ? 0 : 1) : NEVER",
}

/** Planted faults are for the volume as it is, so these have none. */
const withRepair = (suite: Suite<DiskInput>): Suite<DiskInput> => ({
  ...suite,
  name: `${suite.name}-repaired`,
  mutants: [],
  prepare: () => suite.prepare(repair),
})

/** For hours of seeds. About one of 2,000 meets the fault in the volume as it is, and a long run would end there every time. */
export const repairedSuites: readonly Suite<DiskInput>[] = [tornSuites[1]!, orderSuite].map(
  withRepair,
)

export const REPAIR_NOTE = `The suites ${repairedSuites.map(({ name }) => name).join(" and ")} run with a repair that the volume does not have yet, ${repair.name}. See disk/repair.ts.`
