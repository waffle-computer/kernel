export const TerminalProperty = {
  /** The page gets everything that was printed or shown, once and in the order in which it went in. */
  SCREEN: "terminal.screen",
  /** The terminal shows every key that it looks at, or nothing when the settings say so. */
  ECHO: "terminal.echo",
  /** What one call of `write` prints stays together, whoever else writes. */
  TURNS: "terminal.turns",
  /** After the key that stops the output nothing is printed or shown until another key starts it again. */
  STOPS: "terminal.stops",
  /** Every typed key comes to the reader, once and in order, unless somebody throws it away. */
  INPUT: "terminal.input",
  /** `read` gives a whole line, or all that is there when the settings say so. */
  LINES: "terminal.lines",
  /** `read` and `write` answer how many bytes they have moved. */
  ANSWERS: "terminal.answers",
  /** A signal, an errno and a stop have a cause, and the key that interrupts ends every program in front. */
  ENDS: "terminal.ends",
  /** Nobody waits for something that is there. */
  GOES_ON: "terminal.goes-on",
  /** The terminal's row changes only with the lock. */
  ROW: "terminal.row",
  /** In the end the size and the settings are those that were asked for last, and nobody is in front. */
  SETTINGS: "terminal.settings",
  /** In the end nothing is left of the terminal and its programs. */
  LEFT: "terminal.left",
} as const

export const TerminalMoment = {
  /** A writer slept because there was no room, or because another one had its turn. */
  FULL: "terminal.full",
  WAITED: "terminal.waited-for-its-turn",
  /** A writer lost its turn in the middle of a call, because it was stopped or ended. */
  BROKEN: "terminal.turn-lost",
  /** The key that interrupts took back what earlier keys had shown. */
  TAKEN_BACK: "terminal.echo-taken-back",
  /** Input was thrown away: by that key, and because the shell asked for it. */
  INTERRUPTED: "terminal.input-interrupted",
  DROPPED: "terminal.input-dropped",
  /** Output was thrown away. */
  FLUSHED: "terminal.output-dropped",
  /** A program was stopped because it was not in front. */
  HELD_BACK: "terminal.held-back",
  /** The page undid a change of the row that a Worker had left half done. */
  UNDONE: "terminal.undone",
} as const

// Only lists of orders have to come to these two, and to what is known to be wrong.
/** The shell was gone, and a group with a stopped program was ended because nobody could let it go on. */
export const HUNG_UP = "terminal.hung-up"
/** The output was stopped, and keys that came then could not be shown for want of room. */
export const MUTED = "terminal.muted"

/** Wrong in the kernel and not repaired yet. The rules go on past it only where everything is exactly as it says here. */
export const Known = {
  /**
   * Whoever throws the input away, also with new settings, takes keys too that the terminal has not looked at, a Ctrl-C among
   * them. So its program is not interrupted. Linux only throws away what the terminal has looked at.
   */
  UNSEEN_KEYS: "known.unseen-keys-thrown-away",
  /**
   * Whoever prints says in a second step up to where the page may take output. A Worker that ends between the two leaves output
   * that counts and that nobody shows, until somebody prints or types again. If it has filled the ring, others wait for room.
   * If it was the last program, the page then looks for no more output, and nobody ever sees it.
   */
  UNTOLD: "known.last-output-not-shown-after-a-death",
} as const
