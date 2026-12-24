import { ThreadProperty } from "../../engine.ts"
import { fault, Source } from "../changes.ts"
import { LockProperty } from "../properties.ts"
import { TurnProperty } from "./properties.ts"

const { LOCK } = Source
const { ALONE, FREE, LIMITED, WOKEN } = LockProperty
const { ANSWERED, ASKED, COUNTED, EARNED, KEPT, MARK, NEXT, SHORT } = TurnProperty
const COUNT = "    Atomics.add(this.words, Head.TURNS, ONE_TURN)\n"
const TELL = "    Atomics.notify(this.words, Head.TURNS)\n"
const TAKE_BACK = "    Atomics.and(this.words, Head.TURNS, ~PAGE_WAITS)\n"
const WAKE_NEXT = "    Atomics.notify(this.words, Head.LOCK, 1)\n"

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
    LOCK,
    "if (marked !== seen && Atomics.compareExchange(w, Head.LOCK, seen, marked) !== seen) return 0",
    "if (marked !== seen) Atomics.store(w, Head.LOCK, marked)",
  ),
  fault(
    "taken-from-one-at-work",
    ALONE,
    LOCK,
    "    if (seen !== 0 && (Atomics.load(w, Head.RETIRED + (seen & LOCK_NUMBER)) & IS_RETIRED) === 0) return false\n",
    "",
  ),
  // As before the change "Give the lock back until it is free when a Worker is ended".
  fault(
    "given-back-once",
    FREE,
    LOCK,
    "if (Atomics.compareExchange(w, Head.LOCK, seen, next) === seen) return seen",
    "return Atomics.compareExchange(w, Head.LOCK, seen, next) === seen ? seen : 0",
  ),
  // As before the change "Make each change of the page in the step in which it gets the lock".
  fault(
    "changed-one-turn-later",
    ThreadProperty.NO_ERROR,
    LOCK,
    "    return change()\n",
    "    await Promise.resolve()\n    return change()\n",
  ),
  fault(
    "others-who-sleep-forgotten",
    WOKEN,
    LOCK,
    "return Atomics.compareExchange(w, Head.LOCK, seen, this.mine | LOCK_WAITERS) === seen",
    "return Atomics.compareExchange(w, Head.LOCK, seen, this.mine) === seen",
  ),
  // Beside the exception for whoever has just freed the lock and has not said so yet.
  fault(
    "freed-and-nobody-told",
    WOKEN,
    LOCK,
    "    this.hasWoken = Atomics.notify(this.words, Head.LOCK, 1) > 0\n",
    "    this.hasWoken = true\n",
  ),
  // Beside the exception for whoever was told to stop and sleeps on without waking the next one.
  fault(
    "freed-for-a-stopped-one-and-nobody-told",
    WOKEN,
    LOCK,
    "  if (replaceOwner(w, number, 0, chaos) === 0) return false\n  Atomics.notify(w, Head.LOCK, 1)\n",
    "  if (replaceOwner(w, number, 0, chaos) === 0) return false\n",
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
    LOCK,
    "    const marked = seen | LOCK_WAITERS\n",
    "    const marked = seen\n",
  ),
  // Writers that step aside
  fault(
    "no-step-aside",
    KEPT,
    LOCK,
    "  stepAside(): void {\n    if (!this.hadWaiters) return\n",
    "  stepAside(): void {\n    if (this.hadWaiters) return\n",
  ),
  fault("turn-counted-and-not-told", WOKEN, LOCK, COUNT + TELL, COUNT),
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
  // A page that asks
  fault(
    "page-asks-and-leaves-no-mark",
    ASKED,
    LOCK,
    "    Atomics.or(this.words, Head.TURNS, PAGE_WAITS)\n",
    "",
  ),
  fault(
    "page-takes-its-mark-back-and-counts-no-turn",
    COUNTED,
    LOCK,
    `${TAKE_BACK}    this.countTurn()\n`,
    TAKE_BACK,
  ),
  fault(
    "page-asks-and-the-lock-does-not-say-so",
    ASKED,
    LOCK,
    "    this.noteWaiter()\n    if (performance.now() - begin < EAGER_MS)",
    "    if (performance.now() - begin < EAGER_MS)",
  ),
  // Beside the exception for a turn that the page counts because it gives up.
  fault(
    "page-counts-a-turn-with-every-look",
    EARNED,
    LOCK,
    "    this.noteWaiter()\n    if (performance.now() - begin < EAGER_MS)",
    "    this.noteWaiter()\n    this.countTurn()\n    if (performance.now() - begin < EAGER_MS)",
  ),
  fault(
    "one-millisecond-for-the-page",
    KEPT,
    LOCK,
    "forPage ? ASIDE_FOR_PAGE_MS : ASIDE_MS",
    "ASIDE_MS",
  ),
  fault(
    "mark-stays-when-the-page-is-done",
    MARK,
    LOCK,
    `  endLooking(): void {\n${TAKE_BACK}`,
    "  endLooking(): void {\n",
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
    LOCK,
    `        if (result !== undefined) return result
      }
    } finally {
      // Also when \`work\` throws, or a writer steps aside for a page that doesn't come.
      this.endLooking()
    }
`,
    `        if (result === undefined) continue
        this.endLooking()
        return result
      }
    } finally {
    }
`,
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
/** No seed comes to this one often enough. The list of all orders does, see `orders.ts`. */
export const ONLY_IN_ORDERS = "mark-taken-back-counts-as-a-turn"
