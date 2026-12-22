export const PipeCheck = {
  /** Whoever reads to the end has every byte that the pipe took, once and in order. */
  DATA: "pipes.deliver-every-byte-once",
  /** The end of file comes after the last writer, and not before. */
  END_OF_FILE: "pipes.end-after-the-last-writer",
  /** A write fails only when nobody can read any more. */
  BROKEN: "pipes.break-only-without-readers",
  END: "pipes.command-ends-as-told",
} as const
export type PipeCheck = (typeof PipeCheck)[keyof typeof PipeCheck]

export const PipeWitness = {
  /** A reader got what a writer left behind when it was killed. */
  KILLED_WRITER: "pipes.read-on-after-a-killed-writer",
  /** A writer found its last reader killed. */
  KILLED_READER: "pipes.broke-after-a-killed-reader",
  /** A writer found that its last reader had closed the pipe. */
  STOPPED_READER: "pipes.broke-after-the-reader-stopped",
  /** Two readers shared the bytes of one pipe. */
  SHARED: "pipes.split-between-readers",
  SECOND_PIPE: "pipes.made-a-second-pipe",
  ENDED_BY_SIGNAL: "pipes.command-ended-by-a-signal",
  DISPOSED_RUNNING: "pipes.disposed-while-processes-ran",
} as const
export type PipeWitness = (typeof PipeWitness)[keyof typeof PipeWitness]
