/** What one volume promises on a disk that keeps no order of flushes. */
export const LateCheck = {
  /** It opens after every power cut, and opening it writes nothing. */
  OPENS: "late.opens",
  /** What was saved before the last flushes is there: every file as in one of the commits from then on. */
  STATE: "late.state",
  /** Without a power cut it shows the last save. */
  STAYS: "late.stays",
  /** A call that has room for it succeeds. */
  REPLIES: "late.replies",
} as const

export const LateWitness = {
  /** The page has heard that something is missing. */
  TOLD: "late.told",
  /** The contents of a file that was changed in the last flushes are missing. */
  UNREADABLE: "late.unreadable",
  /** The power was cut, and everything went on with what that had left. */
  WENT_ON: "late.went-on",
  /** The Worker has ended before a flush returned, and the next one went on. */
  KILLED: "late.killed",
  /** There was no room for a write. */
  REFUSED: "late.refused",
} as const

/** What tabs that take turns with one volume promise each other. */
export const TurnCheck = {
  OPENS: "turns.opens",
  /** Whoever opens it finds what a sync called saved, or what somebody has written since. */
  SAVED: "turns.saved",
  /** A tab that comes back does not go on over what another one has saved. */
  OVER: "turns.over",
  /** It goes on when nobody else has touched the root records, unless one of its own is there in part. */
  OWN: "turns.own",
  /** A tab whose programs only look never writes a root record. */
  LOOKS: "turns.looks",
  /** The volume's own check finds nothing. */
  WHOLE: "turns.whole",
} as const

export const TurnWitness = {
  WENT_ON: "turns.went-on",
  /** A tab has come back and ended, because of another one. */
  STOPPED: "turns.stopped",
  TORN_ROOT: "turns.torn-root",
  ENDED: "turns.file-ended",
  ONLY_LOOKED: "turns.only-looked",
} as const

/** What the two root records promise, whatever arrives of them. */
export const RootCheck = {
  /** One record that a flush has covered is whole. */
  WHOLE: "roots.whole",
  OVER: "roots.over",
  OWN: "roots.own",
} as const

export const RootWitness = {
  WENT_ON: "roots.went-on",
  STOPPED: "roots.stopped",
  TORN: "roots.torn",
} as const

/** What a volume promises until the tree is saved that leads away from a gap. */
export const LeftOutCheck = {
  OPENS: "left-out.opens",
  /** A file that nobody changes stays as the first mount has found it. */
  KEEPS: "left-out.keeps",
} as const

export const LeftOutWitness = {
  TOLD: "left-out.told",
} as const

/** What a few short histories have to end with. */
export const FixedCheck = {
  /** What a mount has given up does not come back at a later power cut. */
  GONE: "fixed.gone",
  /** The page hears of a gap when there is one, and only then. */
  TOLD: "fixed.told",
  /** All that was saved is there. */
  SAVED: "fixed.saved",
  /** A tab that only looks takes the volume from nobody. */
  LOOKS: "fixed.looks",
  /** A call that has room for it succeeds, and a deletion always can be saved. */
  ROOM: "fixed.room",
  /** What waits for room, or for more flushes, is done soon, also when no program asks for it. */
  SOON: "fixed.soon",
  /** Nobody hears that something is saved when the browser's last answer about the file is older than a second. */
  TRUST: "fixed.trust",
} as const

export const FixedWitness = {
  /** Neither record is whole, so no volume is left. */
  TWO_TORN_RECORDS: "fixed.two-torn-records",
} as const

/** What a volume promises whose folders have more names than fit into memory together. */
export const NamesCheck = {
  /** A call answers what the folders say, whichever of their names are in memory. */
  REPLIES: "names.replies",
  /** It gets all that it needs of the disk sooner or later. */
  ENDS: "names.ends",
  /** Each part of a listing has the names that are there then, in order, from the last one on that came before. */
  LISTS: "names.lists",
  /** A sync answers 0 when the disk has room. */
  SAVES: "names.saves",
  /** A power cut leaves the folders as they were at some moment since the last sync. */
  STATE: "names.state",
  /** The audits of the tables and of the disk find nothing. */
  WHOLE: "names.whole",
  /** Each name of the disk is either in memory or can come, and never both. */
  ONCE: "names.once",
} as const

export const NamesWitness = {
  /** A call has failed because the names that it needs don't fit into the tables together. */
  TOO_MANY: "names.too-many",
  /** Names have left memory. */
  LEFT: "names.left",
  /** A program has waited for an answer that came late. */
  WAITED: "names.waited",
  /** It has ended while it waited. */
  GAVE_UP: "names.gave-up",
  /** A program has changed something while the disk Worker was at work, and its call did not wait for that one. */
  MEANWHILE: "names.meanwhile",
  /** A folder has changed while somebody listed it. */
  LISTED_CHANGES: "names.listed-changes",
  /** The disk had no room. */
  FULL: "names.full",
  /** The power was cut in the middle of a save. */
  CUT_IN_SAVE: "names.cut-in-save",
} as const
