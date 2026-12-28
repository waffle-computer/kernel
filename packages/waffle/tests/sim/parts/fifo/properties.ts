export const FifoProperty = {
  WAITS: "fifo.waits",
  EARLY: "fifo.early",
  NAME: "fifo.name",
  TRY: "fifo.nonblock",
  SIGNAL: "fifo.handler",
  READ: "fifo.read",
  WRITE: "fifo.write",
  LEFT: "fifo.left",
} as const

export const FifoMoment = {
  WAITED: "fifo.waited",
  ALONE: "fifo.still-waiting",
  LEFT: "fifo.peer-already-gone",
  NO_READER: "fifo.no-reader",
  REPLACED: "fifo.writer-at-the-new-name",
  INTERRUPTED: "fifo.interrupted",
  EOF: "fifo.end-of-input",
  BROKEN: "fifo.broken-pipe",
  DATA: "fifo.bytes",
  REOPEN: "fifo.reopened",
  DIED: "fifo.died-in-open",
} as const
