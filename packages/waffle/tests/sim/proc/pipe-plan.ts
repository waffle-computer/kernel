/** What the scenario and the processes around a pipe say to each other. */

interface PeerPlan {
  /** How long it waits before each call. */
  readonly pauseMs: number
  /** The first process kills it so long after the peers of the round started. */
  readonly killAfterMs: number | undefined
}

export interface WriterPlan extends PeerPlan {
  /** The size of each of its writes. */
  readonly sizes: readonly number[]
}

export interface ReaderPlan extends PeerPlan {
  /** How much it asks for at a time. */
  readonly size: number
  /** It closes its end once it has read so much. */
  readonly stopsAfter: number | undefined
}

/** One pipe, with a process of its own for each writer and reader. */
export interface PipeRound {
  readonly writers: readonly WriterPlan[]
  readonly readers: readonly ReaderPlan[]
  readonly readersFirst: boolean
  /** How long the first process keeps both ends open once the others run. */
  readonly keepMs: number
}

export const Role = { ROOT: "root", WRITER: "writer", READER: "reader" } as const

/** Environment variable: the job of a process. */
export const JOB = "JOB"

export type Job =
  | { readonly role: typeof Role.ROOT; readonly rounds: readonly PipeRound[] }
  | {
      readonly role: typeof Role.WRITER
      readonly name: string
      readonly index: number
      readonly plan: WriterPlan
    }
  | {
      readonly role: typeof Role.READER
      readonly name: string
      /** How many writers the pipe has. */
      readonly writers: number
      readonly plan: ReaderPlan
    }

export function peerName(round: number, role: string, index: number): string {
  return `${round}.${role}.${index}`
}

/** What a process tells its terminal, each as one line. */
export const Told = {
  /** The first process is about to close its own two ends. */
  LETS_GO: "lets-go",
  KILLING: "killing",
  /** The first process has heard of the end of every other one. */
  ROUND_OVER: "round-over",
  /** A writer wrote all it had, and is about to close its end. */
  WROTE: "wrote",
  /** A writer was told that nobody reads. */
  BROKEN: "broken",
  /** A reader was told that nothing more can come. */
  END_OF_FILE: "end-of-file",
  /** A reader is about to close its end early. */
  STOPS: "stops",
} as const

export type Line =
  | { readonly told: typeof Told.LETS_GO | typeof Told.ROUND_OVER; readonly round: number }
  | { readonly told: typeof Told.KILLING; readonly who: string }
  | {
      readonly told: typeof Told.WROTE | typeof Told.BROKEN
      readonly who: string
      /** How much the pipe took. */
      readonly bytes: number
    }
  | {
      readonly told: typeof Told.END_OF_FILE | typeof Told.STOPS
      readonly who: string
      /** How much of it came from each writer. */
      readonly counts: readonly number[]
      /** Whether each writer's bytes came one after the other, with none left out. */
      readonly inOrder: boolean
    }

/** No size of a buffer is a multiple of it, so a lost or repeated part of a stream shows. */
const PERIOD = 31
const WRITER_SHIFT = 5

/** The `offset`th byte that a writer writes. */
export function byteAt(writer: number, offset: number): number {
  return (writer << WRITER_SHIFT) | (offset % PERIOD)
}

export function writerOf(byte: number): number {
  return byte >> WRITER_SHIFT
}
