import type { FaultingMemoryDisk } from "../../../../vfs/diskfs/disk.js"
import type { DiskfsDriver } from "../../../../vfs/diskfs/engine.js"
import type { DiskHistory, DurabilityClaim } from "./history.js"
import { inspectImage, type ImageReport } from "./image.js"
import { compareTrees } from "./logical-tree.js"
import type { VolumeModel } from "./model.js"
import { CheckPhase, DiskProperty, type Violation } from "./properties.js"
import { compareReceipts } from "./receipts.js"
import { checkRecovery, type MountVolume } from "./recovery.js"
import { readVolume } from "./volume-reader.js"

export const CheckDepth = {
  /** Read the image only. Cheap enough for every step of a run. */
  INSPECT: "inspect",
  /** Also mount a copy, use it, crash it and look again. */
  RECOVER: "recover",
} as const
export type CheckDepth = (typeof CheckDepth)[keyof typeof CheckDepth]

export interface CheckOptions {
  /** The limit the volume was mounted with. */
  readonly maxBlocks?: bigint
  readonly depth?: CheckDepth
  /** How to mount the copy that recovery runs on. */
  readonly mount?: MountVolume
}

export interface CrashCheck {
  /** Empty when the disk kept every promise. */
  readonly violations: readonly Violation[]
  /** The history of the next mount of this image. Undefined when there is nothing to mount. */
  readonly next?: DiskHistory
}

/**
 * Decide whether `image`, taken from the volume that `history` describes, breaks a promise. Also
 * reports what the history itself found wrong, since the next mount starts a new one. `image` is
 * not changed, and `history` may not change meanwhile: pass a snapshot of a running volume's.
 */
export async function checkCrashImage(
  history: DiskHistory,
  image: FaultingMemoryDisk,
  options: CheckOptions = {},
): Promise<CrashCheck> {
  const claim = history.durabilityClaim()
  const report = await inspectImage(image, options.maxBlocks)
  const phase = CheckPhase.CRASH
  // The first root of a volume can be torn. Every later mount then refuses the volume, as it does
  // any slot it cannot read, but nothing was saved yet that this could lose.
  if (!claim.formatted && !report.root) return { violations: history.violations }
  const violations = history.violations.concat(
    report.findings.map((finding): Violation => ({ ...finding, phase })),
  )
  if (!report.root) return { violations: violations.concat(missingRoot(report)) }

  violations.push(...checkRoot(history, claim, report.root))
  const { candidates, problem } = history.expectedAt(report.root.mutationSeq)
  if (candidates.length === 0) {
    // Without the state to expect, the reason is that the root is too old, or this.
    if (!violations.some(({ property }) => property === DiskProperty.SYNC_LOST)) {
      violations.push({ property: DiskProperty.REPLIES, phase, detail: problem ?? "unknown" })
    }
    return { violations }
  }
  const { state: matching, differences } = bestMatch(candidates, report, phase)
  violations.push(...differences)
  // Whoever reads the image from now on has to find what no request could tell.
  // Known gap: a file whose publication was never answered has no inode number in `state`, so this
  // skips it. A lookup may then give it any mode and size, and a right `getattr` is called wrong.
  // Whoever reuses this has to close the gap first: number the files by their paths in the image.
  const state = matching.clone()
  for (const facts of report.tree?.values() ?? []) state.learn(facts)
  const next = history.recovered(state, report.root)
  // Mounting a damaged image would only find the same damage again under another ID.
  if (violations.length > 0 || options.depth === CheckDepth.INSPECT) return { violations, next }
  const recovery = await checkRecovery(image, state, next, options)
  return { violations: recovery, next: history.recovered(state, report.root) }
}

/** Check a running volume against what it applied, without a crash. */
export async function checkLiveVolume(
  driver: DiskfsDriver,
  history: DiskHistory,
): Promise<readonly Violation[]> {
  const phase = CheckPhase.LIVE
  const broken = (detail: string) =>
    history.violations.concat({ property: DiskProperty.REPLIES, phase, detail })
  const at = driver.currentMutationSeq()
  if (!history.mayRestAt(at)) {
    return broken(`the volume is at change ${at}, but ${history.highestAnswered} was answered`)
  }
  const { candidates, problem } = history.expectedAt(at)
  const [state] = candidates
  if (!state) return broken(problem ?? "unknown")
  const expected = state.tree()
  const differences = compareTrees(expected, await readVolume(driver, expected), phase)
  return history.violations.concat(differences)
}

function missingRoot(report: ImageReport): readonly Violation[] {
  // A damaged image already has its own finding.
  if (report.findings.length > 0) return []
  const detail = "the volume was saved, but the disk holds no root"
  return [{ property: DiskProperty.SYNC_LOST, phase: CheckPhase.CRASH, detail }]
}

function checkRoot(
  history: DiskHistory,
  claim: DurabilityClaim,
  root: NonNullable<ImageReport["root"]>,
): readonly Violation[] {
  const phase = CheckPhase.CRASH
  const { commitSequence, mutationSeq } = root
  if (commitSequence < claim.commit || mutationSeq < claim.throughMutation) {
    const kept = `commit ${commitSequence} through change ${mutationSeq}`
    const promised = `commit ${claim.commit} through change ${claim.throughMutation}`
    const detail = `the disk kept ${kept}, but ${promised} was acknowledged`
    return [{ property: DiskProperty.SYNC_LOST, phase, detail }]
  }
  const published = history.publishedRoot(commitSequence)
  const isBase = commitSequence === claim.commit
  if (published?.mutationSeq === mutationSeq || (isBase && !published)) return []
  const detail = `commit ${commitSequence} through change ${mutationSeq} was never published`
  return [{ property: DiskProperty.UNKNOWN_ROOT, phase, detail }]
}

/** The explanation of the missing replies that fits best. Any fitting one clears the disk. */
function bestMatch(
  candidates: readonly VolumeModel[],
  report: ImageReport,
  phase: CheckPhase,
): { readonly state: VolumeModel; readonly differences: readonly Violation[] } {
  const matches = candidates.map((state) => {
    const names = report.tree ? compareTrees(state.tree(), report.tree, phase) : []
    return { state, differences: names.concat(compareReceipts(state, report, phase)) }
  })
  return matches.reduce((best, match) =>
    match.differences.length < best.differences.length ? match : best,
  )
}
