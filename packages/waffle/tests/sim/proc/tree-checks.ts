export const TreeCheck = {
  /** Every process runs once, and knows its number, its parent and its group. */
  KIN: "tree.knows-its-kin",
  /** A parent hears of the end of each child once, after it, and how that child ended. */
  WAIT: "tree.tells-a-parent-how-each-child-ended",
  /** A call that has to work does. */
  CALLS: "tree.refuses-no-valid-call",
  /** The command ends as its first process did, and after the last one. */
  END: "tree.ends-after-its-last-process",
} as const
export type TreeCheck = (typeof TreeCheck)[keyof typeof TreeCheck]

export const TreeWitness = {
  /** A child that was killed before it could end by itself. */
  KILLED_CHILD: "tree.killed-a-child",
  /** A signal for a child that had already ended, but nobody had waited for. */
  KILLED_ZOMBIE: "tree.signalled-an-ended-child",
  /** One signal for several processes that still ran. */
  KILLED_GROUP: "tree.killed-a-group",
  /** A process that ran on after its parent. */
  ORPHAN: "tree.ran-on-after-its-parent",
  /** Of two children, the later one ended first. */
  OVERTAKEN: "tree.heard-of-a-later-child-first",
  ENDED_BY_SIGNAL: "tree.command-ended-by-a-signal",
  DISPOSED_RUNNING: "tree.disposed-while-processes-ran",
} as const
export type TreeWitness = (typeof TreeWitness)[keyof typeof TreeWitness]
