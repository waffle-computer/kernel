import { nsAt } from "../../../store/time.ts"
import { type Stat, Time } from "../../tables/files.ts"
/** Which file, and which contents of it. */
export interface Contents {
  readonly volume: number
  readonly ino: number
  /** When it got them. No program can set that. */
  readonly version: bigint
}

/** What a start has to know about a file. */
export interface ProgramFacts extends Contents {
  /** See `keyOf`. */
  readonly key: string
  /** Where the store has it, for as long as it is open. */
  readonly row: number
  readonly size: number
  /** What stands for its contents while they are in the system image or with the page. */
  readonly source: Int32Array | undefined
  /** By this the Worker has it open. 0 when it was only found. */
  readonly handle: number
}

/**
 * No two contents have the same, also when they were replaced under the same number and with the same date: `cp -p` and `tar` set
 * that.
 */
export const keyOf = ({ volume, ino, version }: Contents): string => `${volume}:${ino}:${version}`

export const versionOf = ({ times }: Pick<Stat, "times">): bigint => nsAt(times, Time.CONTENTS)
