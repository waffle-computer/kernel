import { bytesEqual } from "../../../../vfs/bytes.js"
import type { ReceiptRecord } from "../../../../vfs/diskfs/codec.js"
import type { ImageReport } from "./image.js"
import type { ExpectedReceipt, VolumeModel } from "./model.js"
import { agrees } from "./plain-data.js"
import { DiskProperty, type CheckPhase, type Violation } from "./properties.js"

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
    if (!isReceiptFor(want, have)) {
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

/** Whether `have` stands for the operation that `want` describes. */
export function isReceiptFor(want: ExpectedReceipt, have: ReceiptRecord): boolean {
  if (have.mutationSeq !== want.mutationSeq) return false
  if ((have.effect ?? "published") !== want.effect) return false
  if (want.targetIno !== undefined && have.targetIno !== want.targetIno) return false
  if (want.version && !agrees(want.version, have.entryVersion)) return false
  return bytesEqual(have.fingerprint, want.fingerprint)
}

export function describeReceipt({ mutationSeq, targetIno, effect }: ReceiptRecord): string {
  return `change ${mutationSeq} of inode ${targetIno}, ${effect}`
}
