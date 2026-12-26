/** What the suite promises about the volume. */
export const DiskCheck = {
  /** A volume opens after every crash. */
  OPENS: "disk.opens",
  /** It shows one state that the tree once had, all of it readable, and none from before an answered `fsync`. */
  STATE: "disk.state",
  /** A call that has to succeed does so, unless a fault of the disk can reach it. */
  REPLIES: "disk.replies",
  /** Bytes that a program reads are those that were written. No fault of the disk excuses others. */
  CONTENTS: "disk.contents",
  /** No file gets a number that a saved one had, and each change is later than the one before, whatever the clock says. */
  GIVES: "disk.gives",
  /** Whoever waits for the disk gets an answer, be it an error. */
  ANSWERS: "disk.answers",
  /** A file that ended, or was given away for a while, does not end the mount. */
  GOES_ON: "disk.goes-on",
  /** A saved block that is harmed later gives an error, never wrong contents or a name less. */
  HARM: "disk.harm",
  /**
   * The simulator has a name for all that is written, in an input that names what it wants to hit. This says nothing of the
   * volume: with another format somebody has to look at those inputs again.
   */
  NAMED: "disk.named",
} as const

/** What it promises on a disk that does not keep the order of the last flushes. */
export const OrderCheck = {
  /** The volume opens. */
  OPENS: "order.opens",
  /**
   * It shows one state that it once had, and none from before what the disk had for certain. Only the contents of a file that
   * was written to since then can be missing, and then say so.
   */
  STATE: "order.state",
  /** When something is missing that was saved, and the file still tells of it, the page hears since when, on every mount. */
  TELLS: "order.tells",
  /** The commits after a gap can be read, and show what was written with them and nothing that never was. */
  LATER: "order.later",
  /** After a gap no new file gets the number of one in a missing commit, or a rescue could mix the two. */
  GIVES: "order.gives",
} as const
export type OrderCheck = (typeof OrderCheck)[keyof typeof OrderCheck]

/** Rare states that a search has to reach, or its silence says little. */
export const DiskWitness = {
  /** A mount left out what was not saved. */
  ROLLED_BACK: "disk.rolled-back",
  /** A mount showed changes that no flush had covered. */
  ADOPTED: "disk.adopted-unsaved",
  FLUSH_FAILED: "disk.flush-failed",
  /** Another program changed something in the middle of a commit. */
  CHANGED_MEANWHILE: "disk.changed-meanwhile",
  /** A program needed a page while the disk Worker was at work, and got it later. */
  WAITED_FOR_PAGE: "disk.waited-for-page",
  /** A crash came while the volume was being mounted. */
  STOPPED_MOUNTING: "disk.stopped-mounting",
  /** The disk had no room, or an error, and a later `fsync` succeeded. */
  RECOVERED: "disk.recovered",
  /** The open file ended, and a later `fsync` succeeded. */
  REOPENED: "disk.reopened",
  /** The file was closed for other tabs and opened again, and a later `fsync` succeeded. */
  TAKEN_BACK: "disk.taken-back",
  /** A tab came back and ended, because another one had written. */
  DISPLACED: "disk.displaced",
  /** The names went into a new tree on the disk. */
  NEW_TREE: "disk.new-tree",
  /** A mount went on freeing a folder that an earlier one had given away. */
  FREED_SOME: "disk.freed-some",
} as const

export const TornWitness = {
  /** A root record arrived only in part. */
  TORN_ROOT: "torn.root-record",
} as const

export const OrderWitness = {
  /** A commit in the middle was missing. */
  GAP: "order.gap",
  /** Later commits could be read. */
  RESCUED: "order.rescued",
  /** A file had lost its contents to a later commit. */
  OVERWRITTEN: "order.contents-gone",
  /** The last commits were missing, and nothing in the file told of them. */
  SILENT: "order.silent",
  /** Both root records were whole and led to different trees. */
  TWO_TREES: "order.two-trees",
} as const
