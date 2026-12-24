/** What the disk does to one write or flush. */
export const Mishap = {
  NONE: "none",
  /** It takes a part of the write and refuses the rest. */
  REFUSES: "refuses",
  /** The open file ends. */
  ENDS: "ends",
} as const
export type Mishap = (typeof Mishap)[keyof typeof Mishap]

export interface MishapPlan {
  readonly what: Mishap
  /** After so many calls that go well. */
  readonly after: number
  /** A browser that has no room says so more than once. */
  readonly times: number
  readonly isRootOnly: boolean
}

export const TabAct = {
  /** A program writes a file, and then it syncs. */
  WRITE: "write",
  SYNC: "sync",
  /** What has changed goes to the disk before its commit. */
  MAKE_ROOM: "make room",
  /** The disk Worker goes on with a new tree. */
  STEPS: "steps",
} as const
export type TabAct = (typeof TabAct)[keyof typeof TabAct]

export interface TabStep {
  readonly act: TabAct
  readonly mishap: MishapPlan
  readonly path: string
  readonly value: number
  readonly steps: number
  /** When the file has ended here, the same tab opens it again. */
  readonly opensAgain: boolean
}

/** How a tab ends its turn. */
export const Leaves = {
  /** It is ended, and saves nothing. */
  NOT: "not",
  /** A program syncs, and then the page is left. */
  SYNCED: "synced",
  /** The page is left and saves first, though nobody has asked for it. */
  SAVES: "saves",
} as const
export type Leaves = (typeof Leaves)[keyof typeof Leaves]

export interface TabTurn {
  readonly tab: number
  readonly steps: readonly TabStep[]
  readonly leaves: Leaves
  /** The power is cut after it. */
  readonly isCut: boolean
}
export interface TurnsInput {
  /** A flush through a new open file does not cover what an old one has written. */
  readonly isForgetful: boolean
  /** Trees are written all the time. */
  readonly isGrowing: boolean
  /** A write of a commit can get to the log as a whole and throw all the same. */
  readonly hasLateThrows: boolean
  /** A torn root record has only a few bytes. */
  readonly isYoung: boolean
  readonly turns: readonly TabTurn[]
}
export const TABS = 3
export const PATHS = ["/a", "/b", "/c", "/d"] as const
