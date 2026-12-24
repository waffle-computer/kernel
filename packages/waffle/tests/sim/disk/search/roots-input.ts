/** What a tab does with the root records in one step. */
export const RootAct = {
  /** It proves what it found. The first write of that can end early. */
  PROVE: "prove",
  /** Flushes without a change, until every place counts as old. */
  REST: "rest",
  COMMIT: "commit",
  /** It commits, and the first root record of that arrives only in part. */
  TEAR: "tear",
} as const
export type RootAct = (typeof RootAct)[keyof typeof RootAct]

export interface RootStep {
  readonly tab: number
  /** If the same tab was here last, its file is still open. */
  readonly stays: boolean
  readonly act: RootAct
  /** Bytes of a torn record that arrive. */
  readonly end: number
}
/** One volume from its first commits on. */
export interface RootGame {
  readonly commits: number
  readonly steps: readonly RootStep[]
}
/** One game is over in less time than its world takes to begin, so a run has many. */
export interface RootsInput {
  readonly games: readonly RootGame[]
}
