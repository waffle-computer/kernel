import { ThreadProperty } from "../../engine.ts"
import { fault, Source } from "../changes.ts"
import { LockProperty } from "../properties.ts"
import { TurnProperty } from "./properties.ts"

const { LOCK, TURNS } = Source
const { ALONE, FREE, LIMITED, WOKEN } = LockProperty
const { ANSWERED, ASKED, COUNTED, EARNED, KEPT, MARK, NEXT, PAGE, SHORT, STOPPED } = TurnProperty
const TAKE_BACK = "    Atomics.and(this.words, Head.TURNS, ~PAGE_WAITS)\n"
const WAKE_NEXT = "    Atomics.notify(this.words, Head.LOCK, 1)\n"
const WORKER_TAKES_BACK = `    if (this.mayPark) Atomics.and(this.words, Head.TURNS, ~PAGE_WAITS)\n`

export const faults = [
  // The lock itself
  fault(
    "taken-in-two-steps",
    ALONE,
    LOCK,
    "if (Atomics.load(w, Head.LOCK) === 0 && Atomics.compareExchange(w, Head.LOCK, 0, this.mine) === 0) return",
    "if (Atomics.load(w, Head.LOCK) === 0 && Atomics.store(w, Head.LOCK, this.mine)) return",
  ),
  fault(
    "wait-noted-in-two-steps",
    ALONE,
    Source.WAIT,
    "if (marked !== seen && Atomics.compareExchange(w, Head.LOCK, seen, marked) !== seen) return 0",
    "if (marked !== seen) Atomics.store(w, Head.LOCK, marked)",
  ),
  fault(
    "taken-from-one-at-work",
    ALONE,
    Source.WAIT,
    "  if (seen !== 0 && (Atomics.load(w, Head.RETIRED + (seen & LOCK_NUMBER)) & IS_RETIRED) === 0)\n    return undefined\n",
    "",
  ),
  // As before the change "Make each change of the page in the step in which it gets the lock".
  fault(
    "changed-one-turn-later",
    ThreadProperty.NO_ERROR,
    LOCK,
    "    return change()\n",
    "    await Promise.resolve()\n    return change()\n",
  ),
  // Beside the exception for whoever has just freed the lock and has not said so yet.
  fault(
    "freed-and-nobody-told",
    WOKEN,
    LOCK,
    "    this.hasWoken = Atomics.notify(this.words, Head.LOCK, 1) > 0\n",
    "    this.hasWoken = true\n",
  ),
  // Beside the exception for sleepers whose waker is gone. It ends once the page is done with that one.
  fault(
    "undone-and-nobody-told",
    WOKEN,
    TURNS,
    "      this.lock.drop()\n      this.lock.wakeAll()\n      note(N.TOLD_ALL, who)\n",
    "      this.lock.drop.call(Object.create(this.lock, { wakeOne: { value() {} } }))\n      note(N.TOLD_ALL, who)\n",
  ),
  fault(
    "told-to-stop-and-keeps-the-lock",
    FREE,
    LOCK,
    "    this.releaseFor(this.owner)\n    this.onRetired()\n",
    "    this.onRetired()\n",
  ),
  fault(
    "sleeps-and-the-lock-does-not-say-so",
    WOKEN,
    Source.WAIT,
    "  const marked = seen | LOCK_WAITERS\n",
    "  const marked = seen\n",
  ),
  // Beside what anybody may do: note in the lock that they wait.
  fault(
    "wait-of-others-taken-back",
    ALONE,
    Source.WAIT,
    "  const marked = seen | LOCK_WAITERS\n",
    "  const marked = seen ^ LOCK_WAITERS\n",
  ),
  fault(
    "another-one-told-to-stop",
    STOPPED,
    LOCK,
    "    Atomics.or(this.words, Head.RETIRED + number, IS_RETIRED)\n",
    "    Atomics.or(this.words, Head.RETIRED + number + 1, IS_RETIRED)\n",
  ),
  // Writers that step aside
  fault(
    "no-step-aside",
    KEPT,
    LOCK,
    "  stepAside(): void {\n    if (!this.hadWaiters) return\n",
    "  stepAside(): void {\n    if (this.hadWaiters) return\n",
  ),
  fault(
    "turn-counted-and-not-told",
    WOKEN,
    Source.WAIT,
    "  Atomics.add(words, Head.TURNS, ONE_TURN)\n  Atomics.notify(words, Head.TURNS)\n",
    "  Atomics.add(words, Head.TURNS, ONE_TURN)\n",
  ),
  fault(
    "had-a-turn-and-counts-none",
    COUNTED,
    LOCK,
    "    while (!this.tryAsWaiter()) this.park()\n    this.countTurn()\n",
    "    while (!this.tryAsWaiter()) this.park()\n",
  ),
  fault(
    "waits-for-nobody",
    SHORT,
    LOCK,
    "    if (!this.mayPark || (!this.hasWoken && !forPage)) return\n",
    "    if (!this.mayPark) return\n",
  ),
  fault(
    "turn-before-its-sleep-forgotten",
    SHORT,
    LOCK,
    "    const end = performance.now() + limitMs\n",
    "    const end = performance.now() + limitMs\n    this.turns = Atomics.load(this.words, Head.TURNS)\n",
  ),
  fault(
    "turn-counted-before-it-comes",
    EARNED,
    LOCK,
    "    while (!this.tryAsWaiter()) this.park()\n",
    "    while (!this.tryAsWaiter()) {\n      this.park()\n      this.countTurn()\n    }\n",
  ),
  // Whoever stores the mark for others looks as if it had to wait.
  fault(
    "turn-counted-without-a-wait",
    EARNED,
    LOCK,
    "    const before = Atomics.compareExchange(this.words, Head.LOCK, 0, this.mine)\n",
    "    const before = Atomics.compareExchange(this.words, Head.LOCK, 0, this.mine | LOCK_WAITERS)\n    if (before === 0) this.countTurn()\n",
  ),
  fault(
    "aside-for-as-long-as-it-takes",
    LIMITED,
    LOCK,
    "      sleep(this.words, Head.TURNS, turns, left)\n",
    "      sleep(this.words, Head.TURNS, turns)\n",
  ),
  fault(
    "aside-again-and-again",
    SHORT,
    LOCK,
    "      if (left <= 0) return false\n      sleep(this.words, Head.TURNS, turns, left)\n",
    "      sleep(this.words, Head.TURNS, turns, Math.max(left, 1))\n",
  ),
  // Beside the longer time that a page may take.
  fault(
    "as-long-for-everybody-as-for-the-page",
    SHORT,
    LOCK,
    "forPage ? ASIDE_FOR_PAGE_MS : ASIDE_MS",
    "ASIDE_FOR_PAGE_MS",
  ),
  fault("next-one-not-woken", NEXT, LOCK, TAKE_BACK + WAKE_NEXT, TAKE_BACK),
  // Beside the exception for a sleeper that has to wait for somebody who was woken before.
  fault(
    "others-who-sleep-passed-over",
    NEXT,
    Source.WAIT,
    "if (Atomics.compareExchange(w, Head.LOCK, seen, worker.mine | LOCK_WAITERS) !== seen)",
    "if (Atomics.compareExchange(w, Head.LOCK, seen, worker.mine) !== seen)",
  ),
  // The page waits, and somebody else sees to it that nobody waits for the page
  fault(
    "turn-of-a-worker-takes-the-mark-back",
    PAGE,
    LOCK,
    "countTurn(this.words, this.countsTurns)",
    "countTurn(this.words, this.countsTurns); if (this.mayPark && this.countsTurns) Atomics.and(this.words, Head.TURNS, ~PAGE_WAITS)",
  ),
  fault(
    "winner-takes-the-mark-back",
    PAGE,
    LOCK,
    "    this.noteWork(isLeft ? this.owner : 0)\n",
    `    this.noteWork(isLeft ? this.owner : 0)\n${WORKER_TAKES_BACK}`,
  ),
  fault(
    "goes-on-after-the-turn-of-a-worker",
    PAGE,
    LOCK,
    "~PAGE_WAITS) !== 0 && (turns & PAGE_WAITS) === 0\n",
    "~PAGE_WAITS) !== 0\n",
  ),
  fault(
    "one-millisecond-for-the-page",
    PAGE,
    LOCK,
    "forPage ? ASIDE_FOR_PAGE_MS : ASIDE_MS",
    "ASIDE_MS",
  ),
  // Beside the exception for a mark that the page has left while a writer waited for a Worker.
  fault(
    "new-mark-taken-back-at-once",
    PAGE,
    LOCK,
    "      if (left <= 0) return false\n",
    `      if (left <= 0) return false\n      if (limitMs === ASIDE_MS) Atomics.and(this.words, Head.TURNS, ~PAGE_WAITS)\n`,
  ),
  // The same writer, which has seen the new mark in time.
  fault(
    "one-millisecond-for-a-new-mark",
    PAGE,
    LOCK,
    "forPage ? ASIDE_FOR_PAGE_MS : ASIDE_MS",
    "forPage && !(this.hasWoken && (this.turns & PAGE_WAITS) === 0) ? ASIDE_FOR_PAGE_MS : ASIDE_MS",
  ),
  // A page that asks
  fault(
    "page-takes-its-mark-back-and-waits-on",
    COUNTED,
    LOCK,
    "      await this.nextLook(begin)\n      // This is a new turn.",
    `      await this.nextLook(begin)\n  ${TAKE_BACK}      // This is a new turn.`,
  ),
  fault(
    "page-asks-and-leaves-no-mark",
    ASKED,
    Source.WAIT,
    "  Atomics.or(words, Head.TURNS, PAGE_WAITS)\n",
    "",
  ),
  fault(
    "page-takes-its-mark-back-and-counts-no-turn",
    COUNTED,
    Source.WAIT,
    "  Atomics.and(words, Head.TURNS, ~PAGE_WAITS)\n  countTurn(words, countsTurns)\n",
    "  Atomics.and(words, Head.TURNS, ~PAGE_WAITS)\n",
  ),
  fault(
    "page-asks-and-the-lock-does-not-say-so",
    ASKED,
    Source.WAIT,
    "  noteWaiter(words)\n  if (performance.now() - begin < EAGER_MS)",
    "  if (performance.now() - begin < EAGER_MS)",
  ),
  // Beside the exception for a turn that the page counts because it gives up.
  fault(
    "page-counts-a-turn-with-every-look",
    EARNED,
    Source.WAIT,
    "  noteWaiter(words)\n  if (performance.now() - begin < EAGER_MS)",
    "  noteWaiter(words)\n  countTurn(words, true)\n  if (performance.now() - begin < EAGER_MS)",
  ),
  fault(
    "page-counts-a-turn-without-a-wait",
    EARNED,
    LOCK,
    "    if (hasLooked) this.endLooking()\n    // A Worker waits here too",
    "    this.endLooking()\n    // A Worker waits here too",
  ),
  fault(
    "sleeper-leaves-the-mark-of-the-page",
    MARK,
    Source.WAIT,
    "  worker.parks++\n",
    "  worker.parks++\n  Atomics.or(w, Head.TURNS, PAGE_WAITS)\n",
  ),
  fault(
    "mark-stays-when-the-page-is-done",
    MARK,
    Source.WAIT,
    "  Atomics.and(words, Head.TURNS, ~PAGE_WAITS)\n",
    "",
  ),
  fault(
    "mark-stays-when-the-page-never-comes",
    MARK,
    LOCK,
    `    // Whoever was woken may never come. If there are others, the next one can. A page has to ask again.\n${TAKE_BACK}`,
    "",
  ),
  fault(
    "mark-stays-when-a-call-throws",
    MARK,
    Source.WAIT,
    "      if (result !== undefined) return result\n    }\n  } finally {\n    // Also when `work` throws, or a writer steps aside for a page that doesn't come.\n    page.endLooking()\n  }\n",
    "      if (result === undefined) continue\n      page.endLooking()\n      return result\n    }\n  } finally {\n  }\n",
  ),
  fault(
    "page-gives-up-without-a-limit",
    ANSWERED,
    LOCK,
    "      if (performance.now() - begin > limitMs || isPointless()) {\n",
    "      if (performance.now() - begin > Math.min(limitMs, 1) || isPointless()) {\n",
  ),
  // Two writers have stepped aside, and one of them stops waiting for the page and takes its mark back. Nobody has had the lock.
  fault(
    "mark-taken-back-counts-as-a-turn",
    KEPT,
    LOCK,
    "    return ((turns ^ this.turns) & ~PAGE_WAITS) !== 0 && (turns & PAGE_WAITS) === 0\n",
    "    return turns !== this.turns && (turns & PAGE_WAITS) === 0\n",
  ),
]
