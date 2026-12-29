import { ThreadProperty } from "../../engine.ts"
import { fault, Source } from "../changes.ts"
import { LockProperty } from "../properties.ts"
import { TurnProperty } from "./properties.ts"

const { LOCK, TURNS } = Source
const { ALONE, FREE, LIMITED, WOKEN } = LockProperty
const { ANSWERED, ASKED, STOPPED } = TurnProperty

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
  fault("freed-and-nobody-told", WOKEN, LOCK, "    Atomics.notify(this.words, Head.LOCK, 1)\n", ""),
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
  fault(
    "wait-without-an-end",
    LIMITED,
    Source.WAIT,
    "  sleep(w, Head.LOCK, marked, PARK_MS)\n",
    "  sleep(w, Head.LOCK, marked)\n",
  ),
  fault(
    "others-who-sleep-passed-over",
    WOKEN,
    Source.WAIT,
    "if (Atomics.compareExchange(w, Head.LOCK, seen, worker.mine | LOCK_WAITERS) !== seen)",
    "if (Atomics.compareExchange(w, Head.LOCK, seen, worker.mine) !== seen)",
  ),
  fault(
    "page-asks-and-the-lock-does-not-say-so",
    ASKED,
    Source.WAIT,
    "  noteWaiter(words)\n  if (performance.now() - begin < EAGER_MS)",
    "  if (performance.now() - begin < EAGER_MS)",
  ),
  fault(
    "page-gives-up-without-a-limit",
    ANSWERED,
    LOCK,
    "      if (performance.now() - begin > limitMs || isPointless()) {\n",
    "      if (performance.now() - begin > Math.min(limitMs, 1) || isPointless()) {\n",
  ),
]
