/** What is missing after the first power cut. */
export const Gap = {
  /** A commit in the middle. */
  COMMIT: "commit",
  /** The contents of the last one, which a flush had covered. */
  CONTENTS: "contents",
} as const
export type Gap = (typeof Gap)[keyof typeof Gap]

export interface LeftOutInput {
  readonly gap: Gap
  /** The first Worker ends after so many of its writes, counted around. */
  readonly writes: number
  /** The last of them is a root record of which half arrives, if it is one. */
  readonly isHalf: boolean
  /** Another Worker opens what is there and saves too. */
  readonly isOpened: boolean
  /** So many power cuts are tried. */
  readonly cuts: number
}
