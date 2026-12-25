export const TurnProperty = {
  /** Between two steps of a writer somebody who waited has the lock, or does not come in time. */
  KEPT: "turn.kept",
  /** The same for the page when it waits, whoever else had the lock. Until then its mark stays. */
  PAGE: "turn.page",
  /** When whoever was woken does not come, the next one is woken. */
  NEXT: "turn.next",
  /** A writer goes on after a while, whoever did not come, and it does not wait when nobody is to come. */
  SHORT: "turn.short",
  /** Only somebody who has the lock after a wait counts a turn, or a call of the page that is over. */
  EARNED: "turn.earned",
  /** Whoever has slept for the lock and has it then does count one, and so does a page that takes its mark back. */
  COUNTED: "turn.counted",
  /** A page that finds the lock taken says so in both words. */
  ASKED: "turn.asked",
  /** Only the page leaves its mark, and nobody waits for a page that does not ask. */
  MARK: "turn.mark",
  /** A call of the page has the lock, unless it may give up, and says whether it had it. */
  ANSWERED: "page.answered",
  /** Only the Worker that the page wants to end is told to stop. */
  STOPPED: "turn.stopped",
} as const
/** Rare moments. In each of them the lock once went wrong, or a rule makes an exception. */
export const Moment = {
  /** Somebody was woken for the lock and gone before they had it. */
  WOKEN_AND_GONE: "lock.woken-and-gone",
  /** The page undid a change, or found none, while a writer stood aside. */
  RECOVERED_MEANWHILE: "turn.recovered-meanwhile",
  /** A writer was gone while it stood aside. */
  GONE_ASIDE: "turn.gone-aside",
  /** A call of the page gave up while another one was under way, and while a writer stood aside. */
  GAVE_UP_BESIDE: "page.gave-up-beside",
  GAVE_UP_MEANWHILE: "page.gave-up-meanwhile",
  /** The same for a call that threw once it had the lock, after it had waited for that. */
  THREW_BESIDE: "page.threw-beside",
  /** A writer waited for the page in vain. */
  PAGE_LATE: "page.came-late",
  /** Somebody slept on, because whoever was woken before did not come. */
  PASSED_OVER: "turn.passed-over",
} as const
/**
 * A writer has waited for the page in vain and takes its mark back, while another one that has just given the lock back still
 * looks for a change. Hardly any seed comes to that, but `orders.ts` does.
 */
export const TAKEN_BACK_EARLY = "page.mark-taken-back-early"
/** A writer has waited for a Worker in vain, and takes back a mark that the page has left meanwhile. Few seeds come to that either. */
export const NEW_MARK_TAKEN_BACK = "page.new-mark-taken-back"
/**
 * A writer went on early, because the page counted a turn that it had before, or gave up. So did a Worker from which the lock was
 * taken. One seed in 500 comes to that, which is too few to rely on.
 */
export const OLD_TURN = "turn.old"
