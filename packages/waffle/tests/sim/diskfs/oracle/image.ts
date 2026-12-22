import { EXTENT_STATE_RECLAIMING, type ReceiptRecord } from "../../../../vfs/diskfs/codec.js"
import type { FaultingMemoryDisk } from "../../../../vfs/diskfs/disk.js"
import type { SuperblockEnvelope } from "../../../../vfs/diskfs/format.js"
import { decodeRecords } from "./image-records.js"
import { checkFiles, checkNames, checkSpace, readTree } from "./image-rules.js"
import { isWalk, readSlots, walkRoot, type Finding, type RootWalk } from "./image-walk.js"
import type { LogicalTree } from "./logical-tree.js"
import { DiskProperty } from "./properties.js"
import type { PublishedRoot } from "./step-disk.js"

/** What an image holds, and what is wrong with it whatever the volume was asked to do. */
export interface ImageReport {
  /** False for a disk no root was ever written to. */
  readonly formatted: boolean
  readonly findings: readonly Finding[]
  /** The root a mount would use. */
  readonly root?: PublishedRoot
  readonly tree?: LogicalTree
  readonly receipts: ReadonlyMap<string, ReceiptRecord>
  /** What only a crash leaves behind: a mount has to clean it up. */
  readonly leftovers: readonly string[]
}

/** Read everything below both roots of `image`. It is not changed and nothing is mounted. */
export async function inspectImage(
  image: FaultingMemoryDisk,
  maxBlocks?: bigint,
): Promise<ImageReport> {
  const slots = await readSlots(image)
  const { newest, formatted } = slots
  const nothing = { receipts: new Map(), leftovers: [] }
  if (!newest) return { formatted, findings: slots.findings, ...nothing }
  const walk = await walkRoot(image, newest)
  if (!isWalk(walk)) return { formatted, findings: [walk], ...nothing }
  const older = await walkFallback(image, slots.fallback)
  const records = decodeRecords(walk)
  const { orphans, stages, extents, receipts } = records
  const reclaiming = extents.filter(({ state }) => state === EXTENT_STATE_RECLAIMING)
  const { mutationSeq } = walk.record
  return {
    formatted,
    root: { commitSequence: newest.commitSequence, mutationSeq },
    findings: walk.findings.concat(
      older.findings,
      records.findings,
      checkNames(walk, records),
      checkFiles(walk, records),
      checkSpace({ walk, records, fallback: older.walk, maxBlocks }),
    ),
    tree: readTree(walk, records),
    receipts,
    leftovers: Array.from(orphans, (ino) => `orphan ${ino}`).concat(
      stages.map(({ stageId }) => `stage ${stageId}`),
      reclaiming.map(({ extentId }) => `extent ${extentId}`),
    ),
  }
}

/** Any damage below the older root is one finding: only a collection still reads it. */
async function walkFallback(
  image: FaultingMemoryDisk,
  superblock: SuperblockEnvelope | undefined,
): Promise<{ readonly walk?: RootWalk; readonly findings: readonly Finding[] }> {
  if (!superblock) return { findings: [] }
  const walk = await walkRoot(image, superblock)
  const [damage] = isWalk(walk) ? walk.findings : [walk]
  const findings = damage ? [{ property: DiskProperty.FALLBACK_ROOT, detail: damage.detail }] : []
  return { walk: isWalk(walk) ? walk : undefined, findings }
}
