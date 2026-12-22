import { bytesEqual } from "../../../../vfs/bytes.js"
import type { ReceiptRecord } from "../../../../vfs/diskfs/codec.js"
import type { ImageReport } from "./image.js"
import type { VolumeModel } from "./model.js"
import { CheckPhase, DiskProperty, type Violation } from "./properties.js"
import type { PublishedRoot } from "./step-disk.js"

/** The receipts of an image must be those of the operations its prefix contains. */
export function compareReceipts(
  state: VolumeModel,
  { receipts, root, findings }: ImageReport,
  phase: CheckPhase,
): readonly Violation[] {
  if (findings.length > 0 || !root) return []
  const expected = state.expectedReceipts()
  const problems: string[] = []
  for (const [opId, want] of expected) {
    const have = receipts.get(opId)
    if (!have) {
      problems.push(`the receipt of ${opId} is missing`)
      continue
    }
    if (
      have.mutationSeq !== want.mutationSeq ||
      (have.effect ?? "published") !== want.effect ||
      !bytesEqual(have.fingerprint, want.fingerprint) ||
      (want.targetIno !== undefined && have.targetIno !== want.targetIno)
    ) {
      problems.push(`the receipt of ${opId} is about ${describeReceipt(have)}`)
    }
    if (have.commitSequence > root.commitSequence) {
      problems.push(`the receipt of ${opId} names the later commit ${have.commitSequence}`)
    }
  }
  for (const opId of receipts.keys()) {
    if (!expected.has(opId)) problems.push(`a receipt of ${opId} should not exist`)
  }
  return problems.map((detail) => ({ property: DiskProperty.RECEIPTS, phase, detail }))
}

/** The commit a receipt names has to hold the change it is about. */
export function checkReceiptCommits(
  { receipts }: ImageReport,
  rootOf: (commitSequence: bigint) => PublishedRoot | undefined,
): readonly Violation[] {
  return Array.from(receipts).flatMap(([opId, { commitSequence, mutationSeq }]) => {
    const root = rootOf(commitSequence)
    if (!root || root.mutationSeq >= mutationSeq) return []
    const detail = `the receipt of ${opId} names commit ${commitSequence}, which ends at change ${root.mutationSeq}, not ${mutationSeq}`
    return [{ property: DiskProperty.RECEIPTS, phase: CheckPhase.CRASH, detail }]
  })
}

function describeReceipt({ mutationSeq, targetIno, effect }: ReceiptRecord): string {
  return `change ${mutationSeq} of inode ${targetIno}, ${effect}`
}
