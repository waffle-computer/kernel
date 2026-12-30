export const SocketProperty = {
  /** Every call says what Linux would say at the moment in which it takes effect. */
  ANSWERS: "socket.answers",
  /** Nobody sleeps on when its call could go on, and a call that doesn't want to wait never sleeps. */
  WAITS: "socket.waits",
  /** Each connection is accepted once, the oldest first, and only its own two sides are connected. */
  ACCEPTED: "socket.accepted",
  /** Every byte comes once, in order, and to the other side. The calls say how many they have moved. */
  BYTES: "socket.bytes",
  /** A socket is there until the last one that has it lets go. */
  OPEN: "socket.open",
  /** In the end nothing is left of a socket that nobody has. */
  LEFT: "socket.left",
} as const
export const SocketMoment = {
  /** Somebody slept: until there is room among those that wait, or a connection, or bytes, or room for bytes. */
  FULL: "socket.connect-waited",
  EMPTY: "socket.accept-waited",
  SILENT: "socket.read-waited",
  CROWDED: "socket.write-waited",
  /** Somebody who doesn't wait was turned away from a full queue, or from one with nobody in it. */
  TURNED_AWAY: "socket.connect-turned-away",
  NOBODY: "socket.accept-turned-away",
  REFUSED: "socket.refused",
  /** No pair of pipes was left for a connection, including a reservation on a full TCP queue. */
  NO_PIPES: "socket.no-pipes-left",
  /** Only the next `connect` hears that nobody listens. */
  LATER: "socket.refused-later",
  /** A side heard that the other one was closed with bytes that it had not read, or before anybody accepted the connection. */
  RESET: "socket.reset",
  BROKEN: "socket.broken",
  END: "socket.end-of-bytes",
  /** A long write went into an empty connection through a block of its own. */
  THROUGH_BLOCK: "socket.write-through-a-block",
  /** A listener was closed or shut down while connections waited for it. */
  DROPPED: "socket.dropped-with-its-listener",
  /** One waited in `accept` or `connect` when somebody shut the listener down. */
  STOPPED: "socket.waited-at-a-listener-that-stops",
  /** One waited in `connect` until somebody made the queue longer. */
  LONGER: "socket.waited-until-the-queue-is-longer",
  /** The page took back what a process had begun. */
  UNDONE: "socket.undone",
} as const
/** Somebody ended while it took a pipe that others had before. Seeds hardly ever come to that, so only a list has to. */
export const CLEARED = "socket.ended-with-a-used-pipe-half-taken"
/** The connection took nothing any more when a long write had filled its block. Only a list has to come to that too. */
export const IN_VAIN = "socket.filled-a-block-in-vain"
