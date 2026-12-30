/**
 * The Worker that answers lanes hears messages only in a turn of its event loop, and looks at the lanes only between two turns. A
 * test can hold a turn until that Worker has heard of a lost one, and so sets what comes first.
 *
 * It can also hold that Worker when it wakes the call of the lost program: after it has looked how the program ends, and before it
 * looks whether the call may go on.
 */
export enum Hold {
  No = 0,
  /** The next turn is to be held. */
  Wanted = 1,
  Held = 2,
  /** The next call that is woken is to be held. */
  WakeWanted = 3,
  WakeHeld = 4,
}
