import type { BlockAddress } from "../../../../vfs/diskfs/format.js"

/** The requests a volume makes to its disk. */
export const DiskStepKind = {
  PROVISION: "provision",
  READ: "read",
  WRITE: "write",
  READ_META: "read-meta",
  PUBLISH: "publish",
  TRUNCATE: "truncate",
  RECLAIM: "reclaim",
  /** Measure or resize the file that holds room back. */
  RESERVE: "reserve",
  CLOSE: "close",
} as const

/** One request, as plain data. A batch asks once for each block. */
export type DiskStep =
  | { readonly kind: typeof DiskStepKind.PROVISION; readonly extent: number }
  | { readonly kind: typeof DiskStepKind.READ; readonly address: BlockAddress }
  | { readonly kind: typeof DiskStepKind.WRITE; readonly address: BlockAddress }
  | { readonly kind: typeof DiskStepKind.READ_META; readonly slot: 0 | 1 }
  | {
      readonly kind: typeof DiskStepKind.PUBLISH
      readonly slot: 0 | 1
      readonly commitSequence: bigint
    }
  | {
      readonly kind: typeof DiskStepKind.TRUNCATE
      readonly extent: number
      readonly blockCount: number
    }
  | { readonly kind: typeof DiskStepKind.RECLAIM; readonly extent: number }
  | { readonly kind: typeof DiskStepKind.RESERVE }
  | { readonly kind: typeof DiskStepKind.CLOSE }

const READS: ReadonlySet<DiskStep["kind"]> = new Set([DiskStepKind.READ, DiskStepKind.READ_META])

/** A read leaves the disk as it was, so a crash after it shows nothing new. */
export function isRead({ kind }: DiskStep): boolean {
  return READS.has(kind)
}

/**
 * What can go wrong with one request. A crash is not listed: whoever drives the steps stops
 * settling them, takes `StepDisk.crashImage` and never uses the volume again.
 */
export const DiskFaultKind = {
  /** The request fails with EIO and has no effect. Any request. */
  REFUSED: "refused",
  /** ENOSPC without an effect. Provision and write. */
  QUOTA: "quota",
  /** Half of the block arrives and the request fails with EIO. Write. */
  SHORT_WRITE: "short-write",
  /** The data flush fails, so neither data nor root become durable. Publish. */
  DATA_FLUSH: "data-flush",
  /** The data is durable, the slot is not written. Publish. */
  META_WRITE: "meta-write",
  /** The data is durable and the inactive slot holds half a root. Publish. */
  TORN_SLOT: "torn-slot",
  /** The data is durable and the old root stays current. Publish. */
  META_FLUSH: "meta-flush",
  /** The request takes full effect, but its caller is told EIO: the storage Worker stopped. */
  REPLY_LOST: "reply-lost",
  /** The disk is gone for good. This request and every later one fail. Any request. */
  LOST: "lost",
} as const
export type DiskFaultKind = (typeof DiskFaultKind)[keyof typeof DiskFaultKind]

const ANY_REQUEST: readonly DiskFaultKind[] = [DiskFaultKind.REFUSED, DiskFaultKind.REPLY_LOST]
const GROWING_REQUEST = ANY_REQUEST.concat(DiskFaultKind.QUOTA)

/**
 * The faults each request can have. Injecting another one is a mistake of the driver. Any request
 * can also find the disk `LOST`, which is left out here because nothing more happens after it.
 */
export const FAULTS_OF_STEP: Readonly<Record<DiskStep["kind"], readonly DiskFaultKind[]>> = {
  [DiskStepKind.PROVISION]: GROWING_REQUEST,
  [DiskStepKind.READ]: ANY_REQUEST,
  [DiskStepKind.WRITE]: GROWING_REQUEST.concat(DiskFaultKind.SHORT_WRITE),
  [DiskStepKind.READ_META]: ANY_REQUEST,
  [DiskStepKind.PUBLISH]: ANY_REQUEST.concat(
    DiskFaultKind.DATA_FLUSH,
    DiskFaultKind.META_WRITE,
    DiskFaultKind.TORN_SLOT,
    DiskFaultKind.META_FLUSH,
  ),
  [DiskStepKind.TRUNCATE]: ANY_REQUEST,
  [DiskStepKind.RECLAIM]: ANY_REQUEST,
  [DiskStepKind.RESERVE]: ANY_REQUEST,
  [DiskStepKind.CLOSE]: ANY_REQUEST,
}

/** Decides when each request goes on and what goes wrong. The disk itself decides nothing. */
export interface DiskSteps {
  /** Settles when this step may go on; answers the fault to inject, if any. */
  before(step: DiskStep): Promise<DiskFaultKind | undefined>
  /** The effect is done; settles when the caller may learn of it. */
  reply(step: DiskStep): Promise<void>
}

/** Every request goes on at once and nothing fails. */
export const IMMEDIATE_STEPS: DiskSteps = {
  before: async () => undefined,
  reply: async () => undefined,
}
