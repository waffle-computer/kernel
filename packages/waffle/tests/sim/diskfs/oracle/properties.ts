/**
 * What the disk promises, one stable ID each. A report names the ID, so a failure can be reduced
 * without turning into another one. Keep an ID when its check improves.
 */
export const DiskProperty = {
  SLOTS: "image.slots",
  ROOT_RECORD: "image.root-record",
  TREE_PAGES: "image.tree-pages",
  RECORDS: "image.records",
  DATA_BLOCKS: "image.data-blocks",
  LINKS: "names.links",
  LINK_COUNTS: "names.link-counts",
  LOST_INODES: "names.lost-inodes",
  FILE_LAYOUT: "bytes.file-layout",
  SHARED_BLOCK: "space.shared-block",
  LIVE_BLOCK_FREE: "space.live-block-free",
  FALLBACK_ROOT: "space.fallback-root",
  ACCOUNTING: "space.accounting",
  BLOCK_LIMIT: "space.block-limit",
  SYNC_COVERAGE: "sync.coverage",
  SYNC_LOST: "crash.sync-lost",
  UNKNOWN_ROOT: "crash.unknown-root",
  NAMES: "crash.names",
  METADATA: "crash.metadata",
  BYTES: "crash.bytes",
  RECEIPTS: "crash.receipts",
  REPLIES: "history.replies",
  REFUSALS: "history.refusals",
  LIVE_READS: "live.reads",
  MOUNT: "recovery.mount",
  LEFTOVERS: "recovery.leftovers",
  ALLOCATION: "recovery.allocation",
  RECONCILE: "recovery.reconcile",
} as const
export type DiskProperty = (typeof DiskProperty)[keyof typeof DiskProperty]

/** When the check looked. */
export const CheckPhase = {
  /** The bytes a crash left, before anything touched them. */
  CRASH: "crash",
  /** The volume mounted again, and what it wrote while it recovered. */
  RECOVERED: "recovered",
  /** The bytes after new work on the recovered volume and one more crash. */
  SECOND_CRASH: "second-crash",
  /** A volume that is still running. */
  LIVE: "live",
} as const
export type CheckPhase = (typeof CheckPhase)[keyof typeof CheckPhase]

export interface Violation {
  readonly property: DiskProperty
  readonly phase: CheckPhase
  readonly detail: string
}

interface DiskPromise {
  /** What must hold. */
  readonly holds: string
  /** Where the repository says so. */
  readonly source: string
}

const STORAGE = "docs/storage.md"

