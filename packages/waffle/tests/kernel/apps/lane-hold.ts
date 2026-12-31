/**
 * The Worker that answers lanes hears messages only in a turn of its event loop, and looks at the lanes only between two turns. A
 * test can hold a turn until that Worker has heard of a lost one, and so sets what comes first.
 *
 * It can also hold that Worker before it looks whether a call may go on: one that a program has just asked for, or one that it wakes,
 * whose program it already knows to be lost. And it can hold it once a call was made, before anybody has its answer.
 */
export enum Hold {
  No = 0,
  /** The next turn is to be held. */
  Wanted = 1,
  Held = 2,
  /** The next call is to be held before it goes on. */
  WakeWanted = 3,
  WakeHeld = 4,
  /** And before it is answered. */
  AnswerWanted = 5,
  AnswerHeld = 6,
}
