import { join } from "node:path"
import { fault, Source } from "../changes.ts"
import { LockProperty } from "../properties.ts"
import { TurnProperty } from "./properties.ts"

const { LOCK, WAIT } = Source
const { ALONE, FREE, LIMITED, WOKEN } = LockProperty

/** Miss both wakes during recovery. Either the release after take_over or the wake after burial can wake the next waiter. */
const silentRecovery = fault(
  "undone-and-nobody-told",
  WOKEN,
  join(import.meta.dir, "page-in-rust.ts"),
  "    this.kernel = pageInRust(memories[0]!, AT, wasm)\n",
  `    const { core } = wasm.codes
    let recovering = false
    const sim = { ...core.sim, notify: (...args) => recovering ? 0 : core.sim.notify(...args) }
    this.kernel = pageInRust(memories[0]!, AT, { ...wasm, codes: { ...wasm.codes, core: { ...core, sim } } })
    const recover = this.recover.bind(this)
    this.recover = async (who) => {
      recovering = true
      try {
        return await recover(who)
      } finally {
        recovering = false
      }
    }
`,
)
/** Beside the core: how everybody waits for the lock. */
export const turnsHostFaults = [
  fault(
    "retired-before-the-page-marks-it",
    TurnProperty.STOPPED,
    Source.OWNER,
    "  awaitLock(): void {\n",
    '  awaitLock(): void {\n    throw new Condemned("this Worker was told to stop")\n',
  ),
  fault(
    "wait-noted-in-two-steps",
    ALONE,
    WAIT,
    "if (marked !== seen && Atomics.compareExchange(w, Head.LOCK, seen, marked) !== seen) return 0",
    "if (marked !== seen) Atomics.store(w, Head.LOCK, marked)",
  ),
  fault(
    "taken-from-one-at-work",
    ALONE,
    WAIT,
    "  if (seen !== 0 && (Atomics.load(w, Head.RETIRED + (seen & LOCK_NUMBER)) & IS_RETIRED) === 0)\n    return undefined\n",
    "",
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
    WAIT,
    "  const marked = seen | LOCK_WAITERS\n",
    "  const marked = seen\n",
  ),
  // Beside what anybody may do: note in the lock that they wait.
  fault(
    "wait-of-others-taken-back",
    ALONE,
    WAIT,
    "  const marked = seen | LOCK_WAITERS\n",
    "  const marked = seen ^ LOCK_WAITERS\n",
  ),
  fault(
    "wait-without-an-end",
    LIMITED,
    WAIT,
    "  sleep(w, Head.LOCK, marked, PARK_MS)\n",
    "  sleep(w, Head.LOCK, marked)\n",
  ),
  fault(
    "others-who-sleep-passed-over",
    WOKEN,
    WAIT,
    "if (Atomics.compareExchange(w, Head.LOCK, seen, worker.mine | LOCK_WAITERS) !== seen)",
    "if (Atomics.compareExchange(w, Head.LOCK, seen, worker.mine) !== seen)",
  ),
  fault(
    "page-asks-and-the-lock-does-not-say-so",
    TurnProperty.ASKED,
    WAIT,
    "  const marked = noteWaiter(words)\n  if (performance.now() - begin < EAGER_MS)",
    "  const marked = Atomics.load(words, Head.LOCK)\n  if (performance.now() - begin < EAGER_MS)",
  ),
  fault(
    "page-is-woken-and-tells-nobody-else",
    WOKEN,
    WAIT,
    "Atomics.notify(words, Head.LOCK, 1)",
    "void 0",
  ),
  fault(
    "page-is-woken-and-leaves-the-new-holder-unmarked",
    WOKEN,
    WAIT,
    'outcome === "ok" && noteWaiter(words) === NO_HOLDER',
    'outcome === "ok" && Atomics.load(words, Head.LOCK) === NO_HOLDER',
  ),
  silentRecovery,
]