export const DISK_PROMISES: Readonly<Record<DiskProperty, DiskPromise>> = {
  [DiskProperty.SLOTS]: {
    holds: "One superblock slot is always whole and names this volume. A torn slot is skipped.",
    source: "format.ts, selectSuperblock: only a wrong magic or CRC makes a slot torn",
  },
  [DiskProperty.ROOT_RECORD]: {
    holds: "The newest whole slot names a root record that decodes. An older root never stands in.",
    source: "public-ops.ts, classifiedRootRecord; commit-root.ts, publishDiskfsCommitRootBarrier",
  },
  [DiskProperty.TREE_PAGES]: {
    holds: "Every tree page below the newest root is present with its checksum and incarnation.",
    source: 'btree.ts: "committed pages are never overwritten"',
  },
  [DiskProperty.RECORDS]: {
    holds: "Every record decodes, sits in its own tree and uses an inode number already given out.",
    source: "codec.ts and keys.ts, whose decoders call anything else CORRUPT_DISK",
  },
  [DiskProperty.DATA_BLOCKS]: {
    holds: "Every data block below the newest root is present with its checksum.",
    source: `${STORAGE}: "No sync succeeds before the data is on disk."`,
  },
  [DiskProperty.LINKS]: {
    holds: "Names and reverse links mirror each other, and a name's inode exists with that kind.",
    source: "op-undo.ts: an operation is applied as a whole or not at all",
  },
  [DiskProperty.LINK_COUNTS]: {
    holds: "nlink counts the names of a file, and 2 plus the child directories of a directory.",
    source: "mutations.ts, which keeps both counts in the operation that changes a name",
  },
  [DiskProperty.LOST_INODES]: {
    holds: "An inode without a name is a listed orphan or belongs to a listed stage.",
    source: "stages.ts, sweepRecoveryTrees, which can only free what those lists name",
  },
  [DiskProperty.FILE_LAYOUT]: {
    holds: "Blocks lie within the file, st_blocks counts them, and bytes past the end are zero.",
    source: "mutations.ts, shrinkFileBlocks, so that growing a file again reads zeros",
  },
  [DiskProperty.SHARED_BLOCK]: {
    holds: "One root uses every block in one place only.",
    source: "allocator.ts: a block is handed out once until a collection frees it",
  },
  [DiskProperty.LIVE_BLOCK_FREE]: {
    holds: "No block a whole root uses is listed as free or as a spare.",
    source: "gc.ts, runBoundedTracingGc: both slots are traced before anything is freed",
  },
  [DiskProperty.FALLBACK_ROOT]: {
    holds: "The older whole slot still leads to an undamaged root.",
    source: "gc.ts, runBoundedTracingGc, steps 2 and 4, and reclaimEmptyExtentsList",
  },
  [DiskProperty.ACCOUNTING]: {
    holds: "The root's counters agree with its extent list, and every block lies inside an extent.",
    source: "allocator.ts, loadFromTrees, which trusts those counters when it hands out blocks",
  },
  [DiskProperty.BLOCK_LIMIT]: {
    holds: "The volume never spans more blocks than its limit.",
    source: `${STORAGE}: "Each volume has its own 2 GiB limit, including filesystem records."`,
  },
  [DiskProperty.SYNC_COVERAGE]: {
    holds: "A receipt covers every operation that was answered before the sync was asked for.",
    source: 'docs/vfs.md: "flush()" syncs what "the kernel worker has applied"',
  },
  [DiskProperty.SYNC_LOST]: {
    holds: "What a successful sync or durable publication covered survives every later crash.",
    source: `${STORAGE}: "No sync succeeds before the data is on disk."`,
  },
  [DiskProperty.UNKNOWN_ROOT]: {
    holds: "The surviving root is one the volume published, covering the prefix it said it did.",
    source: "commit-root.ts: publishRoot is the only step that makes a root current",
  },
  [DiskProperty.NAMES]: {
    holds: "Names, kinds and inode numbers are those of the prefix the surviving root covers.",
    source: 'docs/vfs.md: "`rename` over an existing file replaces it atomically on every root"',
  },
  [DiskProperty.METADATA]: {
    holds: "Mode, owner, size, link count, seals and times that were set are those of the prefix.",
    source: "root-record.ts: one root names the inode tree together with the names",
  },
  [DiskProperty.BYTES]: {
    holds: "File bytes and link targets are those of the prefix.",
    source: 'docs/vfs.md: "reopening finds either the pending file or its complete contents"',
  },
  [DiskProperty.RECEIPTS]: {
    holds: "The prefix's receipts, and no others, survive with their operation's result.",
    source: 'docs/vfs.md: receipts match "byte for byte, so retries can interoperate"',
  },
  [DiskProperty.REPLIES]: {
    holds: "Every answered change was possible, and changes something unless its answer says not.",
    source: "engine.ts, mutationSeq; mutations.ts for what each change needs",
  },
  [DiskProperty.REFUSALS]: {
    holds: "A volume refuses a request only for its arguments, its state, or a disk that failed.",
    source: `${STORAGE}: EIO means a "storage failure"; mutations.ts for what each change needs`,
  },
  [DiskProperty.LIVE_READS]: {
    holds: "A running volume reads back what it applied, or its last saved state once it broke.",
    source: `${STORAGE}: "Reads keep returning the new data." and "Reads return the last saved data"`,
  },
  [DiskProperty.MOUNT]: {
    holds: "A volume that was ever saved mounts again without formatting.",
    source: `${STORAGE}: CORRUPT_DISK means "The volume is damaged"; a crash is no damage`,
  },
  [DiskProperty.LEFTOVERS]: {
    holds: "A writable mount leaves no orphan, stage or half-removed extent of an earlier owner.",
    source: `${STORAGE}: "leaving mount recovery to sweep that record on reopen"`,
  },
  [DiskProperty.ALLOCATION]: {
    holds: "A recovered volume takes new work up to f_bavail, and always takes deletes.",
    source: `${STORAGE}: f_bavail leaves "room for commits, recovery and operations such as deletes"`,
  },
  [DiskProperty.RECONCILE]: {
    holds: "A recovered volume answers for the operations its receipts name, and only those.",
    source: "engine.ts, reconcile: receipts of the committed root",
  },
}
