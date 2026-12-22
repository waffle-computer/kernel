/** Rare states of a volume and its disk that a campaign has to see. */
export const DiskWitness = {
  /** A program changed the volume before it heard that the root before the change had landed. */
  CHANGED_DURING_COMMIT: "disk.changed-during-commit",
  /** Every block was flushed, but a crash still finds the old root. */
  FLUSHED_UNDER_OLD_ROOT: "disk.flushed-under-old-root",
  /** Everything in an extent was deleted, and the disk took the whole extent back. */
  EXTENT_RECLAIMED: "disk.extent-reclaimed",
  /** One append wrote blocks early more than once. */
  SPILLED_TWICE: "disk.spilled-twice",
  /** An append failed for lack of room when some of its blocks were on the disk already. */
  FAILED_AFTER_SPILL: "disk.failed-after-spill",
  /** A read began inside an append that had changed pages in memory and written none of them. */
  READ_BEFORE_SPILL: "disk.read-before-spill",
  /** A volume took a change while the site had no room for all it holds back. */
  RESERVE_SHORT: "disk.reserve-short",
} as const
export type DiskWitness = (typeof DiskWitness)[keyof typeof DiskWitness]
