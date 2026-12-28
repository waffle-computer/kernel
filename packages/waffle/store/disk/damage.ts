/** Why a volume cannot be used as it is. Only the last one means that something was lost. */
export const Trouble = {
  /** The file is something else, or a volume from before there were versions. */
  FOREIGN: "foreign",
  /** A volume, but of a version or with features that this code does not know. */
  UNKNOWN_VERSION: "unknown-version",
  DAMAGED: "damaged",
} as const
export type Trouble = (typeof Trouble)[keyof typeof Trouble]

export class VolumeError extends Error {
  constructor(
    readonly trouble: Trouble,
    message: string,
  ) {
    super(message)
  }
}
/** The volume is well, but this mount goes by an older state than the one that it has. Only a new mount can go on. */
export class Outdated extends Error {}
/** Something on disk is not what was written there. */
export class Damaged extends VolumeError {
  constructor(what: string) {
    super(Trouble.DAMAGED, `the volume is damaged: ${what}`)
  }
}
