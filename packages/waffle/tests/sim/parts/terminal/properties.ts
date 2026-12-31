export const TerminalProperty = {
  /** The page gets everything that was printed or shown, once and in the order in which it went in. */
  SCREEN: "terminal.screen",
  /** The terminal shows every key that it looks at, or nothing when the settings say so. */
  ECHO: "terminal.echo",
  /** What one call of `write` prints stays together, whoever else writes or asks for settings that wait for the output. */
  TURNS: "terminal.turns",
  /** After the key that stops the output nothing is printed or shown until another key starts it again. */
  STOPS: "terminal.stops",
  /** Every typed key comes to the reader, once and in order, unless somebody throws it away. */
  INPUT: "terminal.input",
  /** `read` gives a whole line, or all that is there when the settings say so, and not before there is as much as they ask for. */
  LINES: "terminal.lines",
  /** `read` and `write` answer how many bytes they have moved. */
  ANSWERS: "terminal.answers",
  /**
   * A signal, an errno and a stop have a cause. The key that interrupts ends every program in front, and so does the end of the shell.
   * The shell ends when the page shuts the terminal.
   */
  ENDS: "terminal.ends",
  /** Who isn't in front can't begin to read, and can't print when the settings say so. */
  FRONT: "terminal.front",
  /** Nobody waits for something that is there. */
  GOES_ON: "terminal.goes-on",
  /** A program sleeps only for the lock and for the word of its own Worker, which is the one that others change to call it. */
  OWN_WORD: "terminal.own-word",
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

// Only lists of orders have to come to these.
/** The shell was gone, and a group with a stopped program was ended because nobody could let it go on. */
export const HUNG_UP = "terminal.hung-up"
/** The output was stopped, and keys that came then could not be shown for want of room. */
export const MUTED = "terminal.muted"
/** There was no room for a key before the one that stops the output, and the next key interrupts. So the terminal never stops it. */
export const STOP_LEFT_OUT = "terminal.stop-key-left-out"
/** The page took output while somebody looked at typed keys, and only so there was room to show some of them. */
export const MORE_ROOM = "terminal.more-room-while-keys-are-looked-at"
/** The shell throws the input away, and the terminal first looks at a key that interrupts and that nobody had looked at yet. */
export const SEEN_FIRST = "terminal.interrupted-before-input-is-dropped"
/** The shell has thrown the input away while a `read` that had seen some keys waited for more. */
export const DROPPED_IN_READ = "terminal.input-dropped-during-a-read"
/** Somebody had the lock when the page shut the terminal, and has thrown output away after that. */
export const DROPPED_WHEN_SHUT = "terminal.output-dropped-when-shut"
/** The page has shut the terminal when a key had stopped the output, and what earlier keys had shown was not to be seen yet. */
export const HIDDEN_WHEN_SHUT = "terminal.echo-dropped-when-shut"
/** Somebody has asked for whole lines since a `read` began that asks for several keys, and it takes a line. */
export const LINE_IN_READ = "terminal.line-during-a-read"
/** The time of a `read` was over, and it had got fewer keys than it had asked for. */
export const OUT_OF_TIME = "terminal.read-out-of-time"
/** A reader has taken keys, and before it has given the lock back it sees another one that has just come. */
export const SEEN_AFTER_TAKING = "terminal.key-seen-after-a-read-has-taken-some"
/**
 * A reader has waited for the lock, and there were new keys when it had it. But it gave the lock back only to try again, and then they
 * were gone. Its time was over in the end all the same. Only the core in Rust does that.
 */
export const PASSED_OVER = "terminal.keys-gone-before-a-read-tries-again"
/** More keys came for a `read` that waited and had some already, and it heard of them. */
export const TOLD_OF_KEYS = "terminal.reader-told-of-more-keys"
/** There were keys for a `read`, whoever had to wake it had ended, and it waited until the page had buried that one. */
export const WAKER_ENDED = "terminal.waker-ended-before-the-reader-knew"
/** The same, and before that the page was through with the burial of somebody else. */
export const ANOTHER_BURIED = "terminal.another-one-buried-before-the-reader-knew"
/** Keys came for a `read` when somebody else had already begun to wake it, for these keys or for something else. */
export const BEING_TOLD = "terminal.keys-for-a-reader-that-is-being-told"
/** A Worker had ended between a change that prints and the word that tells the page, and somebody else told it. */
export const TOLD_LATER = "terminal.output-told-by-another-one"
/** The page typed the rest of a long paste because somebody had told it of room. */
export const TOLD_OF_ROOM = "terminal.told-of-room"
/** The page took output when the shell had already seen its last program end. */
export const SHOWN_LATE = "terminal.shown-after-the-last-one-has-left"
