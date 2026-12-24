/** One thing that happens to the volume. */
export const ActKind = {
  /** A program changes files and saves them. */
  CHANGE: "change and save",
  /** It does not save them. */
  KEEP: "change",
  SAVE: "save",
  /** Nobody waits, so the disk Worker goes on with a new tree. */
  STEPS: "steps",
  /** What has changed goes to the disk before its commit. */
  MAKE_ROOM: "make room",
  /** Another Worker opens the volume, and saves. */
  OPEN: "open",
} as const
export type ActKind = (typeof ActKind)[keyof typeof ActKind]

export interface FileChange {
  readonly path: string
  readonly isDeleted: boolean
}
export interface LateAct {
  readonly kind: ActKind
  readonly changes: readonly FileChange[]
  /** The log's length at which a new tree is due, if this opens the volume. */
  readonly checkpointAt: number
  /** The Worker ends when so many flushes of this act have returned, before the next one does. */
  readonly ends: number | null
  /** The same in the first flushes after a power cut, when a mount puts right what that has left. */
  readonly endsEarly: number | null
  /** The power is cut after this, and everything goes on with what is left. */
  readonly isCut: boolean
}
export interface LateInput {
  /** The volume's file may not get longer than that, and is full from the start. 0 for one with room. */
  readonly limitMiB: number
  readonly checkpointAt: number
  /** Which of the files that fill it are deleted again. */
  readonly emptied: readonly number[]
  readonly acts: readonly LateAct[]
}
