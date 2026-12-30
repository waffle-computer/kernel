/**
 * The Worker that answers lanes hears messages only in a turn of its event loop, and looks at the lanes only between two turns. A
 * test can hold a turn until that Worker has heard of a lost one, and so sets what comes first.
 */
export enum Hold {
  No = 0,
  /** The next turn is to be held. */
  Wanted = 1,
  Held = 2,
}
